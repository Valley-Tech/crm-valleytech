import prisma from '../lib/prisma.js';
import env from '../config/env.js';
import { notFound, unprocessable, badRequest } from '../lib/errors.js';
import { outboundQueue } from '../queues/index.js';
import { publishEvent } from '../realtime/events.js';
import { validateTemplateComponents } from './templateParams.js';
import { isWithinServiceWindow, windowExpiresAt, touchConversation, resolveIntegration, ATTENTION_BY_SOURCE } from './conversations.js';

/**
 * Los estados de un mensaje solo avanzan.
 *
 * Los webhooks de status de Meta no llegan en orden: sin esta escala, un
 * mensaje ya marcado como "read" podía retroceder a "delivered".
 * "failed" tiene el rango más alto porque es terminal.
 */
export const STATUS_RANK = {
  received: 1,
  queued: 1,
  sent: 2,
  delivered: 3,
  read: 4,
  failed: 9,
};

export function rankOf(status) {
  return STATUS_RANK[status] ?? 0;
}

/** Texto visible de un mensaje nativo de Instagram (texto, plantilla de botones o carrusel). */
export function igRawText(ig) {
  const m = Array.isArray(ig) ? ig[0] : ig;
  if (!m) return null;
  if (m.text) return m.text;
  const p = m.attachment?.payload;
  if (p?.template_type === 'button') return p.text ?? null;
  if (p?.template_type === 'generic') return (p.elements ?? []).map((e) => e.title).filter(Boolean).join(' · ') || null;
  return null;
}

/** Instagram + Human Agent: 7 días desde el último mensaje del cliente. */
export function isWithinHumanAgentWindow(conversation, now = new Date()) {
  if (!conversation?.lastInboundAt) return false;
  return now.getTime() - new Date(conversation.lastInboundAt).getTime() < 7 * 24 * 60 * 60 * 1000;
}

/** Texto corto para la lista de conversaciones. */
export function previewOf(message) {
  if (message.type === 'instagram') return igRawText(message.instagram) ?? '[mensaje de Instagram]';
  if (message.type === 'comment_reply') return `${message.private ? '🔒 Respuesta privada' : '💬 Respuesta al comentario'}: ${message.text ?? ''}`;
  if (message.text) return message.text;
  if (message.type === 'template') return `[plantilla: ${message.template?.name ?? ''}]`;
  if (message.type === 'interactive') return '[mensaje interactivo]';
  return `[${message.type}]`;
}

/**
 * Único camino de salida del CRM.
 *
 * Persiste el mensaje ANTES de enviarlo (en estado "queued"), lo encola y deja
 * que el worker haga la llamada a Meta. Así el agente ve inmediatamente lo que
 * envió, y ningún mensaje se pierde si el envío falla: queda en la base con su
 * error y en la cola de fallidos.
 */
export async function sendOutbound({
  tenantId,
  conversationId,
  message,
  source = 'agent',
  userId = null,
  campaignId = null,
  allowOutsideWindow = false,
  // v3.5: id fijo y columnas extra (archivo ya guardado) para adjuntos de Instagram,
  // que Meta descarga desde un enlace del CRM en cuanto el worker envía el mensaje.
  messageId = undefined,
  extra = {},
}) {
  if (!message?.type) throw badRequest('El mensaje necesita un campo "type"');
  if (message.type === 'text' && !message.text?.trim()) throw badRequest('El texto no puede estar vacío');
  if (message.type === 'template' && !message.template?.name) {
    throw badRequest('Una plantilla necesita template.name');
  }

  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, tenantId },
    include: { contact: true },
  });
  if (!conversation) throw notFound('Conversación no encontrada');

  // Mejor avisar ahora que dejar el mensaje "en cola" y que falle en el worker.
  const integration = await resolveIntegration(conversation);
  const isInstagram = conversation.channel === 'instagram';
  if (!integration) {
    throw unprocessable(
      'no_integration',
      isInstagram
        ? 'Esta conversación no tiene una cuenta de Instagram activa (se desconectó o se eliminó). No se puede enviar.'
        : 'Esta conversación no tiene un número de WhatsApp activo (el número fue eliminado o desactivado). No se puede enviar.'
    );
  }
  if (isInstagram && message.type === 'template') {
    throw unprocessable('ig_no_templates', 'Instagram no tiene plantillas: solo puedes responder mientras la ventana de 24 h esté abierta.');
  }
  if (message.type === 'comment_reply' && (!message.commentId || !message.text?.trim())) {
    throw badRequest('Una respuesta a comentario necesita commentId y text');
  }

  // Plantilla desde la bandeja o una campaña: si el CRM la conoce, se comprueban
  // los parámetros antes de encolar (los bots pueden usar plantillas no sincronizadas).
  if (message.type === 'template' && source !== 'bot') {
    const known = await prisma.template.findFirst({
      where: { tenantId, wabaId: integration.wabaId, name: message.template.name, language: message.template.language ?? 'es' },
    });
    if (known) {
      if (known.status !== 'approved') {
        throw badRequest(`La plantilla "${known.name}" no está aprobada (estado: ${known.status})`);
      }
      const check = validateTemplateComponents(known, message.template.components ?? [], { contacts: [conversation.contact] });
      if (!check.ok) throw badRequest(`Revisa los parámetros de la plantilla: ${check.problems.join(' · ')}`, { problems: check.problems });
    }
  }

  const insideWindow = isWithinServiceWindow(conversation);
  // Instagram: con la función Human Agent aprobada, una persona puede responder hasta 7 días.
  const humanAgentTag = isInstagram && !insideWindow && source === 'agent' && env.IG_HUMAN_AGENT && isWithinHumanAgentWindow(conversation);
  // Responder un comentario no depende de la ventana de mensajes directos.
  const exempt = message.type === 'template' || message.type === 'comment_reply' || humanAgentTag;
  if (!exempt && !insideWindow && !allowOutsideWindow) {
    throw unprocessable(
      'service_window_closed',
      isInstagram
        ? `La ventana de 24 horas está cerrada: Instagram solo deja responder hasta 24 h después del último mensaje del cliente${env.IG_HUMAN_AGENT ? ' (7 días si responde una persona del equipo)' : ''}.`
        : 'La ventana de 24 horas está cerrada: fuera de ella WhatsApp solo acepta plantillas aprobadas.',
      { lastInboundAt: conversation.lastInboundAt, windowExpiredAt: windowExpiresAt(conversation) }
    );
  }
  if (humanAgentTag) message = { ...message, igTag: 'HUMAN_AGENT' };

  const created = await prisma.message.create({
    data: {
      ...extra,
      ...(messageId ? { id: messageId } : {}),
      tenantId,
      conversationId,
      contactId: conversation.contactId,
      channel: conversation.channel,
      direction: 'outbound',
      source,
      type: message.type,
      text: message.type === 'text' || message.type === 'comment_reply' ? message.text : message.type === 'instagram' ? igRawText(message.instagram) : null,
      content: message,
      status: 'queued',
      statusRank: STATUS_RANK.queued,
      sentByUserId: userId,
      campaignId,
    },
    include: { sentByUser: { select: { name: true } } },
  });

  await touchConversation({
    conversationId,
    direction: 'outbound',
    preview: previewOf(message),
    occurredAt: created.createdAt,
    // v3.5: "Respondido por la IA" (bot) o "Atendido por una persona" (agente).
    attention: ATTENTION_BY_SOURCE[source] ?? null,
  });

  // jobId = id del mensaje: si esta función se llama dos veces por el mismo
  // mensaje, BullMQ descarta el duplicado en vez de enviarlo dos veces.
  // Ojo: BullMQ rechaza ids personalizados con ":" ("Custom Id cannot contain :"),
  // por eso el separador es "-". Ese era el "Error interno del servidor" al enviar.
  try {
    await outboundQueue.add('send', { messageId: created.id }, { jobId: `msg-${created.id}` });
  } catch (err) {
    // Si la cola no acepta el trabajo, el mensaje no puede quedar "en cola" para siempre.
    await prisma.message.update({
      where: { id: created.id },
      data: { status: 'failed', statusRank: STATUS_RANK.failed, errorMessage: `No se pudo encolar: ${err.message}` },
    });
    throw unprocessable('queue_error', `No se pudo poner el mensaje en cola de envío: ${err.message}`);
  }

  await publishEvent({
    tenantId,
    conversationId,
    type: 'message:created',
    payload: serializeMessage(created),
  });

  return created;
}

/** Forma en la que un mensaje sale por la API y por WebSocket. */
export function serializeMessage(message) {
  return {
    id: message.id,
    conversationId: message.conversationId,
    channel: message.channel,
    direction: message.direction,
    source: message.source,
    type: message.type,
    text: message.text,
    content: message.content,
    status: message.status,
    waMessageId: message.waMessageId,
    errorCode: message.errorCode,
    errorMessage: message.errorMessage,
    mediaStorageKey: message.mediaStorageKey,
    mediaId: message.mediaId,
    mediaMimeType: message.mediaMimeType,
    mediaFilename: message.mediaFilename,
    mediaSizeBytes: message.mediaSizeBytes,
    sentByUserId: message.sentByUserId,
    // v3.5: nombre de quien respondió, para la etiqueta "Beth" / "Respondido por la IA" en cada burbuja.
    sentByName: message.sentByUser?.name ?? null,
    createdAt: message.createdAt,
  };
}

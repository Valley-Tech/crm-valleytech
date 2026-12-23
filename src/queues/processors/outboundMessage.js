import { DelayedError } from 'bullmq';
import prisma from '../../lib/prisma.js';
import logger from '../../lib/logger.js';
import { sendMessage, carouselToProductList } from '../../whatsapp/messages.js';
import { MetaApiError } from '../../whatsapp/graph.js';
import { resolveIntegration } from '../../services/conversations.js';
import { rankOf } from '../../services/messaging.js';
import { recordUsage } from '../../services/usage.js';
import { publishEvent } from '../../realtime/events.js';
import { syncRecipientFromMessage } from '../../services/campaigns.js';
import { metaCredentials } from '../../whatsapp/credentials.js';
import { describeMetaError } from '../../lib/metaErrors.js';
import { addressOf } from '../../whatsapp/identity.js';
import { recordFailure } from '../../services/failures.js';
import { sendInstagramOutbound } from '../../instagram/send.js';

async function markFailed(message, { code, reason }) {
  // Con código de Meta se guarda la explicación en español; sin código, el motivo tal cual.
  const explained = code ? describeMetaError(code, reason) : reason;
  const updated = await prisma.message.update({
    where: { id: message.id },
    data: {
      status: 'failed',
      statusRank: rankOf('failed'),
      errorCode: code ?? null,
      errorMessage: explained?.slice(0, 500) ?? null,
    },
  });

  await publishEvent({
    tenantId: message.tenantId,
    conversationId: message.conversationId,
    type: 'message:status',
    payload: { id: message.id, status: 'failed', errorCode: code, errorMessage: updated.errorMessage },
  });

  await syncRecipientFromMessage(updated);

  // Mensajes del chatbot (externo o nativo) que no salieron: falla visible en el CRM.
  if (message.source === 'bot') {
    await recordFailure({
      tenantId: message.tenantId,
      conversationId: message.conversationId,
      messageId: message.id,
      source: 'send',
      severity: code === 131047 ? 'warning' : 'error',
      code: code ?? 'envio_fallido',
      title: explained ?? 'No se pudo enviar el mensaje del chatbot',
      detail: reason && reason !== explained ? `Respuesta de Meta: ${reason}` : null,
      context: { type: message.type, etapa: 'envío a Meta' },
      pendingMessage: message.content,
    });
  }
  return updated;
}

/**
 * Orden por conversación. La cola envía varios mensajes a la vez (concurrencia
 * 5), así que dos mensajes seguidos de un bot ("Bienvenido…" y luego los
 * botones) podían llegar a Meta en orden inverso. Antes de enviar uno se
 * comprueba que no quede otro anterior de la misma conversación aún en cola;
 * si lo hay, este se aplaza medio segundo (sin gastar reintentos). Si el
 * anterior lleva demasiado tiempo atascado, se deja pasar para no bloquear.
 */
const ORDER_RECHECK_MS = 500;
const ORDER_MAX_WAIT_MS = 90 * 1000;

async function waitingForEarlier(message) {
  const earlier = await prisma.message.findFirst({
    where: {
      conversationId: message.conversationId,
      direction: 'outbound',
      status: 'queued',
      id: { not: message.id },
      OR: [{ createdAt: { lt: message.createdAt } }, { createdAt: message.createdAt, id: { lt: message.id } }],
    },
    orderBy: { createdAt: 'asc' },
    select: { id: true, createdAt: true },
  });
  if (!earlier) return false;
  return Date.now() - new Date(earlier.createdAt).getTime() < ORDER_MAX_WAIT_MS;
}

export default async function processOutboundMessage(job, token) {
  const { messageId } = job.data;

  const message = await prisma.message.findUnique({
    where: { id: messageId },
    include: { conversation: { include: { contact: true } } },
  });

  if (!message) {
    logger.warn({ messageId }, 'Mensaje saliente inexistente');
    return { skipped: 'not_found' };
  }

  // Si ya se envió (por un reintento duplicado), no se vuelve a enviar.
  if (message.statusRank >= rankOf('sent')) {
    return { skipped: 'already_sent' };
  }

  // Respeta el orden: primero el mensaje anterior de la misma conversación.
  if (message.status === 'queued' && (await waitingForEarlier(message))) {
    await job.moveToDelayed(Date.now() + ORDER_RECHECK_MS, token);
    throw new DelayedError();
  }

  const conversation = message.conversation;
  const integration = await resolveIntegration(conversation);

  if (!integration) {
    await markFailed(message, { reason: 'Esta conversación no tiene un número de WhatsApp activo (eliminado o desactivado)' });
    return { failed: 'no_integration' };
  }

  const isLastAttempt = job.attemptsMade + 1 >= (job.opts?.attempts ?? 1);

  // v3.5 · Instagram: otro formato, otra ruta (/{IG_ID}/messages) y sin plantillas.
  if (integration.channel === 'instagram') {
    return sendInstagram({ message, integration, conversation, isLastAttempt });
  }

  // Teléfono si se conoce; si el cliente escribe solo con @usuario, su BSUID (`recipient`).
  const address = addressOf({ contact: conversation.contact, conversation });
  if (!address.to && !address.recipient) {
    await markFailed(message, { reason: 'El contacto no tiene número ni ID de usuario de WhatsApp (BSUID) para responderle' });
    return { failed: 'no_address' };
  }

  try {
    const accessToken = metaCredentials(integration);

    let content = message.content;
    let waMessageId;
    try {
      ({ waMessageId } = await sendMessage({ phoneNumberId: integration.phoneNumberId, accessToken, address, message: content }));
    } catch (err) {
      // v3.4.4: si Meta rechaza el carrusel de productos (versión de WhatsApp del cliente, producto
      // que no admite tarjeta…), se manda la misma selección como lista de productos con carrito.
      const fallback = err instanceof MetaApiError && !err.isWindowClosed && !err.isAuthError ? carouselToProductList(content) : null;
      if (!fallback) throw err;
      logger.warn({ messageId: message.id, code: err.code, err: err.message }, 'Carrusel rechazado por Meta: se envía como lista de productos');
      ({ waMessageId } = await sendMessage({ phoneNumberId: integration.phoneNumberId, accessToken, address, message: fallback }));
      content = { ...fallback, carruselOriginal: true };
      await recordFailure({
        tenantId: message.tenantId,
        conversationId: message.conversationId,
        messageId: message.id,
        source: 'send',
        severity: 'warning',
        code: err.code ?? 'carrusel_rechazado',
        title: `Meta rechazó el carrusel de productos (${err.message}); se envió como lista de productos`,
        detail: `Respuesta de Meta: ${err.message}`,
        context: { type: 'interactive', etapa: 'envío a Meta (carrusel → lista)' },
        pendingMessage: message.content,
      });
    }

    const sentMessage = await prisma.message.update({
      where: { id: message.id },
      data: { status: 'sent', statusRank: rankOf('sent'), waMessageId, ...(content !== message.content ? { content } : {}) },
    });
    await syncRecipientFromMessage(sentMessage);

    await recordUsage({
      tenantId: message.tenantId,
      conversationId: message.conversationId,
      messageId: message.id,
      kind: 'outbound_message',
    });

    await publishEvent({
      tenantId: message.tenantId,
      conversationId: message.conversationId,
      type: 'message:status',
      payload: { id: message.id, status: 'sent', waMessageId },
    });

    return { waMessageId };
  } catch (err) {
    if (err instanceof MetaApiError) {
      // Errores definitivos: no tiene sentido reintentar.
      if (err.isWindowClosed || err.isAuthError || !err.isRetryable) {
        await markFailed(message, { code: err.code, reason: err.message });

        if (err.isAuthError) {
          logger.error(
            { tenantId: message.tenantId, integrationId: integration.id },
            'Token de Meta inválido: la integración necesita reconectarse'
          );
        }
        return { failed: err.code ?? 'meta_error' };
      }

      if (isLastAttempt) {
        await markFailed(message, { code: err.code, reason: err.message });
        return { failed: 'retries_exhausted' };
      }
      throw err; // BullMQ reintenta con backoff exponencial
    }

    if (isLastAttempt) {
      await markFailed(message, { reason: err.message });
      return { failed: 'unexpected' };
    }
    throw err;
  }
}

/** Envío por Instagram con el mismo manejo de estados, fallas y reintentos que WhatsApp. */
async function sendInstagram({ message, integration, conversation, isLastAttempt }) {
  try {
    const { mid } = await sendInstagramOutbound({ message, integration, contact: conversation.contact });
    let sentMessage;
    try {
      sentMessage = await prisma.message.update({
        where: { id: message.id },
        data: { status: 'sent', statusRank: rankOf('sent'), waMessageId: mid ?? undefined },
      });
    } catch (err) {
      // El eco del webhook llegó antes y ya creó un mensaje con ese mid: se conserva este.
      if (err.code !== 'P2002') throw err;
      // Si es un eco duplicado se borra; si el eco se enganchó a otro mensaje del CRM, ese queda sin mid.
      await prisma.message.deleteMany({ where: { waMessageId: mid, id: { not: message.id }, source: 'smb_echo' } });
      await prisma.message.updateMany({ where: { waMessageId: mid, id: { not: message.id } }, data: { waMessageId: null } });
      sentMessage = await prisma.message.update({ where: { id: message.id }, data: { status: 'sent', statusRank: rankOf('sent'), waMessageId: mid } });
    }
    await recordUsage({ tenantId: message.tenantId, conversationId: message.conversationId, messageId: message.id, kind: 'outbound_message' });
    await publishEvent({
      tenantId: message.tenantId,
      conversationId: message.conversationId,
      type: 'message:status',
      payload: { id: message.id, status: 'sent', waMessageId: sentMessage.waMessageId },
    });
    // Respuesta a un comentario (del bot o del equipo): el comentario queda marcado en la bandeja.
    if (message.content?.type === 'comment_reply' && message.content.commentId) {
      const comment = await prisma.message.findUnique({ where: { waMessageId: `igc_${message.content.commentId}` } });
      if (comment) {
        const key = message.content.private ? 'privateReplyAt' : 'publicReplyAt';
        const updated = await prisma.message.update({ where: { id: comment.id }, data: { content: { ...comment.content, [key]: comment.content?.[key] ?? new Date().toISOString() } } });
        await publishEvent({ tenantId: message.tenantId, conversationId: comment.conversationId, type: 'message:status', payload: { id: comment.id, content: updated.content } });
      }
    }
    return { mid };
  } catch (err) {
    const definitive = !(err instanceof MetaApiError) || err.isWindowClosed || err.isAuthError || !err.isRetryable;
    if (definitive || isLastAttempt) {
      // Sin código: el diccionario de errores es de WhatsApp; el motivo ya va explicado.
      await markFailed(message, { reason: `${instagramReason(err)}${err?.code ? ` [código ${err.code}${err.subcode ? `/${err.subcode}` : ''}]` : ''}` });
      if (err.isAuthError) logger.error({ integrationId: integration.id }, 'Token de Instagram inválido: hay que reconectar la cuenta');
      return { failed: err.code ?? 'instagram_error' };
    }
    throw err;
  }
}

function instagramReason(err) {
  if (err?.isWindowClosed) return 'Instagram: pasaron más de 24 h desde el último mensaje del cliente; ya no se le puede escribir hasta que vuelva a hacerlo.';
  if (err?.isUserUnavailable) return 'Instagram: el cliente no está disponible (bloqueó la cuenta, la eliminó o no acepta mensajes).';
  if (err?.isAuthError) return 'Instagram: el token de la cuenta ya no sirve. Reconecta la cuenta en "Cuentas de Instagram".';
  if (err?.code === 'ig_no_templates' || err?.code === 'ig_unsupported_type' || err?.code === 'ig_media_without_url') return err.message;
  return `Instagram: ${err?.message ?? 'error desconocido'}${err?.details ? ` (${err.details})` : ''}`;
}

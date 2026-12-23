import prisma from '../lib/prisma.js';
import env from '../config/env.js';
import { publishEvent } from '../realtime/events.js';

/** Ventana de servicio al cliente de WhatsApp: 24 horas desde el último entrante. */
export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

export function isWithinServiceWindow(conversation, now = new Date()) {
  if (!conversation?.lastInboundAt) return false;
  return now.getTime() - new Date(conversation.lastInboundAt).getTime() < SERVICE_WINDOW_MS;
}

export function windowExpiresAt(conversation) {
  if (!conversation?.lastInboundAt) return null;
  return new Date(new Date(conversation.lastInboundAt).getTime() + SERVICE_WINDOW_MS);
}

/**
 * Un contacto tiene como mucho una conversación abierta por canal **y por
 * número de WhatsApp**. Si el mismo cliente escribe a dos números (dos
 * chatbots), cada número tiene su propio chat: así no se mezclan mensajes,
 * historial de la IA, estado del bot ni pausas entre chatbots, y el dueño de
 * un chatbot no ve lo que el cliente habló con otro.
 *
 * Sin `integrationId` (bots sin número asignado) se usa el chat abierto más
 * reciente, como antes.
 */
export async function findOrCreateConversation({ tenantId, contactId, channel, integrationId }) {
  const open = { tenantId, contactId, channel, status: { not: 'closed' } };

  if (integrationId) {
    const own = await prisma.conversation.findFirst({ where: { ...open, integrationId }, orderBy: { lastMessageAt: 'desc' } });
    if (own) return own;

    // Chat antiguo sin número (creado antes de asignar números o cuyo número se eliminó): lo adopta.
    const orphan = await prisma.conversation.findFirst({ where: { ...open, integrationId: null }, orderBy: { lastMessageAt: 'desc' } });
    if (orphan) return prisma.conversation.update({ where: { id: orphan.id }, data: { integrationId } });

    return prisma.conversation.create({ data: { tenantId, contactId, channel, integrationId } });
  }

  const existing = await prisma.conversation.findFirst({ where: open, orderBy: { lastMessageAt: 'desc' } });
  return existing ?? prisma.conversation.create({ data: { tenantId, contactId, channel, integrationId: null } });
}

/**
 * Conversación abierta de un contacto para un número concreto (o la más
 * reciente si no se conoce el número). No crea nada.
 */
export async function findOpenConversation({ tenantId, contactId, channel, integrationId }) {
  const open = { tenantId, contactId, ...(channel ? { channel } : {}), status: { not: 'closed' } };
  if (integrationId) {
    return prisma.conversation.findFirst({ where: { ...open, integrationId }, orderBy: { lastMessageAt: 'desc' } });
  }
  return prisma.conversation.findFirst({ where: open, orderBy: { lastMessageAt: 'desc' } });
}

/**
 * Quién atiende el chat (etiquetas de la bandeja, como en Business Suite):
 *   bot → "ai" (Respondido por la IA) · agente o eco de la app → "human" ·
 *   el bot pide un humano → "handoff" (Transferido por la IA, el cliente espera).
 */
export const ATTENTION_BY_SOURCE = { bot: 'ai', agent: 'human', smb_echo: 'human' };

/**
 * Actualiza los campos que la bandeja necesita para ordenar y previsualizar.
 * `opensWindow: false` para lo que no abre la ventana de 24 h (comentarios de Instagram).
 * `attention`: etiqueta de quién atiende (ai | human | handoff), si cambió.
 */
export async function touchConversation({ conversationId, direction, preview, occurredAt = new Date(), opensWindow = true, attention = null }) {
  const data = {
    lastMessageAt: occurredAt,
    lastMessagePreview: preview?.slice(0, 280) ?? null,
  };

  if (direction === 'inbound') {
    if (opensWindow) data.lastInboundAt = occurredAt;
    data.unreadCount = { increment: 1 };
  }
  if (attention) {
    data.attention = attention;
    data.attentionAt = occurredAt;
  }

  return prisma.conversation.update({ where: { id: conversationId }, data });
}

/** Cambia la etiqueta de atención y avisa a la bandeja en tiempo real. */
export async function setAttention({ tenantId, conversationId, attention, at = new Date() }) {
  const conversation = await prisma.conversation.update({ where: { id: conversationId }, data: { attention, attentionAt: at } });
  await publishEvent({ tenantId, conversationId, type: 'conversation:updated', payload: { id: conversationId, attention, attentionAt: at } });
  return conversation;
}

/** Minutos de inactividad que aplican a una conversación (ajuste del número, o el global). */
export async function resumeMinutesFor(conversation) {
  if (conversation?.integrationId) {
    const integration = await prisma.metaIntegration.findUnique({
      where: { id: conversation.integrationId },
      select: { botResumeMinutes: true },
    });
    if (integration?.botResumeMinutes) return integration.botResumeMinutes;
  }
  return env.BOT_PAUSE_MINUTES;
}

/**
 * Pausa el bot en una conversación porque intervino un humano (agente desde el
 * CRM, respuesta desde la app de WhatsApp Business, o traspaso pedido por el bot).
 *
 * La pausa es una ventana de inactividad que se desliza: cada mensaje de
 * cualquiera de las dos partes la vuelve a contar desde cero (extendBotPause).
 * Si pasan `minutes` sin que nadie escriba, el bot retoma el hilo solo
 * (barrido del worker + comprobación al llegar el siguiente mensaje).
 */
export async function pauseBot({ tenantId, conversationId, minutes, reason = 'agent_takeover', handoff: forceHandoff = false }) {
  const current = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { id: true, integrationId: true, status: true } });
  const idle = minutes ?? (await resumeMinutesFor(current));
  const until = new Date(Date.now() + idle * 60 * 1000);
  // El bot pidió un humano: la bandeja muestra "Transferido por la IA" hasta que alguien responda.
  const handoff = forceHandoff || reason === 'bot_handoff' || reason === 'agent_handoff' || reason === 'handoff';
  const conversation = await prisma.conversation.update({
    where: { id: conversationId },
    data: {
      botActive: false,
      botPausedUntil: until,
      ...(current?.status === 'closed' ? {} : { status: 'pending' }),
      ...(handoff ? { attention: 'handoff', attentionAt: new Date() } : {}),
    },
  });

  await publishEvent({
    tenantId,
    conversationId,
    type: 'conversation:updated',
    payload: { id: conversationId, botActive: false, botPausedUntil: until, status: conversation.status, reason, ...(handoff ? { attention: 'handoff', attentionAt: conversation.attentionAt } : {}) },
  });

  return conversation;
}

/**
 * Hubo actividad (mensaje del cliente o del humano) mientras el bot está en
 * pausa: la ventana de inactividad vuelve a empezar. No cambia nada más.
 */
export async function extendBotPause({ tenantId, conversation }) {
  if (!conversation || conversation.botActive) return conversation;
  const idle = await resumeMinutesFor(conversation);
  const until = new Date(Date.now() + idle * 60 * 1000);
  const updated = await prisma.conversation.update({ where: { id: conversation.id }, data: { botPausedUntil: until } });
  await publishEvent({
    tenantId: tenantId ?? conversation.tenantId,
    conversationId: conversation.id,
    type: 'conversation:updated',
    payload: { id: conversation.id, botActive: false, botPausedUntil: until },
  });
  return updated;
}

export async function resumeBot({ tenantId, conversationId, reason = 'manual' }) {
  const current = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { status: true } });
  const conversation = await prisma.conversation.update({
    where: { id: conversationId },
    // Si el chat quedó "pendiente" por la intervención humana, vuelve a "abierta".
    data: { botActive: true, botPausedUntil: null, ...(current?.status === 'pending' ? { status: 'open' } : {}) },
  });

  await publishEvent({
    tenantId,
    conversationId,
    type: 'conversation:updated',
    payload: { id: conversationId, botActive: true, botPausedUntil: null, status: conversation.status, reason },
  });

  return conversation;
}

/**
 * ¿Debe responder el bot en esta conversación?
 * Si la pausa ya caducó (nadie escribió en N minutos), la levanta y devuelve true.
 */
export async function shouldBotRespond(conversation) {
  if (conversation.botActive) return true;
  if (!conversation.botPausedUntil) return false;
  if (new Date(conversation.botPausedUntil).getTime() > Date.now()) return false;

  await resumeBot({ tenantId: conversation.tenantId, conversationId: conversation.id, reason: 'idle' });
  return true;
}

/**
 * Barrido periódico (worker, cada minuto): reactiva el bot en los chats cuya
 * pausa caducó aunque el cliente no haya vuelto a escribir, para que la bandeja
 * no muestre "Reactivar bot" indefinidamente. Devuelve cuántos reactivó.
 */
export async function resumeIdleBots({ now = new Date(), limit = 500 } = {}) {
  const due = await prisma.conversation.findMany({
    where: { botActive: false, botPausedUntil: { not: null, lte: now }, status: { not: 'closed' } },
    select: { id: true, tenantId: true },
    take: limit,
  });
  for (const c of due) {
    await resumeBot({ tenantId: c.tenantId, conversationId: c.id, reason: 'idle' });
  }
  return due.length;
}

/** Integración de Meta que debe usarse para responder en esta conversación. */
export async function resolveIntegration(conversation) {
  if (conversation.integrationId) {
    const integration = await prisma.metaIntegration.findUnique({ where: { id: conversation.integrationId } });
    if (integration?.active) return integration;
    // El número fue eliminado o desactivado: no se responde desde otro número por accidente.
    return null;
  }

  // Conversación sin número (creada por un bot con "to" antes de que llegara
  // un entrante): solo se asume el número si el cliente tiene uno único.
  const candidates = await prisma.metaIntegration.findMany({
    where: { tenantId: conversation.tenantId, channel: conversation.channel, active: true },
    orderBy: { connectedAt: 'asc' },
    take: 2,
  });
  return candidates.length === 1 ? candidates[0] : null;
}

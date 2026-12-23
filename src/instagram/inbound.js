import prisma from '../lib/prisma.js';
import logger from '../lib/logger.js';
import { mediaQueue } from '../queues/index.js';
import { publishEvent } from '../realtime/events.js';
import { recordUsage } from '../services/usage.js';
import { findOrCreateConversation, touchConversation, shouldBotRespond, extendBotPause, pauseBot } from '../services/conversations.js';
import { rankOf, serializeMessage } from '../services/messaging.js';
import { buildBotEvent, dispatchToBots } from '../services/botGateway.js';
import { touchIntegrationActivity } from '../services/webhookDiagnostics.js';
import { metaCredentials } from '../whatsapp/credentials.js';
import { getUserProfile } from './graph.js';
import { normalizeIncoming, normalizePostback, textOf, igPreview } from './format.js';
import { noteUnknownInstagramAccount } from './diagnostics.js';

/**
 * Webhooks de Instagram (objeto "instagram").
 *
 * Cada `entry` es una cuenta profesional conectada (entry.id = ID de la cuenta):
 *   · entry.messaging[]  → mensajes directos, ecos, vistos, reacciones, postbacks…
 *   · entry.changes[]    → comentarios, menciones (y, en pruebas, también mensajes).
 *   · entry.standby[]    → mensajes mientras otra app tiene el control del hilo.
 *
 * Todo se guarda con el mismo modelo de WhatsApp (contactos, conversaciones,
 * mensajes) con channel = 'instagram'. wa_message_id guarda el mid de Instagram:
 * la misma defensa contra los reintentos de Meta.
 */

const MEDIA = new Set(['image', 'video', 'audio', 'document', 'sticker']);
const PROFILE_TTL_MS = 24 * 60 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default async function processInstagramEntry(data) {
  const { entry, options = {} } = data;
  const igId = String(entry?.id ?? '');
  const integration = igId
    ? await prisma.metaIntegration.findFirst({ where: { channel: 'instagram', phoneNumberId: igId }, include: { tenant: true } })
    : null;

  if (!integration) {
    logger.warn({ igId }, 'Webhook de una cuenta de Instagram no conectada: se descarta');
    await noteUnknownInstagramAccount(igId).catch(() => {});
    return { skipped: 'unknown_instagram_account', igId };
  }
  if (!integration.active) return { skipped: 'inactive_instagram_account' };

  const events = [
    ...(entry.messaging ?? []).map((e) => ({ e })),
    ...(entry.standby ?? []).map((e) => ({ e, standby: true })),
    // Los "Probar" del panel de Meta y algunas cuentas mandan los mensajes como changes.
    ...(entry.changes ?? []).filter((c) => c.value?.sender && c.value?.recipient).map((c) => ({ e: c.value })),
  ];
  await touchIntegrationActivity(integration.id, { inbound: events.some(({ e }) => e.message && !e.message.is_echo) });

  const results = [];
  for (const { e, standby } of events) {
    try {
      results.push(await handleMessagingEvent(integration, e, { ...options, standby }));
    } catch (err) {
      if (err.code === 'P2002') { results.push({ duplicated: true }); continue; }
      throw err;
    }
  }
  for (const change of entry.changes ?? []) {
    if (change.value?.sender && change.value?.recipient) continue; // ya procesado arriba
    if (change.field === 'comments' || change.field === 'live_comments') results.push(await handleComment(integration, change.value, { live: change.field === 'live_comments', ...options }));
    else if (change.field === 'mentions') logger.info({ igId, value: change.value }, 'Instagram: mención en una publicación o comentario');
    else logger.info({ field: change.field }, 'Campo de Instagram sin manejador');
  }
  return { processed: results.length };
}

// ---------------------------------------------------------------------------
// Contactos
// ---------------------------------------------------------------------------

/** Contacto del cliente de Instagram (wa_id = su IGSID) con foto y datos del perfil. */
async function igContact(integration, igsid, { username = null } = {}) {
  const { tenantId } = integration;
  let contact = await prisma.contact.upsert({
    where: { tenantId_channel_waId: { tenantId, channel: 'instagram', waId: igsid } },
    update: username ? { username } : {},
    create: { tenantId, channel: 'instagram', waId: igsid, username },
  });

  const stale = !contact.profileAt || Date.now() - new Date(contact.profileAt).getTime() > PROFILE_TTL_MS;
  if (stale) {
    try {
      const p = await getUserProfile({ igsid, auth: metaCredentials(integration) });
      contact = await prisma.contact.update({
        where: { id: contact.id },
        data: {
          // No se pisa un nombre que el equipo escribió a mano.
          ...(p?.name && !contact.name ? { name: p.name } : {}),
          ...(p?.username ? { username: p.username } : {}),
          avatarUrl: p?.profile_pic ?? contact.avatarUrl,
          profile: {
            followerCount: p?.follower_count ?? null,
            followsBusiness: p?.is_user_follow_business ?? null,
            businessFollows: p?.is_business_follow_user ?? null,
            verified: p?.is_verified_user ?? null,
          },
          profileAt: new Date(),
        },
      });
    } catch (err) {
      // Sin permiso o perfil privado: se reintenta al día siguiente, no en cada mensaje.
      logger.debug({ igsid, err: err.message }, 'No se pudo leer el perfil de Instagram');
      contact = await prisma.contact.update({ where: { id: contact.id }, data: { profileAt: new Date() } });
    }
  }
  return contact;
}

// ---------------------------------------------------------------------------
// Mensajería
// ---------------------------------------------------------------------------

async function handleMessagingEvent(integration, event, options) {
  const igId = integration.phoneNumberId;
  const fromBusiness = String(event.sender?.id) === igId || event.message?.is_echo === true;
  const customerId = String(fromBusiness ? event.recipient?.id : event.sender?.id);
  if (!customerId || customerId === 'undefined') return { skipped: 'no_customer' };

  if (event.read) return handleRead(integration, customerId, event);
  if (event.reaction) return handleReaction(integration, customerId, event, fromBusiness);
  if (event.message_edit) return handleEdit(integration, event.message_edit);
  if (event.message?.is_deleted) return handleDeleted(integration, event.message.mid);
  if (fromBusiness && event.message) return handleEcho(integration, customerId, event);

  const incoming = event.postback ? normalizePostback(event) : event.message ? normalizeIncoming(event) : null;
  if (!incoming) {
    if (event.referral) logger.info({ igsid: customerId, ref: event.referral?.ref }, 'Instagram: el cliente llegó por un enlace o anuncio');
    return { skipped: 'no_message' };
  }
  return handleIncoming(integration, customerId, incoming, options);
}

async function handleIncoming(integration, igsid, incoming, options) {
  const { tenantId } = integration;
  const contact = await igContact(integration, igsid);
  const conversation = await findOrCreateConversation({ tenantId, contactId: contact.id, channel: 'instagram', integrationId: integration.id });

  if (incoming.instagram?.referral || incoming.instagram?.message?.referral) {
    const ref = incoming.instagram.referral ?? incoming.instagram.message.referral;
    await prisma.contact.update({ where: { id: contact.id }, data: { customFields: { ...(contact.customFields ?? {}), igReferral: { source: ref.source ?? null, ref: ref.ref ?? null, adId: ref.ad_id ?? null, at: new Date().toISOString() } } } }).catch(() => {});
  }

  const isMedia = MEDIA.has(incoming.type) && incoming[incoming.type]?.link;
  const text = textOf(incoming);
  const message = await prisma.message.create({
    data: {
      tenantId,
      conversationId: conversation.id,
      contactId: contact.id,
      channel: 'instagram',
      direction: 'inbound',
      source: 'cloud_api',
      type: incoming.type,
      text,
      content: incoming,
      waMessageId: incoming.id ?? null,
      status: 'received',
      statusRank: rankOf('received'),
      // Instagram manda una URL temporal en vez de un id: el worker la descarga ya.
      mediaId: isMedia ? `ig:${incoming.id}` : undefined,
    },
  });

  const updatedConversation = await touchConversation({
    conversationId: conversation.id,
    direction: 'inbound',
    preview: igPreview({ ...incoming, text }),
    occurredAt: new Date(Number(incoming.timestamp) * 1000 || Date.now()),
  });
  await recordUsage({ tenantId, conversationId: conversation.id, messageId: message.id, kind: 'inbound_message' });
  if (isMedia) await mediaQueue.add('download', { messageId: message.id }, { jobId: `media-${message.id}` });
  await publishEvent({ tenantId, conversationId: conversation.id, type: 'message:created', payload: serializeMessage(message) });

  // Otra app tiene el control del hilo (standby): se guarda, pero el bot no responde.
  if (options.standby) return { messageId: message.id, standby: true };

  const botResponds = await shouldBotRespond(updatedConversation);
  if (!botResponds) await extendBotPause({ tenantId, conversation: updatedConversation });

  if (!options.skipBots && botResponds) {
    const payload = buildBotEvent({ event: 'message.received', tenant: integration.tenant, conversation: updatedConversation, contact, message, integration });
    await dispatchToBots({ tenantId, channel: 'instagram', payload, integrationId: integration.id });
  }
  return { messageId: message.id };
}

/**
 * Eco: un mensaje que salió de la cuenta. Puede ser del CRM (ya guardado con su
 * mid), de un bot en modo espejo (lo registra enseguida por /messages/record) o
 * de una persona desde la app de Instagram o Business Suite.
 */
async function handleEcho(integration, igsid, event) {
  const mid = event.message?.mid;
  if (!mid) return { skipped: 'echo_without_mid' };
  if (await prisma.message.findUnique({ where: { waMessageId: mid } })) return { skipped: 'own_echo' };

  const { tenantId } = integration;
  const contact = await igContact(integration, igsid);
  const conversation = await findOrCreateConversation({ tenantId, contactId: contact.id, channel: 'instagram', integrationId: integration.id });
  const normalized = normalizeIncoming({ ...event, sender: { id: igsid } });
  const text = textOf(normalized);

  // ¿Es un mensaje del CRM que todavía no tiene su mid (el eco llegó antes que la respuesta de Meta)?
  const pending = await findPendingOutbound(conversation.id, text);
  if (pending) {
    await prisma.message.update({ where: { id: pending.id }, data: { waMessageId: mid } }).catch(() => {});
    return { matched: pending.id };
  }
  // Un bot en modo espejo registra su mensaje un instante después: se espera un poco antes de decidir.
  await sleep(2500);
  if (await prisma.message.findUnique({ where: { waMessageId: mid } })) return { skipped: 'own_echo' };

  const message = await prisma.message.create({
    data: {
      tenantId,
      conversationId: conversation.id,
      contactId: contact.id,
      channel: 'instagram',
      direction: 'outbound',
      source: 'smb_echo',
      type: normalized.type,
      text,
      content: normalized,
      waMessageId: mid,
      status: 'sent',
      statusRank: rankOf('sent'),
      mediaId: MEDIA.has(normalized.type) && normalized[normalized.type]?.link ? `ig:${mid}` : undefined,
    },
  });
  await touchConversation({ conversationId: conversation.id, direction: 'outbound', preview: igPreview({ ...normalized, text }), attention: integration.echoPausesBot ? 'human' : null });
  if (message.mediaId) await mediaQueue.add('download', { messageId: message.id }, { jobId: `media-${message.id}` });
  await publishEvent({ tenantId, conversationId: conversation.id, type: 'message:created', payload: serializeMessage(message) });

  // Alguien respondió desde la app de Instagram: el bot se calla en ese chat (con caducidad).
  if (integration.echoPausesBot) await pauseBot({ tenantId, conversationId: conversation.id, reason: 'app_echo' });
  return { echo: message.id };
}

async function findPendingOutbound(conversationId, text) {
  const recent = await prisma.message.findMany({
    where: { conversationId, direction: 'outbound', waMessageId: null, createdAt: { gte: new Date(Date.now() - 2 * 60 * 1000) } },
    orderBy: { createdAt: 'asc' },
    take: 10,
  });
  return recent.find((m) => (text ? (m.text ?? m.content?.text ?? '').trim().startsWith(text.trim().slice(0, 60)) : true)) ?? null;
}

/** "Visto": todos los mensajes enviados hasta ese momento pasan a leídos. */
async function handleRead(integration, igsid, event) {
  const contact = await prisma.contact.findUnique({ where: { tenantId_channel_waId: { tenantId: integration.tenantId, channel: 'instagram', waId: igsid } } });
  if (!contact) return { skipped: 'read_unknown_contact' };
  const conversation = await prisma.conversation.findFirst({ where: { tenantId: integration.tenantId, contactId: contact.id, integrationId: integration.id }, orderBy: { lastMessageAt: 'desc' } });
  if (!conversation) return { skipped: 'read_no_conversation' };

  const target = event.read?.mid ? await prisma.message.findUnique({ where: { waMessageId: event.read.mid } }) : null;
  const until = target?.createdAt ?? new Date(Number(event.timestamp) || Date.now());
  const rank = rankOf('read');
  const toUpdate = await prisma.message.findMany({
    where: { conversationId: conversation.id, direction: 'outbound', statusRank: { lt: rank, gte: rankOf('sent') }, createdAt: { lte: until } },
    select: { id: true },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });
  if (!toUpdate.length) return { read: 0 };
  await prisma.message.updateMany({ where: { id: { in: toUpdate.map((m) => m.id) } }, data: { status: 'read', statusRank: rank } });
  for (const m of toUpdate.slice(0, 20)) {
    await publishEvent({ tenantId: integration.tenantId, conversationId: conversation.id, type: 'message:status', payload: { id: m.id, status: 'read' } });
  }
  return { read: toUpdate.length };
}

/** Reacción (❤️) a un mensaje: se guarda en el mensaje y aparece en la burbuja. */
async function handleReaction(integration, igsid, event, fromBusiness) {
  const r = event.reaction ?? {};
  const target = r.mid ? await prisma.message.findUnique({ where: { waMessageId: r.mid } }) : null;
  if (!target || target.tenantId !== integration.tenantId) return { skipped: 'reaction_target_not_found' };
  const content = { ...(target.content ?? {}) };
  const key = fromBusiness ? 'businessReaction' : 'customerReaction';
  if (r.action === 'unreact') delete content[key];
  else content[key] = r.emoji ?? '❤️';
  const updated = await prisma.message.update({ where: { id: target.id }, data: { content } });
  await publishEvent({ tenantId: integration.tenantId, conversationId: target.conversationId, type: 'message:status', payload: { id: target.id, content: updated.content } });
  return { reaction: r.action ?? 'react' };
}

async function handleEdit(integration, edit) {
  const target = edit?.mid ? await prisma.message.findUnique({ where: { waMessageId: edit.mid } }) : null;
  if (!target || target.tenantId !== integration.tenantId) return { skipped: 'edit_target_not_found' };
  const content = { ...(target.content ?? {}), edited: true, text: { body: edit.text } };
  const updated = await prisma.message.update({ where: { id: target.id }, data: { text: edit.text ?? target.text, content } });
  await publishEvent({ tenantId: integration.tenantId, conversationId: target.conversationId, type: 'message:status', payload: { id: target.id, text: updated.text, content: updated.content } });
  return { edited: target.id };
}

async function handleDeleted(integration, mid) {
  const target = mid ? await prisma.message.findUnique({ where: { waMessageId: mid } }) : null;
  if (!target || target.tenantId !== integration.tenantId) return { skipped: 'deleted_target_not_found' };
  const content = { ...(target.content ?? {}), deleted: true };
  const updated = await prisma.message.update({ where: { id: target.id }, data: { content } });
  await publishEvent({ tenantId: integration.tenantId, conversationId: target.conversationId, type: 'message:status', payload: { id: target.id, content: updated.content } });
  return { deleted: target.id };
}

// ---------------------------------------------------------------------------
// Comentarios
// ---------------------------------------------------------------------------

/**
 * Comentario en una publicación o reel: entra al chat de esa persona como un
 * mensaje "comentario" con botones para responder en público o por privado.
 * No abre la ventana de 24 h (no es un mensaje directo).
 */
async function handleComment(integration, value, options = {}) {
  const from = value?.from ?? {};
  if (!value?.id || !from.id) return { skipped: 'comment_without_author' };
  // Las respuestas de la propia cuenta también llegan como comentarios.
  if (String(from.id) === integration.phoneNumberId || (integration.username && from.username === integration.username)) return { skipped: 'own_comment' };

  const { tenantId } = integration;
  const contact = await prisma.contact.upsert({
    where: { tenantId_channel_waId: { tenantId, channel: 'instagram', waId: String(from.id) } },
    update: from.username ? { username: from.username } : {},
    create: { tenantId, channel: 'instagram', waId: String(from.id), username: from.username ?? null },
  });
  const conversation = await findOrCreateConversation({ tenantId, contactId: contact.id, channel: 'instagram', integrationId: integration.id });

  const content = {
    type: 'comment',
    comment: {
      id: value.id,
      text: value.text ?? '',
      parentId: value.parent_id ?? null,
      mediaId: value.media?.id ?? null,
      mediaType: value.media?.media_product_type ?? null,
      live: Boolean(options.live),
      from: { id: String(from.id), username: from.username ?? null },
    },
    from: String(from.id),
    text: { body: value.text ?? '' },
  };

  let message;
  try {
    message = await prisma.message.create({
      data: {
        tenantId,
        conversationId: conversation.id,
        contactId: contact.id,
        channel: 'instagram',
        direction: 'inbound',
        source: 'cloud_api',
        type: 'comment',
        text: value.text ?? null,
        content,
        waMessageId: `igc_${value.id}`,
        status: 'received',
        statusRank: rankOf('received'),
      },
    });
  } catch (err) {
    if (err.code === 'P2002') return { duplicated: true };
    throw err;
  }

  const updated = await touchConversation({ conversationId: conversation.id, direction: 'inbound', preview: `💬 Comentó: ${value.text ?? ''}`, opensWindow: false });
  await publishEvent({ tenantId, conversationId: conversation.id, type: 'message:created', payload: serializeMessage(message) });

  if (!options.skipBots && (await shouldBotRespond(updated))) {
    const payload = buildBotEvent({ event: 'comment.received', tenant: integration.tenant, conversation: updated, contact, message, integration });
    await dispatchToBots({ tenantId, channel: 'instagram', payload, integrationId: integration.id });
  }
  return { comment: message.id };
}

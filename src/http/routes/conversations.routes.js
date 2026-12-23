import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import prisma from '../../lib/prisma.js';
import logger from '../../lib/logger.js';
import { asyncHandler } from '../../lib/http.js';
import { notFound, badRequest, forbidden } from '../../lib/errors.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { sendOutbound, serializeMessage, isWithinHumanAgentWindow } from '../../services/messaging.js';
import env from '../../config/env.js';
import { instagramMarkSeen, publicMediaUrl } from '../../instagram/send.js';
import crypto from 'node:crypto';
import {
  pauseBot,
  resumeBot,
  isWithinServiceWindow,
  windowExpiresAt,
  resolveIntegration,
} from '../../services/conversations.js';
import { publishEvent } from '../../realtime/events.js';
import { recordAudit } from '../../services/audit.js';
import { uploadMedia } from '../../whatsapp/media.js';
import { markAsRead } from '../../whatsapp/messages.js';
import { putObject, deleteObject } from '../../storage/index.js';
import { metaCredentials } from '../../whatsapp/credentials.js';
import { integrationWhere, contactWhere, metaIntegrationWhere, botWhere, canSeeIntegration } from '../../services/access.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 16 * 1024 * 1024 } });

/** Tipo de mensaje de WhatsApp según el MIME del archivo subido. */
function mediaTypeFor(mimeType = '') {
  if (mimeType.startsWith('image/')) return mimeType === 'image/webp' ? 'sticker' : 'image';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType.startsWith('audio/')) return 'audio';
  return 'document';
}

const router = Router();
router.use(requireAuth);

/** Lo que la bandeja necesita de la cuenta/número del chat (v3.5: canal, @usuario y foto de Instagram). */
const INTEGRATION_SELECT = { id: true, channel: true, displayPhoneNumber: true, verifiedName: true, active: true, username: true, avatarUrl: true };

/** ¿El último mensaje es del cliente y nadie le ha respondido? (para "Esperando respuesta"). */
const awaitingReply = (c) => Boolean(c.lastInboundAt && c.lastMessageAt && new Date(c.lastInboundAt).getTime() >= new Date(c.lastMessageAt).getTime() - 1000);

/**
 * Toda consulta parte del tenant del token y del alcance del usuario (sus
 * números asignados). Nunca se acepta un tenant del cliente.
 */
async function loadConversation(req) {
  const conversation = await prisma.conversation.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId, ...integrationWhere(req.auth.scope) },
    include: { contact: true, assignedUser: { select: { id: true, name: true } }, integration: { select: INTEGRATION_SELECT } },
  });
  if (!conversation) throw notFound('Conversación no encontrada');
  return conversation;
}

/**
 * Chatbots activos del cliente, para saber cuál atiende cada conversación.
 * Un bot atiende un número concreto (metaIntegrationId) o todos (null).
 */
async function loadBots(tenantId, scope = { all: true }) {
  return prisma.botIntegration.findMany({
    where: { tenantId, active: true, ...botWhere(scope) },
    select: { id: true, name: true, metaIntegrationId: true, channel: true },
    orderBy: { createdAt: 'asc' },
  });
}

function botFor(conversation, bots = []) {
  // Un bot de WhatsApp "para todos los números" no atiende Instagram (y al revés).
  bots = bots.filter((b) => !b.channel || b.channel === (conversation.channel ?? 'whatsapp'));
  if (!bots.length) return null;
  const byNumber = conversation.integrationId ? bots.find((b) => b.metaIntegrationId === conversation.integrationId) : null;
  const forAll = bots.find((b) => !b.metaIntegrationId);
  const bot = byNumber ?? forAll ?? null;
  return bot ? { id: bot.id, name: bot.name } : null;
}

function serializeConversation(conversation, bots = []) {
  return {
    id: conversation.id,
    channel: conversation.channel,
    status: conversation.status,
    pipelineStage: conversation.pipelineStage,
    botActive: conversation.botActive,
    botPausedUntil: conversation.botPausedUntil,
    unreadCount: conversation.unreadCount,
    lastMessageAt: conversation.lastMessageAt,
    lastMessagePreview: conversation.lastMessagePreview,
    lastInboundAt: conversation.lastInboundAt,
    withinServiceWindow: isWithinServiceWindow(conversation),
    windowExpiresAt: windowExpiresAt(conversation),
    // v3.5 · etiquetas de atención (IA / transferido / persona), prioridad y "esperando respuesta".
    attention: conversation.attention ?? null,
    attentionAt: conversation.attentionAt ?? null,
    priority: Boolean(conversation.priority),
    awaitingReply: awaitingReply(conversation),
    humanAgentWindow: conversation.channel === 'instagram' && env.IG_HUMAN_AGENT ? isWithinHumanAgentWindow(conversation) : false,
    contact: conversation.contact
      ? {
          id: conversation.contact.id,
          waId: conversation.contact.waId,
          username: conversation.contact.username ?? null,
          // false: el cliente escribe con @usuario y no muestra su número (wa_id = BSUID).
          hasPhone: /^\d{6,15}$/.test(conversation.contact.waId ?? ''),
          name: conversation.contact.name,
          tags: conversation.contact.tags,
          avatarUrl: conversation.contact.avatarUrl ?? null,
          profile: conversation.contact.profile ?? null,
        }
      : null,
    assignedUser: conversation.assignedUser ?? null,
    // Número del cliente por el que va este chat (null si el número fue eliminado).
    integration: conversation.integration
      ? {
          id: conversation.integration.id,
          channel: conversation.integration.channel ?? 'whatsapp',
          displayPhoneNumber: conversation.integration.displayPhoneNumber,
          verifiedName: conversation.integration.verifiedName,
          active: conversation.integration.active,
          username: conversation.integration.username ?? null,
          avatarUrl: conversation.integration.avatarUrl ?? null,
        }
      : null,
    // Chatbot que atiende este chat (por el número), para mostrarlo en la bandeja.
    bot: botFor(conversation, bots),
  };
}

/** Serializa con el chatbot resuelto (una consulta de bots por llamada). */
async function serializeFull(tenantId, conversation, scope) {
  return serializeConversation(conversation, await loadBots(tenantId, scope));
}

// ---------------------------------------------------------------------------
// Bandeja
// ---------------------------------------------------------------------------
const listQuery = z.object({
  status: z.enum(['open', 'pending', 'closed']).optional(),
  assignedUserId: z.string().uuid().optional(),
  unassigned: z.coerce.boolean().optional(),
  botActive: z.coerce.boolean().optional(),
  unread: z.coerce.boolean().optional(),
  stage: z.string().optional(),
  // id de un número de WhatsApp, o "none" para los chats sin número asignado.
  integrationId: z.string().optional(),
  // v3.5: pestañas por canal y filtros tipo Business Suite.
  channel: z.enum(['whatsapp', 'instagram']).optional(),
  attention: z.enum(['ai', 'handoff', 'human']).optional(),
  priority: z.coerce.boolean().optional(),
  awaiting: z.coerce.boolean().optional(),
  q: z.string().trim().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  offset: z.coerce.number().int().min(0).default(0),
});

router.get(
  '/conversations',
  asyncHandler(async (req, res) => {
    const { status, assignedUserId, unassigned, botActive, unread, stage, integrationId, channel, attention, priority, awaiting, q, limit, offset } = listQuery.parse(req.query);

    if (integrationId && !canSeeIntegration(req.auth.scope, integrationId === 'none' ? null : integrationId)) {
      throw forbidden('Ese número no está entre los que administras');
    }
    const where = {
      tenantId: req.auth.tenantId,
      ...integrationWhere(req.auth.scope),
      ...(integrationId ? { integrationId: integrationId === 'none' ? null : integrationId } : {}),
      ...(status ? { status } : {}),
      ...(assignedUserId ? { assignedUserId } : {}),
      ...(unassigned ? { assignedUserId: null } : {}),
      ...(botActive !== undefined ? { botActive } : {}),
      ...(unread ? { unreadCount: { gt: 0 } } : {}),
      ...(stage ? { pipelineStage: stage } : {}),
      ...(channel ? { channel } : {}),
      ...(attention ? { attention } : {}),
      ...(priority ? { priority: true } : {}),
      // Esperando respuesta: el cliente escribió de último y el chat sigue abierto.
      ...(awaiting ? { lastInboundAt: { not: null }, status: { not: 'closed' } } : {}),
      ...(q
        ? {
            contact: {
              OR: [
                { name: { contains: q, mode: 'insensitive' } },
                { waId: { contains: q } },
                { username: { contains: q.replace(/^@/, ''), mode: 'insensitive' } },
              ],
            },
          }
        : {}),
    };

    const [items, total, bots] = await Promise.all([
      prisma.conversation.findMany({
        where,
        include: { contact: true, assignedUser: { select: { id: true, name: true } }, integration: { select: INTEGRATION_SELECT } },
        orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
        take: awaiting ? 300 : limit,
        skip: awaiting ? 0 : offset,
      }),
      prisma.conversation.count({ where }),
      loadBots(req.auth.tenantId, req.auth.scope),
    ]);

    const rows = awaiting ? items.filter(awaitingReply) : items;
    res.json({ items: rows.map((c) => serializeConversation(c, bots)), total: awaiting ? rows.length : total, limit, offset });
  })
);

/**
 * Números de WhatsApp del cliente con el chatbot que los atiende. Es lo que la
 * bandeja usa para el filtro "por número / chatbot" y para las etiquetas de
 * color. Solo datos visibles (nunca tokens), por eso lo puede leer un agente.
 */
router.get(
  '/inbox/channels',
  asyncHandler(async (req, res) => {
    const [integrations, bots, orphans] = await Promise.all([
      prisma.metaIntegration.findMany({
        where: { tenantId: req.auth.tenantId, ...metaIntegrationWhere(req.auth.scope) },
        select: { id: true, displayPhoneNumber: true, verifiedName: true, active: true, channel: true, wabaId: true, username: true, avatarUrl: true },
        orderBy: { connectedAt: 'asc' },
      }),
      loadBots(req.auth.tenantId, req.auth.scope),
      // Los chats sin número solo los ve el superadmin (no se sabe de quién son).
      req.auth.scope.all ? prisma.conversation.count({ where: { tenantId: req.auth.tenantId, integrationId: null } }) : Promise.resolve(0),
    ]);
    const forAll = bots.filter((b) => !b.metaIntegrationId);
    res.json({
      items: integrations.map((i) => ({
        ...i,
        bots: [...bots.filter((b) => b.metaIntegrationId === i.id), ...forAll.filter((b) => (b.channel ?? 'whatsapp') === (i.channel ?? 'whatsapp'))].map((b) => ({ id: b.id, name: b.name })),
      })),
      botsForAll: forAll.map((b) => ({ id: b.id, name: b.name, channel: b.channel })),
      withoutNumber: orphans,
    });
  })
);

/**
 * v3.5 · Contadores de las pestañas de la bandeja (Todos · WhatsApp · Instagram)
 * y de los filtros rápidos: chats no leídos, transferidos por la IA y prioritarios.
 */
router.get(
  '/inbox/counts',
  asyncHandler(async (req, res) => {
    const base = { tenantId: req.auth.tenantId, ...integrationWhere(req.auth.scope), status: { not: 'closed' } };
    const [unreadByChannel, handoff, priority, ai] = await Promise.all([
      prisma.conversation.groupBy({ by: ['channel'], where: { ...base, unreadCount: { gt: 0 } }, _count: { _all: true } }),
      prisma.conversation.count({ where: { ...base, attention: 'handoff' } }),
      prisma.conversation.count({ where: { ...base, priority: true } }),
      prisma.conversation.count({ where: { ...base, attention: 'ai' } }),
    ]);
    const unread = Object.fromEntries(unreadByChannel.map((r) => [r.channel, r._count._all]));
    res.json({
      unread: { all: Object.values(unread).reduce((a, b) => a + b, 0), whatsapp: unread.whatsapp ?? 0, instagram: unread.instagram ?? 0 },
      handoff,
      priority,
      ai,
    });
  })
);

/**
 * Usuarios a los que se puede asignar un chat: los que ven alguno de los
 * números del que pregunta (o todos, si es superadmin). Sin correos ni roles
 * sensibles: solo lo que necesita el selector "Asignar a".
 */
router.get(
  '/agents',
  asyncHandler(async (req, res) => {
    const where = { tenantId: req.auth.tenantId, active: true };
    if (!req.auth.scope.all) {
      where.OR = [{ role: 'superadmin' }, { integrations: { some: { integrationId: { in: req.auth.scope.integrationIds } } } }];
    }
    const items = await prisma.user.findMany({
      where,
      select: { id: true, name: true, role: true, integrations: { select: { integrationId: true } } },
      orderBy: { name: 'asc' },
    });
    res.json({ items: items.map((u) => ({ id: u.id, name: u.name, role: u.role, integrationIds: u.role === 'superadmin' ? null : u.integrations.map((r) => r.integrationId) })) });
  })
);

router.get(
  '/conversations/:id',
  asyncHandler(async (req, res) => {
    res.json(await serializeFull(req.auth.tenantId, await loadConversation(req), req.auth.scope));
  })
);

// ---------------------------------------------------------------------------
// Hilo de mensajes
// ---------------------------------------------------------------------------
// Vaciar y eliminar (como en WhatsApp)
// ---------------------------------------------------------------------------

/** Borra los archivos multimedia de una lista de mensajes (mejor esfuerzo). */
async function deleteMediaFiles(messages) {
  const keys = messages.map((m) => m.mediaStorageKey).filter(Boolean);
  await Promise.all(keys.map((key) => deleteObject(key)));
  return keys.length;
}

/**
 * Vaciar chat: borra todos los mensajes pero conserva la conversación, el
 * contacto, las etiquetas, las notas y la asignación. Igual que "Vaciar chat"
 * en WhatsApp. La ventana de 24 h se mantiene (depende del último entrante).
 */
router.post(
  '/conversations/:id/clear',
  requireRole('agent'),
  asyncHandler(async (req, res) => {
    const conversation = await loadConversation(req);
    const messages = await prisma.message.findMany({
      where: { conversationId: conversation.id, tenantId: req.auth.tenantId },
      select: { id: true, mediaStorageKey: true },
    });
    const files = await deleteMediaFiles(messages);
    const deleted = await prisma.message.deleteMany({ where: { conversationId: conversation.id, tenantId: req.auth.tenantId } });

    const updated = await prisma.conversation.update({
      where: { id: conversation.id },
      data: { lastMessagePreview: null, unreadCount: 0 },
      include: { contact: true, assignedUser: { select: { id: true, name: true } }, integration: { select: INTEGRATION_SELECT } },
    });

    await recordAudit({
      tenantId: req.auth.tenantId,
      actorUserId: req.auth.userId,
      action: 'conversation.clear',
      entity: 'conversation',
      entityId: conversation.id,
      metadata: { messages: deleted.count, files },
    });
    await publishEvent({ tenantId: req.auth.tenantId, conversationId: conversation.id, type: 'conversation:cleared', payload: { id: conversation.id } });

    res.json({ ...(await serializeFull(req.auth.tenantId, updated, req.auth.scope)), deletedMessages: deleted.count });
  })
);

async function deleteConversations(req, ids) {
  const conversations = await prisma.conversation.findMany({
    where: { id: { in: ids }, tenantId: req.auth.tenantId, ...integrationWhere(req.auth.scope) },
    select: { id: true },
  });
  const found = conversations.map((c) => c.id);
  if (found.length === 0) return { deleted: 0, files: 0 };

  const messages = await prisma.message.findMany({
    where: { conversationId: { in: found }, tenantId: req.auth.tenantId, mediaStorageKey: { not: null } },
    select: { id: true, mediaStorageKey: true },
  });
  const files = await deleteMediaFiles(messages);
  // Mensajes y notas se borran en cascada (FK ON DELETE CASCADE).
  const result = await prisma.conversation.deleteMany({ where: { id: { in: found }, tenantId: req.auth.tenantId } });

  await recordAudit({
    tenantId: req.auth.tenantId,
    actorUserId: req.auth.userId,
    action: 'conversation.delete',
    entity: 'conversation',
    entityId: found.length === 1 ? found[0] : null,
    metadata: { ids: found, files },
  });
  for (const id of found) {
    await publishEvent({ tenantId: req.auth.tenantId, conversationId: id, type: 'conversation:deleted', payload: { id } });
  }
  return { deleted: result.count, files };
}

/**
 * Eliminar chat: borra la conversación con sus mensajes y notas. El contacto
 * se conserva (como en WhatsApp: borrar un chat no borra el contacto). Si el
 * cliente vuelve a escribir, se abre una conversación nueva.
 */
router.delete(
  '/conversations/:id',
  requireRole('agent'),
  asyncHandler(async (req, res) => {
    await loadConversation(req);
    const result = await deleteConversations(req, [req.params.id]);
    res.json({ ok: true, ...result });
  })
);

/** Eliminar varias a la vez (selección múltiple en la bandeja). */
router.post(
  '/conversations/bulk-delete',
  requireRole('agent'),
  asyncHandler(async (req, res) => {
    const { ids } = z.object({ ids: z.array(z.string().uuid()).min(1).max(200) }).parse(req.body);
    const result = await deleteConversations(req, ids);
    res.json({ ok: true, ...result });
  })
);

// ---------------------------------------------------------------------------
router.get(
  '/conversations/:id/messages',
  asyncHandler(async (req, res) => {
    await loadConversation(req);

    const limit = Math.min(Number(req.query.limit ?? 50), 200);
    const before = req.query.before ? new Date(String(req.query.before)) : undefined;

    const messages = await prisma.message.findMany({
      where: {
        conversationId: req.params.id,
        tenantId: req.auth.tenantId,
        ...(before && !Number.isNaN(before.getTime()) ? { createdAt: { lt: before } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
      include: { sentByUser: { select: { name: true } } },
    });

    // Se devuelven en orden cronológico, que es como los pinta la bandeja.
    res.json({ items: messages.reverse().map(serializeMessage) });
  })
);

const sendSchema = z.object({
  type: z.enum(['text', 'template', 'interactive', 'image', 'document', 'audio', 'video', 'location']).default('text'),
  text: z.string().max(4096).optional(),
  template: z
    .object({
      name: z.string(),
      language: z.string().default('es'),
      components: z.array(z.any()).default([]),
    })
    .optional(),
  interactive: z.any().optional(),
  media: z.any().optional(),
  location: z.any().optional(),
  keepBotActive: z.boolean().default(false),
});

router.post(
  '/conversations/:id/messages',
  requireRole('agent'),
  asyncHandler(async (req, res) => {
    const conversation = await loadConversation(req);
    const { keepBotActive, ...message } = sendSchema.parse(req.body);

    const created = await sendOutbound({
      tenantId: req.auth.tenantId,
      conversationId: conversation.id,
      message,
      source: 'agent',
      userId: req.auth.userId,
    });

    // Si respondió un humano, el bot se calla en ese hilo (con caducidad).
    if (!keepBotActive && conversation.botActive) {
      await pauseBot({ tenantId: req.auth.tenantId, conversationId: conversation.id });
    }

    res.status(201).json(serializeMessage(created));
  })
);

/**
 * v3.5 · Responder un comentario de Instagram desde la bandeja:
 *   private=false → respuesta pública debajo del comentario.
 *   private=true  → respuesta privada por DM (Meta permite una por comentario, hasta 7 días).
 */
router.post(
  '/conversations/:id/messages/:messageId/comment-reply',
  requireRole('agent'),
  asyncHandler(async (req, res) => {
    const conversation = await loadConversation(req);
    const { text, private: isPrivate = false } = z.object({ text: z.string().trim().min(1).max(1000), private: z.boolean().optional() }).parse(req.body);
    const comment = await prisma.message.findFirst({ where: { id: req.params.messageId, conversationId: conversation.id, type: 'comment' } });
    if (!comment) throw notFound('Comentario no encontrado');
    const commentId = comment.content?.comment?.id;
    if (!commentId) throw badRequest('El comentario no tiene id de Instagram');
    if (isPrivate) {
      if (Date.now() - new Date(comment.createdAt).getTime() > 7 * 24 * 60 * 60 * 1000) throw badRequest('Instagram solo permite responder por privado hasta 7 días después del comentario.');
      if (comment.content?.privateReplyAt) throw badRequest('Ya respondiste este comentario por privado: Instagram permite una sola respuesta privada por comentario.');
    }

    const created = await sendOutbound({
      tenantId: req.auth.tenantId,
      conversationId: conversation.id,
      message: { type: 'comment_reply', commentId, text, private: isPrivate, replyTo: comment.id },
      source: 'agent',
      userId: req.auth.userId,
    });
    await prisma.message.update({
      where: { id: comment.id },
      data: { content: { ...comment.content, [isPrivate ? 'privateReplyAt' : 'publicReplyAt']: new Date().toISOString() } },
    });
    if (conversation.botActive) await pauseBot({ tenantId: req.auth.tenantId, conversationId: conversation.id });
    res.status(201).json(serializeMessage(created));
  })
);

/**
 * Enviar un archivo: se sube a Meta (que devuelve un media id) y luego se
 * envía como mensaje de imagen/video/audio/documento con ese id.
 */
router.post(
  '/conversations/:id/media',
  requireRole('agent'),
  upload.single('file'),
  asyncHandler(async (req, res) => {
    const conversation = await loadConversation(req);
    if (!req.file) throw badRequest('Adjunta un archivo en el campo "file"');

    const integration = await resolveIntegration(conversation);
    if (!integration) throw badRequest(conversation.channel === 'instagram' ? 'Este chat no tiene una cuenta de Instagram activa' : 'Este cliente no tiene un número de WhatsApp activo');

    // v3.5 · Instagram no recibe archivos subidos: se guarda en el CRM y Meta lo
    // descarga desde un enlace firmado. El mensaje nace con el archivo ya guardado.
    if (integration.channel === 'instagram') {
      const igType = mediaTypeFor(req.file.mimetype);
      if (igType === 'document' && req.file.mimetype !== 'application/pdf') throw badRequest('Instagram solo acepta fotos, videos, audios y PDF.');
      const id = crypto.randomUUID();
      const ext = req.file.originalname.includes('.') ? '.' + req.file.originalname.split('.').pop() : '';
      const key = `${req.auth.tenantId}/${id}${ext}`;
      await putObject(key, req.file.buffer, req.file.mimetype);
      const media = { link: publicMediaUrl(id), ...(req.body?.caption ? { caption: String(req.body.caption) } : {}) };
      const created = await sendOutbound({
        tenantId: req.auth.tenantId,
        conversationId: conversation.id,
        message: { type: igType, media },
        source: 'agent',
        userId: req.auth.userId,
        messageId: id,
        extra: { mediaStorageKey: key, mediaMimeType: req.file.mimetype, mediaFilename: req.file.originalname, mediaSizeBytes: req.file.size },
      });
      if (conversation.botActive) await pauseBot({ tenantId: req.auth.tenantId, conversationId: conversation.id });
      return res.status(201).json(serializeMessage(created));
    }

    const type = mediaTypeFor(req.file.mimetype);
    const { mediaId } = await uploadMedia({
      phoneNumberId: integration.phoneNumberId,
      accessToken: metaCredentials(integration),
      buffer: req.file.buffer,
      mimeType: req.file.mimetype,
      filename: req.file.originalname,
    });
    if (!mediaId) throw badRequest('Meta no devolvió un id para el archivo');

    const media = { id: mediaId };
    if (req.body?.caption && type !== 'audio' && type !== 'sticker') media.caption = String(req.body.caption);
    if (type === 'document') media.filename = req.file.originalname;

    const created = await sendOutbound({
      tenantId: req.auth.tenantId,
      conversationId: conversation.id,
      message: { type, media },
      source: 'agent',
      userId: req.auth.userId,
    });

    // Guardamos también una copia local para que la bandeja pueda mostrar
    // lo que el agente envió sin volver a pedirlo a Meta.
    let withMedia = created;
    try {
      const ext = req.file.originalname.includes('.') ? '.' + req.file.originalname.split('.').pop() : '';
      const key = `${req.auth.tenantId}/${created.id}${ext}`;
      await putObject(key, req.file.buffer, req.file.mimetype);
      withMedia = await prisma.message.update({
        where: { id: created.id },
        data: { mediaId, mediaStorageKey: key, mediaMimeType: req.file.mimetype, mediaFilename: req.file.originalname, mediaSizeBytes: req.file.size },
      });
    } catch (err) {
      logger.warn({ err: err.message }, 'No se pudo guardar la copia local del archivo enviado');
    }

    if (conversation.botActive) {
      await pauseBot({ tenantId: req.auth.tenantId, conversationId: conversation.id });
    }

    res.status(201).json(serializeMessage(withMedia));
  })
);

// ---------------------------------------------------------------------------
// Estado de la conversación
// ---------------------------------------------------------------------------
const patchSchema = z.object({
  status: z.enum(['open', 'pending', 'closed']).optional(),
  priority: z.boolean().optional(),
  pipelineStage: z.string().min(1).max(60).optional(),
  assignedUserId: z.string().uuid().nullable().optional(),
});

router.patch(
  '/conversations/:id',
  requireRole('agent'),
  asyncHandler(async (req, res) => {
    const conversation = await loadConversation(req);
    const data = patchSchema.parse(req.body);
    if (Object.keys(data).length === 0) throw badRequest('No hay nada que actualizar');

    if (data.assignedUserId) {
      const agent = await prisma.user.findFirst({
        where: { id: data.assignedUserId, tenantId: req.auth.tenantId, active: true },
        select: { id: true, role: true, integrations: { select: { integrationId: true } } },
      });
      if (!agent) throw badRequest('El agente indicado no existe en este cliente');
      // Solo se asigna a quien puede ver este chat (por su número).
      const sees = agent.role === 'superadmin' || (conversation.integrationId && agent.integrations.some((r) => r.integrationId === conversation.integrationId));
      if (!sees) throw badRequest('Ese usuario no administra el número de este chat; asígnale el número en Usuarios primero');
    }

    const updated = await prisma.conversation.update({
      where: { id: req.params.id },
      data,
      include: { contact: true, assignedUser: { select: { id: true, name: true } }, integration: { select: INTEGRATION_SELECT } },
    });

    await recordAudit({
      tenantId: req.auth.tenantId,
      actorUserId: req.auth.userId,
      action: 'conversation.update',
      entity: 'conversation',
      entityId: updated.id,
      metadata: data,
    });

    const serialized = await serializeFull(req.auth.tenantId, updated, req.auth.scope);
    await publishEvent({
      tenantId: req.auth.tenantId,
      conversationId: updated.id,
      type: 'conversation:updated',
      payload: serialized,
    });

    res.json(serialized);
  })
);

router.post(
  '/conversations/:id/read',
  asyncHandler(async (req, res) => {
    const conversation = await loadConversation(req);
    const updated = await prisma.conversation.update({
      where: { id: req.params.id },
      data: { unreadCount: 0 },
      include: { contact: true, assignedUser: { select: { id: true, name: true } }, integration: { select: INTEGRATION_SELECT } },
    });
    res.json(await serializeFull(req.auth.tenantId, updated, req.auth.scope));

    // Los dos checks azules para el cliente. Mejor esfuerzo: no bloquea la respuesta.
    try {
      const lastInbound = await prisma.message.findFirst({
        where: { conversationId: conversation.id, direction: 'inbound', waMessageId: { not: null } },
        orderBy: { createdAt: 'desc' },
      });
      const integration = lastInbound ? await resolveIntegration(conversation) : null;
      if (lastInbound && integration?.channel === 'instagram') {
        await instagramMarkSeen({ integration, contact: conversation.contact });
      } else if (lastInbound && integration) {
        await markAsRead({
          phoneNumberId: integration.phoneNumberId,
          accessToken: metaCredentials(integration),
          waMessageId: lastInbound.waMessageId,
        });
      }
    } catch (err) {
      logger.debug({ err: err.message }, 'No se pudo marcar como leído en Meta');
    }
  })
);

/** v3.5 · "Marcar como no leído" (como en Business Suite): vuelve a resaltar el chat en la bandeja. */
router.post(
  '/conversations/:id/unread',
  asyncHandler(async (req, res) => {
    await loadConversation(req);
    const updated = await prisma.conversation.update({
      where: { id: req.params.id },
      data: { unreadCount: 1 },
      include: { contact: true, assignedUser: { select: { id: true, name: true } }, integration: { select: INTEGRATION_SELECT } },
    });
    const serialized = await serializeFull(req.auth.tenantId, updated, req.auth.scope);
    await publishEvent({ tenantId: req.auth.tenantId, conversationId: updated.id, type: 'conversation:updated', payload: serialized });
    res.json(serialized);
  })
);

router.post(
  '/conversations/:id/bot/pause',
  requireRole('agent'),
  asyncHandler(async (req, res) => {
    await loadConversation(req);
    const minutes = Number(req.body?.minutes) || undefined;
    const updated = await pauseBot({
      tenantId: req.auth.tenantId,
      conversationId: req.params.id,
      minutes,
      reason: 'manual',
    });
    res.json({ botActive: updated.botActive, botPausedUntil: updated.botPausedUntil });
  })
);

router.post(
  '/conversations/:id/bot/resume',
  requireRole('agent'),
  asyncHandler(async (req, res) => {
    await loadConversation(req);
    const updated = await resumeBot({ tenantId: req.auth.tenantId, conversationId: req.params.id });
    res.json({ botActive: updated.botActive, botPausedUntil: updated.botPausedUntil });
  })
);

// ---------------------------------------------------------------------------
// Notas internas (nunca salen a WhatsApp)
// ---------------------------------------------------------------------------
router.get(
  '/conversations/:id/notes',
  asyncHandler(async (req, res) => {
    await loadConversation(req);
    const notes = await prisma.conversationNote.findMany({
      where: { conversationId: req.params.id, tenantId: req.auth.tenantId },
      include: { user: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ items: notes });
  })
);

router.post(
  '/conversations/:id/notes',
  requireRole('agent'),
  asyncHandler(async (req, res) => {
    await loadConversation(req);
    const body = z.object({ body: z.string().trim().min(1).max(4000) }).parse(req.body);

    const note = await prisma.conversationNote.create({
      data: {
        tenantId: req.auth.tenantId,
        conversationId: req.params.id,
        userId: req.auth.userId,
        body: body.body,
      },
      include: { user: { select: { id: true, name: true } } },
    });

    res.status(201).json(note);
  })
);

// ---------------------------------------------------------------------------
// Contactos
// ---------------------------------------------------------------------------
router.get(
  '/contacts',
  asyncHandler(async (req, res) => {
    const q = req.query.q ? String(req.query.q) : undefined;
    const tag = req.query.tag ? String(req.query.tag) : undefined;
    const limit = Math.min(Number(req.query.limit ?? 50), 200);
    const offset = Number(req.query.offset ?? 0);
    const integrationId = req.query.integrationId ? String(req.query.integrationId) : undefined;
    if (integrationId && !canSeeIntegration(req.auth.scope, integrationId)) throw forbidden('Ese número no está entre los que administras');
    const where = {
      tenantId: req.auth.tenantId,
      ...contactWhere(req.auth.scope),
      ...(integrationId ? { conversations: { some: { integrationId } } } : {}),
      ...(q ? { OR: [{ name: { contains: q, mode: 'insensitive' } }, { waId: { contains: q } }, { username: { contains: q.replace(/^@/, ''), mode: 'insensitive' } }] } : {}),
      ...(tag ? { tags: { has: tag } } : {}),
    };
    const [items, total, bots] = await Promise.all([
      prisma.contact.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        take: limit,
        skip: offset,
        include: {
          // Último chat del contacto (dentro de los números visibles): dice por qué número (y chatbot) llegó.
          conversations: {
            where: integrationWhere(req.auth.scope),
            orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
            take: 1,
            select: { id: true, integrationId: true, integration: { select: INTEGRATION_SELECT } },
          },
        },
      }),
      prisma.contact.count({ where }),
      loadBots(req.auth.tenantId, req.auth.scope),
    ]);
    res.json({
      items: items.map(({ conversations, ...contact }) => {
        const last = conversations[0] ?? null;
        return {
          ...contact,
          conversationId: last?.id ?? null,
          integration: last?.integration ?? null,
          bot: last ? botFor(last, bots) : null,
        };
      }),
      total,
      limit,
      offset,
    });
  })
);

router.get(
  '/contacts/:id',
  asyncHandler(async (req, res) => {
    const contact = await prisma.contact.findFirst({
      where: { id: req.params.id, tenantId: req.auth.tenantId, ...contactWhere(req.auth.scope) },
      include: {
        conversations: {
          where: integrationWhere(req.auth.scope),
          orderBy: { createdAt: 'desc' },
          take: 20,
          select: { id: true, status: true, pipelineStage: true, lastMessageAt: true, lastMessagePreview: true, createdAt: true, integrationId: true, integration: { select: INTEGRATION_SELECT } },
        },
      },
    });
    if (!contact) throw notFound('Contacto no encontrado');
    const [messages, bots] = await Promise.all([
      prisma.message.count({ where: { contactId: contact.id, conversation: integrationWhere(req.auth.scope) } }),
      loadBots(req.auth.tenantId, req.auth.scope),
    ]);
    res.json({
      ...contact,
      conversations: contact.conversations.map((c) => ({ ...c, bot: botFor(c, bots) })),
      messageCount: messages,
    });
  })
);

router.patch(
  '/contacts/:id',
  requireRole('agent'),
  asyncHandler(async (req, res) => {
    const data = z
      .object({
        name: z.string().max(160).optional(),
        email: z.string().email().nullable().optional(),
        tags: z.array(z.string().max(40)).max(30).optional(),
        customFields: z.record(z.any()).optional(),
        blocked: z.boolean().optional(),
      })
      .parse(req.body);

    const existing = await prisma.contact.findFirst({
      where: { id: req.params.id, tenantId: req.auth.tenantId, ...contactWhere(req.auth.scope) },
    });
    if (!existing) throw notFound('Contacto no encontrado');

    const updated = await prisma.contact.update({ where: { id: req.params.id }, data });

    // La bandeja muestra el nombre en la lista: se avisa a los que la tienen abierta.
    if (data.name !== undefined || data.tags !== undefined) {
      const conversations = await prisma.conversation.findMany({
        where: { contactId: updated.id, tenantId: req.auth.tenantId },
        select: { id: true },
      });
      for (const c of conversations) {
        await publishEvent({
          tenantId: req.auth.tenantId,
          conversationId: c.id,
          type: 'conversation:updated',
          payload: { id: c.id, contact: { id: updated.id, waId: updated.waId, username: updated.username ?? null, name: updated.name, tags: updated.tags } },
        });
      }
    }

    res.json(updated);
  })
);

/**
 * Eliminar contactos: se borran el contacto, todos sus chats (mensajes,
 * archivos, notas) y su rastro en campañas. No toca el WhatsApp del cliente
 * ni Meta. Si vuelve a escribir, se crea de nuevo como contacto sin nombre.
 */
async function deleteContacts(req, ids) {
  const contacts = await prisma.contact.findMany({
    where: { id: { in: ids }, tenantId: req.auth.tenantId, ...contactWhere(req.auth.scope) },
    select: { id: true, waId: true, name: true, conversations: { select: { id: true, integrationId: true } } },
  });
  if (contacts.length === 0) return { deleted: 0, conversations: 0, files: 0 };

  // Un dueño solo borra los chats de SUS números. Si el contacto también
  // chatea con otro chatbot, ese chat (y el contacto) se conservan.
  const visible = (c) => canSeeIntegration(req.auth.scope, c.integrationId);
  const conversationIds = contacts.flatMap((c) => c.conversations.filter(visible).map((x) => x.id));
  const contactIds = contacts.filter((c) => c.conversations.every(visible)).map((c) => c.id);
  const messages = conversationIds.length
    ? await prisma.message.findMany({
        where: { conversationId: { in: conversationIds }, tenantId: req.auth.tenantId, mediaStorageKey: { not: null } },
        select: { id: true, mediaStorageKey: true },
      })
    : [];
  const files = await deleteMediaFiles(messages);

  // Conversaciones → mensajes y notas en cascada; destinatarios de campaña en cascada.
  if (conversationIds.length) {
    await prisma.conversation.deleteMany({ where: { id: { in: conversationIds }, tenantId: req.auth.tenantId } });
  }
  const result = contactIds.length
    ? await prisma.contact.deleteMany({ where: { id: { in: contactIds }, tenantId: req.auth.tenantId } })
    : { count: 0 };

  await recordAudit({
    tenantId: req.auth.tenantId,
    actorUserId: req.auth.userId,
    action: 'contact.delete',
    entity: 'contact',
    entityId: contacts.length === 1 ? contacts[0].id : null,
    metadata: { contacts: contacts.map((c) => ({ id: c.id, waId: c.waId, name: c.name })), conversations: conversationIds.length, files, kept: contacts.length - contactIds.length },
  });
  for (const id of conversationIds) {
    await publishEvent({ tenantId: req.auth.tenantId, conversationId: id, type: 'conversation:deleted', payload: { id } });
  }
  return { deleted: result.count, conversations: conversationIds.length, files };
}

router.delete(
  '/contacts/:id',
  requireRole('agent'),
  asyncHandler(async (req, res) => {
    const existing = await prisma.contact.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId, ...contactWhere(req.auth.scope) }, select: { id: true } });
    if (!existing) throw notFound('Contacto no encontrado');
    res.json({ ok: true, ...(await deleteContacts(req, [existing.id])) });
  })
);

router.post(
  '/contacts/bulk-delete',
  requireRole('agent'),
  asyncHandler(async (req, res) => {
    const { ids } = z.object({ ids: z.array(z.string().uuid()).min(1).max(200) }).parse(req.body);
    res.json({ ok: true, ...(await deleteContacts(req, ids)) });
  })
);

export default router;

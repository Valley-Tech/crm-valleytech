import { Router } from 'express';
import { z } from 'zod';
import prisma from '../../lib/prisma.js';
import { asyncHandler } from '../../lib/http.js';
import { notFound, conflict, badRequest } from '../../lib/errors.js';
import { requireBot } from '../middleware/auth.js';
import { sendOutbound, serializeMessage, previewOf, rankOf } from '../../services/messaging.js';
import { touchConversation } from '../../services/conversations.js';
import { recordUsage } from '../../services/usage.js';
import { publishEvent } from '../../realtime/events.js';
import { inboundQueue } from '../../queues/index.js';
import logger from '../../lib/logger.js';
import { answer, conversationHistory, historyFromMessages, aiReadiness, READINESS_MESSAGES, loadProducts } from '../../ai/knowledge.js';
import { searchProducts, productsText } from '../../ai/products.js';
import env from '../../config/env.js';
import { contactForId, findContactForId, rememberConversationBsuid, isBsuid } from '../../whatsapp/identity.js';
import { recordFailure } from '../../services/failures.js';
import { instagramJobs } from '../../webhooks/instagram.routes.js';
import { instagramTyping, instagramMarkSeen } from '../../instagram/send.js';
import { graphRequest } from '../../whatsapp/graph.js';
import { metaCredentials } from '../../whatsapp/credentials.js';
import { ZodError } from 'zod';
import {
  findOrCreateConversation,
  findOpenConversation,
  pauseBot,
  shouldBotRespond,
  isWithinServiceWindow,
  windowExpiresAt,
  resolveIntegration,
} from '../../services/conversations.js';

/**
 * API para los chatbots externos (ValleyTechBot, Samuelito, BlackStation).
 *
 * El bot ya no habla con Meta ni conoce el token del cliente: manda aquí lo que
 * quiere responder y el CRM decide si sale. Si un agente tomó la conversación,
 * el envío se rechaza con 409 en vez de pisar al humano.
 */

const router = Router();
router.use(requireBot);

const messageSchema = z.object({
  conversationId: z.string().uuid().optional(),
  to: z.string().min(6).optional(),
  // comment_reply e instagram (v3.5): responder un comentario y mandar un mensaje en formato nativo de Instagram.
  type: z.enum(['text', 'template', 'interactive', 'image', 'document', 'audio', 'video', 'sticker', 'location', 'contacts', 'reaction', 'comment_reply', 'instagram']).default('text'),
  commentId: z.string().min(3).optional(),
  private: z.boolean().optional(),
  instagram: z.any().optional(),
  text: z.string().max(4096).optional(),
  template: z
    .object({ name: z.string(), language: z.string().default('es'), components: z.array(z.any()).default([]) })
    .optional(),
  interactive: z.any().optional(),
  media: z.any().optional(),
  location: z.any().optional(),
  contacts: z.array(z.any()).optional(),
  reaction: z.any().optional(),
  previewUrl: z.boolean().optional(),
  botState: z.record(z.any()).optional(),
  // Número del negocio por el que sale el mensaje (phone_number_id de Meta).
  // Opcional: si no viene, se usa el número que atiende el bot.
  phoneNumberId: z.string().min(3).optional(),
});

/**
 * Número de WhatsApp al que pertenece lo que manda este bot.
 *
 * Antes las conversaciones creadas por un bot (con `to`) quedaban sin número:
 * la bandeja no sabía de qué chatbot eran y no se podía responder desde el
 * CRM ("Esta conversación no tiene un número de WhatsApp asignado").
 */
async function integrationForBot(bot, phoneNumberId) {
  if (phoneNumberId) {
    const byPhone = await prisma.metaIntegration.findFirst({ where: { phoneNumberId, tenantId: bot.tenantId } });
    if (byPhone) return byPhone.id;
  }
  if (bot.metaIntegrationId) return bot.metaIntegrationId;
  const candidates = await prisma.metaIntegration.findMany({
    where: { tenantId: bot.tenantId, channel: bot.channel, active: true },
    select: { id: true },
    take: 2,
  });
  return candidates.length === 1 ? candidates[0].id : null;
}

/** Conversación indicada por id o por número destino; la deja con su número asignado. */
async function conversationForBot(bot, { conversationId, to, phoneNumberId }) {
  const { tenantId, channel } = bot;
  const integrationId = await integrationForBot(bot, phoneNumberId);

  if (conversationId) {
    const conversation = await prisma.conversation.findFirst({ where: { id: conversationId, tenantId } });
    if (!conversation) throw notFound('Conversación no encontrada');
    if (!conversation.integrationId && integrationId) {
      return prisma.conversation.update({ where: { id: conversation.id }, data: { integrationId } });
    }
    return conversation;
  }

  // Envío proactivo: si el contacto no existe todavía, se crea. `to` puede ser un
  // teléfono o el BSUID de un cliente con @usuario (el que el CRM le entregó al bot).
  const contact = await contactForId({ tenantId, channel, id: to });
  const conversation = await findOrCreateConversation({ tenantId, contactId: contact.id, channel, integrationId });
  return isBsuid(to) ? rememberConversationBsuid(conversation, to) : conversation;
}

/** Valida el cuerpo y ubica la conversación de un envío del bot. */
async function resolveSendTarget(req) {
  const { conversationId, to, phoneNumberId } = messageSchema.parse(req.body);
  if (!conversationId && !to) throw badRequest('Indica conversationId o to');
  return conversationForBot(req.bot, { conversationId, to, phoneNumberId });
}

/**
 * Si el CRM rechaza un mensaje del bot (datos inválidos, conversación inexistente,
 * ventana de 24 h cerrada…), queda registrado como falla con el mensaje que el bot
 * quería enviar. "bot_paused" no es una falla: es el traspaso a humano funcionando.
 */
async function recordRejectedSend(req, err, conversationId) {
  const status = err instanceof ZodError ? 400 : err.status ?? 500;
  const code = err instanceof ZodError ? 'validation_error' : err.code ?? 'internal_error';
  if (code === 'bot_paused') return;
  if (!conversationId && typeof req.body?.to === 'string') {
    try {
      const contact = await findContactForId({ tenantId: req.bot.tenantId, channel: req.bot.channel, id: req.body.to });
      const integrationId = await integrationForBot(req.bot, req.body.phoneNumberId);
      const conv = contact ? await findOpenConversation({ tenantId: req.bot.tenantId, contactId: contact.id, channel: req.bot.channel, integrationId }) : null;
      conversationId = conv?.id ?? null;
    } catch { /* sin conversación: la falla queda igual en Analítica → Fallas */ }
  }
  const { botState, ...pending } = req.body ?? {};
  const detail = err instanceof ZodError
    ? err.issues.map((i) => `${i.path.join('.') || '(cuerpo)'}: ${i.message}`).join('\n')
    : `${status} ${code}: ${err.message}${err.details ? `\n${JSON.stringify(err.details)}` : ''}`;
  await recordFailure({
    tenantId: req.bot.tenantId,
    botId: req.bot.id,
    conversationId: conversationId ?? null,
    source: 'send_rejected',
    severity: status === 422 ? 'warning' : 'error',
    code,
    title: err instanceof ZodError ? `El CRM rechazó el mensaje del chatbot: datos inválidos (${err.issues[0]?.path.join('.') || 'cuerpo'})` : `El CRM rechazó el mensaje del chatbot: ${err.message}`,
    detail,
    context: { endpoint: 'POST /api/v1/bot/messages', status, to: req.body?.to ?? null },
    pendingMessage: pending,
  });
}

router.post(
  '/messages',
  asyncHandler(async (req, res) => {
    let conversation;
    try {
      conversation = await resolveSendTarget(req);
    } catch (err) {
      const maybeId = typeof req.body?.conversationId === 'string' && /^[0-9a-f-]{36}$/i.test(req.body.conversationId) ? req.body.conversationId : null;
      await recordRejectedSend(req, err, maybeId);
      throw err;
    }
    const { botState, phoneNumberId, conversationId: _c, to: _t, ...message } = messageSchema.parse(req.body);
    const { tenantId } = req.bot;

    // La regla que hace que el traspaso a humano funcione de verdad
    // (si la pausa ya caducó por inactividad, se levanta aquí mismo).
    if (!conversation.botActive && !(await shouldBotRespond(conversation))) {
      throw conflict(
        'bot_paused',
        'Un agente tomó esta conversación: el bot no puede responder ahora.',
        { botPausedUntil: conversation.botPausedUntil }
      );
    }

    let created;
    try {
      created = await sendOutbound({
        tenantId,
        conversationId: conversation.id,
        message,
        source: 'bot',
      });
    } catch (err) {
      await recordRejectedSend(req, err, conversation.id);
      throw err;
    }

    // El bot puede guardar su propio estado en el CRM en la misma llamada:
    // así deja de depender de variables en memoria que mueren en cada deploy.
    if (botState) {
      await prisma.conversation.update({
        where: { id: conversation.id },
        data: { botState },
      });
    }

    res.status(201).json({ ...serializeMessage(created), conversationId: conversation.id });
  })
);

/**
 * MODO ESPEJO — para bots que todavía envían por su cuenta a la Cloud API.
 *
 * El bot ya mandó el mensaje a Meta con su propio token y aquí solo lo
 * registra para que aparezca en la bandeja (con el wamid, así los estados
 * "entregado/leído" que lleguen por webhook se enganchan a este mensaje).
 * No se envía nada. Es la transición hasta migrar al envío por el CRM.
 */
router.post(
  '/messages/record',
  asyncHandler(async (req, res) => {
    const { conversationId, to, botState, waMessageId, sentAt, phoneNumberId, ...message } = messageSchema
      .extend({
        waMessageId: z.string().min(5).optional(),
        sentAt: z.string().datetime().optional(),
      })
      .parse(req.body);
    const { tenantId } = req.bot;
    if (!conversationId && !to) throw badRequest('Indica conversationId o to');

    const conversation = await conversationForBot(req.bot, { conversationId, to, phoneNumberId });

    if (waMessageId) {
      const existing = await prisma.message.findUnique({ where: { waMessageId } });
      // Instagram: el eco del webhook puede llegar antes que este registro y quedar como "desde la app".
      if (existing?.source === 'smb_echo' && existing.conversationId === conversation.id) {
        const fixed = await prisma.message.update({ where: { id: existing.id }, data: { source: 'bot' } });
        await prisma.conversation.update({ where: { id: conversation.id }, data: { attention: 'ai', attentionAt: new Date() } });
        await publishEvent({ tenantId, conversationId: conversation.id, type: 'message:status', payload: { id: fixed.id, source: 'bot' } });
        return res.json({ ...serializeMessage(fixed), conversationId: conversation.id, duplicate: true });
      }
      if (existing) return res.json({ ...serializeMessage(existing), conversationId: conversation.id, duplicate: true });
    }

    const occurredAt = sentAt ? new Date(sentAt) : new Date();
    const created = await prisma.message.create({
      data: {
        tenantId,
        conversationId: conversation.id,
        contactId: conversation.contactId,
        channel: conversation.channel,
        direction: 'outbound',
        source: 'bot',
        type: message.type,
        text: message.type === 'text' ? message.text : null,
        content: message,
        status: 'sent',
        statusRank: rankOf('sent'),
        waMessageId: waMessageId ?? null,
        createdAt: occurredAt,
      },
    });

    await touchConversation({ conversationId: conversation.id, direction: 'outbound', preview: previewOf(message), occurredAt, attention: 'ai' });
    await recordUsage({ tenantId, conversationId: conversation.id, messageId: created.id, kind: 'outbound_message' });
    if (botState) await prisma.conversation.update({ where: { id: conversation.id }, data: { botState } });
    await publishEvent({ tenantId, conversationId: conversation.id, type: 'message:created', payload: serializeMessage(created) });

    res.status(201).json({ ...serializeMessage(created), conversationId: conversation.id });
  })
);

/**
 * MODO ESPEJO — reenvío del webhook de Meta.
 *
 * Si la app de Meta del cliente sigue apuntando su webhook al bot (y no al
 * CRM), el bot reenvía aquí el cuerpo tal cual lo recibió. El CRM lo procesa
 * igual que si viniera de Meta (contactos, conversaciones, estados, medios)
 * pero NO se lo vuelve a entregar al bot por el Bot Gateway.
 */
router.post(
  '/webhook',
  asyncHandler(async (req, res) => {
    const body = req.body;
    // v3.5: bots de Instagram en modo espejo reenvían su webhook (object: instagram).
    if (body?.object === 'instagram' && Array.isArray(body.entry)) {
      const igJobs = instagramJobs(body, { skipBots: true, forwardedByBot: req.bot.id });
      if (igJobs.length) await inboundQueue.addBulk(igJobs);
      return res.status(202).json({ queued: igJobs.length });
    }
    if (body?.object !== 'whatsapp_business_account' || !Array.isArray(body.entry)) {
      throw badRequest('El cuerpo debe ser el webhook de Meta tal cual (object: whatsapp_business_account o instagram)');
    }
    const jobs = [];
    for (const entry of body.entry) {
      for (const change of entry.changes ?? []) {
        jobs.push({
          name: change.field ?? 'unknown',
          data: {
            entryId: entry.id,
            field: change.field,
            value: change.value,
            receivedAt: new Date().toISOString(),
            options: { skipBots: true, forwardedByBot: req.bot.id },
          },
        });
      }
    }
    if (jobs.length > 0) await inboundQueue.addBulk(jobs);
    logger.debug({ bot: req.bot.name, count: jobs.length }, 'Webhook reenviado por un bot');
    res.status(202).json({ queued: jobs.length });
  })
);

/** ¿Puede el bot responder a este número? (para bots que reciben el webhook directo). */
router.get(
  '/conversations/lookup',
  asyncHandler(async (req, res) => {
    const { tenantId, channel } = req.bot;
    const waId = String(req.query.to ?? '').trim();
    if (!waId) throw badRequest('Indica ?to=<número en formato internacional sin +, o el BSUID del cliente>');

    // Solo el chat de ESTE número: el mismo cliente puede tener otro chat con otro chatbot.
    const integrationId = await integrationForBot(req.bot, req.query.phoneNumberId ? String(req.query.phoneNumberId) : undefined);
    const contact = await findContactForId({ tenantId, channel, id: waId });
    const conversation = contact ? await findOpenConversation({ tenantId, contactId: contact.id, channel, integrationId }) : null;

    // Si la pausa caducó por inactividad, aquí se levanta (el bot en modo espejo consulta esto antes de responder).
    const botActive = conversation ? await shouldBotRespond(conversation) : true;
    res.json({
      found: Boolean(conversation),
      conversationId: conversation?.id ?? null,
      botActive,
      botPausedUntil: botActive ? null : conversation?.botPausedUntil ?? null,
      botState: conversation?.botState ?? null,
      contact: contact ? { id: contact.id, waId: contact.waId, name: contact.name, username: contact.username ?? null } : null,
    });
  })
);

/**
 * v3.5 · "Escribiendo…" desde el CRM (modo gateway): el bot no tiene el token,
 * así que le pide al CRM que muestre los tres puntos al cliente.
 * WhatsApp: marca leído el último mensaje y muestra el indicador (dura 25 s o hasta la respuesta).
 * Instagram: visto + typing_on (dura 20 s o hasta la respuesta).
 */
router.post(
  '/conversations/:id/typing',
  asyncHandler(async (req, res) => {
    const { tenantId } = req.bot;
    const conversation = await prisma.conversation.findFirst({ where: { id: req.params.id, tenantId }, include: { contact: true } });
    if (!conversation) throw notFound('Conversación no encontrada');
    const integration = await resolveIntegration(conversation);
    if (!integration) return res.json({ ok: false, reason: 'no_integration' });
    try {
      if (integration.channel === 'instagram') {
        await instagramMarkSeen({ integration, contact: conversation.contact }).catch(() => {});
        await instagramTyping({ integration, contact: conversation.contact, on: true });
      } else {
        const last = await prisma.message.findFirst({ where: { conversationId: conversation.id, direction: 'inbound', waMessageId: { startsWith: 'wamid.' } }, orderBy: { createdAt: 'desc' } });
        if (!last) return res.json({ ok: false, reason: 'no_inbound' });
        await graphRequest({ method: 'POST', path: `${integration.phoneNumberId}/messages`, accessToken: metaCredentials(integration), data: { messaging_product: 'whatsapp', status: 'read', message_id: last.waMessageId, typing_indicator: { type: 'text' } } });
      }
      res.json({ ok: true });
    } catch (err) {
      logger.debug({ err: err.message }, 'No se pudo mostrar "escribiendo…"');
      res.json({ ok: false, reason: err.message });
    }
  })
);

/** El bot decide escalar a un humano. */
router.post(
  '/conversations/:id/handoff',
  asyncHandler(async (req, res) => {
    const { tenantId } = req.bot;
    const input = z
      .object({ reason: z.string().max(200).optional(), minutes: z.number().int().positive().optional() })
      .parse(req.body ?? {});

    const conversation = await prisma.conversation.findFirst({
      where: { id: req.params.id, tenantId },
    });
    if (!conversation) throw notFound('Conversación no encontrada');

    const updated = await pauseBot({
      tenantId,
      conversationId: conversation.id,
      minutes: input.minutes,
      reason: input.reason ?? 'bot_handoff',
      handoff: true, // v3.5: la bandeja lo muestra como "Transferido por la IA"
    });

    res.json({ botActive: updated.botActive, botPausedUntil: updated.botPausedUntil, status: updated.status });
  })
);

/** Estado conversacional del bot, persistido en Postgres en vez de en memoria. */
router.patch(
  '/conversations/:id/state',
  asyncHandler(async (req, res) => {
    const { tenantId } = req.bot;
    const botState = z.record(z.any()).parse(req.body ?? {});

    const conversation = await prisma.conversation.findFirst({
      where: { id: req.params.id, tenantId },
    });
    if (!conversation) throw notFound('Conversación no encontrada');

    const updated = await prisma.conversation.update({
      where: { id: conversation.id },
      data: { botState },
    });

    res.json({ botState: updated.botState });
  })
);

router.get(
  '/conversations/:id',
  asyncHandler(async (req, res) => {
    const { tenantId } = req.bot;
    const conversation = await prisma.conversation.findFirst({
      where: { id: req.params.id, tenantId },
      include: { contact: true },
    });
    if (!conversation) throw notFound('Conversación no encontrada');

    res.json({
      id: conversation.id,
      channel: conversation.channel,
      status: conversation.status,
      botActive: conversation.botActive,
      botPausedUntil: conversation.botPausedUntil,
      botState: conversation.botState,
      withinServiceWindow: isWithinServiceWindow(conversation),
      windowExpiresAt: windowExpiresAt(conversation),
      contact: { id: conversation.contact.id, waId: conversation.contact.waId, name: conversation.contact.name },
    });
  })
);

// ---------------------------------------------------------------------------
//  IA del bot (Gemini + base de conocimiento administrada desde el CRM)
// ---------------------------------------------------------------------------

/** Qué tiene configurado la IA de este bot (para que el bot decida si la usa). */
router.get(
  '/ai/config',
  asyncHandler(async (req, res) => {
    const bot = await prisma.botIntegration.findUnique({ where: { id: req.bot.id } });
    const [sources, readiness] = await Promise.all([
      prisma.knowledgeSource.groupBy({ by: ['kind', 'status'], where: { botId: bot.id }, _count: { _all: true } }),
      aiReadiness(bot),
    ]);
    res.json({
      // true solo si la IA está activa, tiene conocimiento indexado y el proveedor tiene clave.
      aiEnabled: readiness.ready,
      reason: readiness.reason,
      provider: readiness.provider,
      model: bot.aiModel || (readiness.provider === 'claude' ? env.CLAUDE_MODEL : env.GEMINI_MODEL),
      maxChars: bot.aiMaxChars,
      hasKnowledge: readiness.readySources > 0,
      sources: sources.map((s) => ({ kind: s.kind, status: s.status, count: s._count._all })),
    });
  })
);

/**
 * Respuesta de la IA para un mensaje. El bot manda el texto del cliente y el
 * CRM responde con el texto ya listo para WhatsApp, usando las instrucciones,
 * las preguntas frecuentes y los documentos del bot, y el historial reciente
 * de la conversación guardado en el CRM. El bot decide cómo enviarlo.
 */
router.post(
  '/ai/reply',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        conversationId: z.string().uuid().optional(),
        to: z.string().min(6).optional(),
        phoneNumberId: z.string().optional(),
        text: z.string().trim().min(1).max(4000),
        history: z.array(z.object({ role: z.enum(['user', 'model']), text: z.string().max(4000) })).max(40).optional(),
        historyLimit: z.number().int().min(0).max(40).default(20),
        // v3.5.1: "plain" = sin asteriscos ni Markdown (Instagram). Por defecto, según el canal del bot.
        format: z.enum(['whatsapp', 'plain']).optional(),
      })
      .parse(req.body);

    const bot = await prisma.botIntegration.findUnique({ where: { id: req.bot.id } });
    // La IA solo responde si está activa, tiene conocimiento indexado y hay clave del proveedor.
    const readiness = await aiReadiness(bot);
    if (!readiness.ready) throw conflict(readiness.reason, READINESS_MESSAGES[readiness.reason]);

    let history = [];
    if (input.history) {
      history = historyFromMessages(input.history.map((h) => ({ direction: h.role === 'user' ? 'inbound' : 'outbound', text: h.text })), input.historyLimit);
    } else {
      let conversationId = input.conversationId ?? null;
      if (conversationId) {
        const own = await prisma.conversation.findFirst({ where: { id: conversationId, tenantId: req.bot.tenantId }, select: { id: true } });
        if (!own) throw notFound('Conversación no encontrada');
      } else if (input.to) {
        // Historial SOLO del chat de este número: lo que el cliente habló con otro chatbot
        // (otro número) no debe influir en la respuesta ni filtrarse entre negocios.
        const { tenantId, channel } = req.bot;
        const integrationId = await integrationForBot(req.bot, input.phoneNumberId);
        const contact = await findContactForId({ tenantId, channel, id: input.to });
        const conversation = contact ? await findOpenConversation({ tenantId, contactId: contact.id, channel, integrationId }) : null;
        conversationId = conversation?.id ?? null;
      }
      if (conversationId && input.historyLimit > 0) history = await conversationHistory(conversationId, input.historyLimit);
      // El mensaje actual normalmente ya está en el historial (llegó por webhook): no duplicarlo.
      const last = history[history.length - 1];
      if (last?.role === 'user' && last.parts[0].text.trim() === input.text.trim()) history.pop();
    }

    const result = await answer({ bot, text: input.text, history, format: input.format ?? null });
    res.json(result);
  })
);

/**
 * Búsqueda de productos por IA (MerkCentro24 y similares). El bot manda lo que
 * escribió el cliente y recibe los productos de la lista cargada en el CRM con
 * sus IDs reales (product_retailer_id), listos para enviar el producto del
 * catálogo o armar el pedido. 409 si la IA está apagada o no hay lista.
 */
router.post(
  '/ai/products/search',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        text: z.string().trim().min(1).max(500),
        to: z.string().min(6).optional(),
        phoneNumberId: z.string().optional(),
        limit: z.number().int().min(1).max(30).default(10),
      })
      .parse(req.body);

    const bot = await prisma.botIntegration.findUnique({ where: { id: req.bot.id } });
    const provider = bot.aiProvider === 'claude' ? 'claude' : 'gemini';
    const configured = provider === 'claude' ? Boolean(env.ANTHROPIC_API_KEY) : Boolean(env.GEMINI_API_KEY);
    if (!configured) throw conflict('ai_not_configured', READINESS_MESSAGES.ai_not_configured);
    if (!bot.aiEnabled) throw conflict('ai_disabled', READINESS_MESSAGES.ai_disabled);
    const products = await loadProducts(bot.id);
    if (!products.length) throw conflict('ai_no_products', 'Este chatbot no tiene una lista de productos lista en el CRM (Chatbots → IA y conocimiento → Catálogo de productos).');

    const result = await searchProducts({ bot, products, text: input.text, limit: input.limit });
    res.json({
      items: result.items,
      none: result.none,
      text: productsText(result.items, { none: result.none }),
      provider: result.provider,
      model: result.model,
      candidates: result.candidates,
      total: products.length,
      fallback: Boolean(result.fallback),
      ms: result.ms,
    });
  })
);

/**
 * El chatbot reporta una falla de su propio código (excepción, error de Meta en
 * modo espejo, Flow que no se pudo descifrar…). Lo que antes solo quedaba en el
 * log de Railway aparece en la bandeja (en la conversación del cliente) y en
 * Analítica → Fallas, con análisis de IA.
 *
 *   POST /api/v1/bot/errors
 *   { message, name?, stack?, level?: 'error'|'warning', code?, to?, conversationId?, phoneNumberId?,
 *     waMessageId?, event?, step?, context?, pendingMessage?, codeFrame? }
 */
const errorSchema = z.object({
  message: z.string().trim().min(1).max(2000),
  name: z.string().max(120).optional(),
  stack: z.string().max(12000).optional(),
  level: z.enum(['error', 'warning']).default('error'),
  code: z.union([z.string().max(80), z.number()]).optional(),
  to: z.string().max(140).optional(),
  conversationId: z.string().uuid().optional(),
  phoneNumberId: z.string().max(40).optional(),
  waMessageId: z.string().max(200).optional(),
  event: z.string().max(120).optional(),
  step: z.string().max(200).optional(),
  context: z.record(z.any()).optional(),
  pendingMessage: z.any().optional(),
  codeFrame: z.string().max(4000).optional(),
});

// Freno por bot: un bucle de errores no puede llenar la base de datos.
const errorBudget = new Map();
function withinBudget(botId) {
  const now = Date.now();
  const b = errorBudget.get(botId) ?? { start: now, n: 0 };
  if (now - b.start > 60_000) { b.start = now; b.n = 0; }
  b.n += 1;
  errorBudget.set(botId, b);
  return b.n <= 60;
}

router.post(
  '/errors',
  asyncHandler(async (req, res) => {
    const input = errorSchema.parse(req.body);
    if (!withinBudget(req.bot.id)) return res.status(429).json({ error: { code: 'too_many_errors', message: 'Demasiadas fallas reportadas en un minuto; se ignoran hasta el próximo minuto.' } });
    const { tenantId, channel } = req.bot;

    // Conversación del cliente (sin crear nada): por id, por wamid del mensaje o por su número/BSUID.
    let conversationId = null;
    if (input.conversationId) {
      const c = await prisma.conversation.findFirst({ where: { id: input.conversationId, tenantId }, select: { id: true } });
      conversationId = c?.id ?? null;
    }
    if (!conversationId && input.waMessageId) {
      const m = await prisma.message.findFirst({ where: { waMessageId: input.waMessageId, tenantId }, select: { conversationId: true } });
      conversationId = m?.conversationId ?? null;
    }
    if (!conversationId && input.to) {
      const integrationId = await integrationForBot(req.bot, input.phoneNumberId);
      const contact = await findContactForId({ tenantId, channel, id: input.to });
      const conv = contact ? await findOpenConversation({ tenantId, contactId: contact.id, channel, integrationId }) : null;
      conversationId = conv?.id ?? null;
    }

    const detail = [input.stack || `${input.name ?? 'Error'}: ${input.message}`, input.codeFrame ? `\n--- Código alrededor del error ---\n${input.codeFrame}` : ''].join('');
    const result = await recordFailure({
      tenantId,
      botId: req.bot.id,
      conversationId,
      source: 'bot',
      severity: input.level,
      code: input.code ?? input.name ?? null,
      title: input.name && !input.message.startsWith(input.name) ? `${input.name}: ${input.message}` : input.message,
      detail,
      context: { ...(input.context ?? {}), ...(input.event ? { event: input.event } : {}), ...(input.step ? { step: input.step } : {}), ...(input.to ? { to: input.to } : {}) },
      pendingMessage: input.pendingMessage ?? null,
    });
    res.status(202).json({ ok: Boolean(result), groupId: result?.group.id ?? null, eventId: result?.event.id ?? null, conversationId });
  })
);

export default router;

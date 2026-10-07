import { Router } from 'express';
import { z } from 'zod';
import prisma from '../../lib/prisma.js';
import env from '../../config/env.js';
import { asyncHandler } from '../../lib/http.js';
import { badRequest, notFound, forbidden } from '../../lib/errors.js';
import { encryptSecret } from '../../lib/crypto.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { canSeeIntegration } from '../../services/access.js';
import { recordAudit } from '../../services/audit.js';
import { aiReadiness, loadProducts } from '../../ai/knowledge.js';
import { wompiConfigured } from '../../billing/wompi.js';
import { sheetsConfigured, probe as probeSheet } from '../../integrations/googleSheets.js';
import { resolveConfig, applyPatch, capabilities, ENGINES } from '../../agent/config.js';
import { validatePrivateKey, normalizePem } from '../../agent/flowCrypto.js';
import { handleAgentInbound } from '../../agent/orchestrator.js';
import { describe } from '../../agent/messages.js';
import { resolveProvider } from '../../agent/llm.js';
import { syncMetaCatalog, hintFor, sourceUrlFor } from '../../agent/catalogSync.js';

/**
 * Motor nativo / Agente IA de cada chatbot (v3.2).
 *  GET    /api/bots/:id/agent              configuración, capacidades y estado
 *  PATCH  /api/bots/:id/agent              { engine?, config? }
 *  POST   /api/bots/:id/agent/flow-key     { privateKey, passphrase? }   · DELETE quita la clave
 *  POST   /api/bots/:id/agent/test         { text, reset? }  consola de prueba (no envía nada)
 *  POST   /api/bots/:id/agent/sheets/test  comprueba la hoja de Google
 *  GET    /api/bots/:id/agent/orders       últimos pedidos
 *  GET    /api/conversations/:id/agent/traces   "¿por qué respondió así?"
 */
const router = Router();
router.use('/bots', requireAuth, requireRole('owner'));

const ownBotWhere = (req) => (req.auth.scope.all ? {} : { metaIntegrationId: { in: req.auth.scope.integrationIds } });

async function loadBot(req) {
  const bot = await prisma.botIntegration.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId, ...ownBotWhere(req) },
    include: { metaIntegration: { select: { id: true, displayPhoneNumber: true, verifiedName: true, wabaId: true, active: true } } },
  });
  if (!bot) throw notFound('Chatbot no encontrado');
  return bot;
}

async function serialize(bot) {
  const cfg = resolveConfig(bot);
  const [readiness, products, templates, metaSource] = await Promise.all([
    aiReadiness(bot).catch(() => ({ ready: false, reason: 'ai_not_configured' })),
    loadProducts(bot.id).catch(() => []),
    bot.metaIntegration?.wabaId ? prisma.template.findMany({ where: { tenantId: bot.tenantId, wabaId: bot.metaIntegration.wabaId, status: 'approved' }, select: { name: true, language: true, category: true } }) : [],
    cfg.catalog.catalogId ? prisma.knowledgeSource.findFirst({ where: { botId: bot.id, kind: 'products', sourceUrl: sourceUrlFor(cfg.catalog.catalogId) }, select: { id: true, status: true, pages: true, documents: true, error: true } }) : null,
  ]);
  return {
    bot: { id: bot.id, name: bot.name, engine: bot.engine ?? 'external', active: bot.active, aiEnabled: bot.aiEnabled, integration: bot.metaIntegration },
    config: cfg,
    saved: bot.agentConfig ?? {},
    capabilities: capabilities(cfg, bot),
    flow: { endpointUrl: `${env.PUBLIC_URL}/webhooks/flows/${bot.id}`, hasKey: Boolean(bot.flowPrivateKeyEnc) },
    status: {
      geminiConfigured: Boolean(env.GEMINI_API_KEY),
      claudeConfigured: Boolean(env.ANTHROPIC_API_KEY),
      // Proveedor que usa el agente (el elegido en "IA y conocimiento"; si no tiene clave, el otro).
      ai: resolveProvider(bot, { modelOverride: cfg.ai.model }),
      knowledge: readiness,
      products: products.length,
      wompi: wompiConfigured(),
      sheets: sheetsConfigured(),
      templates,
      metaCatalog: metaSource ? { sourceId: metaSource.id, status: metaSource.status, products: metaSource.pages, syncedAt: metaSource.documents?.syncedAt ?? null, total: metaSource.documents?.total ?? null, error: metaSource.error } : null,
    },
  };
}

router.get(
  '/bots/:id/agent',
  asyncHandler(async (req, res) => {
    res.json(await serialize(await loadBot(req)));
  })
);

router.patch(
  '/bots/:id/agent',
  asyncHandler(async (req, res) => {
    const bot = await loadBot(req);
    const input = z.object({ engine: z.enum(ENGINES).optional(), config: z.record(z.any()).optional() }).parse(req.body ?? {});
    const data = {};
    if (input.engine && input.engine !== bot.engine) {
      if (req.auth.role !== 'superadmin') throw forbidden('Cambiar el motor del chatbot es del SuperAdmin');
      data.engine = input.engine;
    }
    if (input.config) data.agentConfig = applyPatch(bot.agentConfig, input.config);
    const updated = await prisma.botIntegration.update({ where: { id: bot.id }, data, include: { metaIntegration: { select: { id: true, displayPhoneNumber: true, verifiedName: true, wabaId: true, active: true } } } });
    await recordAudit({ tenantId: req.auth.tenantId, actorUserId: req.auth.userId, action: 'bot.agent.update', entity: 'bot_integration', entityId: bot.id, metadata: { engine: data.engine ?? null, keys: Object.keys(input.config ?? {}) } }).catch(() => {});
    res.json(await serialize(updated));
  })
);

router.post(
  '/bots/:id/agent/flow-key',
  asyncHandler(async (req, res) => {
    const bot = await loadBot(req);
    const input = z.object({ privateKey: z.string().min(100).max(20000), passphrase: z.string().max(200).optional() }).parse(req.body ?? {});
    const pem = normalizePem(input.privateKey);
    const check = validatePrivateKey(pem, input.passphrase || undefined);
    if (!check.ok) throw badRequest(`La clave privada no se pudo leer: ${check.error}. Debe ser PEM (BEGIN PRIVATE KEY / BEGIN RSA PRIVATE KEY); si está cifrada, indica la passphrase.`);
    await prisma.botIntegration.update({
      where: { id: bot.id },
      data: { flowPrivateKeyEnc: encryptSecret(pem), flowPassphraseEnc: input.passphrase ? encryptSecret(input.passphrase) : null },
    });
    res.json({ ok: true, publicKey: check.publicKey, endpointUrl: `${env.PUBLIC_URL}/webhooks/flows/${bot.id}` });
  })
);

router.delete(
  '/bots/:id/agent/flow-key',
  asyncHandler(async (req, res) => {
    const bot = await loadBot(req);
    await prisma.botIntegration.update({ where: { id: bot.id }, data: { flowPrivateKeyEnc: null, flowPassphraseEnc: null } });
    res.status(204).send();
  })
);

/** Consola de prueba: simula un mensaje del cliente sin enviar nada por WhatsApp. */
const testSessions = new Map(); // `${userId}:${botId}` → { state, history }

router.post(
  '/bots/:id/agent/test',
  asyncHandler(async (req, res) => {
    const bot = await loadBot(req);
    const input = z.object({ text: z.string().trim().min(1).max(2000).optional(), buttonId: z.string().max(200).optional(), reset: z.boolean().optional() }).parse(req.body ?? {});
    const key = `${req.auth.userId}:${bot.id}`;
    if (input.reset) testSessions.delete(key);
    if (!input.text && !input.buttonId) return res.json({ ok: true, reset: true });
    const session = testSessions.get(key) ?? { state: { step: 'idle' }, history: [] };

    const conversation = { id: `test-${bot.id}`, tenantId: bot.tenantId, integrationId: bot.metaIntegrationId, botState: { agent: session.state }, lastInboundAt: new Date(), botActive: true, status: 'open', contactId: null };
    const contact = { id: null, waId: '573000000000', name: req.auth.name ?? 'Cliente de prueba' };
    const incoming = input.buttonId
      ? { id: `test-${Date.now()}`, type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: input.buttonId, title: input.text ?? input.buttonId } } }
      : { id: `test-${Date.now()}`, type: 'text', text: { body: input.text } };
    const message = { id: null, type: incoming.type, text: input.text ?? input.buttonId };

    const r = await handleAgentInbound({ tenantId: bot.tenantId, integration: bot.metaIntegration ? { ...bot.metaIntegration, tenantId: bot.tenantId } : null, bot, conversation: { ...conversation, history: session.history }, contact, message, incoming, dryRun: true, history: session.history });
    // Historial de la sesión de prueba (solo texto) para que la IA tenga contexto.
    session.history.push({ role: 'user', parts: [{ text: message.text }] });
    const replyText = r.replies.map(describe).filter(Boolean).join('\n');
    if (replyText) session.history.push({ role: 'model', parts: [{ text: replyText.slice(0, 2000) }] });
    session.history = session.history.slice(-16);
    session.state = r.state ?? session.state;
    testSessions.set(key, session);

    res.json({ replies: r.replies.map((m) => ({ type: m.type, text: describe(m), raw: m })), trace: r.trace, state: session.state, handoff: r.handoff });
  })
);

/** Trae los productos del catálogo de Meta al "Catálogo de productos" del bot. */
router.post(
  '/bots/:id/agent/catalog/sync',
  asyncHandler(async (req, res) => {
    const bot = await loadBot(req);
    const cfg = resolveConfig(bot);
    const catalogId = String(req.body?.catalogId ?? cfg.catalog.catalogId ?? '').trim();
    if (!catalogId) throw badRequest('Indica el Catalog ID y guarda antes de sincronizar.');
    if (!bot.metaIntegrationId) throw badRequest('El chatbot necesita un número asignado: con su token se lee el catálogo.');
    const integration = await prisma.metaIntegration.findUnique({ where: { id: bot.metaIntegrationId } });
    if (!integration?.active) throw badRequest('El número del chatbot está inactivo.');
    try {
      const r = await syncMetaCatalog({ bot, integration, catalogId });
      res.json({ ok: true, ...r });
    } catch (err) {
      throw badRequest(`${err.message}${hintFor(err) ? ` — ${hintFor(err)}` : ''}`);
    }
  })
);

router.post(
  '/bots/:id/agent/sheets/test',
  asyncHandler(async (req, res) => {
    const bot = await loadBot(req);
    const cfg = resolveConfig(bot);
    if (!sheetsConfigured()) throw badRequest('Faltan GOOGLE_CLIENT_EMAIL y GOOGLE_PRIVATE_KEY (o GOOGLE_SERVICE_ACCOUNT_JSON) en el servidor.');
    if (!cfg.sheets.spreadsheetId) throw badRequest('Indica el ID de la hoja de cálculo.');
    res.json(await probeSheet(cfg.sheets.spreadsheetId));
  })
);

router.get(
  '/bots/:id/agent/orders',
  asyncHandler(async (req, res) => {
    const bot = await loadBot(req);
    const items = await prisma.agentOrder.findMany({ where: { botId: bot.id, status: { not: 'draft' } }, orderBy: { createdAt: 'desc' }, take: 50 });
    res.json({ items });
  })
);

router.get(
  '/conversations/:id/agent/traces',
  requireAuth,
  asyncHandler(async (req, res) => {
    const conv = await prisma.conversation.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId }, select: { id: true, integrationId: true } });
    if (!conv) throw notFound('Conversación no encontrada');
    if (!canSeeIntegration(req.auth.scope, conv.integrationId)) throw forbidden('Fuera de tu alcance');
    const items = await prisma.agentTrace.findMany({ where: { conversationId: conv.id }, orderBy: { createdAt: 'desc' }, take: 30 });
    res.json({ items });
  })
);

export default router;

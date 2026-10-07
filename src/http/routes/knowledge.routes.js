import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import prisma from '../../lib/prisma.js';
import env from '../../config/env.js';
import { asyncHandler } from '../../lib/http.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { recordAudit } from '../../services/audit.js';
import { putObject } from '../../storage/index.js';
import { knowledgeQueue } from '../../queues/index.js';
import { MAX_FILE_BYTES, removeSource, answer, historyFromMessages, aiReadiness, READINESS_MESSAGES, AI_PROVIDERS, CLAUDE_MODELS, parseStoredProducts, loadProducts } from '../../ai/knowledge.js';
import { parseProducts, searchProducts, productsText, MAX_PRODUCTS } from '../../ai/products.js';
import { NATIVE_MIME, IMAGE_MIME, MODEL_FALLBACKS, mimeFromName } from '../../ai/gemini.js';

/**
 * "IA y conocimiento" de cada chatbot: instrucciones, preguntas frecuentes,
 * archivos y sitios web que la IA usa para responder (como el Meta Business
 * Agent, pero con tu propia clave de Gemini y para cualquier bot).
 */

/**
 * Acceso: el SuperAdmin ve la IA de cualquier chatbot; un Dueño/Administrador
 * solo la de los chatbots que atienden sus números (nunca los que atienden
 * "todos los números", porque afectarían a otros clientes).
 */
const router = Router();
router.use('/bots', requireAuth, requireRole('owner'));

function ownBotWhere(req) {
  const scope = req.auth.scope;
  return scope.all ? {} : { metaIntegrationId: { in: scope.integrationIds } };
}

function serializeBotSummary(bot) {
  return {
    id: bot.id,
    name: bot.name,
    channel: bot.channel,
    active: bot.active,
    aiEnabled: bot.aiEnabled ?? false,
    aiProvider: bot.aiProvider ?? 'gemini',
    aiModel: bot.aiModel,
    lastDispatchAt: bot.lastDispatchAt,
    metaIntegrationId: bot.metaIntegrationId ?? null,
    integration: bot.metaIntegration
      ? { id: bot.metaIntegration.id, displayPhoneNumber: bot.metaIntegration.displayPhoneNumber, verifiedName: bot.metaIntegration.verifiedName, active: bot.metaIntegration.active }
      : null,
    knowledgeCount: bot._count?.knowledge ?? 0,
  };
}

/** Chatbots que el usuario puede ver (para la página Chatbots de un Dueño). Sin credenciales ni endpoint. */
router.get(
  '/bots/mine',
  asyncHandler(async (req, res) => {
    const items = await prisma.botIntegration.findMany({
      where: { tenantId: req.auth.tenantId, ...ownBotWhere(req) },
      include: { metaIntegration: { select: { id: true, displayPhoneNumber: true, verifiedName: true, active: true } }, _count: { select: { knowledge: true } } },
      orderBy: { createdAt: 'asc' },
    });
    res.json({ items: items.map(serializeBotSummary) });
  })
);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_BYTES, files: 10 } });

function serializeSource(s) {
  const list = Array.isArray(s.documents) ? s.documents : s.documents?.list ?? [];
  return {
    id: s.id,
    kind: s.kind,
    name: s.name,
    status: s.status,
    error: s.error,
    mimeType: s.mimeType,
    sizeBytes: s.sizeBytes,
    sourceUrl: s.sourceUrl,
    content: s.kind === 'faq' || s.kind === 'text' ? s.content : undefined,
    products: s.kind === 'products' ? parseStoredProducts(s).length : undefined,
    pages: s.pages,
    documents: list.length,
    catalog: Boolean(s.documents?.catalog),
    indexedAt: s.indexedAt,
    createdAt: s.createdAt,
  };
}

async function serializeAi(bot) {
  const readiness = await aiReadiness(bot);
  return {
    aiEnabled: bot.aiEnabled,
    aiProvider: readiness.provider,
    aiModel: bot.aiModel,
    aiInstructions: bot.aiInstructions ?? '',
    aiTemperature: bot.aiTemperature,
    aiMaxChars: bot.aiMaxChars,
    fileSearchStore: bot.fileSearchStore,
    geminiConfigured: Boolean(env.GEMINI_API_KEY),
    claudeConfigured: Boolean(env.ANTHROPIC_API_KEY),
    defaultModel: env.GEMINI_MODEL,
    defaultClaudeModel: env.CLAUDE_MODEL,
    models: [...new Set([env.GEMINI_MODEL, ...MODEL_FALLBACKS])],
    claudeModels: CLAUDE_MODELS,
    // Estado real: la IA responde solo si está activa, con conocimiento listo y clave del proveedor.
    readiness: { ...readiness, message: readiness.reason ? READINESS_MESSAGES[readiness.reason] : null },
  };
}

async function loadBot(req) {
  const bot = await prisma.botIntegration.findFirst({
    where: { id: req.params.id, tenantId: req.auth.tenantId, ...ownBotWhere(req) },
    include: { metaIntegration: { select: { id: true, displayPhoneNumber: true, verifiedName: true, active: true } } },
  });
  if (!bot) throw notFound('Chatbot no encontrado');
  return bot;
}

async function enqueue(sourceId) {
  await knowledgeQueue.add('index', { sourceId }, { jobId: `kb-${sourceId}-${Date.now()}` });
}

// ---------------------------------------------------------------------------
router.get(
  '/bots/:id/ai',
  asyncHandler(async (req, res) => {
    const bot = await loadBot(req);
    const sources = await prisma.knowledgeSource.findMany({ where: { botId: bot.id }, orderBy: { createdAt: 'desc' } });
    res.json({ ...(await serializeAi(bot)), bot: serializeBotSummary(bot), sources: sources.map(serializeSource) });
  })
);

router.patch(
  '/bots/:id/ai',
  asyncHandler(async (req, res) => {
    const bot = await loadBot(req);
    const data = z
      .object({
        aiEnabled: z.boolean().optional(),
        aiProvider: z.enum(['gemini', 'claude']).optional(),
        aiModel: z.string().max(80).nullable().optional(),
        aiInstructions: z.string().max(20000).optional(),
        aiTemperature: z.number().min(0).max(1).optional(),
        aiMaxChars: z.number().int().min(120).max(3000).optional(),
      })
      .parse(req.body);

    // Activar la IA exige conocimiento indexado y clave del proveedor: sin eso, el bot sigue con sus menús.
    if (data.aiEnabled === true) {
      const readiness = await aiReadiness({ ...bot, aiProvider: data.aiProvider ?? bot.aiProvider, aiEnabled: true });
      if (!readiness.ready) throw badRequest(READINESS_MESSAGES[readiness.reason]);
    }
    // Al cambiar de proveedor, el modelo del otro proveedor deja de aplicar.
    if (data.aiProvider && data.aiProvider !== bot.aiProvider && data.aiModel === undefined) data.aiModel = null;

    const updated = await prisma.botIntegration.update({ where: { id: bot.id }, data });
    // Al pasar a Gemini, las fuentes indexadas con Claude (solo texto en el CRM) se suben a File Search.
    // Con cualquier cambio de proveedor, las fuentes que quedaron en error se reintentan
    // (p. ej. "Subida a Gemini fallida" ya no aplica si el bot pasó a Claude).
    if (data.aiProvider && data.aiProvider !== bot.aiProvider) {
      const where = data.aiProvider === 'gemini' && env.GEMINI_API_KEY
        ? { botId: bot.id, OR: [{ status: 'error' }, { status: 'ready', documentName: null, kind: { not: 'faq' } }] }
        : { botId: bot.id, status: 'error' };
      const pending = await prisma.knowledgeSource.findMany({ where, select: { id: true } });
      for (const s of pending) await enqueue(s.id);
    }
    await recordAudit({ tenantId: req.auth.tenantId, actorUserId: req.auth.userId, action: 'bot.ai.update', entity: 'bot', entityId: bot.id, metadata: Object.keys(data) });
    res.json(await serializeAi(updated));
  })
);

// ---------------------------------------------------------------------------
//  Fuentes
// ---------------------------------------------------------------------------

/** Archivos: pdf, docx, xlsx, pptx, txt, md, csv, json, html, xml, jpg, png… (varios a la vez). */
router.post(
  '/bots/:id/knowledge/files',
  upload.array('files', 10),
  asyncHandler(async (req, res) => {
    const bot = await loadBot(req);
    if (!req.files?.length) throw badRequest('Adjunta al menos un archivo en el campo "files"');

    const created = [];
    for (const file of req.files) {
      const mimeType = file.mimetype && file.mimetype !== 'application/octet-stream' ? file.mimetype : mimeFromName(file.originalname);
      if (!NATIVE_MIME.has(mimeType) && !IMAGE_MIME.has(mimeType)) {
        throw badRequest(`"${file.originalname}": formato no admitido (${mimeType}). Usa PDF, DOCX, XLSX, PPTX, TXT, MD, CSV, JSON, HTML, XML, JPG o PNG.`);
      }
      const source = await prisma.knowledgeSource.create({
        data: { tenantId: req.auth.tenantId, botId: bot.id, kind: 'file', name: file.originalname, mimeType, sizeBytes: file.size },
      });
      const ext = file.originalname.includes('.') ? `.${file.originalname.split('.').pop()}` : '';
      const key = `${req.auth.tenantId}/knowledge/${source.id}${ext}`;
      await putObject(key, file.buffer, mimeType);
      const withKey = await prisma.knowledgeSource.update({ where: { id: source.id }, data: { storageKey: key } });
      await enqueue(source.id);
      created.push(serializeSource(withKey));
    }
    await recordAudit({ tenantId: req.auth.tenantId, actorUserId: req.auth.userId, action: 'bot.knowledge.add', entity: 'bot', entityId: bot.id, metadata: { files: created.map((c) => c.name) } });
    res.status(201).json({ items: created });
  })
);

/** Sitio web (rastreo) o una sola página. */
router.post(
  '/bots/:id/knowledge/url',
  asyncHandler(async (req, res) => {
    const bot = await loadBot(req);
    const input = z
      .object({
        url: z.string().url(),
        crawl: z.boolean().default(true),
        maxPages: z.number().int().min(1).max(100).default(25),
        name: z.string().max(160).optional(),
      })
      .parse(req.body);
    if (!/^https?:/.test(input.url)) throw badRequest('La URL debe empezar por http:// o https://');

    const source = await prisma.knowledgeSource.create({
      data: {
        tenantId: req.auth.tenantId,
        botId: bot.id,
        kind: input.crawl ? 'site' : 'url',
        name: input.name || new URL(input.url).host + (input.crawl ? ' (sitio completo)' : new URL(input.url).pathname),
        sourceUrl: input.url,
        documents: input.crawl ? { maxPages: input.maxPages, list: [] } : undefined,
      },
    });
    await enqueue(source.id);
    res.status(201).json(serializeSource(source));
  })
);

/** Pregunta frecuente. */
router.post(
  '/bots/:id/knowledge/faq',
  asyncHandler(async (req, res) => {
    const bot = await loadBot(req);
    const input = z.object({ question: z.string().trim().min(3).max(500), answer: z.string().trim().min(1).max(4000) }).parse(req.body);
    const source = await prisma.knowledgeSource.create({
      data: { tenantId: req.auth.tenantId, botId: bot.id, kind: 'faq', name: input.question.slice(0, 160), content: `${input.question}\n---\n${input.answer}` },
    });
    await enqueue(source.id);
    res.status(201).json(serializeSource(source));
  })
);

/** Texto libre (política de envíos, horarios, descripción del negocio…). */
router.post(
  '/bots/:id/knowledge/text',
  asyncHandler(async (req, res) => {
    const bot = await loadBot(req);
    const input = z.object({ name: z.string().trim().min(2).max(160), content: z.string().trim().min(10).max(60000) }).parse(req.body);
    const source = await prisma.knowledgeSource.create({
      data: { tenantId: req.auth.tenantId, botId: bot.id, kind: 'text', name: input.name, content: input.content },
    });
    await enqueue(source.id);
    res.status(201).json(serializeSource(source));
  })
);

/**
 * Catálogo de productos para búsqueda por IA: se pega o sube la lista (CSV con
 * columnas id y nombre [precio, categoría], JSON, líneas "id | nombre" o el
 * diccionario JS antiguo). Reemplaza al product_names quemado en el bot.
 */
router.post(
  '/bots/:id/knowledge/products',
  asyncHandler(async (req, res) => {
    const bot = await loadBot(req);
    const input = z.object({ name: z.string().trim().min(2).max(160).default('Catálogo de productos'), text: z.string().min(3).max(4_000_000), sourceId: z.string().uuid().optional() }).parse(req.body);
    const products = parseProducts(input.text);
    if (!products.length) throw badRequest('No se encontraron productos. Usa CSV con columnas "id" y "nombre" (y opcionalmente "precio", "categoria"), JSON, o una línea por producto: id | nombre | precio.');
    if (products.length >= MAX_PRODUCTS) throw badRequest(`La lista admite hasta ${MAX_PRODUCTS} productos.`);

    const data = { name: input.name, content: JSON.stringify(products), pages: products.length, status: 'pending', error: null };
    let source;
    if (input.sourceId) {
      const existing = await prisma.knowledgeSource.findFirst({ where: { id: input.sourceId, botId: bot.id, kind: 'products' } });
      if (!existing) throw notFound('Lista no encontrada');
      source = await prisma.knowledgeSource.update({ where: { id: existing.id }, data });
    } else {
      source = await prisma.knowledgeSource.create({ data: { tenantId: req.auth.tenantId, botId: bot.id, kind: 'products', ...data } });
    }
    await enqueue(source.id);
    await recordAudit({ tenantId: req.auth.tenantId, actorUserId: req.auth.userId, action: 'bot.knowledge.products', entity: 'bot', entityId: bot.id, metadata: { source: source.name, products: products.length } });
    res.status(input.sourceId ? 200 : 201).json({ ...serializeSource(source), sample: products.slice(0, 5) });
  })
);

/** La lista completa (para revisarla o exportarla como CSV). */
router.get(
  '/bots/:id/knowledge/:sourceId/products',
  asyncHandler(async (req, res) => {
    const bot = await loadBot(req);
    const source = await prisma.knowledgeSource.findFirst({ where: { id: req.params.sourceId, botId: bot.id, kind: 'products' } });
    if (!source) throw notFound('Lista no encontrada');
    const products = parseStoredProducts(source);
    if (req.query.format === 'csv') {
      const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const csv = ['id,nombre,precio,categoria', ...products.map((p) => [esc(p.id), esc(p.name), p.price ?? '', esc(p.category ?? '')].join(','))].join('\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${source.name.replace(/[^\w.-]+/g, '_')}.csv"`);
      return res.send(`\ufeff${csv}\n`);
    }
    res.json({ id: source.id, name: source.name, products });
  })
);

/** Probar la búsqueda de productos sin enviar nada por WhatsApp. */
router.post(
  '/bots/:id/ai/products/test',
  asyncHandler(async (req, res) => {
    const bot = await loadBot(req);
    const input = z.object({ message: z.string().trim().min(1).max(500), limit: z.number().int().min(1).max(30).default(10) }).parse(req.body);
    const products = await loadProducts(bot.id);
    if (!products.length) throw badRequest('Este chatbot no tiene una lista de productos lista. Cárgala en "Catálogo de productos".');
    const result = await searchProducts({ bot, products, text: input.message, limit: input.limit });
    res.json({ ...result, text: productsText(result.items, { none: result.none }), total: products.length });
  })
);

router.patch(
  '/bots/:id/knowledge/:sourceId',
  asyncHandler(async (req, res) => {
    const bot = await loadBot(req);
    const source = await prisma.knowledgeSource.findFirst({ where: { id: req.params.sourceId, botId: bot.id } });
    if (!source) throw notFound('Fuente no encontrada');
    const input = z.object({ name: z.string().trim().max(160).optional(), question: z.string().trim().max(500).optional(), answer: z.string().trim().max(4000).optional(), content: z.string().trim().max(60000).optional() }).parse(req.body);
    const data = {};
    if (input.name) data.name = input.name;
    if (source.kind === 'faq' && (input.question || input.answer)) {
      const [q, a] = String(source.content ?? '').split('\n---\n');
      data.content = `${input.question ?? q}\n---\n${input.answer ?? a ?? ''}`;
      data.name = (input.question ?? q).slice(0, 160);
    }
    if (source.kind === 'text' && input.content) data.content = input.content;
    const updated = await prisma.knowledgeSource.update({ where: { id: source.id }, data: { ...data, status: 'pending' } });
    await enqueue(source.id);
    res.json(serializeSource(updated));
  })
);

router.post(
  '/bots/:id/knowledge/:sourceId/reindex',
  asyncHandler(async (req, res) => {
    const bot = await loadBot(req);
    const source = await prisma.knowledgeSource.findFirst({ where: { id: req.params.sourceId, botId: bot.id } });
    if (!source) throw notFound('Fuente no encontrada');
    const updated = await prisma.knowledgeSource.update({ where: { id: source.id }, data: { status: 'pending', error: null } });
    await enqueue(source.id);
    res.json(serializeSource(updated));
  })
);

router.delete(
  '/bots/:id/knowledge/:sourceId',
  asyncHandler(async (req, res) => {
    const bot = await loadBot(req);
    const source = await prisma.knowledgeSource.findFirst({ where: { id: req.params.sourceId, botId: bot.id } });
    if (!source) throw notFound('Fuente no encontrada');
    await removeSource(source);
    await recordAudit({ tenantId: req.auth.tenantId, actorUserId: req.auth.userId, action: 'bot.knowledge.delete', entity: 'bot', entityId: bot.id, metadata: { source: source.name, kind: source.kind } });
    // Si se quedó sin conocimiento, la IA se apaga sola: no responde "a ciegas".
    let aiDisabled = false;
    if (bot.aiEnabled) {
      const readiness = await aiReadiness(bot);
      if (readiness.reason === 'ai_no_knowledge') {
        await prisma.botIntegration.update({ where: { id: bot.id }, data: { aiEnabled: false } });
        aiDisabled = true;
      }
    }
    res.json({ ok: true, aiDisabled });
  })
);

// ---------------------------------------------------------------------------
//  Probar la IA (sin enviar nada por WhatsApp)
// ---------------------------------------------------------------------------
router.post(
  '/bots/:id/ai/test',
  asyncHandler(async (req, res) => {
    const bot = await loadBot(req);
    const input = z
      .object({
        message: z.string().trim().min(1).max(4000),
        history: z.array(z.object({ role: z.enum(['user', 'model']), text: z.string().max(4000) })).max(40).default([]),
      })
      .parse(req.body);
    const history = historyFromMessages(
      input.history.map((h) => ({ direction: h.role === 'user' ? 'inbound' : 'outbound', text: h.text })),
      20
    );
    try {
      const result = await answer({ bot, text: input.message, history });
      res.json(result);
    } catch (err) {
      throw badRequest(err.message);
    }
  })
);

export default router;

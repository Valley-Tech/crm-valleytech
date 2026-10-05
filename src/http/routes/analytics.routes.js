import { Router } from 'express';
import { z } from 'zod';
import prisma from '../../lib/prisma.js';
import { asyncHandler } from '../../lib/http.js';
import { badRequest, forbidden } from '../../lib/errors.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { canSeeIntegration } from '../../services/access.js';
import { businessMetrics } from '../../analytics/metrics.js';
import { metaStatsFor } from '../../analytics/meta.js';
import { askAssistant, periodReport } from '../../analytics/assistant.js';
import { runInsightsBatch, analyzeConversation, aiAvailable } from '../../analytics/insights.js';

/**
 * Analítica de negocio.
 *  GET  /api/analytics/overview?from&to&integrationId   métricas del CRM + lecturas de IA
 *  GET  /api/analytics/meta?from&to&integrationId       estadísticas oficiales de Meta (WABA)
 *  GET  /api/analytics/insights?integrationId           últimas lecturas (resumen por chat)
 *  POST /api/analytics/ask { question, from, to, integrationId }
 *  POST /api/analytics/report { from, to, integrationId }
 *  POST /api/analytics/insights/run { conversationId? | limit }  (owner+: analiza ahora)
 */
const router = Router();
router.use('/analytics', requireAuth);

function rangeAndScope(req) {
  const to = req.query.to ? new Date(String(req.query.to)) : new Date();
  const from = req.query.from ? new Date(String(req.query.from)) : new Date(to.getTime() - 29 * 86400000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw badRequest('Fechas inválidas');
  const only = req.query.integrationId ? String(req.query.integrationId) : (req.body?.integrationId ?? null);
  if (only && !canSeeIntegration(req.auth.scope, only)) throw forbidden('Ese número no está entre los que administras');
  const scope = only ? { all: false, integrationIds: [only], wabaIds: [] } : req.auth.scope;
  return { from, to, scope, tenantId: req.auth.tenantId };
}

async function businessNameFor(req, scope) {
  if (scope.all) return 'todos los números';
  const bots = await prisma.botIntegration.findMany({ where: { tenantId: req.auth.tenantId, metaIntegrationId: { in: scope.integrationIds ?? [] }, active: true }, select: { name: true } });
  return bots.map((b) => b.name).join(', ') || 'tu negocio';
}

router.get(
  '/analytics/overview',
  asyncHandler(async (req, res) => {
    const ctx = rangeAndScope(req);
    const metrics = await businessMetrics(ctx);
    res.json({ ...metrics, aiAvailable: aiAvailable() });
  })
);

router.get(
  '/analytics/meta',
  asyncHandler(async (req, res) => {
    const ctx = rangeAndScope(req);
    res.json(await metaStatsFor(ctx));
  })
);

router.get(
  '/analytics/insights',
  asyncHandler(async (req, res) => {
    const ctx = rangeAndScope(req);
    const items = await prisma.conversationInsight.findMany({
      where: { tenantId: ctx.tenantId, ...(ctx.scope.all ? {} : { integrationId: { in: ctx.scope.integrationIds ?? [] } }) },
      orderBy: { updatedAt: 'desc' },
      take: 40,
    });
    const convs = await prisma.conversation.findMany({ where: { id: { in: items.map((i) => i.conversationId) } }, select: { id: true, contact: { select: { name: true, waId: true } } } });
    const byId = new Map(convs.map((c) => [c.id, c.contact]));
    res.json({ items: items.map((i) => ({ ...i, contact: byId.get(i.conversationId) ?? null })) });
  })
);

router.post(
  '/analytics/ask',
  asyncHandler(async (req, res) => {
    const input = z.object({ question: z.string().trim().min(3).max(600), from: z.string().optional(), to: z.string().optional(), integrationId: z.string().uuid().optional() }).parse(req.body);
    req.query = { ...req.query, from: input.from, to: input.to, integrationId: input.integrationId };
    const ctx = rangeAndScope(req);
    const [metrics, meta] = await Promise.all([businessMetrics(ctx), metaStatsFor(ctx).catch(() => null)]);
    const r = await askAssistant({ question: input.question, metrics, meta, businessName: await businessNameFor(req, ctx.scope) });
    res.json(r);
  })
);

router.post(
  '/analytics/report',
  asyncHandler(async (req, res) => {
    const input = z.object({ from: z.string().optional(), to: z.string().optional(), integrationId: z.string().uuid().optional() }).parse(req.body ?? {});
    req.query = { ...req.query, from: input.from, to: input.to, integrationId: input.integrationId };
    const ctx = rangeAndScope(req);
    const [metrics, meta] = await Promise.all([businessMetrics(ctx), metaStatsFor(ctx).catch(() => null)]);
    const r = await periodReport({ metrics, meta, businessName: await businessNameFor(req, ctx.scope) });
    res.json(r);
  })
);

/** Analiza conversaciones ahora (el worker lo hace cada hora de todos modos). */
router.post(
  '/analytics/insights/run',
  requireRole('owner'),
  asyncHandler(async (req, res) => {
    const input = z.object({ conversationId: z.string().uuid().optional(), limit: z.number().int().min(1).max(60).default(20) }).parse(req.body ?? {});
    if (input.conversationId) {
      const conv = await prisma.conversation.findFirst({ where: { id: input.conversationId, tenantId: req.auth.tenantId }, select: { integrationId: true } });
      if (!conv || !canSeeIntegration(req.auth.scope, conv.integrationId)) throw forbidden('Conversación fuera de tu alcance');
      return res.json({ insight: await analyzeConversation(input.conversationId) });
    }
    res.json(await runInsightsBatch({ limit: input.limit, tenantId: req.auth.tenantId }));
  })
);

export default router;

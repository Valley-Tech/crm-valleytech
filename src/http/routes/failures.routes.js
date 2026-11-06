import { Router } from 'express';
import { z } from 'zod';
import prisma from '../../lib/prisma.js';
import { asyncHandler } from '../../lib/http.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { integrationWhere, botWhere } from '../../services/access.js';
import { serializeFailureEvent, SOURCE_LABEL } from '../../services/failures.js';
import { analyzeFailureGroup } from '../../analytics/failures.js';
import { defaultProvider } from '../../agent/llm.js';

/**
 * Fallas de los chatbots (v3.4).
 *  Solo Administrador y SuperAdmin (v3.4.1): los Dueños de chatbot (clientes del SaaS) no ven fallas técnicas.
 *  GET   /api/conversations/:id/failures        fallas de una conversación (bandeja)
 *  GET   /api/failures/summary?from&to&botId     KPIs, por día, por origen y por chatbot
 *  GET   /api/failures/groups?status&botId&from&to
 *  GET   /api/failures/groups/:id                grupo + últimas ocurrencias
 *  POST  /api/failures/groups/:id/analyze { force }   análisis con IA (causa raíz + solución)
 *  PATCH /api/failures/groups/:id { status }     open | resolved | ignored
 */
const router = Router();

router.get(
  '/conversations/:id/failures',
  requireAuth,
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const conv = await prisma.conversation.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId, ...integrationWhere(req.auth.scope) }, select: { id: true } });
    if (!conv) throw notFound('Conversación no encontrada');
    const events = await prisma.failureEvent.findMany({ where: { conversationId: conv.id }, orderBy: { createdAt: 'asc' }, take: 100, include: { group: true } });
    const bots = await botsById(req.auth.tenantId, events.map((e) => e.botId));
    res.json({ items: events.map((e) => serializeFailureEvent({ ...e, bot: bots.get(e.botId) })) });
  })
);

router.use('/failures', requireAuth, requireRole('admin'));

async function botsById(tenantId, ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const bots = await prisma.botIntegration.findMany({ where: { tenantId, id: { in: unique } }, select: { id: true, name: true, engine: true } });
  return new Map(bots.map((b) => [b.id, b]));
}

/** Filtro por alcance: un Administrador con números asignados solo ve las fallas de sus números / chatbots. */
async function scopeWhere(req) {
  const { scope, tenantId } = req.auth;
  const where = { tenantId };
  if (!scope.all) {
    const bots = await prisma.botIntegration.findMany({ where: { tenantId, ...botWhere(scope) }, select: { id: true } });
    // Fallas de sus números; y las que no tienen número (p. ej. el bot cayó antes de saber quién escribió) solo de sus chatbots.
    where.OR = [{ integrationId: { in: scope.integrationIds ?? [] } }, { integrationId: null, botId: { in: bots.map((b) => b.id) } }];
  }
  if (req.query.botId) where.botId = String(req.query.botId);
  return where;
}

function range(req) {
  const to = req.query.to ? new Date(String(req.query.to)) : new Date();
  const from = req.query.from ? new Date(String(req.query.from)) : new Date(to.getTime() - 7 * 86400000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw badRequest('Fechas inválidas');
  return { from, to };
}

router.get(
  '/failures/summary',
  asyncHandler(async (req, res) => {
    const base = await scopeWhere(req);
    const { from, to } = range(req);
    const events = await prisma.failureEvent.findMany({
      where: { ...base, createdAt: { gte: from, lte: to } },
      select: { createdAt: true, source: true, botId: true, severity: true, conversationId: true, pendingMessage: true },
      take: 20000,
    });
    const openGroups = await prisma.failureGroup.count({ where: { ...base, status: 'open' } });
    const bots = await botsById(req.auth.tenantId, events.map((e) => e.botId));

    const byDay = new Map();
    for (let t = new Date(from); t <= to; t = new Date(t.getTime() + 86400000)) byDay.set(dayCo(t), { day: dayCo(t), errors: 0, warnings: 0 });
    const bySource = {};
    const byBot = new Map();
    for (const e of events) {
      const d = byDay.get(dayCo(e.createdAt)) ?? byDay.set(dayCo(e.createdAt), { day: dayCo(e.createdAt), errors: 0, warnings: 0 }).get(dayCo(e.createdAt));
      if (e.severity === 'warning') d.warnings += 1; else d.errors += 1;
      bySource[e.source] = (bySource[e.source] ?? 0) + 1;
      const k = e.botId ?? '-';
      byBot.set(k, (byBot.get(k) ?? 0) + 1);
    }
    res.json({
      aiAvailable: Boolean(defaultProvider()),
      totals: {
        events: events.length,
        errors: events.filter((e) => e.severity !== 'warning').length,
        openGroups,
        botsAffected: new Set(events.map((e) => e.botId).filter(Boolean)).size,
        conversationsAffected: new Set(events.map((e) => e.conversationId).filter(Boolean)).size,
        undelivered: events.filter((e) => e.pendingMessage).length,
      },
      byDay: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
      bySource: Object.entries(bySource).map(([source, count]) => ({ source, label: SOURCE_LABEL[source] ?? source, count })).sort((a, b) => b.count - a.count),
      byBot: [...byBot.entries()].map(([id, count]) => ({ botId: id === '-' ? null : id, name: bots.get(id)?.name ?? 'Sin chatbot', count })).sort((a, b) => b.count - a.count),
    });
  })
);

/** Día calendario en hora de Colombia (UTC-5). */
const dayCo = (d) => new Date(new Date(d).getTime() - 5 * 3600 * 1000).toISOString().slice(0, 10);

router.get(
  '/failures/groups',
  asyncHandler(async (req, res) => {
    const base = await scopeWhere(req);
    const status = String(req.query.status ?? 'open');
    const { from } = range(req);
    const where = { ...base, ...(status === 'all' ? {} : { status }), lastSeenAt: { gte: from } };
    const groups = await prisma.failureGroup.findMany({ where, orderBy: [{ lastSeenAt: 'desc' }], take: 100, include: { bot: { select: { id: true, name: true } } } });
    res.json({
      items: groups.map((g) => ({
        id: g.id, botId: g.botId, botName: g.bot?.name ?? null, source: g.source, sourceLabel: SOURCE_LABEL[g.source] ?? g.source,
        severity: g.severity, code: g.code, title: g.title, count: g.count, status: g.status,
        firstSeenAt: g.firstSeenAt, lastSeenAt: g.lastSeenAt, resolvedAt: g.resolvedAt,
        analysis: g.analysis ? { titulo: g.analysis.titulo, gravedad: g.analysis.gravedad, categoria: g.analysis.categoria } : null,
        analysisStale: Boolean(g.analysis && g.analyzedCount != null && g.count > g.analyzedCount),
      })),
    });
  })
);

async function loadGroup(req) {
  const base = await scopeWhere(req);
  const group = await prisma.failureGroup.findFirst({ where: { ...base, id: req.params.id }, include: { bot: { select: { id: true, name: true, engine: true } } } });
  if (!group) throw notFound('Falla no encontrada');
  return group;
}

router.get(
  '/failures/groups/:id',
  asyncHandler(async (req, res) => {
    const group = await loadGroup(req);
    const events = await prisma.failureEvent.findMany({ where: { groupId: group.id }, orderBy: { createdAt: 'desc' }, take: 20 });
    res.json({
      group: { ...group, sourceLabel: SOURCE_LABEL[group.source] ?? group.source, botName: group.bot?.name ?? null },
      events: events.map((e) => serializeFailureEvent({ ...e, bot: group.bot })),
      aiAvailable: Boolean(defaultProvider()),
    });
  })
);

router.post(
  '/failures/groups/:id/analyze',
  asyncHandler(async (req, res) => {
    const group = await loadGroup(req);
    const { force } = z.object({ force: z.boolean().optional() }).parse(req.body ?? {});
    const analysis = await analyzeFailureGroup({ tenantId: req.auth.tenantId, groupId: group.id, force: Boolean(force) });
    res.json({ analysis });
  })
);

router.patch(
  '/failures/groups/:id',
  asyncHandler(async (req, res) => {
    const group = await loadGroup(req);
    const { status } = z.object({ status: z.enum(['open', 'resolved', 'ignored']) }).parse(req.body ?? {});
    const updated = await prisma.failureGroup.update({ where: { id: group.id }, data: { status, resolvedAt: status === 'resolved' ? new Date() : null } });
    res.json({ id: updated.id, status: updated.status, resolvedAt: updated.resolvedAt });
  })
);

export default router;

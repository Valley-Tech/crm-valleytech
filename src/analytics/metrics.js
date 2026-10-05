import { Prisma } from '@prisma/client';
import prisma from '../lib/prisma.js';
import { integrationWhere, messageWhere, contactWhere } from '../services/access.js';
import { parseStoredProducts } from '../ai/knowledge.js';
import logger from '../lib/logger.js';

/**
 * Analítica de negocio (BMC: "dashboard de pedidos", "reporte mensual de pedidos
 * capturados, tiempo de respuesta e ingresos estimados").
 *
 * Todo sale de los datos que el CRM ya guarda (mensajes, conversaciones, pedidos
 * del catálogo, campañas) más las lecturas de la IA (conversation_insights).
 * Se calcula sobre el alcance del usuario (sus números) y un rango de fechas.
 */

const DAY = 86400000;

function idFilter(scope, column = 'c.integration_id') {
  if (scope.all) return Prisma.empty;
  const ids = scope.integrationIds ?? [];
  return Prisma.sql`AND ${Prisma.raw(column)} IN (${ids.length ? Prisma.join(ids) : Prisma.sql`NULL`})`;
}

/** Pedidos del catálogo de WhatsApp (mensajes type=order) en el rango. */
async function catalogOrders({ tenantId, scope, from, to }) {
  const rows = await prisma.message.findMany({
    where: { tenantId, ...messageWhere(scope), type: 'order', direction: 'inbound', createdAt: { gte: from, lte: to } },
    select: { id: true, createdAt: true, content: true, conversationId: true, conversation: { select: { integrationId: true } } },
    orderBy: { createdAt: 'desc' },
    take: 2000,
  });
  const orders = [];
  const byProduct = new Map();
  for (const m of rows) {
    const items = m.content?.order?.product_items ?? [];
    let total = 0;
    for (const it of items) {
      const qty = Number(it.quantity) || 0;
      const price = Number(it.item_price) || 0;
      total += qty * price;
      const key = it.product_retailer_id ?? '?';
      const agg = byProduct.get(key) ?? { id: key, units: 0, revenue: 0, orders: 0 };
      agg.units += qty; agg.revenue += qty * price; agg.orders += 1;
      byProduct.set(key, agg);
    }
    orders.push({ id: m.id, at: m.createdAt, items: items.length, total, currency: items[0]?.currency ?? 'COP', integrationId: m.conversation?.integrationId ?? null });
  }
  return { orders, byProduct };
}

/** Nombres de productos: de las listas "Catálogo de productos" de los bots del alcance. */
async function productNames({ tenantId, scope }) {
  const bots = await prisma.botIntegration.findMany({
    where: { tenantId, ...(scope.all ? {} : { metaIntegrationId: { in: scope.integrationIds ?? [] } }) },
    select: { id: true, knowledge: { where: { kind: 'products', status: 'ready' }, select: { content: true } } },
  });
  const names = new Map();
  for (const b of bots) for (const k of b.knowledge) for (const p of parseStoredProducts(k)) names.set(p.id, p);
  return names;
}

export async function businessMetrics({ tenantId, scope, from, to }) {
  const convW = integrationWhere(scope);
  const msgW = messageWhere(scope);
  const contactW = contactWhere(scope);
  const range = { gte: from, lte: to };
  const prevFrom = new Date(from.getTime() - (to.getTime() - from.getTime()));

  const [
    conversations, conversationsPrev, messagesIn, messagesOut, botOut, agentOut,
    contactsNew, contactsActive, handoffs, closed, byStage,
    hourly, firstBot, firstHuman, campaigns, insights, catalog, names, perIntegration,
  ] = await Promise.all([
    prisma.conversation.count({ where: { tenantId, ...convW, createdAt: range } }),
    prisma.conversation.count({ where: { tenantId, ...convW, createdAt: { gte: prevFrom, lt: from } } }),
    prisma.message.count({ where: { tenantId, ...msgW, direction: 'inbound', createdAt: range } }),
    prisma.message.count({ where: { tenantId, ...msgW, direction: 'outbound', createdAt: range } }),
    prisma.message.count({ where: { tenantId, ...msgW, direction: 'outbound', source: 'bot', createdAt: range } }),
    prisma.message.count({ where: { tenantId, ...msgW, direction: 'outbound', source: 'agent', createdAt: range } }),
    prisma.contact.count({ where: { tenantId, ...contactW, createdAt: range } }),
    prisma.conversation.groupBy({ by: ['contactId'], where: { tenantId, ...convW, lastMessageAt: range } }).then((r) => r.length),
    // Conversaciones donde intervino una persona (traspaso) en el rango.
    prisma.$queryRaw(Prisma.sql`
      SELECT COUNT(DISTINCT m.conversation_id)::int AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.tenant_id = ${tenantId} AND m.direction = 'outbound' AND m.source = 'agent' AND m.created_at >= ${from} AND m.created_at <= ${to} ${idFilter(scope)}`),
    prisma.conversation.count({ where: { tenantId, ...convW, status: 'closed', updatedAt: range } }),
    prisma.conversation.groupBy({ by: ['pipelineStage'], where: { tenantId, ...convW, lastMessageAt: range }, _count: { _all: true } }),
    // Mapa de calor: mensajes entrantes por día de la semana y hora (hora Colombia).
    prisma.$queryRaw(Prisma.sql`
      SELECT EXTRACT(DOW FROM (m.created_at AT TIME ZONE 'America/Bogota'))::int AS dow,
             EXTRACT(HOUR FROM (m.created_at AT TIME ZONE 'America/Bogota'))::int AS hour,
             COUNT(*)::int AS n
      FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.tenant_id = ${tenantId} AND m.direction = 'inbound' AND m.created_at >= ${from} AND m.created_at <= ${to} ${idFilter(scope)}
      GROUP BY 1, 2`),
    // Tiempo hasta la primera respuesta del bot y de una persona.
    firstResponse({ tenantId, scope, from, to, source: 'bot' }),
    firstResponse({ tenantId, scope, from, to, source: 'agent' }),
    prisma.campaign.findMany({ where: { tenantId, ...(scope.all ? {} : { integrationId: { in: scope.integrationIds ?? [] } }), createdAt: range }, select: { id: true, name: true, status: true, totalRecipients: true, sentCount: true, deliveredCount: true, readCount: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: 20 }),
    prisma.conversationInsight.findMany({ where: { tenantId, ...(scope.all ? {} : { integrationId: { in: scope.integrationIds ?? [] } }), updatedAt: range }, select: { sentiment: true, intent: true, outcome: true, topics: true, products: true, unanswered: true } }),
    catalogOrders({ tenantId, scope, from, to }),
    productNames({ tenantId, scope }),
    prisma.$queryRaw(Prisma.sql`
      SELECT c.integration_id AS id,
             COUNT(DISTINCT c.id)::int AS conversations,
             SUM(CASE WHEN m.direction = 'inbound' THEN 1 ELSE 0 END)::int AS inbound,
             SUM(CASE WHEN m.direction = 'outbound' AND m.source = 'bot' THEN 1 ELSE 0 END)::int AS bot,
             SUM(CASE WHEN m.direction = 'outbound' AND m.source = 'agent' THEN 1 ELSE 0 END)::int AS agent
      FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.tenant_id = ${tenantId} AND m.created_at >= ${from} AND m.created_at <= ${to} ${idFilter(scope)}
      GROUP BY 1`),
  ]);

  // --- Ventas y productos ----------------------------------------------------
  const orders = catalog.orders;
  const revenue = orders.reduce((s, o) => s + o.total, 0);
  const top = [...catalog.byProduct.values()].sort((a, b) => b.units - a.units).map((p) => ({ ...p, name: names.get(p.id)?.name ?? p.id, category: names.get(p.id)?.category ?? null }));
  const orderedIds = new Set(catalog.byProduct.keys());
  const notSold = [...names.values()].filter((p) => !orderedIds.has(p.id)).slice(0, 15).map((p) => ({ id: p.id, name: p.name, category: p.category ?? null }));
  const ordersByDay = bucketByDay(orders.map((o) => ({ at: o.at, v: o.total })), from, to);

  // --- Lecturas de la IA ------------------------------------------------------
  const withSentiment = insights.filter((i) => i.sentiment);
  const sentimentAvg = withSentiment.length ? withSentiment.reduce((s, i) => s + i.sentiment, 0) / withSentiment.length : null;
  const sentimentDist = [1, 2, 3, 4, 5].map((n) => ({ score: n, count: withSentiment.filter((i) => i.sentiment === n).length }));
  const countBy = (arr) => { const m = new Map(); for (const x of arr) if (x) m.set(x, (m.get(x) ?? 0) + 1); return [...m.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count); };
  const intents = countBy(insights.map((i) => i.intent));
  const outcomes = countBy(insights.map((i) => i.outcome));
  const topics = countBy(insights.flatMap((i) => i.topics ?? [])).slice(0, 12);
  const mentionedProducts = countBy(insights.flatMap((i) => i.products ?? [])).slice(0, 12);
  const unanswered = countBy(insights.flatMap((i) => (i.unanswered ?? []).map((q) => q.trim().toLowerCase()))).slice(0, 12);

  const bySource = { bot: botOut, agent: agentOut, other: Math.max(0, messagesOut - botOut - agentOut) };
  const handoffRate = conversations ? (handoffs?.[0]?.n ?? 0) / conversations : null;

  return {
    range: { from, to },
    headline: {
      conversations, conversationsPrev, conversationsDelta: conversationsPrev ? (conversations - conversationsPrev) / conversationsPrev : null,
      messagesIn, messagesOut, contactsNew, contactsActive, closed,
      botShare: messagesOut ? botOut / messagesOut : null,
      handoffRate,
      orders: orders.length, revenue, avgTicket: orders.length ? revenue / orders.length : null,
      sentimentAvg, insightsCount: insights.length,
      firstBotSeconds: firstBot.median, firstHumanSeconds: firstHuman.median,
    },
    bySource,
    stages: byStage.map((r) => ({ stage: r.pipelineStage, count: r._count._all })),
    heatmap: hourly.map((r) => ({ dow: r.dow, hour: r.hour, n: r.n })),
    sales: { orders: orders.slice(0, 50), ordersByDay, topProducts: top.slice(0, 15), notSold, catalogSize: names.size },
    ai: { sentimentAvg, sentimentDist, intents, outcomes, topics, mentionedProducts, unanswered, analyzed: insights.length },
    campaigns: campaigns.map((c) => ({ ...c, deliveryRate: c.sentCount ? c.deliveredCount / c.sentCount : null, readRate: c.deliveredCount ? c.readCount / c.deliveredCount : null })),
    perIntegration,
  };
}

async function firstResponse({ tenantId, scope, from, to, source }) {
  // Nota: `source` es un enum de Postgres (MessageSource); el parámetro llega como text y
  // necesita el cast explícito, si no Postgres responde 42883 "operator does not exist".
  let rows;
  try {
    rows = await prisma.$queryRaw(Prisma.sql`
    SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (o.first_out - i.first_in)))::float AS median,
           AVG(EXTRACT(EPOCH FROM (o.first_out - i.first_in)))::float AS avg, COUNT(*)::int AS n
    FROM (
      SELECT m.conversation_id, MIN(m.created_at) AS first_in FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.tenant_id = ${tenantId} AND m.direction = 'inbound' AND m.created_at >= ${from} AND m.created_at <= ${to} ${idFilter(scope)}
      GROUP BY m.conversation_id) i
    JOIN (
      SELECT conversation_id, MIN(created_at) AS first_out FROM messages
      WHERE tenant_id = ${tenantId} AND direction = 'outbound' AND source = ${source}::"MessageSource" AND created_at >= ${from}
      GROUP BY conversation_id) o ON o.conversation_id = i.conversation_id
    WHERE o.first_out > i.first_in`);
  } catch (err) {
    // Métrica secundaria: no debe tumbar toda la analítica.
    logger.warn({ err: err.message, source }, 'analytics: no se pudo calcular la primera respuesta');
    return { median: null, avg: null, n: 0, error: err.message };
  }
  return { median: rows?.[0]?.median ?? null, avg: rows?.[0]?.avg ?? null, n: rows?.[0]?.n ?? 0 };
}

function bucketByDay(points, from, to) {
  const out = [];
  for (let d = new Date(from); d <= to; d = new Date(d.getTime() + DAY)) {
    const day = d.toISOString().slice(0, 10);
    out.push({ day, orders: 0, revenue: 0 });
  }
  const idx = new Map(out.map((o, i) => [o.day, i]));
  for (const p of points) {
    const i = idx.get(new Date(p.at).toISOString().slice(0, 10));
    if (i != null) { out[i].orders += 1; out[i].revenue += p.v; }
  }
  return out;
}

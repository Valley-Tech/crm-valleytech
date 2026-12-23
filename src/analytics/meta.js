import prisma from '../lib/prisma.js';
import logger from '../lib/logger.js';
import { graphRequest } from '../whatsapp/graph.js';
import { metaCredentials } from '../whatsapp/credentials.js';

/**
 * Estadísticas oficiales de Meta por WABA (las mismas de WhatsApp Manager → Estadísticas):
 *  - analytics: mensajes enviados y entregados por día.
 *  - conversation_analytics: conversaciones y costo por categoría (MARKETING, UTILITY,
 *    AUTHENTICATION, SERVICE) y por tipo (REGULAR, FREE_TIER, FREE_ENTRY_POINT).
 * Se consulta con el token de cada número y se cachea 15 minutos.
 */
const cache = new Map();
const TTL = 15 * 60 * 1000;
const unix = (d) => Math.floor(new Date(d).getTime() / 1000);

export async function metaStats({ integration, from, to }) {
  const key = `${integration.id}:${unix(from)}:${unix(to)}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value;

  const credentials = metaCredentials(integration);
  const phones = `["${integration.phoneNumberId}"]`;
  const fields = [
    `analytics.start(${unix(from)}).end(${unix(to)}).granularity(DAY).phone_numbers(${phones})`,
    `conversation_analytics.start(${unix(from)}).end(${unix(to)}).granularity(DAILY).phone_numbers(${phones}).dimensions(["CONVERSATION_CATEGORY","CONVERSATION_TYPE"])`,
  ].join(',');
  const data = await graphRequest({ path: integration.wabaId, accessToken: credentials, params: { fields } });

  const daily = (data?.analytics?.data_points ?? []).map((p) => ({ day: new Date(p.start * 1000).toISOString().slice(0, 10), sent: p.sent ?? 0, delivered: p.delivered ?? 0 }));
  const points = (data?.conversation_analytics?.data ?? []).flatMap((d) => d.data_points ?? []);
  const byCategory = {};
  const byType = {};
  let conversations = 0; let cost = 0;
  for (const p of points) {
    conversations += p.conversation ?? 0; cost += p.cost ?? 0;
    const cat = p.conversation_category ?? 'UNKNOWN';
    const type = p.conversation_type ?? 'UNKNOWN';
    byCategory[cat] = byCategory[cat] ?? { conversations: 0, cost: 0 };
    byCategory[cat].conversations += p.conversation ?? 0; byCategory[cat].cost += p.cost ?? 0;
    byType[type] = byType[type] ?? { conversations: 0, cost: 0 };
    byType[type].conversations += p.conversation ?? 0; byType[type].cost += p.cost ?? 0;
  }
  const value = {
    integrationId: integration.id,
    displayPhoneNumber: integration.displayPhoneNumber,
    qualityRating: integration.qualityRating,
    messagingTier: integration.messagingTier,
    sent: daily.reduce((s, d) => s + d.sent, 0),
    delivered: daily.reduce((s, d) => s + d.delivered, 0),
    daily,
    conversations,
    cost, // USD según Meta
    byCategory: Object.entries(byCategory).map(([category, v]) => ({ category, ...v })),
    byType: Object.entries(byType).map(([type, v]) => ({ type, ...v })),
    fetchedAt: new Date().toISOString(),
  };
  cache.set(key, { at: Date.now(), value });
  return value;
}

/** Estadísticas de todos los números del alcance (los que fallen devuelven su error, no rompen el resto). */
export async function metaStatsFor({ tenantId, scope, from, to }) {
  const integrations = await prisma.metaIntegration.findMany({
    where: { tenantId, active: true, channel: 'whatsapp', ...(scope.all ? {} : { id: { in: scope.integrationIds ?? [] } }) },
    orderBy: { connectedAt: 'asc' },
  });
  const items = await Promise.all(integrations.map(async (integration) => {
    try { return await metaStats({ integration, from, to }); } catch (err) {
      logger.warn({ integrationId: integration.id, err: err.message }, 'Meta analytics no disponible');
      return { integrationId: integration.id, displayPhoneNumber: integration.displayPhoneNumber, error: err.message };
    }
  }));
  const ok = items.filter((i) => !i.error);
  return {
    items,
    totals: {
      sent: ok.reduce((s, i) => s + i.sent, 0),
      delivered: ok.reduce((s, i) => s + i.delivered, 0),
      conversations: ok.reduce((s, i) => s + i.conversations, 0),
      cost: ok.reduce((s, i) => s + i.cost, 0),
    },
  };
}

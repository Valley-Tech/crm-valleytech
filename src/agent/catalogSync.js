import prisma from '../lib/prisma.js';
import logger from '../lib/logger.js';
import { graphRequest } from '../whatsapp/graph.js';
import { metaCredentials } from '../whatsapp/credentials.js';
import { knowledgeQueue } from '../queues/index.js';
import { resolveConfig } from './config.js';

/**
 * Sincroniza el catálogo de Meta (Commerce Manager) con el "Catálogo de
 * productos" del chatbot en el CRM, que es lo que la IA usa para buscar y
 * para enviar tarjetas de producto (product_retailer_id).
 *
 * Requiere que el token del número tenga el permiso `catalog_management`
 * (usuario del sistema con el catálogo asignado; la app con el producto
 * Marketing API). Si no, la lista se puede cargar a mano en Conocimiento.
 */

const FIELDS = 'id,retailer_id,name,description,price,sale_price,availability,visibility,category,image_url,url,product_group{retailer_id}';
const AVAILABLE = new Set(['in stock', 'available for order', 'preorder', 'available']);

export const sourceUrlFor = (catalogId) => `meta://catalog/${catalogId}`;

/** "600,000.00 COP" · "$600.000" · "COP600000.00" → 600000 */
export function parsePrice(raw) {
  if (raw == null) return null;
  if (typeof raw === 'number') return raw;
  let s = String(raw).replace(/[^\d.,]/g, '');
  if (!s) return null;
  if (s.includes(',') && s.includes('.')) {
    // El último separador es el decimal.
    s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (s.includes(',')) {
    s = /,\d{1,2}$/.test(s) ? s.replace(',', '.') : s.replace(/,/g, '');
  } else if (s.includes('.')) {
    s = /\.\d{1,2}$/.test(s) ? s : s.replace(/\./g, '');
  }
  const n = Number.parseFloat(s);
  return Number.isFinite(n) ? Math.round(n) : null;
}

export function mapProduct(p) {
  const price = parsePrice(p.sale_price) ?? parsePrice(p.price);
  return {
    id: String(p.retailer_id ?? p.id),
    name: String(p.name ?? '').trim() || `Producto ${p.retailer_id ?? p.id}`,
    price,
    category: p.category ? String(p.category).split(/\s*>\s*/).pop() : null,
    description: p.description ? String(p.description).slice(0, 300) : undefined,
    image: p.image_url ?? undefined,
    url: p.url ?? undefined,
    group: p.product_group?.retailer_id ?? undefined,
    available: p.availability ? AVAILABLE.has(String(p.availability).toLowerCase()) : true,
  };
}

/** Descarga todos los productos del catálogo (paginando). */
export async function fetchMetaCatalog({ catalogId, integration, limit = 5000 }) {
  const credentials = metaCredentials(integration);
  const items = [];
  let after = null;
  do {
    const data = await graphRequest({ path: `${catalogId}/products`, accessToken: credentials, params: { fields: FIELDS, limit: 100, ...(after ? { after } : {}) } });
    for (const p of data?.data ?? []) items.push(mapProduct(p));
    after = data?.paging?.cursors?.after && data?.paging?.next ? data.paging.cursors.after : null;
  } while (after && items.length < limit);
  return items;
}

export function hintFor(err) {
  const msg = String(err?.message ?? '');
  if (/not been approved|catalog_management|permission|\(#100\)|\(#200\)|\(#10\)/i.test(msg)) {
    return 'El token del número no puede leer el catálogo. En Meta Business → Usuarios del sistema → genera el token con el permiso "catalog_management" (la app necesita el producto Marketing API) y asígnale el catálogo en "Asignar activos → Catálogos". Mientras tanto, carga la lista a mano en Conocimiento → Catálogo de productos.';
  }
  if (/does not exist|Unsupported get request|nonexisting/i.test(msg)) return 'Meta no encuentra ese catálogo con este token: revisa el Catalog ID (está en la URL de Commerce Manager: /commerce/catalogs/<ID>/…).';
  return null;
}

/** Guarda/actualiza la lista de productos del bot y la manda a indexar. */
export async function syncMetaCatalog({ bot, integration, catalogId }) {
  const cfg = resolveConfig(bot);
  const id = catalogId ?? cfg.catalog.catalogId;
  if (!id) throw new Error('El chatbot no tiene Catalog ID configurado');
  const products = await fetchMetaCatalog({ catalogId: id, integration });
  const visible = products.filter((p) => p.available);
  const list = visible.length ? visible : products;
  const data = { name: `Catálogo de Meta (${id})`, sourceUrl: sourceUrlFor(id), content: JSON.stringify(list), pages: list.length, status: list.length ? 'pending' : 'ready', error: null, documents: { catalog: true, syncedAt: new Date().toISOString(), total: products.length, available: visible.length } };
  const existing = await prisma.knowledgeSource.findFirst({ where: { botId: bot.id, kind: 'products', sourceUrl: sourceUrlFor(id) } });
  const source = existing
    ? await prisma.knowledgeSource.update({ where: { id: existing.id }, data })
    : await prisma.knowledgeSource.create({ data: { tenantId: bot.tenantId, botId: bot.id, kind: 'products', ...data } });
  if (list.length) await knowledgeQueue.add('index', { sourceId: source.id }, { jobId: `kb-${source.id}-${Date.now()}` }).catch((err) => logger.warn({ err: err.message }, 'No se pudo encolar la indexación del catálogo'));
  return { sourceId: source.id, total: products.length, available: visible.length, sample: list.slice(0, 5) };
}

/** Tarea periódica: refresca el catálogo de todos los bots nativos con Catalog ID. */
export async function syncAllCatalogs() {
  const bots = await prisma.botIntegration.findMany({ where: { engine: 'native', active: true, metaIntegrationId: { not: null } }, include: { metaIntegration: true } });
  const out = { synced: 0, failed: 0 };
  for (const bot of bots) {
    const cfg = resolveConfig(bot);
    if (!cfg.catalog.catalogId || !bot.metaIntegration?.active) continue;
    try {
      const r = await syncMetaCatalog({ bot, integration: bot.metaIntegration });
      out.synced += 1;
      logger.info({ botId: bot.id, total: r.total }, 'Catálogo de Meta sincronizado');
    } catch (err) {
      out.failed += 1;
      logger.warn({ botId: bot.id, err: err.message }, 'No se pudo sincronizar el catálogo de Meta');
    }
  }
  return out;
}

import { graphRequest } from './graph.js';
import env from '../config/env.js';

/**
 * Construye el payload de la Cloud API a partir del formato interno del CRM.
 * Formato interno: { type, text?, template?, interactive?, media? }
 */
export function buildPayload(address, message) {
  // address: "573001234567" (teléfono, como antes) o { to } / { recipient: BSUID }.
  // Clientes con nombre de usuario sin número visible se direccionan con `recipient` (BSUID).
  const target = typeof address === 'string' ? { to: address } : address ?? {};
  const dest = target.to ? { to: target.to } : target.recipient ? { recipient: target.recipient } : null;
  if (!dest) throw new Error('Mensaje sin destinatario: el contacto no tiene teléfono ni BSUID');
  const base = { messaging_product: 'whatsapp', recipient_type: 'individual', ...dest };

  switch (message.type) {
    case 'text':
      return { ...base, type: 'text', text: { body: message.text, preview_url: message.previewUrl ?? false } };

    case 'template':
      return {
        ...base,
        type: 'template',
        template: {
          name: message.template.name,
          language: { code: message.template.language ?? 'es' },
          components: message.template.components ?? [],
        },
      };

    case 'interactive':
      return { ...base, type: 'interactive', interactive: message.interactive };

    case 'image':
    case 'document':
    case 'audio':
    case 'video':
    case 'sticker':
      return { ...base, type: message.type, [message.type]: message.media };

    case 'reaction':
      return { ...base, type: 'reaction', reaction: message.reaction };

    case 'location':
      return { ...base, type: 'location', location: message.location };

    case 'contacts':
      return { ...base, type: 'contacts', contacts: message.contacts };

    default:
      throw new Error(`Tipo de mensaje no soportado: ${message.type}`);
  }
}

/** Envía y devuelve el wamid. Lanza MetaApiError si Meta rechaza. */
export async function sendMessage({ phoneNumberId, accessToken, to, recipient, address, message }) {
  const payload = buildPayload(address ?? (recipient ? { recipient } : { to }), message);
  const data = await graphRequest({
    method: 'POST',
    path: `${phoneNumberId}/messages`,
    timeout: 30000, // v3.4.6: 30 s por intento (antes 20 s) y, si se agota, se reintenta
    accessToken,
    data: payload,
    // v3.4.4: el carrusel de productos sale con una versión reciente de la Graph API.
    apiVersion: isCarousel(message) ? env.META_CAROUSEL_API_VERSION : null,
  });

  return { waMessageId: data?.messages?.[0]?.id ?? null, raw: data, payload };
}

const isCarousel = (message) => message?.type === 'interactive' && message.interactive?.type === 'carousel';

/** Texto de una sola línea: sin saltos de línea, sin asteriscos ni espacios repetidos. */
const unaLinea = (t) => String(t ?? '').replace(/\s*\n+\s*/g, ' ').replace(/[*_~]/g, '').replace(/\s{2,}/g, ' ').trim();

/**
 * Alternativas, en orden, para un carrusel de productos que Meta rechazó (v3.4.5):
 *   1. el mismo carrusel con el texto en una sola línea (los ejemplos de Meta usan texto simple);
 *   2. sin las tarjetas que Meta nombra en el detalle del error (producto no disponible…):
 *      con 2 o más → carrusel; con 1 → tarjeta de producto (el carrusel exige mínimo 2);
 *   3. la misma selección como lista de productos con carrito (product_list).
 * Devuelve [] si el mensaje no es un carrusel de productos.
 */
export function carouselFallbacks(message, err) {
  if (!isCarousel(message)) return [];
  const it = message.interactive;
  const cards = (it.action?.cards ?? []).filter((c) => c?.type === 'product' && c.action?.product_retailer_id);
  if (!cards.length) return [];
  const catalogId = cards[0].action.catalog_id;
  const texto = String(it.body?.text ?? '');
  const simple = unaLinea(texto) || 'Opciones para ti';
  const carrusel = (lista) => ({ type: 'interactive', interactive: { type: 'carousel', body: { text: simple.slice(0, 1024) }, action: { cards: lista.map((c, i) => ({ card_index: i, type: 'product', action: { product_retailer_id: c.action.product_retailer_id, catalog_id: catalogId } })) } } });
  const producto = (c) => ({ type: 'interactive', interactive: { type: 'product', body: { text: simple.slice(0, 1024) }, action: { catalog_id: catalogId, product_retailer_id: c.action.product_retailer_id } } });
  const out = [];
  if (simple !== texto && cards.length >= 2 && cards.length <= 10) out.push({ motivo: 'texto en una sola línea', content: carrusel(cards) });
  const detalle = `${err?.details ?? ''} ${err?.message ?? ''}`;
  const malas = cards.filter((c) => detalle.includes(String(c.action.product_retailer_id)));
  const buenas = cards.filter((c) => !malas.includes(c)).slice(0, 10);
  if (malas.length && buenas.length >= 2) out.push({ motivo: `sin ${malas.length} producto(s) que Meta rechazó`, content: carrusel(buenas) });
  else if (malas.length && buenas.length === 1) out.push({ motivo: 'un solo producto válido: tarjeta de producto', content: producto(buenas[0]) });
  else if (cards.length === 1) out.push({ motivo: 'un solo producto: tarjeta de producto', content: producto(cards[0]) });
  const lista = (buenas.length ? buenas : cards).slice(0, 30);
  out.push({
    motivo: 'lista de productos',
    content: {
      type: 'interactive',
      interactive: {
        type: 'product_list',
        header: { type: 'text', text: 'Opciones para ti 🔎' },
        // v3.4.6: la lista oculta los productos que no se ven en el catálogo (sin foto, agotados, rechazados):
        // no se repite "Encontré N opciones" porque el cliente puede ver menos.
        body: { text: (texto.replace(/^Encontr[ée] \d+ opciones para ti/, 'Mira las opciones para ti') || 'Elige lo que quieras y agrégalo al carrito 🛒').slice(0, 1024) },
        action: { catalog_id: catalogId, sections: [{ title: 'Opciones', product_items: lista.map((c) => ({ product_retailer_id: c.action.product_retailer_id })) }] },
      },
    },
  });
  return out;
}

/** (Compatibilidad v3.4.4) La lista de productos equivalente a un carrusel. */
export function carouselToProductList(message) {
  return carouselFallbacks(message, null).at(-1)?.content ?? null;
}

/** Marca un mensaje entrante como leído (los dos checks azules del cliente). */
export async function markAsRead({ phoneNumberId, accessToken, waMessageId }) {
  return graphRequest({
    method: 'POST',
    path: `${phoneNumberId}/messages`,
    accessToken,
    data: { messaging_product: 'whatsapp', status: 'read', message_id: waMessageId },
  });
}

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
    accessToken,
    data: payload,
    // v3.4.4: el carrusel de productos sale con una versión reciente de la Graph API.
    apiVersion: isCarousel(message) ? env.META_CAROUSEL_API_VERSION : null,
  });

  return { waMessageId: data?.messages?.[0]?.id ?? null, raw: data, payload };
}

const isCarousel = (message) => message?.type === 'interactive' && message.interactive?.type === 'carousel';

/**
 * Respaldo del carrusel de productos: la misma selección como lista de productos con
 * carrito (product_list), que funciona en todas las versiones de la API y de WhatsApp.
 * Devuelve null si el mensaje no es un carrusel de productos.
 */
export function carouselToProductList(message) {
  if (!isCarousel(message)) return null;
  const cards = message.interactive.action?.cards ?? [];
  const products = cards.filter((c) => c?.type === 'product' && c.action?.product_retailer_id);
  if (!products.length) return null;
  const catalogId = products[0].action.catalog_id;
  return {
    type: 'interactive',
    interactive: {
      type: 'product_list',
      header: { type: 'text', text: 'Opciones para ti 🔎' },
      body: { text: String(message.interactive.body?.text ?? 'Elige lo que quieras y agrégalo al carrito 🛒').slice(0, 1024) },
      action: {
        catalog_id: catalogId,
        sections: [{ title: 'Opciones', product_items: products.slice(0, 30).map((c) => ({ product_retailer_id: c.action.product_retailer_id })) }],
      },
    },
  };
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

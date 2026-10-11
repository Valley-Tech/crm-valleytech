/**
 * Constructores de mensajes de WhatsApp en el formato interno del CRM
 * ({ type, text | interactive | template | location | contacts }) que
 * `sendOutbound` → `buildPayload` convierte al JSON de la Cloud API.
 * Aquí se aplican los límites de Meta (3 botones, 10 filas, longitudes) para
 * que la IA no pueda producir un mensaje inválido.
 */

const cut = (s, n) => String(s ?? '').trim().slice(0, n);
export const fmtCop = (n) => `$${Math.round(Number(n) || 0).toLocaleString('es-CO')}`;

export function text(body) {
  return { type: 'text', text: cut(body, 4096) };
}

export function buttons(body, options, { footer, header } = {}) {
  const list = (options ?? []).filter((o) => o && (o.title ?? o.label)).slice(0, 3);
  if (!list.length) return text(body);
  return {
    type: 'interactive',
    interactive: {
      type: 'button',
      ...(header ? { header: { type: 'text', text: cut(header, 60) } } : {}),
      body: { text: cut(body, 1024) },
      ...(footer ? { footer: { text: cut(footer, 60) } } : {}),
      action: { buttons: list.map((o, i) => ({ type: 'reply', reply: { id: cut(o.id ?? `opt:${i + 1}`, 256), title: cut(o.title ?? o.label, 20) } })) },
    },
  };
}

export function list(body, { button = 'Ver opciones', sections = [], header, footer } = {}) {
  const secs = [];
  let total = 0;
  for (const s of sections) {
    const rows = [];
    for (const r of s.rows ?? []) {
      if (total >= 10) break;
      rows.push({ id: cut(r.id, 200), title: cut(r.title, 24), ...(r.description ? { description: cut(r.description, 72) } : {}) });
      total += 1;
    }
    if (rows.length) secs.push({ title: cut(s.title ?? 'Opciones', 24), rows });
  }
  if (!secs.length) return text(body);
  return {
    type: 'interactive',
    interactive: {
      type: 'list',
      ...(header ? { header: { type: 'text', text: cut(header, 60) } } : {}),
      body: { text: cut(body, 1024) },
      ...(footer ? { footer: { text: cut(footer, 60) } } : {}),
      action: { button: cut(button, 20), sections: secs },
    },
  };
}

/** Un producto del catálogo de WhatsApp (foto, nombre y precio los pone WhatsApp). */
export function product(catalogId, retailerId, { body, footer } = {}) {
  return {
    type: 'interactive',
    interactive: {
      type: 'product',
      ...(body ? { body: { text: cut(body, 1024) } } : {}),
      ...(footer ? { footer: { text: cut(footer, 60) } } : {}),
      action: { catalog_id: String(catalogId), product_retailer_id: String(retailerId) },
    },
  };
}

/** Varios productos (hasta 30, en secciones) con carrito nativo de WhatsApp. */
export function productList(catalogId, items, { header = 'Productos', body = 'Toca un producto para verlo 👇', footer, sectionTitle = 'Productos' } = {}) {
  const ids = [...new Set((items ?? []).map((i) => String(i.id ?? i)).filter(Boolean))].slice(0, 30);
  if (!ids.length) return text(body);
  return {
    type: 'interactive',
    interactive: {
      type: 'product_list',
      header: { type: 'text', text: cut(header, 60) },
      body: { text: cut(body, 1024) },
      ...(footer ? { footer: { text: cut(footer, 60) } } : {}),
      action: { catalog_id: String(catalogId), sections: [{ title: cut(sectionTitle, 24), product_items: ids.map((id) => ({ product_retailer_id: id })) }] },
    },
  };
}

/** Botón "Ver catálogo" sobre todo el catálogo (mensaje de sesión). */
export function catalogMessage(body = 'Mira nuestro catálogo completo 🛍️', { footer, thumbnailRetailerId } = {}) {
  return {
    type: 'interactive',
    interactive: {
      type: 'catalog_message',
      body: { text: cut(body, 1024) },
      ...(footer ? { footer: { text: cut(footer, 60) } } : {}),
      action: { name: 'catalog_message', ...(thumbnailRetailerId ? { parameters: { thumbnail_product_retailer_id: String(thumbnailRetailerId) } } : {}) },
    },
  };
}

/** Plantilla con botón de catálogo (la `catalogos_productos` de los bots). */
export function catalogTemplate({ name = 'catalogos_productos', language = 'Es_Co' } = {}) {
  return { type: 'template', template: { name, language, components: [{ type: 'button', sub_type: 'CATALOG', index: 0 }] } };
}

export function template({ name, language = 'es', components = [] }) {
  return { type: 'template', template: { name, language, components } };
}

export function flow({ flowId, flowToken, cta = 'Abrir', header, body = 'Haz clic aquí 👇', footer, screen, data, mode = 'published' }) {
  return {
    type: 'interactive',
    interactive: {
      type: 'flow',
      ...(header ? { header: { type: 'text', text: cut(header, 60) } } : {}),
      body: { text: cut(body, 1024) },
      ...(footer ? { footer: { text: cut(footer, 60) } } : {}),
      action: {
        name: 'flow',
        parameters: {
          flow_message_version: '3',
          flow_id: String(flowId),
          flow_token: flowToken,
          flow_cta: cut(cta, 20),
          ...(mode === 'draft' ? { mode: 'draft' } : {}),
          ...(screen ? { flow_action: 'navigate', flow_action_payload: { screen, ...(data ? { data } : {}) } } : {}),
        },
      },
    },
  };
}

export function ctaUrl(body, { url, buttonText = 'Abrir', header, footer }) {
  return {
    type: 'interactive',
    interactive: {
      type: 'cta_url',
      ...(header ? { header: { type: 'text', text: cut(header, 60) } } : {}),
      body: { text: cut(body, 1024) },
      ...(footer ? { footer: { text: cut(footer, 60) } } : {}),
      action: { name: 'cta_url', parameters: { display_text: cut(buttonText, 20), url } },
    },
  };
}

/**
 * Botón "Compartir número" de WhatsApp (REQUEST_CONTACT_INFO). Para clientes que
 * escriben con @usuario sin mostrar su número: si lo tocan, llega un webhook de
 * contacto con su teléfono y el CRM lo guarda en el contacto.
 */
export function requestContactInfo(body = 'Para continuar, compártenos tu número de celular tocando el botón 👇') {
  return { type: 'interactive', interactive: { type: 'request_contact_info', body: { text: body.slice(0, 1024) }, action: { name: 'request_contact_info' } } };
}

export function location({ latitude, longitude, name, address }) {
  return { type: 'location', location: { latitude, longitude, name: cut(name, 100), address: cut(address, 200) } };
}

export function contact({ name, phone, email, url, company }) {
  const digits = String(phone ?? '').replace(/\D/g, '');
  return {
    type: 'contacts',
    contacts: [
      {
        name: { formatted_name: cut(name, 100), first_name: cut(name, 100) },
        ...(company ? { org: { company: cut(company, 100) } } : {}),
        phones: digits ? [{ phone: `+${digits}`, wa_id: digits, type: 'WORK' }] : [],
        ...(email ? { emails: [{ email, type: 'WORK' }] } : {}),
        ...(url ? { urls: [{ url, type: 'WORK' }] } : {}),
      },
    ],
  };
}

/** Texto plano de un mensaje (para historial, trazas y la consola de prueba). */
export function describe(msg) {
  if (!msg) return '';
  if (msg.type === 'text') return msg.text;
  if (msg.type === 'template') return `[plantilla ${msg.template?.name}]`;
  if (msg.type === 'location') return `[ubicación: ${msg.location?.name ?? ''}]`;
  if (msg.type === 'interactive' && msg.interactive?.type === 'request_contact_info') return `[botón Compartir número] ${msg.interactive.body?.text ?? ''}`;
  if (msg.type === 'contacts') return `[contacto: ${msg.contacts?.[0]?.name?.formatted_name ?? ''}]`;
  const i = msg.interactive;
  if (!i) return `[${msg.type}]`;
  const body = i.body?.text ?? '';
  switch (i.type) {
    case 'button': return `${body}\n${(i.action?.buttons ?? []).map((b) => `[${b.reply.title}]`).join(' ')}`;
    case 'list': return `${body}\n${(i.action?.sections ?? []).flatMap((s) => s.rows.map((r) => `• ${r.title}${r.description ? ` — ${r.description}` : ''}`)).join('\n')}`;
    case 'product': return `[producto ${i.action?.product_retailer_id}] ${body}`;
    case 'product_list': return `[${(i.action?.sections ?? []).reduce((n, s) => n + s.product_items.length, 0)} productos] ${body}`;
    case 'catalog_message': return `[ver catálogo] ${body}`;
    case 'flow': return `[flow ${i.action?.parameters?.flow_id}: ${i.action?.parameters?.flow_cta}] ${body}`;
    case 'cta_url': return `[${i.action?.parameters?.display_text} → ${i.action?.parameters?.url}] ${body}`;
    default: return body || `[${i.type}]`;
  }
}

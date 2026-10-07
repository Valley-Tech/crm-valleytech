import logger from '../lib/logger.js';
import { shortlist } from '../ai/products.js';
import { answer as knowledgeAnswer, aiReadiness } from '../ai/knowledge.js';
import { isWithinServiceWindow } from '../services/conversations.js';
import * as M from './messages.js';
import { createOrder, lastOrder, summaryText, statusLabel } from './orders.js';

/**
 * Herramientas que la IA puede invocar (function calling). Cada una tiene:
 *  - su declaración para Gemini (nombre, descripción, parámetros), y
 *  - su ejecutor, que valida los argumentos contra la configuración y el
 *    catálogo reales, encola el mensaje de WhatsApp y devuelve a la IA un
 *    resultado corto. La IA nunca arma el JSON de WhatsApp: lo arma el CRM.
 */

const S = (description, extra = {}) => ({ type: 'STRING', description, ...extra });
const I = (description) => ({ type: 'INTEGER', description });

export function declarations(ctx) {
  const t = ctx.cfg.tools;
  const caps = ctx.caps;
  const list = [];

  list.push({
    name: 'buscar_producto',
    description: 'Busca en el catálogo real del negocio. Úsala SIEMPRE antes de afirmar que un producto existe o decir un precio. Devuelve los productos que coinciden (id, nombre, precio, categoría) o ninguno.',
    parameters: { type: 'OBJECT', properties: { consulta: S('Lo que busca el cliente, en pocas palabras (ej. "casco moto", "tenis blancos talla 38").'), limite: I('Máximo de resultados (1–10). Por defecto 5.') }, required: ['consulta'] },
  });
  if (t.product && caps.product) {
    list.push({
      name: 'enviar_producto',
      description: 'Envía la tarjeta de UN producto del catálogo de WhatsApp (foto, nombre y precio) con un texto tuyo. Solo con ids devueltos por buscar_producto.',
      parameters: { type: 'OBJECT', properties: { id: S('id del producto (product_retailer_id) devuelto por buscar_producto'), texto: S('Frase corta y cálida que acompaña la tarjeta (máx. 300 caracteres).') }, required: ['id'] },
    });
  }
  if (t.productList && caps.product) {
    list.push({
      name: 'enviar_productos',
      description: 'Envía una lista de VARIOS productos del catálogo (2 a 30) con carrito de WhatsApp. Úsala cuando haya más de una opción. Solo con ids de buscar_producto.',
      parameters: { type: 'OBJECT', properties: { ids: { type: 'ARRAY', items: { type: 'STRING' }, description: 'ids de los productos' }, titulo: S('Encabezado corto (máx. 60).'), texto: S('Texto de presentación (máx. 300).') }, required: ['ids'] },
    });
  }
  if (t.catalog && caps.catalog) {
    list.push({
      name: 'enviar_catalogo',
      description: 'Envía el botón "Ver catálogo" con el catálogo completo del negocio. Úsala cuando el cliente pida ver productos en general, el catálogo, precios en general o "qué venden".',
      parameters: { type: 'OBJECT', properties: { texto: S('Frase corta que lo acompaña (opcional).') } },
    });
  }
  if (t.buttons) {
    list.push({
      name: 'enviar_botones',
      description: 'Envía un mensaje con hasta 3 botones de respuesta rápida para que el cliente elija (sí/no, opciones, siguiente paso). El texto va en el mismo mensaje.',
      parameters: { type: 'OBJECT', properties: { texto: S('Texto del mensaje (máx. 1024).'), opciones: { type: 'ARRAY', items: { type: 'STRING' }, description: '1 a 3 títulos de botón, máx. 20 caracteres cada uno.' } }, required: ['texto', 'opciones'] },
    });
  }
  if (t.list) {
    list.push({
      name: 'enviar_lista',
      description: 'Envía un menú desplegable de hasta 10 opciones (cuando hay más de 3 opciones o conviene una descripción por opción).',
      parameters: { type: 'OBJECT', properties: { texto: S('Texto del mensaje.'), boton: S('Texto del botón que abre la lista (máx. 20).'), filas: { type: 'ARRAY', items: { type: 'OBJECT', properties: { titulo: S('máx. 24 caracteres'), descripcion: S('máx. 72 caracteres, opcional') }, required: ['titulo'] } } }, required: ['texto', 'filas'] },
    });
  }
  list.push({
    name: 'iniciar_pedido',
    description: 'Inicia el pedido cuando el cliente YA decidió comprar productos concretos (con ids de buscar_producto y cantidades). El CRM pide los datos de envío y el pago por su propio flujo; tú no los pidas.',
    parameters: { type: 'OBJECT', properties: { items: { type: 'ARRAY', items: { type: 'OBJECT', properties: { id: S('id del producto'), cantidad: I('cantidad (1–20)') }, required: ['id'] } } }, required: ['items'] },
  });
  list.push({
    name: 'estado_pedido',
    description: 'Consulta el último pedido del cliente (código, productos, total, estado de pago y enlace de pago si está pendiente).',
  });
  if (t.knowledge && ctx.knowledgeReady) {
    list.push({
      name: 'consultar_conocimiento',
      description: 'Busca en los documentos, el sitio web y las políticas del negocio cargados en el CRM. Úsala para preguntas de políticas, envíos, garantías, tallas, servicios o cualquier dato que no esté en tu instrucción.',
      parameters: { type: 'OBJECT', properties: { pregunta: S('La pregunta, completa y clara.') }, required: ['pregunta'] },
    });
  }
  if (t.location && caps.location) list.push({ name: 'enviar_ubicacion', description: 'Envía la ubicación del local en el mapa.' });
  if (t.contact && caps.contact) list.push({ name: 'enviar_contacto', description: 'Envía la tarjeta de contacto del negocio (teléfono del asesor).' });
  if (t.handoff) {
    list.push({
      name: 'pasar_a_asesor',
      description: 'Pausa el chatbot y avisa al equipo humano. Úsala si el cliente lo pide, si está molesto, si hay una queja o reclamo, o si no puedes resolver algo importante (pagos, cambios, garantías).',
      parameters: { type: 'OBJECT', properties: { motivo: S('Motivo corto para el equipo.') }, required: ['motivo'] },
    });
  }
  list.push({ name: 'mostrar_menu', description: 'Envía el menú principal con botones (catálogo, preguntar, asesor).' });
  // Gemini rechaza un esquema OBJECT sin propiedades ("properties: should be non-empty"):
  // las herramientas sin argumentos van sin `parameters`.
  return [{ functionDeclarations: list.map((d) => (d.parameters && !Object.keys(d.parameters.properties ?? {}).length ? { name: d.name, description: d.description } : d)) }];
}

// ---------------------------------------------------------------------------
//  Ejecutores
// ---------------------------------------------------------------------------

const arr = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);
const str = (v, n = 1024) => String(v ?? '').trim().slice(0, n);

export async function execute(ctx, name, args = {}) {
  const started = Date.now();
  const record = { name, args, ok: true, ms: 0 };
  try {
    const fn = EXECUTORS[name];
    if (!fn) throw new Error(`herramienta desconocida: ${name}`);
    const result = await fn(ctx, args ?? {});
    record.ms = Date.now() - started;
    record.result = typeof result === 'string' ? result : result?.resumen ?? JSON.stringify(result).slice(0, 200);
    ctx.toolLog.push(record);
    return result;
  } catch (err) {
    record.ok = false;
    record.error = err.message;
    record.ms = Date.now() - started;
    ctx.toolLog.push(record);
    logger.warn({ tool: name, err: err.message, botId: ctx.bot.id }, 'Herramienta del agente falló');
    return { error: err.message };
  }
}

const EXECUTORS = {
  async buscar_producto(ctx, { consulta, limite }) {
    const products = await ctx.products();
    if (!products.length) return { items: [], none: true, nota: 'Este negocio no tiene catálogo cargado en el CRM; responde con el conocimiento general y ofrece pasar a un asesor si preguntan por un producto concreto.' };
    const max = Math.max(1, Math.min(10, Number(limite) || 5));
    const items = shortlist(products, str(consulta, 200), max).map((p) => ({ id: String(p.id), nombre: p.name, precio: p.price ?? null, categoria: p.category ?? null }));
    if (!items.length) {
      const cats = [...new Set(products.map((p) => p.category).filter(Boolean))].slice(0, 12);
      return { items: [], none: true, categorias: cats, nota: 'No hay coincidencias. Dile al cliente que no lo tenemos y sugiere categorías o el catálogo.' };
    }
    return { items, resumen: `${items.length} coincidencias` };
  },

  async enviar_producto(ctx, { id, texto }) {
    const product = await findProduct(ctx, id);
    ctx.queue(M.product(ctx.cfg.catalog.catalogId, product.id, { body: str(texto, 300) || `*${product.name}*${product.price != null ? ` · ${M.fmtCop(product.price)}` : ''}` }));
    return { ok: true, enviado: `tarjeta de ${product.name}`, resumen: `producto ${product.name}` };
  },

  async enviar_productos(ctx, { ids, titulo, texto }) {
    const products = await ctx.products();
    const byId = new Map(products.map((p) => [String(p.id), p]));
    const valid = [...new Set(arr(ids).map(String))].filter((id) => byId.has(id)).slice(0, 30);
    if (!valid.length) throw new Error('ninguno de los ids existe en el catálogo');
    if (valid.length === 1) return EXECUTORS.enviar_producto(ctx, { id: valid[0], texto });
    ctx.queue(M.productList(ctx.cfg.catalog.catalogId, valid, { header: str(titulo, 60) || 'Productos', body: str(texto, 300) || 'Toca un producto para verlo y agregarlo al carrito 🛒', sectionTitle: 'Productos' }));
    return { ok: true, enviado: `lista de ${valid.length} productos`, resumen: `${valid.length} productos` };
  },

  async enviar_catalogo(ctx, { texto }) {
    const inWindow = isWithinServiceWindow(ctx.conversation);
    if (ctx.cfg.catalog.useCatalogMessage && inWindow) {
      ctx.queue(M.catalogMessage(str(texto, 300) || 'Mira nuestro catálogo completo 🛍️'));
    } else {
      if (!ctx.cfg.catalog.template?.name) throw new Error('no hay plantilla de catálogo configurada');
      if (texto) ctx.queue(M.text(str(texto, 600)));
      ctx.queue(M.catalogTemplate(ctx.cfg.catalog.template));
    }
    return { ok: true, enviado: 'botón Ver catálogo', resumen: 'catálogo' };
  },

  async enviar_botones(ctx, { texto, opciones }) {
    const opts = arr(opciones).map((o) => (typeof o === 'string' ? o : o?.titulo ?? o?.title)).filter(Boolean).slice(0, 3);
    if (!opts.length) throw new Error('faltan opciones');
    ctx.queue(M.buttons(str(texto), opts.map((title, i) => ({ id: `ai:${i + 1}:${str(title, 20)}`, title }))));
    return { ok: true, enviado: `botones: ${opts.join(' | ')}`, resumen: 'botones' };
  },

  async enviar_lista(ctx, { texto, boton, filas }) {
    const rows = arr(filas).map((r, i) => ({ id: `ai:${i + 1}:${str(r?.titulo ?? r?.title, 24)}`, title: r?.titulo ?? r?.title, description: r?.descripcion ?? r?.description })).filter((r) => r.title).slice(0, 10);
    if (!rows.length) throw new Error('faltan filas');
    ctx.queue(M.list(str(texto), { button: str(boton, 20) || 'Ver opciones', sections: [{ title: 'Opciones', rows }] }));
    return { ok: true, enviado: `lista de ${rows.length} opciones`, resumen: 'lista' };
  },

  async iniciar_pedido(ctx, { items }) {
    const products = await ctx.products();
    const byId = new Map(products.map((p) => [String(p.id), p]));
    const lines = arr(items).map((it) => ({ p: byId.get(String(it?.id)), qty: Math.max(1, Math.min(20, Number(it?.cantidad) || 1)) })).filter((x) => x.p);
    if (!lines.length) throw new Error('ningún id válido');
    const order = await createOrder({
      tenantId: ctx.tenantId,
      bot: ctx.bot,
      conversation: ctx.conversation,
      contact: ctx.contact,
      items: lines.map(({ p, qty }) => ({ id: String(p.id), name: p.name, qty, price: Number(p.price) || 0, currency: 'COP' })),
      source: 'conversational',
    });
    ctx.order = order;
    ctx.startCheckout = true;
    return { ok: true, pedido: order.code, total: order.total, resumen: `pedido ${order.code}`, nota: 'El CRM ya está pidiendo los datos de envío/pago. No los pidas tú; solo confirma brevemente.' };
  },

  async estado_pedido(ctx) {
    const order = await lastOrder(ctx.conversation.id);
    if (!order) return { none: true, nota: 'El cliente no tiene pedidos en este chat.' };
    return { codigo: order.code, estado: statusLabel(order), total: order.total, detalle: summaryText(order), enlacePago: order.status === 'pending_payment' ? order.paymentUrl : null, resumen: `${order.code} ${order.status}` };
  },

  async consultar_conocimiento(ctx, { pregunta }) {
    const readiness = await aiReadiness(ctx.bot);
    if (!readiness.ready) return { none: true, nota: 'No hay base de conocimiento lista.' };
    const r = await knowledgeAnswer({ bot: ctx.bot, text: str(pregunta, 1000), history: [] });
    return { respuesta: r.text, fuentes: r.sources ?? [], resumen: 'conocimiento' };
  },

  async enviar_ubicacion(ctx) {
    const l = ctx.cfg.location;
    ctx.queue(M.location({ latitude: l.latitude, longitude: l.longitude, name: l.name, address: l.address }));
    return { ok: true, enviado: 'ubicación', resumen: 'ubicación' };
  },

  async enviar_contacto(ctx) {
    const c = ctx.cfg.contact;
    ctx.queue(M.contact({ name: c.name || ctx.cfg.persona.businessName, phone: c.phone, email: c.email, url: c.url, company: ctx.cfg.persona.businessName }));
    return { ok: true, enviado: 'contacto', resumen: 'contacto' };
  },

  async pasar_a_asesor(ctx, { motivo }) {
    ctx.handoff = str(motivo, 200) || 'solicitado por el cliente';
    return { ok: true, nota: 'El chatbot quedará en pausa y el equipo avisado. Despídete con una frase corta diciendo que una persona lo atenderá por aquí.', resumen: 'asesor' };
  },

  async mostrar_menu(ctx) {
    ctx.queue(M.buttons('¿Qué quieres hacer? 👇', ctx.cfg.welcome.menu));
    return { ok: true, enviado: 'menú', resumen: 'menú' };
  },
};

async function findProduct(ctx, id) {
  const products = await ctx.products();
  const product = products.find((p) => String(p.id) === String(id));
  if (!product) throw new Error(`el id ${id} no existe en el catálogo; usa buscar_producto`);
  if (!ctx.cfg.catalog.catalogId) throw new Error('no hay catalog_id configurado: describe el producto en texto');
  return product;
}

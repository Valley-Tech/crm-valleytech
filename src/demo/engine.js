import prisma from '../lib/prisma.js';
import logger from '../lib/logger.js';
import { sendOutbound } from '../services/messaging.js';
import { pauseBot } from '../services/conversations.js';
import { generateText, defaultProvider } from '../agent/llm.js';
import { shortlist, normalize } from '../ai/products.js';
import { VERTICALS } from './verticals.js';

/**
 * Motor del chatbot demo. Corre dentro del CRM sobre la "línea de demos"
 * (Tenant.settings.demoIntegrationId). Cuando llega un mensaje a ese número:
 *   1. se busca el DemoBot cuyo ownerPhone sea el remitente;
 *   2. si no hay, se contesta una sola vez que esta es la línea de demos;
 *   3. si hay, se atiende con la lógica de su vertical (menús, búsqueda,
 *      carrito, pedido/reserva, preguntas con IA) guardando el estado en
 *      conversation.botState.demo.
 * Los envíos salen por sendOutbound con source 'bot' (se ven en la bandeja).
 */

const NOTICE_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_LIST_ROWS = 10;
const fmt = (n) => `$${Math.round(Number(n) || 0).toLocaleString('es-CO')}`;
const digits = (s) => String(s ?? '').replace(/\D/g, '');

export async function demoIntegrationIdFor(tenant) {
  const settings = tenant?.settings ?? (await prisma.tenant.findUnique({ where: { id: tenant?.id }, select: { settings: true } }))?.settings;
  return settings?.demoIntegrationId ?? null;
}

export async function isDemoLine(integration) {
  const tenant = integration.tenant ?? (await prisma.tenant.findUnique({ where: { id: integration.tenantId }, select: { id: true, settings: true } }));
  const id = await demoIntegrationIdFor(tenant);
  return Boolean(id) && id === integration.id;
}

export async function findDemoForPhone(tenantId, waId) {
  // Clientes con @usuario sin número visible llegan con BSUID ("CO.1349…"): no es un teléfono.
  if (/^[A-Z]{2}\./.test(String(waId ?? ''))) return null;
  const phone = digits(waId);
  if (!phone) return null;
  // Tolerante al 57: el dueño pudo registrar "3161234567" y Meta manda "573161234567".
  const candidates = [phone, phone.replace(/^57/, ''), `57${phone}`];
  const demo = await prisma.demoBot.findFirst({ where: { tenantId, ownerPhone: { in: candidates }, status: 'active' }, orderBy: { createdAt: 'desc' } });
  if (!demo) return null;
  if (demo.activeUntil < new Date()) {
    await prisma.demoBot.update({ where: { id: demo.id }, data: { status: 'expired' } });
    return null;
  }
  return demo;
}

/** Punto de entrada desde el procesador de webhooks. */
export async function handleDemoInbound({ tenantId, integration, conversation, contact, message, incoming }) {
  const demo = await findDemoForPhone(tenantId, contact.waId);
  const send = (msg) => sendOutbound({ tenantId, conversationId: conversation.id, message: msg, source: 'bot' }).catch((err) => logger.warn({ err: err.message }, 'Demo: no se pudo enviar'));

  if (!demo) {
    const last = conversation.botState?.demoNoticeAt ? new Date(conversation.botState.demoNoticeAt).getTime() : 0;
    if (Date.now() - last > NOTICE_COOLDOWN_MS) {
      await send({ type: 'text', text: 'Hola 👋 Este número es la línea de demostraciones de *ValleyTech*. Para probar tu chatbot, actívalo desde tu CRM (Bienvenida → Chatbot demo) con el mismo número de WhatsApp que registraste. ¿Quieres saber más? Escríbenos al +57 322 543 5157.' });
      await prisma.conversation.update({ where: { id: conversation.id }, data: { botState: { ...(conversation.botState ?? {}), demoNoticeAt: new Date().toISOString() } } });
    }
    return { handled: false };
  }

  const ctx = {
    demo,
    vertical: VERTICALS[demo.vertical] ?? VERTICALS.restaurant,
    profile: demo.profile ?? {},
    state: conversation.botState?.demo ?? { step: 'start', cart: [] },
    contact,
    text: (message.text ?? '').trim(),
    replyId: incoming?.interactive?.button_reply?.id ?? incoming?.interactive?.list_reply?.id ?? null,
    replies: [],
    nextState: null,
    orders: [],
    handoff: false,
  };
  ctx.reply = (msg) => ctx.replies.push(typeof msg === 'string' ? { type: 'text', text: msg } : msg);

  try {
    await route(ctx);
  } catch (err) {
    logger.error({ err: err.message, demoId: demo.id }, 'Demo: error en el flujo');
    ctx.reply('Ups, algo falló de mi lado 🙈. Escribe *menú* para volver a empezar.');
    ctx.nextState = { step: 'menu', cart: ctx.state.cart ?? [] };
  }

  for (const msg of ctx.replies) await send(msg);

  const stats = demo.stats ?? { messages: 0, orders: [] };
  stats.messages = (stats.messages ?? 0) + 1;
  if (ctx.orders.length) stats.orders = [...(stats.orders ?? []), ...ctx.orders].slice(-20);
  await prisma.demoBot.update({ where: { id: demo.id }, data: { lastInboundAt: new Date(), stats } });
  await prisma.conversation.update({ where: { id: conversation.id }, data: { botState: { ...(conversation.botState ?? {}), demo: ctx.nextState ?? ctx.state } } });
  if (ctx.handoff) await pauseBot({ tenantId, conversationId: conversation.id, minutes: 30, reason: 'bot_handoff' }).catch(() => {});
  return { handled: true, replies: ctx.replies.length };
}

// ---------------------------------------------------------------------------
//  Flujo
// ---------------------------------------------------------------------------

const GREETINGS = /^(hola|buenas|buenos dias|buenos días|buenas tardes|buenas noches|hey|hi|inicio|empezar|menu|menú|volver|0)\b/i;

async function route(ctx) {
  const { state } = ctx;
  const t = normalize(ctx.text);
  const id = ctx.replyId;

  if (!t && !id) { ctx.reply('Recibí tu mensaje 😊 Escribe *menú* para ver las opciones.'); return; }
  if (GREETINGS.test(ctx.text) || id === 'menu') return showMenu(ctx, { greet: /^(hola|buen|hey|hi)/i.test(ctx.text) });

  // 1) Ids explícitos de botones y listas (tienen prioridad sobre el texto del título).
  if (id && ctx.vertical.menu.some((m) => m.id === id)) return handleOption(ctx, id);
  if (id?.startsWith('item:')) return addItem(ctx, id.slice(5));
  if (id?.startsWith('cat:')) return listCategory(ctx, id.slice(4));
  if (id?.startsWith('qty:')) return setQty(ctx, id.slice(4));
  if (id === 'cart') return showCart(ctx);
  if (id === 'checkout') return startCheckout(ctx);
  if (id === 'more') return showMenu(ctx, {});
  if (id === 'confirm') return confirmOrder(ctx);
  if (id === 'cancel') { ctx.nextState = { step: 'menu', cart: [] }; ctx.reply('Listo, cancelé el pedido. Cuando quieras empezamos de nuevo 😊'); return showMenu(ctx, {}); }
  if (id === 'reserve_yes') return confirmReservation(ctx);

  // 2) Texto libre que nombra una opción del menú ("quiero pedir", "reservar", "asesor"…),
  //    salvo cuando el flujo espera un dato (dirección, cantidad, pregunta…).
  const waitingInput = ['search', 'ask', 'qty', 'checkout_address', 'checkout_payment', 'reserve_people', 'reserve_when', 'track'].includes(state.step);
  if (!id && !waitingInput) {
    const option = menuOptionFromText(ctx, t);
    if (option) return handleOption(ctx, option);
  }

  switch (state.step) {
    case 'search': return search(ctx, ctx.text);
    case 'ask': return ask(ctx, ctx.text);
    case 'qty': return setQty(ctx, ctx.text);
    case 'checkout_address': return checkoutAddress(ctx, ctx.text);
    case 'checkout_payment': return checkoutPayment(ctx, ctx.text);
    case 'reserve_people': return reservePeople(ctx, ctx.text);
    case 'reserve_when': return reserveWhen(ctx, ctx.text);
    case 'track': return track(ctx, ctx.text);
    case 'confirm':
      if (/^(si|sí|ok|dale|confirmo|listo|de una)/.test(t)) return confirmOrder(ctx);
      if (/^(no|cancel)/.test(t)) { ctx.nextState = { step: 'menu', cart: [] }; ctx.reply('Listo, cancelé el pedido.'); return showMenu(ctx, {}); }
      break;
    case 'reserve_confirm':
      if (/^(si|sí|ok|dale|confirmo|listo)/.test(t)) return confirmReservation(ctx);
      if (/^(no|cancel)/.test(t)) { ctx.reply('Listo, no reservé nada.'); return showMenu(ctx, {}); }
      break;
    default: break;
  }

  // Texto libre: ¿coincide con algún producto? Si no, responde la IA (o una FAQ).
  const matches = shortlist(ctx.profile.items ?? [], ctx.text, 5);
  if (matches.length) return offerItems(ctx, matches, `Esto encontré para "${ctx.text}":`);
  return ask(ctx, ctx.text);
}

function menuOptionFromText(ctx, t) {
  if (/\b(carta|menu|catalogo|productos|ver)\b/.test(t)) return ctx.vertical.menu.find((m) => m.id === 'browse') ? 'browse' : 'search';
  if (/\b(pedir|pedido|ordenar|comprar)\b/.test(t)) return ctx.vertical.menu.some((m) => m.id === 'order') ? 'order' : 'browse';
  if (/\b(reserv)/.test(t) && ctx.vertical.code === 'restaurant') return 'reserve';
  if (/\b(buscar|busco|tienen|hay)\b/.test(t) && ctx.vertical.menu.some((m) => m.id === 'search')) return 'search';
  if (/\b(carrito|mi pedido)\b/.test(t)) return 'cart';
  if (/\b(asesor|persona|humano|alguien)\b/.test(t)) return 'human';
  if (/\b(estado|rastrear|seguimiento|donde va|dónde va)\b/.test(t) && ctx.vertical.code === 'ecommerce') return 'track';
  return null;
}

function showMenu(ctx, { greet }) {
  const v = ctx.vertical;
  if (greet) ctx.reply(v.greeting(ctx.demo));
  const rows = v.menu.map((m) => ({ id: m.id, title: m.title.slice(0, 24) }));
  ctx.reply({
    type: 'interactive',
    interactive: {
      type: 'list',
      body: { text: '¿Qué quieres hacer? Elige una opción 👇' },
      footer: { text: 'Chatbot demo · ValleyTech' },
      action: { button: 'Opciones', sections: [{ title: ctx.demo.businessName.slice(0, 24), rows }] },
    },
  });
  ctx.nextState = { step: 'menu', cart: ctx.state.cart ?? [] };
}

async function handleOption(ctx, option) {
  switch (option) {
    case 'browse': return listCategories(ctx);
    case 'order': return listCategories(ctx, 'Elige una categoría y arma tu pedido 🛵');
    case 'search': ctx.reply(`Escríbeme qué ${ctx.vertical.itemWord} buscas (por ejemplo: "${ctx.profile.items?.[0]?.name?.split(' ')[0] ?? 'algo'}").`); ctx.nextState = { ...ctx.state, step: 'search' }; return;
    case 'cart': return showCart(ctx);
    case 'ask': ctx.reply('Claro, pregúntame lo que quieras sobre el negocio: horarios, envíos, precios, recomendaciones… 🤖'); ctx.nextState = { ...ctx.state, step: 'ask' }; return;
    case 'human': ctx.reply('Te paso con una persona del equipo 🙋. En la versión real, el chatbot se pausa y tu asesor responde desde la bandeja del CRM; cuando termine, el bot vuelve solo. (En el demo, escribe *menú* para seguir.)'); ctx.handoff = true; ctx.nextState = { ...ctx.state, step: 'menu' }; return;
    case 'reserve': ctx.reply('¡Con gusto! ¿Para cuántas personas es la reserva?'); ctx.nextState = { ...ctx.state, step: 'reserve_people', reservation: {} }; return;
    case 'track': ctx.reply('Escríbeme el número de tu pedido (por ejemplo DEMO-1234) y te digo en qué va 📦'); ctx.nextState = { ...ctx.state, step: 'track' }; return;
    default: return showMenu(ctx, {});
  }
}

function listCategories(ctx, intro) {
  const cats = (ctx.profile.categories ?? []).filter((c) => (ctx.profile.items ?? []).some((i) => i.category === c)).slice(0, MAX_LIST_ROWS);
  if (!cats.length) return offerItems(ctx, (ctx.profile.items ?? []).slice(0, MAX_LIST_ROWS), `Esto es ${ctx.vertical.catalogWord}:`);
  ctx.reply({
    type: 'interactive',
    interactive: {
      type: 'list',
      body: { text: intro ?? `Mira ${ctx.vertical.catalogWord} por categoría 👇` },
      action: { button: 'Categorías', sections: [{ title: 'Categorías', rows: cats.map((c) => ({ id: `cat:${c}`, title: c.slice(0, 24), description: `${(ctx.profile.items ?? []).filter((i) => i.category === c).length} ${ctx.vertical.itemsWord}` })) }] },
    },
  });
  ctx.nextState = { ...ctx.state, step: 'browse' };
}

function listCategory(ctx, cat) {
  const items = (ctx.profile.items ?? []).filter((i) => i.category === cat);
  if (!items.length) return listCategories(ctx);
  return offerItems(ctx, items, `*${cat}* — toca uno para agregarlo:`);
}

function offerItems(ctx, items, intro) {
  const rows = items.slice(0, MAX_LIST_ROWS).map((i) => ({ id: `item:${i.id}`, title: i.name.slice(0, 24), description: `${fmt(i.price)}${i.description ? ` · ${i.description}` : ''}`.slice(0, 72) }));
  ctx.reply({
    type: 'interactive',
    interactive: { type: 'list', body: { text: intro }, action: { button: 'Ver opciones', sections: [{ title: ctx.vertical.itemsWord[0].toUpperCase() + ctx.vertical.itemsWord.slice(1), rows }] } },
  });
  ctx.nextState = { ...ctx.state, step: 'browse' };
}

function addItem(ctx, itemId) {
  const item = (ctx.profile.items ?? []).find((i) => i.id === itemId);
  if (!item) return showMenu(ctx, {});
  ctx.reply({
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: `*${item.name}* · ${fmt(item.price)}${item.description ? `\n${item.description}` : ''}\n\n¿Cuántas unidades?` },
      action: { buttons: [1, 2, 3].map((n) => ({ type: 'reply', reply: { id: `qty:${n}`, title: `${n}` } })) },
    },
  });
  ctx.nextState = { ...ctx.state, step: 'qty', pendingItem: item.id };
}

function setQty(ctx, raw) {
  const qty = Math.max(1, Math.min(20, parseInt(String(raw).replace(/\D/g, ''), 10) || 1));
  const item = (ctx.profile.items ?? []).find((i) => i.id === ctx.state.pendingItem);
  if (!item) return showMenu(ctx, {});
  const cart = [...(ctx.state.cart ?? [])];
  const existing = cart.find((c) => c.id === item.id);
  if (existing) existing.qty += qty; else cart.push({ id: item.id, name: item.name, price: item.price, qty });
  ctx.reply({
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: `Agregué *${qty} × ${item.name}* 🛒\nSubtotal: ${fmt(cart.reduce((s, c) => s + c.price * c.qty, 0))}` },
      action: { buttons: [{ type: 'reply', reply: { id: 'more', title: 'Seguir pidiendo' } }, { type: 'reply', reply: { id: 'checkout', title: 'Finalizar pedido' } }, { type: 'reply', reply: { id: 'cart', title: 'Ver carrito' } }] },
    },
  });
  ctx.nextState = { ...ctx.state, step: 'menu', cart, pendingItem: null };
}

function showCart(ctx) {
  const cart = ctx.state.cart ?? [];
  if (!cart.length) { ctx.reply('Tu carrito está vacío. Escribe *menú* o el nombre de un producto para empezar 😊'); ctx.nextState = { ...ctx.state, step: 'menu' }; return; }
  const lines = cart.map((c) => `• ${c.qty} × ${c.name} — ${fmt(c.price * c.qty)}`).join('\n');
  const total = cart.reduce((s, c) => s + c.price * c.qty, 0);
  ctx.reply({
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: `🧾 *Tu carrito*\n${lines}\n\nSubtotal: *${fmt(total)}*` },
      action: { buttons: [{ type: 'reply', reply: { id: 'checkout', title: 'Finalizar pedido' } }, { type: 'reply', reply: { id: 'more', title: 'Seguir pidiendo' } }, { type: 'reply', reply: { id: 'cancel', title: 'Vaciar carrito' } }] },
    },
  });
  ctx.nextState = { ...ctx.state, step: 'menu' };
}

function startCheckout(ctx) {
  if (!(ctx.state.cart ?? []).length) return showCart(ctx);
  ctx.reply(ctx.vertical.code === 'ecommerce' ? '¿A qué dirección y ciudad enviamos tu compra? 📦' : '¿A qué dirección llevamos tu pedido? 🛵 (o escribe *recoger* si pasas por él)');
  ctx.nextState = { ...ctx.state, step: 'checkout_address', checkout: {} };
}

function checkoutAddress(ctx, text) {
  const pickup = /recog|recojo|paso por/i.test(text);
  const methods = ctx.profile.paymentMethods ?? ['Efectivo', 'Nequi', 'Tarjeta'];
  ctx.reply({
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: `${pickup ? 'Perfecto, lo dejamos listo para recoger.' : `Enviaremos a: *${text.trim()}*`}\n\n¿Cómo quieres pagar?` },
      action: { buttons: methods.slice(0, 3).map((m) => ({ type: 'reply', reply: { id: `pay:${m}`, title: m.slice(0, 20) } })) },
    },
  });
  ctx.nextState = { ...ctx.state, step: 'checkout_payment', checkout: { address: pickup ? 'Recoge en el local' : text.trim(), pickup } };
}

function checkoutPayment(ctx, text) {
  const method = ctx.replyId?.startsWith('pay:') ? ctx.replyId.slice(4) : text.trim();
  const cart = ctx.state.cart ?? [];
  const subtotal = cart.reduce((s, c) => s + c.price * c.qty, 0);
  const delivery = ctx.state.checkout?.pickup ? 0 : Number(ctx.profile.deliveryFee ?? 0);
  const total = subtotal + delivery;
  const lines = cart.map((c) => `• ${c.qty} × ${c.name} — ${fmt(c.price * c.qty)}`).join('\n');
  ctx.reply({
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: `📋 *Resumen de tu ${ctx.vertical.orderWord}*\n${lines}\n${delivery ? `Envío: ${fmt(delivery)}\n` : ''}*Total: ${fmt(total)}*\nEntrega: ${ctx.state.checkout?.address}\nPago: ${method}\n\n¿Confirmas?` },
      action: { buttons: [{ type: 'reply', reply: { id: 'confirm', title: 'Confirmar ✅' } }, { type: 'reply', reply: { id: 'cancel', title: 'Cancelar' } }] },
    },
  });
  ctx.nextState = { ...ctx.state, step: 'confirm', checkout: { ...(ctx.state.checkout ?? {}), method, subtotal, delivery, total } };
}

function confirmOrder(ctx) {
  const cart = ctx.state.cart ?? [];
  if (!cart.length) return showCart(ctx);
  const code = `DEMO-${Math.floor(1000 + Math.random() * 9000)}`;
  const c = ctx.state.checkout ?? {};
  ctx.orders.push({ code, at: new Date().toISOString(), items: cart, total: c.total ?? 0, method: c.method, address: c.address });
  ctx.reply(`✅ *${ctx.vertical.orderWord[0].toUpperCase() + ctx.vertical.orderWord.slice(1)} ${code} recibido*\nTotal: ${fmt(c.total ?? 0)} · Pago: ${c.method ?? '—'}\n${c.pickup ? 'Te avisamos cuando esté listo para recoger.' : ctx.vertical.code === 'ecommerce' ? 'Te enviamos la guía de envío por aquí en cuanto salga 📦' : 'Llega en 30–45 minutos 🛵'}\n\n_Esto es una demostración: no se cobró nada. En tu chatbot real, aquí se genera el enlace de pago (Wompi/Nequi) y el pedido llega a tu bandeja del CRM._`);
  ctx.nextState = { step: 'menu', cart: [] };
}

function reservePeople(ctx, text) {
  const n = parseInt(text.replace(/\D/g, ''), 10);
  if (!n) { ctx.reply('¿Para cuántas personas? Escribe un número, por ejemplo *4*.'); return; }
  ctx.reply('¿Para qué día y hora? (por ejemplo: *sábado 7 p. m.*)');
  ctx.nextState = { ...ctx.state, step: 'reserve_when', reservation: { people: n } };
}

function reserveWhen(ctx, text) {
  ctx.reply({
    type: 'interactive',
    interactive: { type: 'button', body: { text: `Reserva para *${ctx.state.reservation?.people} personas*, *${text.trim()}* a nombre de ${ctx.contact.name ?? 'ti'}. ¿La confirmo?` }, action: { buttons: [{ type: 'reply', reply: { id: 'reserve_yes', title: 'Sí, confirmar' } }, { type: 'reply', reply: { id: 'cancel', title: 'Cancelar' } }] } },
  });
  ctx.nextState = { ...ctx.state, step: 'reserve_confirm', reservation: { ...(ctx.state.reservation ?? {}), when: text.trim() } };
}

function confirmReservation(ctx) {
  const r = ctx.state.reservation ?? {};
  ctx.reply(`📅 *Reserva confirmada* para ${r.people ?? '?'} personas, ${r.when ?? ''}. Te esperamos en ${ctx.profile.address || 'nuestro local'}. _Demo: en tu chatbot real la reserva queda registrada en el CRM y tu equipo recibe el aviso._`);
  ctx.nextState = { step: 'menu', cart: ctx.state.cart ?? [] };
}

function track(ctx, text) {
  const code = (text.match(/DEMO-\d{4}/i) ?? [])[0];
  const orders = ctx.demo.stats?.orders ?? [];
  const found = code ? orders.find((o) => o.code.toUpperCase() === code.toUpperCase()) : orders[orders.length - 1];
  if (!found) { ctx.reply('No encontré ese pedido en el demo. Haz una compra de prueba y luego consúltala aquí 😊'); ctx.nextState = { ...ctx.state, step: 'menu' }; return; }
  ctx.reply(`📦 *${found.code}* · ${fmt(found.total)}\nEstado: *En preparación* → sale hoy con transportadora. Te avisamos con la guía. _(Demo)_`);
  ctx.nextState = { ...ctx.state, step: 'menu' };
}

function search(ctx, text) {
  const matches = shortlist(ctx.profile.items ?? [], text, 8);
  if (!matches.length) { ctx.reply(`No encontré "${text}" 😔. Prueba con otra palabra o escribe *menú* para ver las categorías.`); return; }
  return offerItems(ctx, matches, `Esto encontré para "${text}":`);
}

/** Preguntas libres: FAQ del vertical primero; si no, la IA con el perfil del negocio. */
async function ask(ctx, text) {
  const t = normalize(text);
  for (const [pattern, answer] of ctx.vertical.faq) {
    if (new RegExp(pattern, 'i').test(t)) { ctx.reply(answer(ctx.demo)); ctx.nextState = { ...ctx.state, step: 'menu' }; return; }
  }
  const aiText = await aiAnswer(ctx, text);
  ctx.reply(aiText ?? 'Buena pregunta 🙂. En tu chatbot real, la IA responde con la información que cargues en el CRM (menú, catálogo, políticas). Escribe *menú* para seguir probando.');
  ctx.nextState = { ...ctx.state, step: 'menu' };
}

async function aiAnswer(ctx, text) {
  if (!defaultProvider()) return null;
  const p = ctx.profile;
  const items = (p.items ?? []).map((i) => `- ${i.name} (${i.category}): ${fmt(i.price)}${i.description ? ` — ${i.description}` : ''}`).join('\n');
  const system = `Eres el asistente virtual de WhatsApp de "${ctx.demo.businessName}", un negocio tipo ${ctx.vertical.name.toLowerCase()} en Colombia. Tono: ${p.tone || 'cercano y amable'}. Responde en máximo 500 caracteres, en español, con formato de WhatsApp (negrita con *asteriscos*). Usa SOLO esta información; si no sabes algo, dilo y ofrece pasar con una persona.
Descripción: ${p.description || '(sin descripción)'}
Dirección: ${p.address || 'no indicada'} · Horario: ${p.hours || 'no indicado'} · Pagos: ${(p.paymentMethods ?? []).join(', ')} · Envío: ${fmt(p.deliveryFee ?? 0)}
${ctx.vertical.itemsWord.toUpperCase()}:
${items}`;
  try {
    const r = await generateText({ system, prompt: text, temperature: 0.4 });
    return r.text?.trim() || null;
  } catch (err) {
    logger.warn({ err: err.message }, 'Demo: IA no disponible');
    return null;
  }
}

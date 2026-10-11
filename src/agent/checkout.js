import prisma from '../lib/prisma.js';
import logger from '../lib/logger.js';
import * as M from './messages.js';
import { finalizeOrder, normalizePayment, labelPayment, summaryText } from './orders.js';
import { phoneOf } from '../whatsapp/identity.js';

/**
 * Cierre del pedido. Dos caminos, igual que en Samuelito / Mishabella / MerkCentro:
 *  - Flow de WhatsApp (formulario): se abre con flow_token "pedido:<orderId>";
 *    si el Flow tiene endpoint, el CRM lo atiende (DETAILS → SUMMARY → SUCCESS)
 *    y guarda los datos en el pedido; al terminar llega el nfm_reply y se cierra.
 *  - Conversacional (respaldo si no hay Flow): nombre → celular → dirección →
 *    medio de pago (botones) → confirmar.
 */

export const FLOW_TOKEN_PREFIX = 'pedido:';
export const CHECKOUT_STEPS = ['co_name', 'co_phone', 'co_address', 'co_payment', 'co_confirm'];

export function orderIdFromToken(token = '') {
  return String(token).startsWith(FLOW_TOKEN_PREFIX) ? String(token).slice(FLOW_TOKEN_PREFIX.length).split(':')[0] : null;
}

/** Abre el Flow o arranca el checkout conversacional para el pedido dado. */
export async function startCheckout(ctx, order) {
  const co = ctx.cfg.checkout;
  ctx.queue(M.text(`${summaryText(order)}\n\n${co.mode === 'flow' && co.flow?.flowId ? 'Completa tus datos de envío en el formulario 👇' : 'Para enviarte el pedido necesito unos datos 📝'}`));
  if (co.mode === 'flow' && co.flow?.flowId) {
    ctx.queue(M.flow({
      flowId: co.flow.flowId,
      flowToken: `${FLOW_TOKEN_PREFIX}${order.id}:${Date.now().toString(36)}`,
      cta: co.flow.cta || 'Pedido',
      header: co.flow.header || 'Datos de envío:',
      body: co.flow.body || 'Haz clic aquí 👇',
      ...(co.flow.firstScreen && co.flow.navigate ? { screen: co.flow.firstScreen } : {}),
    }));
    ctx.setState({ step: 'flow_pending', orderId: order.id });
    return;
  }
  ctx.queue(M.text('¿A nombre de quién va el pedido? ✍️'));
  ctx.setState({ step: 'co_name', orderId: order.id, checkout: {} });
}

/** Paso a paso del checkout conversacional. Devuelve true si consumió el mensaje. */
export async function handleCheckoutStep(ctx) {
  const state = ctx.state;
  const text = ctx.text;
  const co = ctx.cfg.checkout;
  const data = { ...(state.checkout ?? {}) };

  // El cliente cambió de idea.
  if (/^(cancelar|cancela|ya no|olvidalo|olvídalo)\b/i.test(text)) {
    await prisma.agentOrder.updateMany({ where: { id: state.orderId, status: 'draft' }, data: { status: 'cancelled' } });
    ctx.queue(M.text('Listo, cancelé el pedido. Cuando quieras volvemos a empezar 😊'));
    ctx.setState({ step: 'idle' });
    return true;
  }

  switch (state.step) {
    case 'co_name':
      if (!text) return false;
      data.name = text.slice(0, 80);
      // Si el cliente escribe con @usuario y no muestra su número, no hay "este mismo número".
      ctx.queue(phoneOf(ctx.contact)
        ? M.buttons(`Gracias, *${data.name}*. ¿A qué celular te contactamos? 📱`, [{ id: 'co:same', title: 'Este mismo número' }])
        : M.requestContactInfo(`Gracias, *${data.name}*. ¿A qué número de celular te contactamos? 📱 Toca *Compartir número* o escríbelo.`));
      ctx.setState({ ...state, step: 'co_phone', checkout: data });
      return true;

    case 'co_phone': {
      // Tocó "Compartir número": el teléfono llega en la tarjeta de contacto (y ya quedó en el contacto).
      const shared = ctx.incoming?.contacts?.find((c) => c.origin === 'contact_request')?.phones?.find((p) => p.wa_id)?.wa_id;
      const digits = shared ?? (ctx.replyId === 'co:same' && phoneOf(ctx.contact) ? phoneOf(ctx.contact) : text.replace(/\D/g, ''));
      if (!digits || digits.length < 7) { ctx.queue(M.text('Escríbeme un número de celular válido, por favor 📱')); return true; }
      data.phone = digits;
      ctx.queue(M.buttons('¿A qué dirección y ciudad enviamos tu pedido? 📦', [{ id: 'co:pickup', title: 'Recojo en el local' }]));
      ctx.setState({ ...state, step: 'co_address', checkout: data });
      return true;
    }

    case 'co_address': {
      const pickup = ctx.replyId === 'co:pickup' || /^(recog|recojo|paso por)/i.test(text);
      if (!pickup && text.length < 6) { ctx.queue(M.text('Necesito la dirección completa con ciudad, por favor 🙏')); return true; }
      data.address = pickup ? 'Recoge en el local' : text.slice(0, 200);
      data.pickup = pickup;
      const methods = (co.paymentMethods ?? ['Efectivo', 'Transferencia', 'En línea PSE']).slice(0, 3);
      ctx.queue(M.buttons('¿Cómo quieres pagar? 💳', methods.map((m) => ({ id: `pay:${m}`, title: m }))));
      ctx.setState({ ...state, step: 'co_payment', checkout: data });
      return true;
    }

    case 'co_payment': {
      const raw = ctx.replyId?.startsWith('pay:') ? ctx.replyId.slice(4) : text;
      const method = normalizePayment(raw);
      if (!method) {
        const methods = (co.paymentMethods ?? []).slice(0, 3);
        ctx.queue(M.buttons('Elige uno de los medios de pago 👇', methods.map((m) => ({ id: `pay:${m}`, title: m }))));
        return true;
      }
      data.pago = method;
      const order = await prisma.agentOrder.findUnique({ where: { id: state.orderId } });
      if (!order) { ctx.setState({ step: 'idle' }); return false; }
      const delivery = data.pickup ? 0 : Number(co.deliveryFee ?? 0);
      ctx.queue(M.buttons(
        `📋 *Confirma tu pedido*\n${order.itemsText}\n${delivery ? `Domicilio: ${M.fmtCop(delivery)}\n` : ''}*Total: ${M.fmtCop(order.subtotal + delivery)}*\nEntrega: ${data.address}\nPago: ${labelPayment(method)}`,
        [{ id: 'co:confirm', title: 'Confirmar ✅' }, { id: 'co:cancel', title: 'Cancelar' }]
      ));
      ctx.setState({ ...state, step: 'co_confirm', checkout: data });
      return true;
    }

    case 'co_confirm': {
      const yes = ctx.replyId === 'co:confirm' || /^(si|sí|ok|dale|confirmo|listo|de una)\b/i.test(text);
      const no = ctx.replyId === 'co:cancel' || /^(no|cancel)/i.test(text);
      if (no) {
        await prisma.agentOrder.updateMany({ where: { id: state.orderId, status: 'draft' }, data: { status: 'cancelled' } });
        ctx.queue(M.text('Listo, no registré el pedido. Si quieres cambiar algo, dime y lo armamos de nuevo 😊'));
        ctx.setState({ step: 'idle' });
        return true;
      }
      if (!yes) { ctx.queue(M.buttons('¿Confirmas el pedido?', [{ id: 'co:confirm', title: 'Confirmar ✅' }, { id: 'co:cancel', title: 'Cancelar' }])); return true; }
      const order = await prisma.agentOrder.findUnique({ where: { id: state.orderId } });
      if (!order) { ctx.setState({ step: 'idle' }); return false; }
      await closeOrder(ctx, order, data, data.pago);
      return true;
    }

    default:
      return false;
  }
}

/** Cierra el pedido (datos + pago), encola los mensajes y limpia el estado. */
export async function closeOrder(ctx, order, customer, paymentMethod) {
  const { messages, order: closed } = await finalizeOrder({ order, bot: ctx.bot, cfg: ctx.cfg, customer, paymentMethod, dryRun: ctx.dryRun });
  for (const m of messages) ctx.queue(m);
  ctx.order = closed;
  ctx.setState({ step: 'idle', lastOrderId: closed.id });
  return closed;
}

/**
 * Respuesta de un Flow (nfm_reply). Si el token es de un pedido, se cierra con
 * los datos que mandó el Flow (o los guardados por el endpoint). Devuelve true
 * si lo atendió.
 */
export async function handleFlowReply(ctx, nfm) {
  let response = {};
  try { response = JSON.parse(nfm?.response_json ?? '{}'); } catch { response = {}; }
  const token = response.flow_token ?? '';
  const orderId = orderIdFromToken(token) ?? ctx.state.orderId;
  if (!orderId) return false;
  const order = await prisma.agentOrder.findUnique({ where: { id: orderId } });
  if (!order) { ctx.queue(M.text('No encontré tu pedido 😕. Vuelve a enviarlo desde el catálogo, por favor.')); ctx.setState({ step: 'idle' }); return true; }
  if (order.status !== 'draft') { ctx.queue(M.text(summaryText(order))); return true; }

  const fromFlow = customerFromFlow(response);
  const stored = order.customer ?? {};
  const customer = { ...stored, ...Object.fromEntries(Object.entries(fromFlow).filter(([, v]) => v)) };
  await closeOrder(ctx, order, customer, customer.pago);
  return true;
}

/** Los campos del Flow pueden venir en inglés o en español. */
export function customerFromFlow(data = {}) {
  return {
    name: data.name ?? data.nombre ?? data.full_name ?? '',
    phone: data.phone ?? data.celular ?? data.telefono ?? data.phone_number ?? '',
    address: data.address ?? data.direccion ?? data.direction ?? '',
    pago: data.pago ?? data.medio_pago ?? data.metodo_pago ?? data.payment ?? data.payment_method ?? '',
    notes: data.recomendacion ?? data.recomendaciones ?? data.nota ?? data.notas ?? data.notes ?? '',
  };
}

// ---------------------------------------------------------------------------
//  Endpoint del Flow (data_exchange) — lo llama flows.routes.js ya descifrado
// ---------------------------------------------------------------------------

export async function flowDataExchange({ cfg, body }) {
  const { action, screen, data, flow_token: flowToken } = body ?? {};
  if (action === 'ping') return { data: { status: 'active' } };
  if (data?.error) { logger.warn({ data }, 'Flow: error reportado por el cliente'); return { data: { acknowledged: true } }; }
  if (action !== 'data_exchange' && action !== 'INIT') throw new Error(`Acción de Flow no contemplada: ${action}`);

  const orderId = orderIdFromToken(flowToken);
  const order = orderId ? await prisma.agentOrder.findUnique({ where: { id: orderId } }) : null;
  const first = cfg.checkout.flow?.firstScreen || 'DETAILS';
  if (action === 'INIT') return { screen: first, data: {} };

  const summaryScreen = cfg.checkout.flow?.summaryScreen || 'SUMMARY';
  if (screen === summaryScreen) {
    if (order) await prisma.agentOrder.update({ where: { id: order.id }, data: { customer: { ...(order.customer ?? {}), ...stripEmpty(customerFromFlow(data)), raw: data } } });
    return { screen: 'SUCCESS', data: { extension_message_response: { params: { flow_token: flowToken } } } };
  }

  // Primera pantalla (DETAILS): guarda los datos y arma el resumen para SUMMARY.
  const customer = customerFromFlow(data);
  const pickup = /recog|recojo|paso por/i.test(customer.address ?? '');
  const delivery = customer.address && !pickup ? Number(cfg.checkout.deliveryFee ?? 0) : 0;
  const total = (order?.subtotal ?? 0) + delivery;
  if (order) await prisma.agentOrder.update({ where: { id: order.id }, data: { customer: { ...(order.customer ?? {}), ...stripEmpty(customer), raw: data } } });
  const details = [
    `Nombre:    ${customer.name}`,
    `Pedido:\n${order?.itemsText?.replace(/^• /gm, '') || '(sin detalle)'}`,
    delivery > 0 ? `Total: ${M.fmtCop(total)} (Domicilio: ${M.fmtCop(delivery)})` : `Total: ${M.fmtCop(total)}`,
    customer.address ? `Dirección:    ${customer.address}` : null,
    `Celular de contacto:    ${customer.phone}`,
    `Medio de pago:    ${customer.pago}`,
    customer.notes ? `Recomendaciones:    ${customer.notes}` : null,
  ].filter(Boolean).join('\n\n');
  return { screen: summaryScreen, data: { details, ...data, screen } };
}

const stripEmpty = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '' && v != null));

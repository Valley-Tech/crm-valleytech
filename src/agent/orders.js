import crypto from 'node:crypto';
import prisma from '../lib/prisma.js';
import env from '../config/env.js';
import logger from '../lib/logger.js';
import { loadProducts } from '../ai/knowledge.js';
import { checkoutUrl, wompiConfigured } from '../billing/wompi.js';
import { sendOutbound } from '../services/messaging.js';
import { publishEvent } from '../realtime/events.js';
import { notifyTeam } from '../billing/emails.js';
import * as sheets from '../integrations/googleSheets.js';
import { fmtCop } from './messages.js';
import { phoneOf } from '../whatsapp/identity.js';

/**
 * Pedidos del motor nativo: creación desde el carrito del catálogo de WhatsApp
 * (mensaje `order`) o desde el checkout conversacional, cierre con medio de
 * pago (efectivo / transferencia / Wompi), registro en el CRM y en Google
 * Sheets, y actualización cuando Wompi confirma el pago.
 */

export const PAYMENT = { efectivo: 'efectivo', transferencia: 'transferencia', pse: 'pse' };

export function normalizePayment(raw = '') {
  const t = String(raw ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  if (/efectivo|contra|entrega|cash/.test(t)) return PAYMENT.efectivo;
  if (/transfer|nequi|daviplata|bancolombia|consign/.test(t)) return PAYMENT.transferencia;
  if (/pse|linea|línea|tarjeta|wompi|online|link|enlace|pagar ya/.test(t)) return PAYMENT.pse;
  return null;
}

export const itemsText = (items = []) => items.map((i) => `• ${i.qty} × ${i.name} — ${fmtCop(i.price * i.qty)}`).join('\n');

const newCode = () => `ORD-${Math.floor(1000 + Math.random() * 9000)}`;
const newReference = (botId) => `ORD-${botId.slice(0, 6)}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`.toUpperCase();

/** Pedido desde el mensaje `order` del catálogo de WhatsApp. */
export async function createOrderFromCatalog({ tenantId, bot, conversation, contact, incoming }) {
  const products = await loadProducts(bot.id).catch(() => []);
  const byId = new Map(products.map((p) => [String(p.id), p]));
  const items = (incoming?.order?.product_items ?? []).map((it) => {
    const known = byId.get(String(it.product_retailer_id));
    return {
      id: String(it.product_retailer_id),
      name: known?.name ?? `Producto ${it.product_retailer_id}`,
      qty: Number(it.quantity) || 1,
      price: Number(it.item_price) || Number(known?.price) || 0,
      currency: it.currency ?? 'COP',
    };
  });
  return createOrder({ tenantId, bot, conversation, contact, items, source: 'catalog', note: incoming?.order?.text ?? null });
}

export async function createOrder({ tenantId, bot, conversation, contact, items, source = 'conversational', note = null }) {
  const subtotal = items.reduce((s, i) => s + i.price * i.qty, 0);
  // Un borrador anterior sin cerrar se cancela: el cliente mandó un carrito nuevo.
  await prisma.agentOrder.updateMany({ where: { conversationId: conversation.id, status: 'draft' }, data: { status: 'cancelled' } });
  return prisma.agentOrder.create({
    data: {
      tenantId,
      botId: bot.id,
      conversationId: conversation.id,
      contactId: contact?.id ?? null,
      code: newCode(),
      reference: newReference(bot.id),
      source,
      items,
      itemsText: itemsText(items),
      subtotal,
      total: subtotal,
      customer: note ? { notes: note } : undefined,
      status: 'draft',
    },
  });
}

export const draftOrder = (conversationId) => prisma.agentOrder.findFirst({ where: { conversationId, status: 'draft' }, orderBy: { createdAt: 'desc' } });
export const lastOrder = (conversationId) => prisma.agentOrder.findFirst({ where: { conversationId, status: { not: 'cancelled' } }, orderBy: { createdAt: 'desc' } });

export function summaryText(order, { title = 'Resumen de tu pedido' } = {}) {
  const c = order.customer ?? {};
  return [
    `🧾 *${title} ${order.code}*`,
    order.itemsText,
    order.delivery ? `Domicilio: ${fmtCop(order.delivery)}` : null,
    `*Total: ${fmtCop(order.total)}*`,
    c.name ? `Nombre: ${c.name}` : null,
    c.address ? `Entrega: ${c.address}` : null,
    c.phone ? `Celular: ${c.phone}` : null,
    order.paymentMethod ? `Pago: ${labelPayment(order.paymentMethod)}` : null,
  ].filter(Boolean).join('\n');
}

export const labelPayment = (m) => ({ efectivo: 'Efectivo / contra entrega', transferencia: 'Transferencia', pse: 'En línea (PSE / tarjeta)' }[m] ?? m ?? '—');

/**
 * Cierra el pedido con los datos del cliente y el medio de pago. Devuelve los
 * mensajes que hay que enviarle (resumen + instrucciones de pago).
 */
export async function finalizeOrder({ order, bot, cfg, customer = {}, paymentMethod, dryRun = false }) {
  const method = normalizePayment(paymentMethod) ?? normalizePayment(customer.pago) ?? null;
  const pickup = /recog|recojo|paso por|en el local|tienda/i.test(customer.address ?? '') || customer.pickup === true;
  const delivery = customer.address && !pickup ? Number(cfg.checkout.deliveryFee ?? 0) : 0;
  const total = order.subtotal + delivery;
  const cust = { name: customer.name ?? '', phone: customer.phone ?? '', address: pickup ? 'Recoge en el local' : customer.address ?? '', notes: customer.notes ?? order.customer?.notes ?? '' };

  let status = 'received';
  let paymentUrl = null;
  const messages = [];

  if (method === PAYMENT.pse && cfg.checkout.wompi && wompiConfigured()) {
    try {
      paymentUrl = checkoutUrl({
        reference: order.reference,
        amountInCents: Math.round(total * 100),
        redirectUrl: env.SITE_URL || env.PUBLIC_URL,
        customer: { fullName: cust.name, phone: cust.phone },
      });
      status = 'pending_payment';
    } catch (err) {
      logger.warn({ err: err.message, orderId: order.id }, 'No se pudo generar el enlace de Wompi');
    }
  } else if (method === PAYMENT.transferencia) {
    status = 'pending_payment';
  }

  const updated = await prisma.agentOrder.update({
    where: { id: order.id },
    data: { customer: cust, paymentMethod: method, delivery, total, status, paymentUrl },
  });

  messages.push({ type: 'text', text: summaryText(updated) });
  if (method === PAYMENT.pse) {
    messages.push({
      type: 'text',
      text: paymentUrl
        ? `Paga en línea con PSE, Nequi o tarjeta en este enlace seguro 💳:\n${paymentUrl}\n\nApenas se apruebe el pago te lo confirmo por aquí 😊`
        : `En este momento no pude generar el enlace de pago 😕. Puedes pagar por transferencia:\n\n${cfg.checkout.bankAccounts || 'Pídenos los datos de la cuenta por aquí.'}`,
    });
  } else if (method === PAYMENT.transferencia) {
    messages.push({ type: 'text', text: `*Proceso de pago* 🏦\nTransfiere ${fmtCop(total)} a:\n\n${cfg.checkout.bankAccounts || 'Pídenos los datos de la cuenta por aquí.'}\n\n📸 Envíanos el comprobante por aquí mismo para confirmar tu pedido.` });
  } else {
    messages.push({ type: 'text', text: cfg.checkout.confirmText || '✅ *¡Pedido recibido!* Pronto nos comunicamos contigo 🤗' });
  }

  if (dryRun) return { order: updated, messages };
  await registerInSheet({ order: updated, bot, cfg }).catch((err) => logger.warn({ err: err.message, orderId: order.id }, 'No se pudo registrar el pedido en Google Sheets'));
  await publishEvent({ tenantId: order.tenantId, conversationId: order.conversationId, type: 'agent:order', payload: { id: updated.id, code: updated.code, status: updated.status, total: updated.total } }).catch(() => {});
  if (cfg.handoff?.notifyEmail !== false) {
    notifyTeam(`Pedido ${updated.code} · ${bot.name}`, [updated.itemsText, `Total ${fmtCop(updated.total)} · ${labelPayment(method)}`, `Cliente: ${cust.name} · ${cust.phone} · ${cust.address}`]).catch(() => {});
  }
  return { order: updated, messages };
}

/** Fila en Google Sheets: A WhatsApp · B nombre · C pedido · D celular · E dirección · F pago · G fecha · H total · I estado · J notas · K código. */
export const ORDER_STATUS_COLUMN = 9; // I

export function statusLabel(order) {
  return { draft: 'Borrador', received: order.paymentMethod === PAYMENT.efectivo ? 'Contra entrega' : 'Recibido', pending_payment: order.paymentMethod === PAYMENT.pse ? 'Pendiente de pago' : 'Por confirmar (transferencia)', paid: 'Confirmado', declined: 'Pago rechazado', cancelled: 'Cancelado' }[order.status] ?? order.status;
}

export async function registerInSheet({ order, bot, cfg, waId }) {
  if (!cfg.sheets?.enabled || !cfg.sheets.spreadsheetId || !sheets.sheetsConfigured()) return null;
  const c = order.customer ?? {};
  const who = waId ? { waId } : await prisma.contact.findUnique({ where: { id: order.contactId ?? '' }, select: { waId: true, username: true } }).catch(() => null);
  // Columna A: teléfono de WhatsApp; si el cliente escribe con @usuario sin número visible, su @usuario.
  const phone = who ? (phoneOf(who) ?? (who.username ? `@${who.username}` : who.waId ?? '')) : '';
  const sheetName = cfg.sheets.mode === 'single' ? cfg.sheets.sheetName || 'Pedidos' : sheets.todaySheetName();
  await sheets.ensureSheet(cfg.sheets.spreadsheetId, sheetName, { templateSheet: cfg.sheets.mode === 'single' ? null : cfg.sheets.templateSheet });
  const values = [
    phone,
    c.name ?? '',
    order.itemsText.replace(/^• /gm, ''),
    c.phone ?? '',
    c.address ?? '',
    labelPayment(order.paymentMethod),
    new Date().toLocaleString('es-CO', { timeZone: 'America/Bogota' }),
    order.total,
    statusLabel(order),
    c.notes ?? '',
    order.code,
  ];
  const { row } = await sheets.appendRow(cfg.sheets.spreadsheetId, sheetName, values);
  const sheet = { spreadsheetId: cfg.sheets.spreadsheetId, sheetName, row };
  await prisma.agentOrder.update({ where: { id: order.id }, data: { sheet } });
  return sheet;
}

/** Wompi confirmó (o rechazó) el pago de un pedido: estado, hoja y aviso al cliente. */
export async function applyOrderTransaction(txn) {
  if (!txn?.reference) return { ignored: 'sin referencia' };
  const order = await prisma.agentOrder.findUnique({ where: { reference: txn.reference }, include: { bot: true } });
  if (!order) return { ignored: 'referencia desconocida' };
  const status = { APPROVED: 'paid', DECLINED: 'declined', VOIDED: 'cancelled', ERROR: 'declined' }[txn.status] ?? 'pending_payment';
  if (order.status === status && order.wompiTransactionId === txn.id) return { ignored: 'ya aplicado' };
  const updated = await prisma.agentOrder.update({ where: { id: order.id }, data: { status, wompiTransactionId: txn.id } });

  if (order.sheet?.row) {
    sheets.updateCell(order.sheet.spreadsheetId, order.sheet.sheetName, `${sheets.columnLetter(ORDER_STATUS_COLUMN)}${order.sheet.row}`, statusLabel(updated)).catch((err) => logger.warn({ err: err.message }, 'No se pudo actualizar el estado en Google Sheets'));
  }

  const text = {
    paid: `¡Pago aprobado! ✅ Tu pedido *${order.code}* quedó confirmado. ¡Gracias por tu compra! 🤗`,
    declined: `❌ El pago de tu pedido *${order.code}* fue rechazado. Puedes intentarlo de nuevo con el mismo enlace o escribirnos para pagar de otra forma.`,
    cancelled: `⚠️ El pago de tu pedido *${order.code}* fue anulado. Si tienes dudas, escríbenos por aquí.`,
    pending_payment: `⏳ Tu pago del pedido *${order.code}* está pendiente de confirmación. Te aviso apenas se apruebe.`,
  }[status];
  if (text) {
    await sendOutbound({ tenantId: order.tenantId, conversationId: order.conversationId, message: { type: 'text', text }, source: 'bot' }).catch((err) => logger.warn({ err: err.message }, 'No se pudo avisar el estado del pago'));
  }
  await publishEvent({ tenantId: order.tenantId, conversationId: order.conversationId, type: 'agent:order', payload: { id: order.id, code: order.code, status, total: order.total } }).catch(() => {});
  return { status, order: updated };
}

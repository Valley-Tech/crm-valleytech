import crypto from 'node:crypto';
import prisma from '../lib/prisma.js';
import env from '../config/env.js';
import logger from '../lib/logger.js';
import { hashPassword } from '../lib/password.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { recordAudit } from '../services/audit.js';
import { invalidateAccess } from '../services/access.js';
import {
  checkoutUrl,
  createPaymentSource,
  chargePaymentSource,
  getTransaction,
  wompiConfigured,
  formatCop,
} from './wompi.js';
import { sendWelcome, sendReceipt, sendTrialEnding, sendPaymentFailed, sendSuspended, notifyTeam } from './emails.js';

/**
 * Ciclo de vida de una suscripción del SaaS.
 *
 *   sitio → Checkout (pending) ─pago aprobado / tarjeta guardada→ paid ─registro→ User (Dueño) + Subscription
 *
 *   trialing ──(fin de prueba: cobro setup + mes)──▶ active ──(cada mes)──▶ active
 *       │ cobro falla / sin tarjeta                         │ cobro falla / sin tarjeta
 *       ▼                                                   ▼
 *    past_due ──(gracia vencida)──▶ suspended ──(pago)──▶ active
 *
 * Un cliente = un usuario Dueño dentro del tenant ValleyTech (SAAS_TENANT_SLUG):
 * Beth lo ve en Usuarios, le conecta el número y le crea el chatbot.
 */

export const CHECKOUT_TTL_HOURS = 48;
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const addMonths = (date, n = 1) => { const d = new Date(date); d.setMonth(d.getMonth() + n); return d; };
const addDays = (date, n) => new Date(new Date(date).getTime() + n * DAY_MS);
const shortId = () => crypto.randomBytes(5).toString('hex');

export async function saasTenant() {
  const tenant = await prisma.tenant.findUnique({ where: { slug: env.SAAS_TENANT_SLUG } });
  if (tenant) return tenant;
  const first = await prisma.tenant.findFirst({ orderBy: { createdAt: 'asc' } });
  if (!first) throw conflict('no_tenant', 'No existe el tenant del SaaS (SAAS_TENANT_SLUG)');
  return first;
}

export async function activePlans() {
  return prisma.plan.findMany({ where: { active: true }, orderBy: { sortOrder: 'asc' } });
}

export function serializePlan(p) {
  return {
    code: p.code,
    name: p.name,
    tagline: p.tagline,
    priceCop: p.priceCop,
    setupFeeCop: p.setupFeeCop,
    trialDays: p.trialDays,
    limits: p.limits,
    features: p.features ?? [],
    highlight: p.highlight,
    active: p.active,
    firstPaymentCop: p.priceCop + p.setupFeeCop,
  };
}

/** Qué se cobra en el primer pago (mensualidad + setup si el plan lo tiene). */
export const firstChargeCents = (plan, { setupPaid = false } = {}) => (plan.priceCop + (setupPaid ? 0 : plan.setupFeeCop)) * 100;

// ---------------------------------------------------------------------------
//  Checkout (intención de compra desde el sitio)
// ---------------------------------------------------------------------------

export async function createCheckout({ planCode, mode, businessName, contactName, email, phone, city }) {
  if (!wompiConfigured()) throw conflict('wompi_not_configured', 'El cobro no está configurado todavía (WOMPI_*).');
  const plan = await prisma.plan.findFirst({ where: { code: planCode, active: true } });
  if (!plan) throw notFound('Plan no encontrado');
  if (mode === 'trial' && plan.trialDays <= 0) throw badRequest('Este plan no tiene prueba gratis');
  const tenant = await saasTenant();

  const existingUser = await prisma.user.findFirst({ where: { tenantId: tenant.id, email: email.toLowerCase() } });
  if (existingUser) throw conflict('email_taken', 'Ya existe una cuenta con ese correo. Inicia sesión en el CRM o usa otro correo.');

  const reference = `vt_${mode === 'trial' ? 'tr' : 'pay'}_${shortId()}`;
  const checkout = await prisma.checkout.create({
    data: {
      tenantId: tenant.id,
      planCode: plan.code,
      mode,
      reference,
      registrationToken: crypto.randomBytes(24).toString('hex'),
      businessName,
      contactName,
      email: email.toLowerCase(),
      phone: phone ?? null,
      city: city ?? null,
      amountCents: mode === 'pay' ? firstChargeCents(plan) : 0,
      expiresAt: new Date(Date.now() + CHECKOUT_TTL_HOURS * 60 * 60 * 1000),
    },
  });
  if (mode === 'pay') {
    await prisma.payment.create({
      data: {
        tenantId: tenant.id,
        checkoutId: checkout.id,
        kind: 'first',
        reference,
        amountCents: checkout.amountCents,
        description: `${plan.name} · primer mes${plan.setupFeeCop ? ' + onboarding' : ''}`,
      },
    });
  }
  return { checkout, plan };
}

export function serializeCheckout(c, plan) {
  const redirectUrl = `${env.SITE_URL.replace(/\/$/, '')}/registro.html?checkout=${c.id}&t=${c.registrationToken}`;
  return {
    id: c.id,
    token: c.registrationToken,
    status: c.status,
    mode: c.mode,
    plan: plan ? serializePlan(plan) : { code: c.planCode },
    businessName: c.businessName,
    contactName: c.contactName,
    email: c.email,
    amountCents: c.amountCents,
    amountLabel: formatCop(c.amountCents),
    cardLast4: c.cardLast4,
    cardBrand: c.cardBrand,
    expiresAt: c.expiresAt,
    paymentUrl: c.mode === 'pay' && c.status === 'pending'
      ? checkoutUrl({ reference: c.reference, amountInCents: c.amountCents, redirectUrl, customer: { email: c.email, fullName: c.contactName, phone: c.phone } })
      : null,
  };
}

export async function loadCheckout(id, token) {
  const checkout = await prisma.checkout.findUnique({ where: { id }, include: { plan: true } });
  if (!checkout || (token && checkout.registrationToken !== token)) throw notFound('Checkout no encontrado');
  if (checkout.status === 'pending' && checkout.expiresAt < new Date()) {
    return prisma.checkout.update({ where: { id }, data: { status: 'expired' }, include: { plan: true } });
  }
  return checkout;
}

/** Prueba gratis: guarda la tarjeta (token del navegador) y deja el checkout listo para registrarse. */
export async function attachCardToCheckout(checkout, { cardToken, acceptanceToken, personalAuthToken }) {
  if (checkout.status !== 'pending') throw conflict('checkout_closed', 'Este registro ya no está pendiente');
  const source = await createPaymentSource({ cardToken, customerEmail: checkout.email, acceptanceToken, personalAuthToken });
  return prisma.checkout.update({
    where: { id: checkout.id },
    data: { status: 'paid', paymentSourceId: source.id, cardBrand: source.brand, cardLast4: source.last4 },
    include: { plan: true },
  });
}

/**
 * Aplica el resultado de una transacción de Wompi (viene del webhook o de la
 * verificación al volver del checkout). Idempotente por referencia/transacción.
 */
export async function applyTransaction(txn) {
  if (!txn?.reference) return { ignored: 'sin referencia' };
  const payment = await prisma.payment.findUnique({ where: { reference: txn.reference }, include: { checkout: { include: { plan: true } }, subscription: { include: { plan: true } } } });
  if (!payment) return { ignored: 'referencia desconocida' };
  if (payment.status === 'approved' && payment.wompiTransactionId === txn.id) return { ignored: 'ya aplicado', payment };

  const status = { APPROVED: 'approved', DECLINED: 'declined', VOIDED: 'voided', ERROR: 'error' }[txn.status] ?? 'pending';
  const updated = await prisma.payment.update({
    where: { id: payment.id },
    data: {
      status,
      wompiTransactionId: txn.id,
      method: txn.method,
      paidAt: status === 'approved' ? new Date(txn.finalizedAt ?? Date.now()) : null,
      raw: txn.raw ?? undefined,
    },
  });
  if (status !== 'approved') return { payment: updated, status };

  // 1) Primer pago desde el sitio: el checkout queda "paid" y puede registrarse.
  if (payment.checkoutId && payment.checkout && payment.checkout.status === 'pending') {
    await prisma.checkout.update({ where: { id: payment.checkoutId }, data: { status: 'paid', wompiTransactionId: txn.id } });
  }
  // 2) Renovación / reactivación de una suscripción existente.
  if (payment.subscriptionId && payment.subscription) {
    const sub = await extendSubscription(payment.subscription);
    invalidateAccess(sub.userId);
    sendReceipt({ subscription: sub, payment: updated }).catch(() => {});
  }
  return { payment: updated, status };
}

/** Consulta la transacción en Wompi por su id (cuando el cliente vuelve del checkout antes del webhook). */
export async function verifyTransactionById(transactionId) {
  const txn = await getTransaction(transactionId);
  const result = await applyTransaction(txn);
  return { txn, ...result };
}

// ---------------------------------------------------------------------------
//  Registro: crea el usuario Dueño y su suscripción
// ---------------------------------------------------------------------------

export async function registerFromCheckout(checkout, { name, email, password }) {
  if (checkout.status === 'registered') throw conflict('already_registered', 'Este pago ya tiene una cuenta creada. Inicia sesión.');
  if (checkout.status !== 'paid') throw conflict('checkout_unpaid', 'El pago aún no está confirmado.');
  const plan = checkout.plan ?? (await prisma.plan.findUnique({ where: { code: checkout.planCode } }));
  const tenantId = checkout.tenantId;
  const mail = (email ?? checkout.email).toLowerCase();

  const taken = await prisma.user.findFirst({ where: { tenantId, email: mail } });
  if (taken) throw conflict('email_taken', 'Ya existe un usuario con ese correo. Inicia sesión o usa otro.');

  const now = new Date();
  const trial = checkout.mode === 'trial';
  const periodEnd = trial ? addDays(now, plan.trialDays) : addMonths(now, 1);

  const { user, subscription } = await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: { tenantId, email: mail, name, passwordHash: await hashPassword(password), role: 'owner', active: true },
    });
    const subscription = await tx.subscription.create({
      data: {
        tenantId,
        userId: user.id,
        planCode: plan.code,
        status: trial ? 'trialing' : 'active',
        businessName: checkout.businessName,
        customerEmail: mail,
        customerPhone: checkout.phone,
        trialEndsAt: trial ? periodEnd : null,
        currentPeriodStart: now,
        currentPeriodEnd: periodEnd,
        paymentSourceId: checkout.paymentSourceId,
        cardBrand: checkout.cardBrand,
        cardLast4: checkout.cardLast4,
        setupFeePaid: !trial,
        onboarding: { metaConnected: false, botRequest: null, botReady: false },
      },
    });
    await tx.checkout.update({ where: { id: checkout.id }, data: { status: 'registered', userId: user.id } });
    await tx.payment.updateMany({ where: { checkoutId: checkout.id }, data: { subscriptionId: subscription.id } });
    return { user, subscription };
  });

  await recordAudit({ tenantId, actorType: 'system', action: 'saas.signup', entity: 'user', entityId: user.id, metadata: { plan: plan.code, mode: checkout.mode, business: checkout.businessName } });
  sendWelcome({ user, subscription, plan }).catch(() => {});
  notifyTeam(`Nuevo cliente: ${checkout.businessName} (${plan.name})`, [
    `Contacto: ${name} · ${mail} · ${checkout.phone ?? 'sin teléfono'}`,
    `Modo: ${trial ? `prueba gratis hasta ${periodEnd.toLocaleDateString('es-CO')}` : 'pago inmediato'}`,
    `Ciudad: ${checkout.city ?? '—'}`,
    'Siguiente paso del cliente: conectar Meta y pedir su chatbot.',
  ]).catch(() => {});
  return { user, subscription, plan };
}

// ---------------------------------------------------------------------------
//  Cobros recurrentes y estados
// ---------------------------------------------------------------------------

async function extendSubscription(sub) {
  const base = sub.currentPeriodEnd > new Date() && sub.status === 'active' ? sub.currentPeriodEnd : new Date();
  return prisma.subscription.update({
    where: { id: sub.id },
    data: {
      status: 'active',
      currentPeriodStart: new Date(),
      currentPeriodEnd: addMonths(base, 1),
      graceUntil: null,
      setupFeePaid: true,
      lastChargeAt: new Date(),
      lastChargeError: null,
      chargeAttempts: 0,
    },
    include: { plan: true, user: true },
  });
}

/** Enlace de pago manual (PSE, Nequi, tarjeta sin guardar) para renovar o reactivar. */
export async function renewalCheckout(sub) {
  const plan = sub.plan ?? (await prisma.plan.findUnique({ where: { code: sub.planCode } }));
  const amount = firstChargeCents(plan, { setupPaid: sub.setupFeePaid });
  const reference = `vt_ren_${shortId()}`;
  await prisma.payment.create({
    data: { tenantId: sub.tenantId, subscriptionId: sub.id, kind: 'renewal', reference, amountCents: amount, description: `${plan.name} · mensualidad${sub.setupFeePaid ? '' : ' + onboarding'}` },
  });
  const redirectUrl = `${env.PUBLIC_URL.replace(/\/$/, '')}/suscripcion?pago=1`;
  return {
    reference,
    amountCents: amount,
    url: checkoutUrl({ reference, amountInCents: amount, redirectUrl, customer: { email: sub.customerEmail, fullName: sub.businessName, phone: sub.customerPhone } }),
  };
}

/** Intenta cobrar a la tarjeta guardada. Devuelve la suscripción actualizada. */
export async function chargeSubscription(sub, { kind = 'renewal' } = {}) {
  const plan = sub.plan ?? (await prisma.plan.findUnique({ where: { code: sub.planCode } }));
  if (!sub.paymentSourceId) return markPastDue(sub, plan, 'sin tarjeta guardada');
  const amount = firstChargeCents(plan, { setupPaid: sub.setupFeePaid });
  const reference = `vt_${kind === 'trial_end' ? 'first' : 'auto'}_${shortId()}`;
  const payment = await prisma.payment.create({
    data: { tenantId: sub.tenantId, subscriptionId: sub.id, kind, reference, amountCents: amount, description: `${plan.name} · ${kind === 'trial_end' ? 'primer mes' : 'mensualidad'}${sub.setupFeePaid ? '' : ' + onboarding'}` },
  });
  try {
    const txn = await chargePaymentSource({ paymentSourceId: sub.paymentSourceId, amountInCents: amount, reference, customerEmail: sub.customerEmail });
    const result = await applyTransaction(txn);
    if (result.status === 'approved') {
      const fresh = await prisma.subscription.findUnique({ where: { id: sub.id }, include: { plan: true, user: true } });
      logger.info({ subscriptionId: sub.id, amount, reference }, 'Cobro de suscripción aprobado');
      return fresh;
    }
    return markPastDue(sub, plan, txn.statusMessage || txn.status || 'rechazado');
  } catch (err) {
    await prisma.payment.update({ where: { id: payment.id }, data: { status: 'error', raw: { error: err.message } } }).catch(() => {});
    logger.warn({ subscriptionId: sub.id, err: err.message }, 'Cobro de suscripción falló');
    return markPastDue(sub, plan, err.message);
  }
}

async function markPastDue(sub, plan, reason) {
  const first = sub.status !== 'past_due';
  const updated = await prisma.subscription.update({
    where: { id: sub.id },
    data: {
      status: 'past_due',
      graceUntil: sub.graceUntil ?? addDays(new Date(), env.SUBSCRIPTION_GRACE_DAYS),
      lastChargeError: String(reason).slice(0, 300),
      chargeAttempts: { increment: 1 },
    },
    include: { plan: true, user: true },
  });
  if (first) {
    const link = await renewalCheckout(updated).catch(() => null);
    sendPaymentFailed({ subscription: updated, plan, payUrl: link?.url ?? `${env.PUBLIC_URL}/suscripcion`, reason }).catch(() => {});
  }
  return updated;
}

/**
 * Trabajo diario del worker: fin de pruebas, renovaciones, reintentos,
 * suspensiones y cancelaciones programadas. Devuelve un resumen.
 */
export async function runBillingCycle(now = new Date()) {
  const summary = { trialEnded: 0, renewed: 0, pastDue: 0, suspended: 0, cancelled: 0, reminders: 0 };
  const due = await prisma.subscription.findMany({
    where: { status: { in: ['trialing', 'active', 'past_due'] }, OR: [{ currentPeriodEnd: { lte: now } }, { status: 'past_due' }] },
    include: { plan: true, user: true },
  });

  for (const sub of due) {
    try {
      if (sub.cancelAtPeriodEnd && sub.currentPeriodEnd <= now) {
        await prisma.subscription.update({ where: { id: sub.id }, data: { status: 'cancelled' } });
        summary.cancelled += 1;
        continue;
      }
      if (sub.status === 'trialing' && sub.trialEndsAt && sub.trialEndsAt <= now) {
        const r = await chargeSubscription(sub, { kind: 'trial_end' });
        summary.trialEnded += 1;
        if (r.status === 'past_due') summary.pastDue += 1;
        continue;
      }
      if (sub.status === 'active' && sub.currentPeriodEnd <= now) {
        const r = await chargeSubscription(sub, { kind: 'renewal' });
        if (r.status === 'active') summary.renewed += 1; else summary.pastDue += 1;
        continue;
      }
      if (sub.status === 'past_due') {
        if (sub.graceUntil && sub.graceUntil <= now) {
          const updated = await prisma.subscription.update({ where: { id: sub.id }, data: { status: 'suspended' }, include: { plan: true, user: true } });
          invalidateAccess(sub.userId);
          const link = await renewalCheckout(updated).catch(() => null);
          sendSuspended({ subscription: updated, payUrl: link?.url ?? `${env.PUBLIC_URL}/suscripcion` }).catch(() => {});
          summary.suspended += 1;
        } else if (sub.paymentSourceId && sub.chargeAttempts < 4 && (!sub.lastChargeAt || now - sub.lastChargeAt > DAY_MS)) {
          const r = await chargeSubscription(sub, { kind: 'renewal' });
          if (r.status === 'active') summary.renewed += 1;
        }
      }
    } catch (err) {
      logger.error({ subscriptionId: sub.id, err: err.message }, 'Error en el ciclo de cobro');
    }
  }

  // Recordatorio un día antes de que termine la prueba.
  const soon = await prisma.subscription.findMany({
    where: { status: 'trialing', trialEndsAt: { gt: now, lte: addDays(now, 1) } },
    include: { plan: true },
  });
  for (const sub of soon) {
    const flag = sub.onboarding?.trialReminderSent;
    if (flag) continue;
    await sendTrialEnding({ subscription: sub, plan: sub.plan }).catch(() => {});
    await prisma.subscription.update({ where: { id: sub.id }, data: { onboarding: { ...(sub.onboarding ?? {}), trialReminderSent: true } } });
    summary.reminders += 1;
  }
  return summary;
}

// ---------------------------------------------------------------------------
//  Consulta y uso
// ---------------------------------------------------------------------------

export async function subscriptionForUser(userId) {
  return prisma.subscription.findUnique({ where: { userId }, include: { plan: true, user: { select: { id: true, name: true, email: true } } } });
}

/** Uso actual del cliente frente a los límites de su plan. */
export async function usageFor(sub) {
  const integrations = await prisma.userIntegration.findMany({ where: { userId: sub.userId }, select: { integrationId: true } });
  const ids = integrations.map((i) => i.integrationId);
  const [users, bots, contacts, conversations] = await Promise.all([
    ids.length ? prisma.userIntegration.groupBy({ by: ['userId'], where: { integrationId: { in: ids } } }).then((r) => r.length) : 1,
    ids.length ? prisma.botIntegration.count({ where: { metaIntegrationId: { in: ids }, active: true } }) : 0,
    ids.length ? prisma.conversation.groupBy({ by: ['contactId'], where: { integrationId: { in: ids } } }).then((r) => r.length) : 0,
    ids.length ? prisma.conversation.count({ where: { integrationId: { in: ids }, lastMessageAt: { gte: new Date(Date.now() - MONTH_MS) } } }) : 0,
  ]);
  const limits = sub.plan?.limits ?? {};
  return {
    numbers: { used: ids.length, limit: limits.numbers ?? null },
    users: { used: users, limit: limits.users ?? null },
    bots: { used: bots, limit: limits.bots ?? null },
    contacts: { used: contacts, limit: limits.contacts ?? null },
    conversationsPerMonth: { used: conversations, limit: limits.conversationsPerMonth ?? null },
  };
}

export const BLOCKING_STATUSES = new Set(['suspended', 'cancelled']);

export function serializeSubscription(sub, { usage, payments } = {}) {
  return {
    id: sub.id,
    status: sub.status,
    plan: sub.plan ? serializePlan(sub.plan) : { code: sub.planCode },
    businessName: sub.businessName,
    customerEmail: sub.customerEmail,
    customerPhone: sub.customerPhone,
    trialEndsAt: sub.trialEndsAt,
    currentPeriodStart: sub.currentPeriodStart,
    currentPeriodEnd: sub.currentPeriodEnd,
    graceUntil: sub.graceUntil,
    card: sub.paymentSourceId ? { brand: sub.cardBrand, last4: sub.cardLast4 } : null,
    setupFeePaid: sub.setupFeePaid,
    cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
    lastChargeAt: sub.lastChargeAt,
    lastChargeError: sub.lastChargeError,
    onboarding: sub.onboarding ?? {},
    notes: sub.notes,
    user: sub.user ? { id: sub.user.id, name: sub.user.name, email: sub.user.email } : undefined,
    createdAt: sub.createdAt,
    usage,
    payments: payments?.map((p) => ({ id: p.id, kind: p.kind, reference: p.reference, amountCents: p.amountCents, amountLabel: formatCop(p.amountCents), status: p.status, method: p.method, description: p.description, paidAt: p.paidAt, createdAt: p.createdAt })),
  };
}

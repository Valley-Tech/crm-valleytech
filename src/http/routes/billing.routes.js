import { Router } from 'express';
import { z } from 'zod';
import prisma from '../../lib/prisma.js';
import env from '../../config/env.js';
import { asyncHandler } from '../../lib/http.js';
import { badRequest, notFound, conflict } from '../../lib/errors.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { recordAudit } from '../../services/audit.js';
import { invalidateAccess } from '../../services/access.js';
import { connectEmbeddedSignup } from '../../services/embeddedOnboarding.js';
import {
  subscriptionForUser,
  serializeSubscription,
  usageFor,
  renewalCheckout,
  chargeSubscription,
  activePlans,
  serializePlan,
} from '../../billing/subscriptions.js';
import { acceptanceTokens, createPaymentSource, wompiConfigured } from '../../billing/wompi.js';
import { notifyTeam } from '../../billing/emails.js';
import { sendMail, layout, mailStatus } from '../../lib/mailer.js';

/**
 * Suscripción y onboarding del cliente del SaaS (rol Dueño) + administración
 * de suscripciones para el SuperAdmin.
 *
 * Cliente:   GET  /api/billing/me · POST /card · POST /pay-now · POST /cancel · POST /resume
 *            POST /api/billing/onboarding/meta (registro insertado) · POST /onboarding/bot-request
 * SuperAdmin: GET /api/admin/subscriptions · PATCH /api/admin/subscriptions/:id
 *            POST /api/admin/subscriptions/:id/charge · GET|PATCH /api/admin/plans
 */
const router = Router();
router.use(requireAuth);

async function mySubscription(req) {
  const sub = await subscriptionForUser(req.auth.userId);
  if (!sub) throw notFound('Tu usuario no tiene una suscripción del sitio (fue creado por ValleyTech).');
  return sub;
}

async function fullSubscription(sub) {
  const [usage, payments] = await Promise.all([
    usageFor(sub),
    prisma.payment.findMany({ where: { subscriptionId: sub.id }, orderBy: { createdAt: 'desc' }, take: 24 }),
  ]);
  return serializeSubscription(sub, { usage, payments });
}

// ---------------------------------------------------------------------------
//  Cliente (Dueño)
// ---------------------------------------------------------------------------

/** Resumen ligero para el encabezado y la redirección al onboarding. null si no es cliente del sitio. */
router.get(
  '/billing/status',
  asyncHandler(async (req, res) => {
    const sub = await subscriptionForUser(req.auth.userId);
    if (!sub) return res.json({ subscription: null });
    const numbers = await prisma.userIntegration.count({ where: { userId: req.auth.userId } });
    const onboarding = { ...(sub.onboarding ?? {}), metaConnected: Boolean(sub.onboarding?.metaConnected) || numbers > 0 };
    res.json({ subscription: { id: sub.id, status: sub.status, plan: sub.plan.name, planCode: sub.planCode, trialEndsAt: sub.trialEndsAt, currentPeriodEnd: sub.currentPeriodEnd, onboarding, numbers } });
  })
);

router.get(
  '/billing/me',
  asyncHandler(async (req, res) => {
    const sub = await mySubscription(req);
    res.json({ subscription: await fullSubscription(sub), plans: (await activePlans()).map(serializePlan), wompiReady: wompiConfigured() });
  })
);

/** Tokens para cambiar/agregar tarjeta desde el CRM (misma tokenización en el navegador). */
router.get(
  '/billing/wompi',
  asyncHandler(async (req, res) => {
    if (!wompiConfigured()) throw conflict('wompi_not_configured', 'El cobro no está configurado.');
    res.json({ publicKey: env.WOMPI_PUBLIC_KEY, env: env.WOMPI_ENV, apiBase: env.WOMPI_ENV === 'sandbox' ? 'https://sandbox.wompi.co/v1' : 'https://production.wompi.co/v1', ...(await acceptanceTokens()) });
  })
);

router.post(
  '/billing/card',
  asyncHandler(async (req, res) => {
    const sub = await mySubscription(req);
    const input = z.object({ cardToken: z.string().min(6), acceptanceToken: z.string().min(10), personalAuthToken: z.string().optional() }).parse(req.body);
    const source = await createPaymentSource({ cardToken: input.cardToken, customerEmail: sub.customerEmail, acceptanceToken: input.acceptanceToken, personalAuthToken: input.personalAuthToken });
    let updated = await prisma.subscription.update({
      where: { id: sub.id },
      data: { paymentSourceId: source.id, cardBrand: source.brand, cardLast4: source.last4, lastChargeError: null },
      include: { plan: true, user: { select: { id: true, name: true, email: true } } },
    });
    // Si debía dinero, se intenta cobrar de una vez con la tarjeta nueva.
    if (['past_due', 'suspended'].includes(updated.status)) {
      updated = await chargeSubscription(updated, { kind: 'renewal' });
      invalidateAccess(req.auth.userId);
    }
    await recordAudit({ tenantId: req.auth.tenantId, actorUserId: req.auth.userId, action: 'billing.card', entity: 'subscription', entityId: sub.id, metadata: { last4: source.last4 } });
    res.json({ subscription: await fullSubscription(updated) });
  })
);

/** Enlace de Wompi para pagar ahora (renovar o reactivar) con cualquier medio. */
router.post(
  '/billing/pay-now',
  asyncHandler(async (req, res) => {
    const sub = await mySubscription(req);
    if (sub.status === 'cancelled') await prisma.subscription.update({ where: { id: sub.id }, data: { cancelAtPeriodEnd: false } });
    const link = await renewalCheckout(sub);
    res.json(link);
  })
);

router.post(
  '/billing/cancel',
  asyncHandler(async (req, res) => {
    const sub = await mySubscription(req);
    const updated = await prisma.subscription.update({ where: { id: sub.id }, data: { cancelAtPeriodEnd: true }, include: { plan: true, user: { select: { id: true, name: true, email: true } } } });
    await recordAudit({ tenantId: req.auth.tenantId, actorUserId: req.auth.userId, action: 'billing.cancel', entity: 'subscription', entityId: sub.id });
    notifyTeam(`Cancelación programada: ${sub.businessName}`, [`Plan ${sub.plan.name} · termina el ${new Date(sub.currentPeriodEnd).toLocaleDateString('es-CO')}`, `Contacto: ${sub.customerEmail}`]).catch(() => {});
    res.json({ subscription: await fullSubscription(updated) });
  })
);

router.post(
  '/billing/resume',
  asyncHandler(async (req, res) => {
    const sub = await mySubscription(req);
    const updated = await prisma.subscription.update({ where: { id: sub.id }, data: { cancelAtPeriodEnd: false }, include: { plan: true, user: { select: { id: true, name: true, email: true } } } });
    res.json({ subscription: await fullSubscription(updated) });
  })
);

/** Paso 1 del onboarding: el cliente conecta su cuenta de Meta y queda asignado a su número. */
router.post(
  '/billing/onboarding/meta',
  requireRole('owner'),
  asyncHandler(async (req, res) => {
    const sub = await mySubscription(req);
    const input = z.object({ code: z.string().min(10), wabaId: z.string().optional(), phoneNumberId: z.string().optional(), coexistence: z.boolean().default(false) }).parse(req.body);
    const limit = sub.plan?.limits?.numbers ?? 1;
    const current = await prisma.userIntegration.count({ where: { userId: req.auth.userId } });
    if (current >= limit) throw conflict('plan_limit', `Tu plan ${sub.plan.name} incluye ${limit} número${limit === 1 ? '' : 's'} de WhatsApp. Mejora el plan para conectar otro.`);

    const integration = await connectEmbeddedSignup({ tenantId: req.auth.tenantId, actorUserId: req.auth.userId, ...input });
    await prisma.userIntegration.upsert({
      where: { userId_integrationId: { userId: req.auth.userId, integrationId: integration.id } },
      update: {},
      create: { userId: req.auth.userId, integrationId: integration.id },
    });
    invalidateAccess(req.auth.userId);
    await prisma.subscription.update({ where: { id: sub.id }, data: { onboarding: { ...(sub.onboarding ?? {}), metaConnected: true, metaConnectedAt: new Date().toISOString() } } });
    notifyTeam(`${sub.businessName} conectó su WhatsApp`, [`Número: ${integration.displayPhoneNumber} (${integration.verifiedName ?? 'sin nombre verificado'})`, `WABA: ${integration.wabaId} · phone_number_id: ${integration.phoneNumberId}`, 'Siguiente: crear y conectar su chatbot en Configuración → Chatbots.']).catch(() => {});
    res.status(201).json({ integration: { id: integration.id, displayPhoneNumber: integration.displayPhoneNumber, verifiedName: integration.verifiedName, isCoexistence: integration.isCoexistence } });
  })
);

/** Paso 2: el cliente describe su negocio; ValleyTech crea y conecta el chatbot. */
router.post(
  '/billing/onboarding/bot-request',
  requireRole('owner'),
  asyncHandler(async (req, res) => {
    const sub = await mySubscription(req);
    const input = z
      .object({
        businessType: z.string().trim().min(2).max(80),
        description: z.string().trim().min(10).max(4000),
        website: z.string().trim().max(200).optional(),
        menuUrl: z.string().trim().max(300).optional(),
        hours: z.string().trim().max(200).optional(),
        goals: z.array(z.string().max(60)).max(10).default([]),
        tone: z.string().trim().max(80).optional(),
      })
      .parse(req.body);
    const onboarding = { ...(sub.onboarding ?? {}), botRequest: input, botRequestedAt: new Date().toISOString(), botReady: false };
    const updated = await prisma.subscription.update({ where: { id: sub.id }, data: { onboarding }, include: { plan: true, user: { select: { id: true, name: true, email: true } } } });
    notifyTeam(`Solicitud de chatbot: ${sub.businessName}`, [
      `Tipo: ${input.businessType} · Tono: ${input.tone ?? '—'}`,
      `Objetivos: ${input.goals.join(', ') || '—'}`,
      `Web: ${input.website ?? '—'} · Menú/catálogo: ${input.menuUrl ?? '—'} · Horario: ${input.hours ?? '—'}`,
      `Descripción: ${input.description}`,
      `Contacto: ${sub.customerEmail} · ${sub.customerPhone ?? '—'}`,
    ]).catch(() => {});
    res.json({ subscription: await fullSubscription(updated) });
  })
);

// ---------------------------------------------------------------------------
//  SuperAdmin
// ---------------------------------------------------------------------------

router.get(
  '/admin/subscriptions',
  requireRole('superadmin'),
  asyncHandler(async (req, res) => {
    const status = req.query.status ? String(req.query.status) : undefined;
    const subs = await prisma.subscription.findMany({
      where: { tenantId: req.auth.tenantId, ...(status ? { status } : {}) },
      include: { plan: true, user: { select: { id: true, name: true, email: true } } },
      orderBy: { createdAt: 'desc' },
    });
    const totals = subs.reduce((acc, s) => { acc[s.status] = (acc[s.status] ?? 0) + 1; if (['active', 'trialing'].includes(s.status)) acc.mrr += s.plan.priceCop; return acc; }, { mrr: 0 });
    const checkouts = await prisma.checkout.findMany({ where: { tenantId: req.auth.tenantId, status: { in: ['pending', 'paid'] } }, orderBy: { createdAt: 'desc' }, take: 20, include: { plan: true } });
    res.json({
      items: subs.map((s) => serializeSubscription(s)),
      totals,
      pendingCheckouts: checkouts.map((c) => ({ id: c.id, status: c.status, mode: c.mode, plan: c.plan.name, businessName: c.businessName, contactName: c.contactName, email: c.email, phone: c.phone, amountCents: c.amountCents, createdAt: c.createdAt, expiresAt: c.expiresAt })),
    });
  })
);

router.get(
  '/admin/subscriptions/:id',
  requireRole('superadmin'),
  asyncHandler(async (req, res) => {
    const sub = await prisma.subscription.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId }, include: { plan: true, user: { select: { id: true, name: true, email: true } } } });
    if (!sub) throw notFound('Suscripción no encontrada');
    res.json({ subscription: await fullSubscription(sub) });
  })
);

/** Beth ajusta plan, estado (p. ej. marcar pagado en efectivo), notas y "chatbot listo". */
router.patch(
  '/admin/subscriptions/:id',
  requireRole('superadmin'),
  asyncHandler(async (req, res) => {
    const sub = await prisma.subscription.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId } });
    if (!sub) throw notFound('Suscripción no encontrada');
    const input = z
      .object({
        planCode: z.string().optional(),
        status: z.enum(['trialing', 'active', 'past_due', 'suspended', 'cancelled']).optional(),
        extendDays: z.number().int().min(1).max(366).optional(),
        notes: z.string().max(2000).nullable().optional(),
        botReady: z.boolean().optional(),
        setupFeePaid: z.boolean().optional(),
      })
      .parse(req.body);
    const data = {};
    if (input.planCode) {
      const plan = await prisma.plan.findUnique({ where: { code: input.planCode } });
      if (!plan) throw badRequest('Plan desconocido');
      data.planCode = plan.code;
    }
    if (input.status) { data.status = input.status; if (input.status === 'active') { data.graceUntil = null; data.lastChargeError = null; data.chargeAttempts = 0; } }
    if (input.extendDays) data.currentPeriodEnd = new Date(Math.max(Date.now(), new Date(sub.currentPeriodEnd).getTime()) + input.extendDays * 86400000);
    if (input.notes !== undefined) data.notes = input.notes;
    if (input.setupFeePaid !== undefined) data.setupFeePaid = input.setupFeePaid;
    if (input.botReady !== undefined) data.onboarding = { ...(sub.onboarding ?? {}), botReady: input.botReady, botReadyAt: input.botReady ? new Date().toISOString() : null };
    const updated = await prisma.subscription.update({ where: { id: sub.id }, data, include: { plan: true, user: { select: { id: true, name: true, email: true } } } });
    invalidateAccess(sub.userId);
    await recordAudit({ tenantId: req.auth.tenantId, actorUserId: req.auth.userId, action: 'subscription.update', entity: 'subscription', entityId: sub.id, metadata: input });
    res.json({ subscription: await fullSubscription(updated) });
  })
);

/** Cobro manual inmediato a la tarjeta guardada (p. ej. tras arreglar un problema). */
router.post(
  '/admin/subscriptions/:id/charge',
  requireRole('superadmin'),
  asyncHandler(async (req, res) => {
    const sub = await prisma.subscription.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId }, include: { plan: true, user: true } });
    if (!sub) throw notFound('Suscripción no encontrada');
    if (!sub.paymentSourceId) throw conflict('no_card', 'Este cliente no tiene tarjeta guardada; envíale el enlace de pago.');
    const updated = await chargeSubscription(sub, { kind: 'manual' });
    invalidateAccess(sub.userId);
    res.json({ subscription: await fullSubscription(updated) });
  })
);

/** Diagnóstico de correo: estado de la configuración y último envío. */
router.get(
  '/admin/mail/status',
  requireRole('superadmin'),
  asyncHandler(async (req, res) => { res.json(mailStatus()); })
);

/** Envía un correo de prueba (a NOTIFY_EMAIL o al indicado) y devuelve la respuesta de Brevo tal cual. */
router.post(
  '/admin/mail/test',
  requireRole('superadmin'),
  asyncHandler(async (req, res) => {
    const input = z.object({ to: z.string().email().optional() }).parse(req.body ?? {});
    const to = input.to ?? env.NOTIFY_EMAIL ?? req.auth.email;
    if (!to) throw badRequest('Indica un correo destino o configura NOTIFY_EMAIL');
    const result = await sendMail({ to, subject: 'Prueba de correo · CRM ValleyTech', html: layout({ title: 'El correo funciona', body: `<p>Este mensaje salió del CRM a las ${new Date().toLocaleString('es-CO')} usando Brevo con el remitente <strong>${env.MAIL_FROM_EMAIL}</strong>.</p><p>Si lo ves en Spam, marca "No es spam": mientras el remitente sea un Gmail sin dominio propio, Google puede filtrarlo.</p>` }) });
    res.json({ to, result, status: mailStatus() });
  })
);

router.get(
  '/admin/plans',
  requireRole('superadmin'),
  asyncHandler(async (req, res) => {
    const plans = await prisma.plan.findMany({ orderBy: { sortOrder: 'asc' } });
    res.json({ items: plans.map(serializePlan) });
  })
);

router.patch(
  '/admin/plans/:code',
  requireRole('superadmin'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        name: z.string().trim().min(2).max(60).optional(),
        tagline: z.string().trim().max(160).nullable().optional(),
        priceCop: z.number().int().min(0).optional(),
        setupFeeCop: z.number().int().min(0).optional(),
        trialDays: z.number().int().min(0).max(60).optional(),
        limits: z.record(z.any()).optional(),
        features: z.array(z.string().max(120)).max(20).optional(),
        highlight: z.boolean().optional(),
        active: z.boolean().optional(),
        sortOrder: z.number().int().optional(),
      })
      .parse(req.body);
    const plan = await prisma.plan.update({ where: { code: req.params.code }, data: input });
    res.json(serializePlan(plan));
  })
);

export default router;

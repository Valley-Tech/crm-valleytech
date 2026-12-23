import { Router } from 'express';
import { z } from 'zod';
import prisma from '../../lib/prisma.js';
import { asyncHandler } from '../../lib/http.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { recordAudit } from '../../services/audit.js';
import { subscriptionForUser } from '../../billing/subscriptions.js';
import { notifyTeam } from '../../billing/emails.js';
import { VERTICALS, VERTICAL_CODES, defaultProfile } from '../../demo/verticals.js';

/**
 * Chatbot demo del SaaS.
 *  Dueño:      GET /api/demo · POST /api/demo (activar) · PATCH /api/demo (perfil) · GET /api/demo/transcript
 *  SuperAdmin: GET /api/admin/demo-line · PATCH /api/admin/demo-line { integrationId }
 */
const router = Router();
router.use(['/demo', '/admin/demo-line'], requireAuth);

const digits = (s) => String(s ?? '').replace(/\D/g, '');

async function demoLine(tenantId) {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } });
  const id = tenant?.settings?.demoIntegrationId ?? null;
  if (!id) return null;
  const integration = await prisma.metaIntegration.findFirst({ where: { id, tenantId }, select: { id: true, displayPhoneNumber: true, verifiedName: true, active: true, phoneNumberId: true } });
  return integration;
}

const itemSchema = z.object({
  id: z.string().min(1).max(40).optional(),
  name: z.string().trim().min(2).max(60),
  price: z.number().min(0).max(100000000),
  category: z.string().trim().min(2).max(40),
  description: z.string().trim().max(120).optional().nullable(),
});
const profileSchema = z.object({
  businessName: z.string().trim().min(2).max(80).optional(),
  description: z.string().trim().max(600).optional(),
  address: z.string().trim().max(160).optional(),
  hours: z.string().trim().max(120).optional(),
  paymentMethods: z.array(z.string().trim().min(2).max(20)).max(6).optional(),
  deliveryFee: z.number().min(0).max(1000000).optional(),
  tone: z.string().trim().max(60).optional(),
  items: z.array(itemSchema).max(40).optional(),
  ownerPhone: z.string().trim().min(10).max(20).optional(),
});

function serializeDemo(demo, line) {
  const v = VERTICALS[demo.vertical] ?? VERTICALS.restaurant;
  return {
    id: demo.id,
    vertical: demo.vertical,
    verticalName: v.name,
    businessName: demo.businessName,
    ownerPhone: demo.ownerPhone,
    profile: demo.profile,
    status: demo.activeUntil < new Date() ? 'expired' : demo.status,
    activeUntil: demo.activeUntil,
    lastInboundAt: demo.lastInboundAt,
    stats: { messages: demo.stats?.messages ?? 0, orders: demo.stats?.orders ?? [] },
    line: line ? { phone: line.displayPhoneNumber, name: line.verifiedName, waLink: `https://wa.me/${digits(line.displayPhoneNumber)}?text=${encodeURIComponent('Hola')}` } : null,
    createdAt: demo.createdAt,
  };
}

function normalizeItems(items, vertical) {
  const cats = [];
  const out = items.map((it, i) => {
    const id = it.id && /^[a-z0-9_-]+$/i.test(it.id) ? it.id : `${vertical[0]}${i + 1}`;
    if (!cats.includes(it.category)) cats.push(it.category);
    return { id, name: it.name, price: Math.round(it.price), category: it.category, description: it.description || undefined };
  });
  return { items: out, categories: cats };
}

// ---------------------------------------------------------------------------
//  Dueño
// ---------------------------------------------------------------------------

router.get(
  '/demo',
  asyncHandler(async (req, res) => {
    const sub = await subscriptionForUser(req.auth.userId);
    const line = await demoLine(req.auth.tenantId);
    const demo = sub ? await prisma.demoBot.findUnique({ where: { subscriptionId: sub.id } }) : null;
    res.json({
      available: Boolean(line?.active),
      line: line ? { phone: line.displayPhoneNumber, name: line.verifiedName } : null,
      verticals: VERTICAL_CODES.map((code) => ({ code, name: VERTICALS[code].name, emoji: VERTICALS[code].emoji, sample: defaultProfile(code, { businessName: sub?.businessName }) })),
      subscription: sub ? { id: sub.id, status: sub.status, businessName: sub.businessName, phone: sub.customerPhone, trialEndsAt: sub.trialEndsAt, currentPeriodEnd: sub.currentPeriodEnd } : null,
      demo: demo ? serializeDemo(demo, line) : null,
    });
  })
);

/** Activa el demo (o lo reinicia con otro vertical). */
router.post(
  '/demo',
  requireRole('owner'),
  asyncHandler(async (req, res) => {
    const sub = await subscriptionForUser(req.auth.userId);
    if (!sub) throw notFound('Tu usuario no tiene una suscripción del sitio.');
    if (['suspended', 'cancelled'].includes(sub.status)) throw conflict('subscription_inactive', 'Tu suscripción está pausada; ponte al día para usar el demo.');
    const line = await demoLine(req.auth.tenantId);
    if (!line?.active) throw conflict('demo_unavailable', 'La línea de demos no está configurada todavía. Escríbenos y te la activamos.');

    const input = z.object({ vertical: z.enum(VERTICAL_CODES), profile: profileSchema.default({}) }).parse(req.body);
    const base = defaultProfile(input.vertical, { businessName: sub.businessName });
    const businessName = input.profile.businessName ?? sub.businessName;
    const ownerPhone = digits(input.profile.ownerPhone ?? sub.customerPhone);
    if (ownerPhone.length < 10) throw badRequest('Indica el número de WhatsApp (con indicativo) desde el que vas a probar el chatbot.');
    const { items, categories } = normalizeItems(input.profile.items ?? base.items, input.vertical);
    const profile = { ...base, ...input.profile, businessName, items, categories };
    delete profile.ownerPhone;
    const activeUntil = sub.status === 'trialing' && sub.trialEndsAt ? sub.trialEndsAt : sub.currentPeriodEnd;

    const demo = await prisma.demoBot.upsert({
      where: { subscriptionId: sub.id },
      update: { vertical: input.vertical, businessName, ownerPhone, profile, status: 'active', activeUntil },
      create: { tenantId: req.auth.tenantId, subscriptionId: sub.id, userId: req.auth.userId, vertical: input.vertical, businessName, ownerPhone, profile, activeUntil },
    });
    // El estado de conversación anterior (si cambió de vertical) se reinicia.
    const contact = await prisma.contact.findFirst({ where: { tenantId: req.auth.tenantId, waId: { in: [ownerPhone, `57${ownerPhone}`, ownerPhone.replace(/^57/, '')] } } });
    if (contact) {
      const conv = await prisma.conversation.findFirst({ where: { tenantId: req.auth.tenantId, contactId: contact.id, integrationId: line.id, status: { not: 'closed' } } });
      if (conv) await prisma.conversation.update({ where: { id: conv.id }, data: { botState: { ...(conv.botState ?? {}), demo: { step: 'start', cart: [] } } } });
    }
    if (!sub.customerPhone && ownerPhone) await prisma.subscription.update({ where: { id: sub.id }, data: { customerPhone: ownerPhone } });
    await prisma.subscription.update({ where: { id: sub.id }, data: { onboarding: { ...(sub.onboarding ?? {}), demoVertical: input.vertical, demoActivatedAt: new Date().toISOString() } } });
    await recordAudit({ tenantId: req.auth.tenantId, actorUserId: req.auth.userId, action: 'demo.activate', entity: 'demo_bot', entityId: demo.id, metadata: { vertical: input.vertical } });
    notifyTeam(`Demo activado: ${businessName} (${VERTICALS[input.vertical].name})`, [`Dueño: ${req.auth.name} · ${req.auth.email} · WhatsApp ${ownerPhone}`, `Vence: ${activeUntil.toLocaleDateString('es-CO')}`]).catch(() => {});
    res.status(201).json({ demo: serializeDemo(demo, line) });
  })
);

/** Edita el perfil del demo (nombre, horario, productos…). */
router.patch(
  '/demo',
  requireRole('owner'),
  asyncHandler(async (req, res) => {
    const sub = await subscriptionForUser(req.auth.userId);
    const demo = sub ? await prisma.demoBot.findUnique({ where: { subscriptionId: sub.id } }) : null;
    if (!demo) throw notFound('No tienes un demo activo');
    const input = z.object({ profile: profileSchema, status: z.enum(['active', 'paused']).optional() }).parse(req.body);
    const merged = { ...(demo.profile ?? {}), ...input.profile };
    if (input.profile.items) Object.assign(merged, normalizeItems(input.profile.items, demo.vertical));
    const ownerPhone = input.profile.ownerPhone ? digits(input.profile.ownerPhone) : demo.ownerPhone;
    delete merged.ownerPhone;
    const updated = await prisma.demoBot.update({
      where: { id: demo.id },
      data: { profile: merged, businessName: merged.businessName ?? demo.businessName, ownerPhone, ...(input.status ? { status: input.status } : {}) },
    });
    res.json({ demo: serializeDemo(updated, await demoLine(req.auth.tenantId)) });
  })
);

/** Conversación de prueba del dueño con la línea de demos (para verla en Bienvenida). */
router.get(
  '/demo/transcript',
  asyncHandler(async (req, res) => {
    const sub = await subscriptionForUser(req.auth.userId);
    const demo = sub ? await prisma.demoBot.findUnique({ where: { subscriptionId: sub.id } }) : null;
    const line = await demoLine(req.auth.tenantId);
    if (!demo || !line) return res.json({ items: [] });
    const phone = demo.ownerPhone;
    const contact = await prisma.contact.findFirst({ where: { tenantId: req.auth.tenantId, waId: { in: [phone, `57${phone}`, phone.replace(/^57/, '')] } } });
    if (!contact) return res.json({ items: [] });
    const conv = await prisma.conversation.findFirst({ where: { tenantId: req.auth.tenantId, contactId: contact.id, integrationId: line.id }, orderBy: { lastMessageAt: 'desc' } });
    if (!conv) return res.json({ items: [] });
    const messages = await prisma.message.findMany({ where: { conversationId: conv.id }, orderBy: { createdAt: 'desc' }, take: 60, select: { id: true, direction: true, type: true, text: true, content: true, createdAt: true, status: true } });
    res.json({ items: messages.reverse().map((m) => ({ id: m.id, direction: m.direction, type: m.type, text: m.text ?? textFromContent(m.content), createdAt: m.createdAt, status: m.status })) });
  })
);

function textFromContent(content) {
  if (!content) return '';
  if (content.text) return typeof content.text === 'string' ? content.text : content.text.body ?? '';
  const i = content.interactive;
  if (i?.body?.text) {
    const rows = i.action?.sections?.flatMap((s) => s.rows ?? []) ?? [];
    const buttons = i.action?.buttons?.map((b) => b.reply?.title) ?? [];
    return `${i.body.text}${rows.length ? `\n${rows.map((r) => `▸ ${r.title}`).join('\n')}` : ''}${buttons.length ? `\n[${buttons.join(' · ')}]` : ''}`;
  }
  return `[${content.type ?? 'mensaje'}]`;
}

// ---------------------------------------------------------------------------
//  SuperAdmin: línea de demos
// ---------------------------------------------------------------------------

router.get(
  '/admin/demo-line',
  requireRole('superadmin'),
  asyncHandler(async (req, res) => {
    const line = await demoLine(req.auth.tenantId);
    const integrations = await prisma.metaIntegration.findMany({ where: { tenantId: req.auth.tenantId, channel: 'whatsapp' }, select: { id: true, displayPhoneNumber: true, verifiedName: true, active: true, bots: { where: { active: true }, select: { id: true, name: true } } }, orderBy: { connectedAt: 'asc' } });
    const demos = await prisma.demoBot.findMany({ where: { tenantId: req.auth.tenantId }, orderBy: { createdAt: 'desc' }, include: { subscription: { select: { businessName: true, customerEmail: true, status: true } } } });
    res.json({
      line,
      integrations,
      demos: demos.map((d) => ({ ...serializeDemo(d, line), subscription: d.subscription })),
      note: 'La línea de demos es un número de WhatsApp de ValleyTech conectado al CRM (puede ser el número de prueba de Meta). No le asignes ningún chatbot externo: el CRM lo atiende con el demo interno.',
    });
  })
);

router.patch(
  '/admin/demo-line',
  requireRole('superadmin'),
  asyncHandler(async (req, res) => {
    const input = z.object({ integrationId: z.string().uuid().nullable() }).parse(req.body);
    if (input.integrationId) {
      const integration = await prisma.metaIntegration.findFirst({ where: { id: input.integrationId, tenantId: req.auth.tenantId }, include: { bots: { where: { active: true } } } });
      if (!integration) throw notFound('Número no encontrado');
      if (integration.bots.length) throw conflict('line_has_bot', `Ese número tiene el chatbot "${integration.bots[0].name}" asignado. La línea de demos debe ser un número sin chatbot externo.`);
    }
    const tenant = await prisma.tenant.findUnique({ where: { id: req.auth.tenantId }, select: { settings: true } });
    await prisma.tenant.update({ where: { id: req.auth.tenantId }, data: { settings: { ...(tenant?.settings ?? {}), demoIntegrationId: input.integrationId } } });
    await recordAudit({ tenantId: req.auth.tenantId, actorUserId: req.auth.userId, action: 'demo.line', entity: 'tenant', entityId: req.auth.tenantId, metadata: { integrationId: input.integrationId } });
    res.json({ line: await demoLine(req.auth.tenantId) });
  })
);

export default router;

import { Router } from 'express';
import { z } from 'zod';
import env from '../../config/env.js';
import prisma from '../../lib/prisma.js';
import logger from '../../lib/logger.js';
import { asyncHandler } from '../../lib/http.js';
import { AppError, notFound } from '../../lib/errors.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { recordAudit } from '../../services/audit.js';
import { metaCredentials } from '../../whatsapp/credentials.js';
import { MetaApiError } from '../../whatsapp/graph.js';
import { getAccount, getSubscriptions, unsubscribeAccount, isInstagramLoginToken } from '../../instagram/graph.js';
import { instagramLoginUrl, connectInstagramManually, subscribeInstagram, redirectUri, IG_WEBHOOK_FIELDS } from '../../instagram/connect.js';
import { instagramWebhookStatus } from '../../instagram/diagnostics.js';
import { decryptSecret } from '../../lib/crypto.js';

/**
 * Cuentas de Instagram del CRM (v3.5): conectar con el inicio de sesión
 * unificado o a mano, ver su estado, reactivar webhooks y desconectar.
 * Igual que "Números de WhatsApp": solo el SuperAdmin.
 */
const router = Router();
router.use('/instagram', requireAuth, requireRole('superadmin'));

/** Los errores de Meta salen como 422/502 legibles, no como "Error interno". */
function metaToApp(err) {
  if (err instanceof AppError) return err;
  if (err instanceof MetaApiError) {
    return new AppError(err.isAuthError ? 422 : 502, 'meta_error', `Meta respondió: ${err.message}${err.details ? ` (${err.details})` : ''}`, { code: err.code, subcode: err.subcode });
  }
  if (err?.status && err?.message) return new AppError(err.status, err.code ?? 'error', err.message);
  return err;
}
const wrap = (fn) => asyncHandler(async (req, res) => {
  try { await fn(req, res); } catch (err) { throw metaToApp(err); }
});

function serialize(i, extra = {}) {
  let tokenType = null;
  try { tokenType = isInstagramLoginToken(decryptSecret(i.accessTokenEnc)) ? 'instagram_login' : 'system_user'; } catch { tokenType = 'unknown'; }
  return {
    id: i.id,
    igId: i.phoneNumberId,
    username: i.username,
    name: i.verifiedName,
    avatarUrl: i.avatarUrl,
    businessId: i.businessId,
    active: i.active,
    webhookFields: i.webhookFields ?? [],
    onboardingMethod: i.onboardingMethod,
    echoPausesBot: i.echoPausesBot,
    botResumeMinutes: i.botResumeMinutes,
    tokenType,
    tokenExpiresAt: i.tokenExpiresAt,
    lastWebhookAt: i.lastWebhookAt,
    lastInboundAt: i.lastInboundAt,
    connectedAt: i.connectedAt,
    ...extra,
  };
}

/** Datos que hay que copiar en la app de Meta (paso 1 y paso 3) y estado de la configuración. */
router.get('/instagram/setup', wrap(async (req, res) => {
  const base = env.PUBLIC_URL.replace(/\/$/, '');
  res.json({
    appId: env.META_APP_ID,
    loginConfigured: Boolean(env.META_IG_LOGIN_CONFIG_ID),
    configId: env.META_IG_LOGIN_CONFIG_ID || null,
    redirectUri: redirectUri(),
    webhookUrl: `${base}/webhooks/instagram`,
    ownVerifyToken: Boolean(env.IG_WEBHOOK_VERIFY_TOKEN),
    fields: IG_WEBHOOK_FIELDS,
    apiVersion: env.IG_API_VERSION,
    humanAgent: env.IG_HUMAN_AGENT,
    legacySecret: Boolean(env.INSTAGRAM_APP_SECRET),
  });
}));

router.get('/instagram/login-url', wrap(async (req, res) => {
  res.json({ url: instagramLoginUrl({ tenantId: req.auth.tenantId, userId: req.auth.userId, role: req.auth.role }) });
}));

router.get('/instagram/accounts', wrap(async (req, res) => {
  const [items, bots, counts] = await Promise.all([
    prisma.metaIntegration.findMany({ where: { tenantId: req.auth.tenantId, channel: 'instagram' }, orderBy: { connectedAt: 'asc' } }),
    prisma.botIntegration.findMany({ where: { tenantId: req.auth.tenantId, channel: 'instagram', active: true }, select: { id: true, name: true, metaIntegrationId: true } }),
    prisma.conversation.groupBy({ by: ['integrationId'], where: { tenantId: req.auth.tenantId, channel: 'instagram' }, _count: { _all: true } }),
  ]);
  const forAll = bots.filter((b) => !b.metaIntegrationId);
  res.json({
    items: items.map((i) => serialize(i, {
      bots: [...bots.filter((b) => b.metaIntegrationId === i.id), ...forAll].map((b) => ({ id: b.id, name: b.name })),
      conversations: counts.find((c) => c.integrationId === i.id)?._count._all ?? 0,
    })),
    webhook: await instagramWebhookStatus().catch(() => null),
  });
}));

/** Conectar a mano: token del panel de Meta (+ ID de la cuenta si el token tiene varias). */
router.post('/instagram/accounts', wrap(async (req, res) => {
  const input = z.object({ accessToken: z.string().trim().min(20), igId: z.string().trim().regex(/^\d{5,}$/, 'El ID de la cuenta son solo números (17841…)').optional().or(z.literal('')) }).parse(req.body);
  const saved = await connectInstagramManually({ tenantId: req.auth.tenantId, userId: req.auth.userId, role: req.auth.role, accessToken: input.accessToken, igId: input.igId || null });
  res.status(201).json(saved);
}));

router.patch('/instagram/accounts/:id', wrap(async (req, res) => {
  const data = z.object({
    active: z.boolean().optional(),
    echoPausesBot: z.boolean().optional(),
    botResumeMinutes: z.number().int().min(1).max(24 * 60).optional(),
  }).parse(req.body);
  const found = await prisma.metaIntegration.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId, channel: 'instagram' } });
  if (!found) throw notFound('Cuenta de Instagram no encontrada');
  res.json(serialize(await prisma.metaIntegration.update({ where: { id: found.id }, data })));
}));

/** Vuelve a activar los webhooks de la cuenta (subscribed_apps). */
router.post('/instagram/accounts/:id/subscribe', wrap(async (req, res) => {
  const i = await prisma.metaIntegration.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId, channel: 'instagram' } });
  if (!i) throw notFound('Cuenta de Instagram no encontrada');
  const r = await subscribeInstagram({ igId: i.phoneNumberId, auth: metaCredentials(i) });
  await prisma.metaIntegration.update({ where: { id: i.id }, data: { webhookFields: r.fields } });
  res.json({ ok: true, fields: r.fields, warning: r.warning });
}));

/** Diagnóstico: token, suscripción de webhooks y último evento recibido. */
router.get('/instagram/accounts/:id/diagnose', wrap(async (req, res) => {
  const i = await prisma.metaIntegration.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId, channel: 'instagram' } });
  if (!i) throw notFound('Cuenta de Instagram no encontrada');
  const auth = metaCredentials(i);
  const checks = [];

  try {
    const acc = await getAccount({ igId: i.phoneNumberId, auth });
    checks.push({ key: 'token', ok: true, label: 'Token válido', detail: `Cuenta @${acc.username}` });
    if (acc.username && (acc.username !== i.username || acc.profile_picture_url !== i.avatarUrl)) {
      await prisma.metaIntegration.update({ where: { id: i.id }, data: { username: acc.username, displayPhoneNumber: `@${acc.username}`, verifiedName: acc.name ?? i.verifiedName, avatarUrl: acc.profile_picture_url ?? i.avatarUrl } });
    }
  } catch (err) {
    checks.push({ key: 'token', ok: false, label: 'Token válido', detail: `Meta rechazó el token: ${err.message}. Reconecta la cuenta.` });
  }

  try {
    const subs = await getSubscriptions({ igId: i.phoneNumberId, auth });
    const app = (subs?.data ?? []).find((a) => String(a.id) === String(env.META_APP_ID)) ?? subs?.data?.[0];
    const fields = app?.subscribed_fields ?? [];
    const missing = ['messages', 'messaging_postbacks', 'messaging_seen'].filter((f) => !fields.includes(f));
    checks.push({ key: 'subscription', ok: fields.length > 0 && missing.length === 0, label: 'Webhooks activos en la cuenta', detail: fields.length ? `Campos: ${fields.join(', ')}${missing.length ? ` · faltan: ${missing.join(', ')}` : ''}` : 'La cuenta no tiene webhooks activos para esta app: pulsa "Reactivar webhooks".' });
  } catch (err) {
    checks.push({ key: 'subscription', ok: false, label: 'Webhooks activos en la cuenta', detail: err.message });
  }

  const status = await instagramWebhookStatus().catch(() => null);
  const lastAt = i.lastWebhookAt ?? null;
  checks.push({
    key: 'webhook',
    ok: Boolean(lastAt),
    label: 'Eventos recibidos',
    detail: lastAt ? `Último evento: ${new Date(lastAt).toLocaleString('es-CO', { timeZone: 'America/Bogota' })}` : 'Todavía no llega ningún evento. Revisa que la URL del webhook de Instagram en la app de Meta sea la del CRM, que la app esté publicada (modo Activo) y que en la app de Instagram esté activado "Permitir acceso a los mensajes".',
  });
  if (status?.lastRejected) checks.push({ key: 'signature', ok: false, label: 'Firma de los webhooks', detail: `El ${new Date(status.lastRejected.at).toLocaleString('es-CO', { timeZone: 'America/Bogota' })} llegó un webhook con firma inválida: revisa META_APP_SECRET (o INSTAGRAM_APP_SECRET si usas el inicio de sesión de Instagram).` });

  res.json({ account: serialize(i), checks, webhook: status });
}));

router.delete('/instagram/accounts/:id', wrap(async (req, res) => {
  const { unsubscribe = false } = z.object({ unsubscribe: z.coerce.boolean().optional() }).parse(req.query);
  const i = await prisma.metaIntegration.findFirst({ where: { id: req.params.id, tenantId: req.auth.tenantId, channel: 'instagram' } });
  if (!i) throw notFound('Cuenta de Instagram no encontrada');

  let unsubscribed = null;
  if (unsubscribe) {
    try { await unsubscribeAccount({ igId: i.phoneNumberId, auth: metaCredentials(i) }); unsubscribed = true; } catch (err) { unsubscribed = false; logger.warn({ err: err.message }, 'No se pudo retirar la suscripción de Instagram'); }
  }
  const [conversations, bots] = await prisma.$transaction([
    prisma.conversation.updateMany({ where: { integrationId: i.id }, data: { integrationId: null } }),
    prisma.botIntegration.updateMany({ where: { metaIntegrationId: i.id }, data: { metaIntegrationId: null } }),
    prisma.metaIntegration.delete({ where: { id: i.id } }),
  ]);
  await recordAudit({ tenantId: req.auth.tenantId, actorUserId: req.auth.userId, action: 'instagram.delete', entity: 'meta_integration', entityId: i.id, metadata: { igId: i.phoneNumberId, username: i.username, conversations: conversations.count, bots: bots.count, unsubscribed } });
  res.json({ ok: true, detached: { conversations: conversations.count, bots: bots.count }, unsubscribed });
}));

export default router;

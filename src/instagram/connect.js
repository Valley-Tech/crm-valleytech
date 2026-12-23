import crypto from 'node:crypto';
import env from '../config/env.js';
import prisma from '../lib/prisma.js';
import logger from '../lib/logger.js';
import { encryptSecret } from '../lib/crypto.js';
import { recordAudit } from '../services/audit.js';
import { publishEvent } from '../realtime/events.js';
import {
  exchangeLoginCode, assignedInstagramAccounts, clientBusinessId, getAccount, subscribeAccount, igRequest, isInstagramLoginToken,
} from './graph.js';
import { forgetUnknownInstagramAccount } from './diagnostics.js';

/**
 * Conexión de cuentas de Instagram al CRM.
 *
 * Camino principal — inicio de sesión unificado (Facebook Login for Business):
 *   1. El CRM abre https://www.facebook.com/dialog/oauth con el config_id del paso 1.
 *   2. El cliente inicia sesión con Instagram o Facebook y elige sus cuentas.
 *   3. Meta vuelve a {PUBLIC_URL}/integrations/instagram/callback?code=…&state=…
 *   4. El CRM cambia el code por un token de usuario del sistema (no caduca),
 *      lee las cuentas asignadas (/me/assigned_instagram_accounts), las guarda
 *      y activa sus webhooks (/{IG_ID}/subscribed_apps).
 *
 * Camino manual — pegar el ID de la cuenta y un token generado en el panel de Meta.
 */

/** Campos de webhook que necesita la bandeja (mensajes, vistos, reacciones, botones y comentarios). */
export const IG_WEBHOOK_FIELDS = ['messages', 'messaging_postbacks', 'messaging_seen', 'message_reactions', 'message_edit', 'messaging_referral', 'comments'];
/** Sin Acceso avanzado, Meta rechaza "comments": se reintenta solo con mensajería. */
const MESSAGING_ONLY = IG_WEBHOOK_FIELDS.filter((f) => f !== 'comments');

export const redirectUri = () => `${env.PUBLIC_URL.replace(/\/$/, '')}/integrations/instagram/callback`;

// ---------------------------------------------------------------------------
// state firmado: el callback llega sin sesión, así que lleva el tenant firmado.
// ---------------------------------------------------------------------------
const STATE_TTL_MS = 20 * 60 * 1000;
const sign = (payload) => crypto.createHmac('sha256', env.JWT_SECRET).update(`ig-state:${payload}`).digest('base64url');

export function createState({ tenantId, userId, role }) {
  const payload = Buffer.from(JSON.stringify({ t: tenantId, u: userId, r: role, e: Date.now() + STATE_TTL_MS, n: crypto.randomBytes(8).toString('hex') })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

export function readState(state) {
  const [payload, sig] = String(state ?? '').split('.');
  if (!payload || !sig) throw new Error('El enlace de conexión no es válido. Vuelve a pulsar "Conectar Instagram".');
  const expected = sign(payload);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    throw new Error('El enlace de conexión no es válido. Vuelve a pulsar "Conectar Instagram".');
  }
  const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  if (Date.now() > data.e) throw new Error('El enlace de conexión venció (20 minutos). Vuelve a pulsar "Conectar Instagram".');
  return { tenantId: data.t, userId: data.u, role: data.r };
}

/** URL del botón "Conectar Instagram". */
export function instagramLoginUrl({ tenantId, userId, role }) {
  if (!env.META_IG_LOGIN_CONFIG_ID) {
    throw Object.assign(new Error('Falta META_IG_LOGIN_CONFIG_ID: crea la configuración del inicio de sesión unificado (paso 1 en la app de Meta) y pon su ID en Railway.'), { status: 422, code: 'ig_login_not_configured' });
  }
  const url = new URL('https://www.facebook.com/dialog/oauth');
  url.search = new URLSearchParams({
    client_id: env.META_APP_ID,
    config_id: env.META_IG_LOGIN_CONFIG_ID,
    redirect_uri: redirectUri(),
    response_type: 'code',
    display: 'popup',
    // Muestra siempre las dos opciones: iniciar sesión con Instagram o con Facebook.
    prompt: 'login',
    state: createState({ tenantId, userId, role }),
  }).toString();
  return url.toString();
}

// ---------------------------------------------------------------------------

/** Activa los webhooks de la cuenta; si Meta rechaza "comments" (falta Acceso avanzado), sigue sin ellos. */
export async function subscribeInstagram({ igId, auth }) {
  try {
    await subscribeAccount({ igId, auth, fields: IG_WEBHOOK_FIELDS });
    return { fields: IG_WEBHOOK_FIELDS, warning: null };
  } catch (err) {
    logger.warn({ igId, err: err.message }, 'Instagram rechazó la suscripción completa; se reintenta solo con mensajería');
    await subscribeAccount({ igId, auth, fields: MESSAGING_ONLY });
    return { fields: MESSAGING_ONLY, warning: 'Los comentarios quedan desactivados hasta que Meta apruebe el Acceso avanzado (Revisión de la App).' };
  }
}

/** Crea o actualiza la integración de una cuenta de Instagram y activa sus webhooks. */
export async function saveInstagramAccount({ tenantId, userId = null, role = null, igId, accessToken, businessId = null, method = 'unified_login' }) {
  const auth = { accessToken, appSecret: env.META_APP_SECRET };
  const account = await getAccount({ igId, auth });
  const username = account?.username ?? null;

  const existing = await prisma.metaIntegration.findUnique({ where: { phoneNumberId: String(igId) } });
  if (existing && existing.tenantId !== tenantId) {
    throw Object.assign(new Error(`La cuenta @${username ?? igId} ya está conectada en otro cliente del CRM.`), { status: 409, code: 'ig_account_taken' });
  }

  const data = {
    tenantId,
    channel: 'instagram',
    wabaId: `ig-${igId}`,
    phoneNumberId: String(igId),
    displayPhoneNumber: username ? `@${username}` : String(igId),
    verifiedName: account?.name ?? username ?? null,
    username,
    avatarUrl: account?.profile_picture_url ?? null,
    businessId,
    accessTokenEnc: encryptSecret(accessToken),
    // Los tokens del inicio de sesión de Instagram (heredado) caducan a los 60 días.
    tokenExpiresAt: isInstagramLoginToken(accessToken) ? new Date(Date.now() + 60 * 24 * 60 * 60 * 1000) : null,
    onboardingMethod: method,
    active: true,
  };

  const integration = existing
    ? await prisma.metaIntegration.update({ where: { id: existing.id }, data })
    // En Instagram, una respuesta desde la app (eco) es de una persona: pausa el bot como en Business Suite.
    : await prisma.metaIntegration.create({ data: { ...data, echoPausesBot: true } });

  let subscription = { fields: [], warning: null };
  try {
    subscription = await subscribeInstagram({ igId: String(igId), auth });
  } catch (err) {
    subscription.warning = `No se pudieron activar los webhooks de @${username}: ${err.message}`;
  }
  await prisma.metaIntegration.update({ where: { id: integration.id }, data: { webhookFields: subscription.fields } });

  // Quien conecta la cuenta (si no es superadmin) la ve en su bandeja.
  if (userId && role && role !== 'superadmin') {
    await prisma.userIntegration.upsert({
      where: { userId_integrationId: { userId, integrationId: integration.id } },
      update: {},
      create: { userId, integrationId: integration.id },
    }).catch(() => {});
  }

  await forgetUnknownInstagramAccount(igId).catch(() => {});
  await recordAudit({ tenantId, actorUserId: userId, action: existing ? 'instagram.reconnect' : 'instagram.connect', entity: 'meta_integration', entityId: integration.id, metadata: { igId, username, method, fields: subscription.fields } });
  await publishEvent({ tenantId, type: 'integration:updated', payload: { id: integration.id, event: 'INSTAGRAM_CONNECTED' } }).catch(() => {});

  return { id: integration.id, igId: String(igId), username, name: account?.name ?? null, fields: subscription.fields, warning: subscription.warning };
}

/** Paso 4 del inicio de sesión unificado (lo llama la ruta de redireccionamiento). */
export async function completeInstagramLogin({ code, state, error }) {
  if (error) throw new Error(`Meta canceló la conexión: ${error}`);
  if (!code) throw new Error('Meta no devolvió el código de autorización.');
  const { tenantId, userId, role } = readState(state);

  const { accessToken } = await exchangeLoginCode({ code, redirectUri: redirectUri() });
  const auth = { accessToken, appSecret: env.META_APP_SECRET };
  const [businessId, accounts] = await Promise.all([clientBusinessId(auth), assignedInstagramAccounts(auth)]);
  if (!accounts.length) {
    throw new Error('Meta no devolvió ninguna cuenta de Instagram. Vuelve a conectar y marca la cuenta en "Cuentas de Instagram", o usa "Conectar manualmente".');
  }

  const connected = [];
  const warnings = [];
  for (const a of accounts) {
    try {
      const saved = await saveInstagramAccount({ tenantId, userId, role, igId: a.id, accessToken, businessId });
      connected.push(saved);
      if (saved.warning) warnings.push(saved.warning);
    } catch (err) {
      warnings.push(`@${a.username ?? a.id}: ${err.message}`);
    }
  }
  if (!connected.length) throw new Error(warnings.join(' · ') || 'No se pudo conectar ninguna cuenta.');
  return { connected, warnings: [...new Set(warnings)] };
}

/**
 * Conexión manual: token del panel de Meta (paso 2 del inicio de sesión unificado,
 * o "Generar token" del heredado) y, si se conoce, el ID de la cuenta.
 */
export async function connectInstagramManually({ tenantId, userId, role, accessToken, igId = null }) {
  let id = igId;
  if (!id) {
    if (isInstagramLoginToken(accessToken)) {
      const me = await igRequest({ path: 'me', auth: accessToken, params: { fields: 'user_id,username' } });
      id = me?.user_id ?? me?.id;
    } else {
      const accounts = await assignedInstagramAccounts({ accessToken, appSecret: env.META_APP_SECRET });
      if (accounts.length !== 1) throw Object.assign(new Error(accounts.length ? 'El token tiene varias cuentas: indica el ID de la cuenta de Instagram.' : 'No encontré la cuenta con ese token: indica el ID de la cuenta de Instagram (17841…).'), { status: 422 });
      id = accounts[0].id;
    }
  }
  return saveInstagramAccount({ tenantId, userId, role, igId: String(id), accessToken, method: 'manual' });
}

import axios from 'axios';
import env from '../config/env.js';
import logger from '../lib/logger.js';
import { appSecretProof } from '../lib/signature.js';
import { MetaApiError } from '../whatsapp/graph.js';
import { resolveCredentials } from '../whatsapp/credentials.js';

/**
 * Cliente de la API de Instagram (mensajes, comentarios y perfiles).
 *
 * Dos tipos de token, dos hosts (docs de Meta, "Instagram Platform overview"):
 *   · Inicio de sesión unificado → token de usuario del sistema de integración
 *     (EAA…, no caduca) → graph.facebook.com. Es el que usa el CRM.
 *   · Inicio de sesión de Instagram (heredado) → token de usuario de Instagram
 *     (IGAA…, caduca a los 60 días) → graph.instagram.com.
 * Las rutas son las mismas: /{IG_ID}/messages, /{comment_id}/replies, /{IGSID}…
 */

export const isInstagramLoginToken = (token) => /^IG/.test(String(token ?? ''));

export function igBaseUrl(token) {
  return isInstagramLoginToken(token) ? 'https://graph.instagram.com' : env.META_GRAPH_URL;
}

/** Error de Instagram con las mismas banderas que los de WhatsApp (MetaApiError). */
export class InstagramApiError extends MetaApiError {
  /** Fuera de la ventana de 24 h (código 10, subcódigo 2534022) o usuario no disponible. */
  get isWindowClosed() {
    return (this.code === 10 && this.subcode === 2534022) || this.subcode === 2534022;
  }
  /** El cliente no está disponible (bloqueó, borró la cuenta o no acepta mensajes). */
  get isUserUnavailable() {
    return this.code === 551 || this.subcode === 1545041 || this.subcode === 2534014;
  }
}

function normalize(error) {
  const metaError = error.response?.data?.error;
  if (metaError) {
    return new InstagramApiError(metaError.message ?? 'Error de la API de Instagram', {
      status: error.response.status,
      code: metaError.code,
      subcode: metaError.error_subcode,
      details: metaError.error_user_msg ?? metaError.error_data?.details,
      requestId: error.response.headers?.['x-fb-trace-id'],
    });
  }
  return new InstagramApiError(error.message, { status: error.response?.status });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Llamada a la API de Instagram con reintentos en errores temporales.
 * `auth`: token (string) o credenciales de metaCredentials(integration).
 */
export async function igRequest({ method = 'GET', path, auth, data, params = {}, timeout = 30000 }) {
  const credentials = resolveCredentials(auth);
  const token = credentials.accessToken;
  const url = `${igBaseUrl(token)}/${env.IG_API_VERSION}/${path}`;
  // appsecret_proof solo aplica a graph.facebook.com con el secreto de la app dueña del token.
  let withProof = !isInstagramLoginToken(token) && credentials.appSecret !== null && Boolean(credentials.appSecret);
  let lastError;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await axios({
        method,
        url,
        data,
        params: withProof ? { ...params, appsecret_proof: appSecretProof(token, credentials.appSecret) } : params,
        timeout,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      });
      return response.data;
    } catch (raw) {
      lastError = normalize(raw);
      if (withProof && lastError.isAppSecretProofError) {
        withProof = false;
        continue;
      }
      const temporary = lastError.isRetryable || [429, 500, 502, 503, 504].includes(raw.response?.status) || ['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EAI_AGAIN'].includes(raw.code);
      if (!temporary || attempt === 3) break;
      logger.warn({ path, attempt, code: lastError.code }, 'Reintentando llamada a Instagram');
      await sleep(2 ** (attempt - 1) * 1000);
    }
  }
  throw lastError;
}

// ---------------------------------------------------------------------------
// Mensajes
// ---------------------------------------------------------------------------

/** Envía un mensaje ya en formato de Instagram. Devuelve el mid. */
export async function sendIgMessage({ igId, auth, recipient, message, tag = null }) {
  const body = { recipient, message };
  if (tag) {
    body.messaging_type = 'MESSAGE_TAG';
    body.tag = tag;
  }
  const data = await igRequest({ method: 'POST', path: `${igId}/messages`, auth, data: body });
  return { mid: data?.message_id ?? null, recipientId: data?.recipient_id ?? null };
}

/** "Escribiendo…", visto o reacción: sender_action (typing_on | typing_off | mark_seen | react | unreact). */
export async function sendSenderAction({ igId, auth, recipientId, action, payload }) {
  const body = { recipient: { id: recipientId }, sender_action: action };
  if (payload) body.payload = payload;
  return igRequest({ method: 'POST', path: `${igId}/messages`, auth, data: body });
}

/** Respuesta pública a un comentario. */
export async function replyToComment({ commentId, auth, text }) {
  const data = await igRequest({ method: 'POST', path: `${commentId}/replies`, auth, data: { message: text } });
  return { id: data?.id ?? null };
}

/** Respuesta privada (por DM) a un comentario: una sola vez y hasta 7 días después del comentario. */
export async function privateReply({ igId, auth, commentId, text }) {
  return sendIgMessage({ igId, auth, recipient: { comment_id: commentId }, message: { text } });
}

/** Oculta o muestra un comentario. */
export async function hideComment({ commentId, auth, hide = true }) {
  return igRequest({ method: 'POST', path: commentId, auth, data: { hide } });
}

// ---------------------------------------------------------------------------
// Perfiles y cuentas
// ---------------------------------------------------------------------------

/**
 * Perfil público del cliente que escribió (API de perfil de usuario de Instagram).
 * Meta solo lo entrega si el cliente ya le escribió a la cuenta.
 */
export async function getUserProfile({ igsid, auth }) {
  return igRequest({
    path: igsid,
    auth,
    params: { fields: 'name,username,profile_pic,follower_count,is_user_follow_business,is_business_follow_user,is_verified_user' },
    timeout: 10000,
  });
}

/** Datos de la cuenta profesional conectada. */
export async function getAccount({ igId, auth }) {
  return igRequest({ path: igId, auth, params: { fields: 'id,username,name,profile_picture_url' }, timeout: 15000 });
}

/** Activa los webhooks de la cuenta para esta app. */
export async function subscribeAccount({ igId, auth, fields }) {
  return igRequest({ method: 'POST', path: `${igId}/subscribed_apps`, auth, params: { subscribed_fields: fields.join(',') } });
}

export async function getSubscriptions({ igId, auth }) {
  return igRequest({ path: `${igId}/subscribed_apps`, auth });
}

export async function unsubscribeAccount({ igId, auth }) {
  return igRequest({ method: 'DELETE', path: `${igId}/subscribed_apps`, auth });
}

// ---------------------------------------------------------------------------
// Inicio de sesión unificado
// ---------------------------------------------------------------------------

/** Cambia el `code` del redireccionamiento por el token de usuario del sistema (no caduca). */
export async function exchangeLoginCode({ code, redirectUri }) {
  try {
    const { data } = await axios.get(`${env.META_GRAPH_URL}/${env.IG_API_VERSION}/oauth/access_token`, {
      params: { client_id: env.META_APP_ID, client_secret: env.META_APP_SECRET, redirect_uri: redirectUri, code },
      timeout: 20000,
    });
    if (!data?.access_token) throw new InstagramApiError('Meta no devolvió el token de acceso');
    return { accessToken: data.access_token, expiresIn: data.expires_in ?? null };
  } catch (err) {
    throw err instanceof InstagramApiError ? err : normalize(err);
  }
}

/** Cuentas de Instagram que el cliente compartió con la app en el inicio de sesión. */
export async function assignedInstagramAccounts(auth) {
  const accounts = [];
  let after = null;
  for (let page = 0; page < 20; page += 1) {
    const data = await igRequest({ path: 'me/assigned_instagram_accounts', auth, params: { fields: 'id,username', limit: 50, ...(after ? { after } : {}) } });
    accounts.push(...(data?.data ?? []));
    const next = data?.paging?.cursors?.after;
    if (!next || next === after || !data?.paging?.next) break;
    after = next;
  }
  return accounts;
}

/** Portafolio comercial del cliente que inició sesión. */
export async function clientBusinessId(auth) {
  try {
    const data = await igRequest({ path: 'me', auth, params: { fields: 'client_business_id' } });
    return data?.client_business_id ?? null;
  } catch {
    return null;
  }
}

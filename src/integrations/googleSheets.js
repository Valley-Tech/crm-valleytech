import crypto from 'node:crypto';
import axios from 'axios';
import env from '../config/env.js';
import logger from '../lib/logger.js';

/**
 * Google Sheets por REST con una cuenta de servicio (sin `googleapis`): el JWT
 * se firma con RS256 usando node:crypto y se cambia por un access token.
 *
 * Variables (las mismas que usan los bots): GOOGLE_CLIENT_EMAIL y
 * GOOGLE_PRIVATE_KEY, o todo el JSON de la cuenta en GOOGLE_SERVICE_ACCOUNT_JSON.
 * La hoja debe estar compartida con el correo de la cuenta de servicio (editor).
 */

const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

let cachedToken = null; // { value, exp }

export function sheetsCredentials() {
  if (env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    try {
      const j = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON);
      if (j.client_email && j.private_key) return { clientEmail: j.client_email, privateKey: j.private_key };
    } catch (err) {
      logger.warn({ err: err.message }, 'GOOGLE_SERVICE_ACCOUNT_JSON no es JSON válido');
    }
  }
  if (env.GOOGLE_CLIENT_EMAIL && env.GOOGLE_PRIVATE_KEY) {
    return { clientEmail: env.GOOGLE_CLIENT_EMAIL, privateKey: env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, '\n') };
  }
  return null;
}

export const sheetsConfigured = () => Boolean(sheetsCredentials());

const b64url = (input) => Buffer.from(typeof input === 'string' ? input : JSON.stringify(input)).toString('base64url');

export function signJwt({ clientEmail, privateKey, now = Math.floor(Date.now() / 1000) }) {
  const header = b64url({ alg: 'RS256', typ: 'JWT' });
  const claims = b64url({ iss: clientEmail, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 });
  const signature = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${claims}`), privateKey).toString('base64url');
  return `${header}.${claims}.${signature}`;
}

export async function accessToken({ http = axios } = {}) {
  if (cachedToken && cachedToken.exp > Date.now() + 60_000) return cachedToken.value;
  const creds = sheetsCredentials();
  if (!creds) throw new Error('Google Sheets no está configurado: faltan GOOGLE_CLIENT_EMAIL y GOOGLE_PRIVATE_KEY (o GOOGLE_SERVICE_ACCOUNT_JSON).');
  const assertion = signJwt(creds);
  const { data } = await http.post(TOKEN_URL, new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: 15000,
  });
  cachedToken = { value: data.access_token, exp: Date.now() + (data.expires_in ?? 3600) * 1000 };
  return cachedToken.value;
}

async function api(method, path, { data, params, http = axios } = {}) {
  const token = await accessToken({ http });
  try {
    const res = await http({ method, url: `${SHEETS}/${path}`, data, params, headers: { Authorization: `Bearer ${token}` }, timeout: 20000 });
    return res.data;
  } catch (err) {
    const msg = err.response?.data?.error?.message ?? err.message;
    throw new Error(`Google Sheets: ${msg}`);
  }
}

export const todaySheetName = (tz = 'America/Bogota') => {
  const parts = new Intl.DateTimeFormat('es-CO', { timeZone: tz, day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return `${get('day')}/${get('month')}/${get('year')}`;
};

/** Crea la hoja (pestaña) si no existe, copiando la plantilla si la hay. */
export async function ensureSheet(spreadsheetId, sheetName, { templateSheet, http } = {}) {
  const meta = await api('GET', spreadsheetId, { params: { fields: 'sheets.properties' }, http });
  const sheets = meta.sheets ?? [];
  if (sheets.some((s) => s.properties?.title === sheetName)) return { created: false };
  const template = templateSheet ? sheets.find((s) => s.properties?.title === templateSheet) : null;
  const requests = template
    ? [{ duplicateSheet: { sourceSheetId: template.properties.sheetId, newSheetName: sheetName } }]
    : [{ addSheet: { properties: { title: sheetName } } }];
  await api('POST', `${spreadsheetId}:batchUpdate`, { data: { requests }, http });
  return { created: true, fromTemplate: Boolean(template) };
}

/** Añade una fila y devuelve en qué fila quedó (para actualizar el estado después). */
export async function appendRow(spreadsheetId, sheetName, values, { http } = {}) {
  const range = `'${sheetName.replace(/'/g, "''")}'`;
  const data = await api('POST', `${spreadsheetId}/values/${encodeURIComponent(range)}:append`, {
    params: { valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS' },
    data: { values: [values] },
    http,
  });
  const updatedRange = data?.updates?.updatedRange ?? '';
  const row = Number((updatedRange.match(/![A-Z]+(\d+)/) ?? [])[1]) || null;
  return { row, updatedRange };
}

export async function updateCell(spreadsheetId, sheetName, cellA1, value, { http } = {}) {
  const range = `'${sheetName.replace(/'/g, "''")}'!${cellA1}`;
  return api('PUT', `${spreadsheetId}/values/${encodeURIComponent(range)}`, { params: { valueInputOption: 'RAW' }, data: { values: [[value]] }, http });
}

/** Columna (A, B, …, AA) a partir de un índice 1-based. */
export function columnLetter(n) {
  let s = '';
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

/** Prueba de conexión: lee el título de la hoja. */
export async function probe(spreadsheetId, { http } = {}) {
  const meta = await api('GET', spreadsheetId, { params: { fields: 'properties.title,sheets.properties.title' }, http });
  return { title: meta.properties?.title, sheets: (meta.sheets ?? []).map((s) => s.properties?.title) };
}

export const _resetTokenCache = () => { cachedToken = null; };

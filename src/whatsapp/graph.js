import axios from 'axios';
import env from '../config/env.js';
import logger from '../lib/logger.js';
import { appSecretProof } from '../lib/signature.js';
import { resolveCredentials } from './credentials.js';

export class MetaApiError extends Error {
  constructor(message, { status, code, subcode, details, requestId, network = false } = {}) {
    super(message);
    this.name = 'MetaApiError';
    this.network = network; // v3.4.6: la petición no llegó a tener respuesta (timeout, conexión cortada, DNS)
    this.status = status;
    this.code = code;
    this.subcode = subcode;
    this.details = details;
    this.requestId = requestId;
  }

  /** ¿Tiene sentido reintentar? Límites de tasa y fallos temporales de Meta. */
  get isRetryable() {
    // v3.4.6: "timeout of 20000ms exceeded", ECONNRESET… son fallas de red pasajeras: se reintenta
    // (antes el mensaje quedaba como fallido al primer intento y el cliente no recibía la respuesta).
    if (this.network) return true;
    if (this.code === 130429 || this.code === 131056 || this.code === 4 || this.code === 80007) return true;
    return this.status === 429 || (this.status >= 500 && this.status <= 599);
  }

  /** Error 131047: ventana de servicio de 24 horas cerrada. */
  get isWindowClosed() {
    return this.code === 131047;
  }

  /** El token del cliente dejó de servir: hay que reconectar la integración. */
  get isAuthError() {
    return this.status === 401 || this.code === 190;
  }

  /** Meta no aceptó el appsecret_proof: el token es de otra app de Meta. */
  get isAppSecretProofError() {
    return /appsecret_proof/i.test(this.message ?? '');
  }
}

export const APP_SECRET_MISMATCH_HINT =
  'El token pertenece a otra app de Meta distinta de la del CRM. Genera el token desde la app del CRM ' +
  '(usuario del sistema → Generar token → elige la app del CRM) o indica el App ID y el App Secret de la app dueña del token.';

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 3;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalize(error) {
  const metaError = error.response?.data?.error;
  if (metaError) {
    return new MetaApiError(metaError.message ?? 'Error de la API de Meta', {
      status: error.response.status,
      code: metaError.code,
      subcode: metaError.error_subcode,
      details: metaError.error_data?.details ?? metaError.error_user_msg,
      requestId: error.response.headers?.['x-fb-trace-id'],
    });
  }
  // v3.4.6: sin respuesta de Meta (timeout, ECONNRESET, ETIMEDOUT, EAI_AGAIN…) → error de red, reintentable.
  if (!error.response) return new MetaApiError(error.message, { network: true, code: error.code });
  return new MetaApiError(error.message, { status: error.response?.status });
}

/**
 * Llamada a la Graph API con reintentos y errores tipados.
 *
 * A diferencia del sendToWhatsApp original, nunca devuelve undefined en
 * silencio: o devuelve el cuerpo de la respuesta, o lanza un MetaApiError.
 */
export async function graphRequest({ method = 'GET', path, accessToken, data, params = {}, timeout = 20000, apiVersion = null }) {
  const credentials = resolveCredentials(accessToken);
  const url = `${env.META_GRAPH_URL}/${apiVersion || env.META_API_VERSION}/${path}`;

  // appsecret_proof solo tiene sentido con el secreto de la app dueña del token.
  // appSecret === null significa "no mandar prueba" (token de una app que no la exige).
  let withProof = credentials.appSecret !== null;
  let lastError;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const query = withProof
      ? { ...params, appsecret_proof: appSecretProof(credentials.accessToken, credentials.appSecret) }
      : { ...params };
    try {
      const response = await axios({
        method,
        url,
        data,
        params: query,
        timeout,
        headers: {
          Authorization: `Bearer ${credentials.accessToken}`,
          // Con FormData axios calcula el boundary solo; no hay que fijar el Content-Type.
          ...(typeof FormData !== 'undefined' && data instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
        },
      });
      return response.data;
    } catch (rawError) {
      lastError = normalize(rawError);

      // El token es de otra app de Meta: se reintenta una vez sin la prueba.
      // Funciona si esa app no tiene activado "Exigir clave secreta de la app";
      // si la exige, el error vuelve y se explica cómo resolverlo.
      if (withProof && lastError.isAppSecretProofError) {
        logger.warn({ path }, 'Meta rechazó el appsecret_proof; reintentando sin prueba (token de otra app)');
        withProof = false;
        continue;
      }
      if (!withProof && lastError.isAppSecretProofError) {
        lastError = new MetaApiError(`${lastError.message}. ${APP_SECRET_MISMATCH_HINT}`, lastError);
        break;
      }

      const retryable = lastError.isRetryable || RETRYABLE_STATUS.has(rawError.response?.status);
      if (!retryable || attempt === MAX_ATTEMPTS) break;

      const waitMs = 2 ** (attempt - 1) * 1000;
      logger.warn({ path, attempt, waitMs, code: lastError.code }, 'Reintentando llamada a Meta');
      await sleep(waitMs);
    }
  }

  throw lastError;
}

/** Descarga binaria (usada para multimedia); devuelve un Buffer. */
export async function graphDownload(url, accessToken) {
  const credentials = resolveCredentials(accessToken);
  const response = await axios({
    method: 'GET',
    url,
    responseType: 'arraybuffer',
    timeout: 60000,
    headers: { Authorization: `Bearer ${credentials.accessToken}` },
  });
  return {
    buffer: Buffer.from(response.data),
    contentType: response.headers['content-type'],
    contentLength: Number(response.headers['content-length'] ?? response.data.byteLength),
  };
}

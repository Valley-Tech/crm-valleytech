import crypto from 'node:crypto';
import axios from 'axios';
import env from '../config/env.js';
import logger from '../lib/logger.js';

/**
 * Cliente mínimo de Wompi (API v1) por REST, sin SDK.
 *
 *  - Web Checkout: el cliente paga en la página de Wompi (tarjeta, PSE, Nequi,
 *    Bancolombia…) y vuelve al sitio con ?id=<transacción>.
 *  - Tarjeta guardada: el navegador tokeniza la tarjeta con la llave pública
 *    (el número nunca pasa por nuestro servidor); aquí se crea la fuente de
 *    pago con la llave privada y se cobra cada mes (recurrent: true).
 *  - Eventos: Wompi avisa a /api/webhooks/wompi; se valida el checksum con el
 *    secreto de eventos antes de tocar nada.
 *
 * Variables: WOMPI_PUBLIC_KEY, WOMPI_PRIVATE_KEY, WOMPI_EVENTS_SECRET,
 * WOMPI_INTEGRITY_SECRET, WOMPI_ENV (production | sandbox; se deduce de la llave).
 */

export const WOMPI_BASE = { production: 'https://production.wompi.co/v1', sandbox: 'https://sandbox.wompi.co/v1' };
export const CHECKOUT_URL = 'https://checkout.wompi.co/p/';

export class WompiError extends Error {
  constructor(message, { status, type, data } = {}) {
    super(message);
    this.name = 'WompiError';
    this.status = status;
    this.type = type;
    this.data = data;
  }
}

export const wompiConfigured = () => Boolean(env.WOMPI_PUBLIC_KEY && env.WOMPI_PRIVATE_KEY && env.WOMPI_INTEGRITY_SECRET);
const base = () => WOMPI_BASE[env.WOMPI_ENV] ?? WOMPI_BASE.production;

async function call(method, path, { data, key, params } = {}) {
  try {
    const response = await axios({
      method,
      url: `${base()}${path}`,
      data,
      params,
      timeout: 30000,
      headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), 'content-type': 'application/json' },
    });
    return response.data?.data ?? response.data;
  } catch (err) {
    const status = err.response?.status;
    const body = err.response?.data;
    const reason = body?.error?.reason ?? body?.error?.messages ?? body?.error?.type;
    const text = typeof reason === 'string' ? reason : reason ? JSON.stringify(reason) : err.message;
    throw new WompiError(`Wompi ${status ?? ''}: ${text}`.trim(), { status, type: body?.error?.type, data: body });
  }
}

/** Firma de integridad: SHA-256(referencia + monto + moneda [+ expiración] + secreto). */
export function integritySignature({ reference, amountInCents, currency = 'COP', expirationTime, secret = env.WOMPI_INTEGRITY_SECRET }) {
  const chain = `${reference}${amountInCents}${currency}${expirationTime ?? ''}${secret}`;
  return crypto.createHash('sha256').update(chain, 'utf8').digest('hex');
}

/** URL del Web Checkout de Wompi para que el cliente pague con cualquier medio. */
export function checkoutUrl({ reference, amountInCents, currency = 'COP', redirectUrl, customer = {}, expirationTime }) {
  const params = new URLSearchParams({
    'public-key': env.WOMPI_PUBLIC_KEY,
    currency,
    'amount-in-cents': String(amountInCents),
    reference,
    'signature:integrity': integritySignature({ reference, amountInCents, currency, expirationTime }),
    'redirect-url': redirectUrl,
  });
  if (expirationTime) params.set('expiration-time', expirationTime);
  if (customer.email) params.set('customer-data:email', customer.email);
  if (customer.fullName) params.set('customer-data:full-name', customer.fullName);
  if (customer.phone) params.set('customer-data:phone-number', String(customer.phone).replace(/\D/g, ''));
  return `${CHECKOUT_URL}?${params.toString()}`;
}

/** Tokens de aceptación (términos de Wompi y tratamiento de datos) que el cliente debe aceptar. */
export async function acceptanceTokens() {
  const merchant = await call('GET', `/merchants/${env.WOMPI_PUBLIC_KEY}`);
  return {
    acceptanceToken: merchant?.presigned_acceptance?.acceptance_token ?? null,
    acceptancePermalink: merchant?.presigned_acceptance?.permalink ?? null,
    personalAuthToken: merchant?.presigned_personal_data_auth?.acceptance_token ?? null,
    personalAuthPermalink: merchant?.presigned_personal_data_auth?.permalink ?? null,
  };
}

/** Crea la fuente de pago (tarjeta guardada) a partir del token que generó el navegador. */
export async function createPaymentSource({ cardToken, customerEmail, acceptanceToken, personalAuthToken }) {
  const source = await call('POST', '/payment_sources', {
    key: env.WOMPI_PRIVATE_KEY,
    data: {
      type: 'CARD',
      token: cardToken,
      customer_email: customerEmail,
      acceptance_token: acceptanceToken,
      ...(personalAuthToken ? { accept_personal_auth: personalAuthToken } : {}),
    },
  });
  if (!source?.id || source.status !== 'AVAILABLE') {
    throw new WompiError(`La tarjeta no quedó disponible (${source?.status ?? 'sin respuesta'})`, { data: source });
  }
  return {
    id: source.id,
    status: source.status,
    brand: source.public_data?.brand ?? source.public_data?.type ?? null,
    last4: source.public_data?.last_four ?? null,
    expMonth: source.public_data?.exp_month ?? null,
    expYear: source.public_data?.exp_year ?? null,
  };
}

/** Cobra a una fuente de pago guardada y espera el resultado (hasta ~25 s). */
export async function chargePaymentSource({ paymentSourceId, amountInCents, currency = 'COP', reference, customerEmail, installments = 1 }) {
  const created = await call('POST', '/transactions', {
    key: env.WOMPI_PRIVATE_KEY,
    data: {
      amount_in_cents: amountInCents,
      currency,
      customer_email: customerEmail,
      payment_method: { installments },
      reference,
      payment_source_id: paymentSourceId,
      recurrent: true,
      signature: integritySignature({ reference, amountInCents, currency }),
    },
  });
  let txn = created;
  const started = Date.now();
  while (txn?.status === 'PENDING' && Date.now() - started < 25000) {
    await new Promise((r) => setTimeout(r, 2500));
    txn = await getTransaction(created.id);
  }
  return normalizeTransaction(txn);
}

export async function getTransaction(id) {
  const txn = await call('GET', `/transactions/${encodeURIComponent(id)}`);
  return normalizeTransaction(txn);
}

export function normalizeTransaction(t) {
  if (!t) return null;
  return {
    id: t.id,
    status: t.status, // APPROVED | DECLINED | VOIDED | ERROR | PENDING
    statusMessage: t.status_message ?? null,
    reference: t.reference,
    amountInCents: t.amount_in_cents,
    currency: t.currency,
    method: t.payment_method_type ?? t.payment_method?.type ?? null,
    customerEmail: t.customer_email ?? null,
    paymentSourceId: t.payment_source_id ?? null,
    finalizedAt: t.finalized_at ?? null,
    createdAt: t.created_at ?? null,
    raw: t,
  };
}

/**
 * Valida la firma de un evento de Wompi:
 * SHA-256(valores de signature.properties concatenados + timestamp + secreto de eventos).
 */
export function verifyEventSignature(event, secret = env.WOMPI_EVENTS_SECRET) {
  if (!secret) return { ok: false, reason: 'WOMPI_EVENTS_SECRET no configurado' };
  const props = event?.signature?.properties;
  const checksum = event?.signature?.checksum;
  if (!Array.isArray(props) || !checksum || event?.timestamp == null) return { ok: false, reason: 'evento sin firma' };
  const values = props.map((path) => path.split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), event.data));
  if (values.some((v) => v === undefined)) return { ok: false, reason: 'propiedad firmada ausente' };
  const chain = `${values.join('')}${event.timestamp}${secret}`;
  const expected = crypto.createHash('sha256').update(chain, 'utf8').digest('hex');
  const a = Buffer.from(expected.toLowerCase());
  const b = Buffer.from(String(checksum).toLowerCase());
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) logger.warn({ event: event.event, reference: event.data?.transaction?.reference }, 'Evento de Wompi con firma inválida');
  return { ok, reason: ok ? null : 'checksum no coincide' };
}

export const formatCop = (cents) => `$${Math.round(cents / 100).toLocaleString('es-CO')} COP`;

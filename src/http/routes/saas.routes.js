import { Router } from 'express';
import { z } from 'zod';
import env from '../../config/env.js';
import logger from '../../lib/logger.js';
import { asyncHandler } from '../../lib/http.js';
import { badRequest, conflict } from '../../lib/errors.js';
import { signToken } from '../middleware/auth.js';
import { profileOf } from './auth.routes.js';
import {
  activePlans,
  serializePlan,
  createCheckout,
  serializeCheckout,
  loadCheckout,
  attachCardToCheckout,
  applyTransaction,
  verifyTransactionById,
  registerFromCheckout,
} from '../../billing/subscriptions.js';
import { acceptanceTokens, verifyEventSignature, normalizeTransaction, wompiConfigured } from '../../billing/wompi.js';
import { applyOrderTransaction } from '../../agent/orders.js';

/**
 * API pública del SaaS (la usa el sitio valleytech-site). Sin autenticación:
 * cada checkout se protege con su propio token de registro, y el webhook de
 * Wompi con la firma de eventos.
 *
 * Flujo:  POST /checkouts → (pago en Wompi | tarjeta guardada) → GET /checkouts/:id
 *         → POST /checkouts/:id/register → token JWT → el cliente entra al CRM.
 */
const router = Router();

// Límite sencillo por IP para las rutas públicas (sin dependencias).
const hits = new Map();
function rateLimit(max, windowMs) {
  return (req, res, next) => {
    const key = `${req.ip}:${req.path}`;
    const now = Date.now();
    const entry = hits.get(key) ?? { count: 0, start: now };
    if (now - entry.start > windowMs) { entry.count = 0; entry.start = now; }
    entry.count += 1;
    hits.set(key, entry);
    if (hits.size > 5000) hits.clear();
    if (entry.count > max) return res.status(429).json({ error: { code: 'rate_limited', message: 'Demasiados intentos, espera un momento.' } });
    return next();
  };
}

router.get(
  '/api/public/plans',
  asyncHandler(async (req, res) => {
    const plans = await activePlans();
    res.json({ items: plans.map(serializePlan), currency: 'COP', wompiReady: wompiConfigured(), crmUrl: env.PUBLIC_URL, whatsapp: '573225435157' });
  })
);

/** Llave pública y tokens de aceptación para tokenizar la tarjeta en el navegador (prueba gratis). */
router.get(
  '/api/public/wompi',
  asyncHandler(async (req, res) => {
    if (!wompiConfigured()) throw conflict('wompi_not_configured', 'El cobro no está configurado todavía.');
    const tokens = await acceptanceTokens();
    res.json({ publicKey: env.WOMPI_PUBLIC_KEY, env: env.WOMPI_ENV, apiBase: env.WOMPI_ENV === 'sandbox' ? 'https://sandbox.wompi.co/v1' : 'https://production.wompi.co/v1', ...tokens });
  })
);

const checkoutSchema = z.object({
  planCode: z.string().min(2).max(30),
  mode: z.enum(['trial', 'pay']),
  businessName: z.string().trim().min(2).max(120),
  contactName: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(160),
  phone: z.string().trim().min(7).max(20).optional(),
  city: z.string().trim().max(80).optional(),
  acceptTerms: z.literal(true, { errorMap: () => ({ message: 'Debes aceptar los términos y la política de datos' }) }),
});

router.post(
  '/api/public/checkouts',
  rateLimit(20, 10 * 60 * 1000),
  asyncHandler(async (req, res) => {
    const input = checkoutSchema.parse(req.body);
    const { checkout, plan } = await createCheckout(input);
    logger.info({ checkoutId: checkout.id, plan: plan.code, mode: input.mode }, 'Nuevo checkout desde el sitio');
    res.status(201).json(serializeCheckout(checkout, plan));
  })
);

router.get(
  '/api/public/checkouts/:id',
  rateLimit(120, 10 * 60 * 1000),
  asyncHandler(async (req, res) => {
    const checkout = await loadCheckout(req.params.id, String(req.query.t ?? ''));
    res.json(serializeCheckout(checkout, checkout.plan));
  })
);

/** Prueba gratis: guarda la tarjeta tokenizada por el navegador (el número nunca llega aquí). */
router.post(
  '/api/public/checkouts/:id/card',
  rateLimit(10, 10 * 60 * 1000),
  asyncHandler(async (req, res) => {
    const input = z.object({ token: z.string().min(10), cardToken: z.string().min(6), acceptanceToken: z.string().min(10), personalAuthToken: z.string().optional() }).parse(req.body);
    const checkout = await loadCheckout(req.params.id, input.token);
    if (checkout.mode !== 'trial') throw badRequest('Este checkout es de pago inmediato');
    const updated = await attachCardToCheckout(checkout, input);
    res.json(serializeCheckout(updated, updated.plan));
  })
);

/** Al volver del Web Checkout (?id=transacción): se verifica en Wompi sin esperar al webhook. */
router.post(
  '/api/public/checkouts/:id/verify',
  rateLimit(30, 10 * 60 * 1000),
  asyncHandler(async (req, res) => {
    const input = z.object({ token: z.string().min(10), transactionId: z.string().min(6) }).parse(req.body);
    let checkout = await loadCheckout(req.params.id, input.token);
    if (checkout.status === 'pending') {
      const { txn } = await verifyTransactionById(input.transactionId);
      if (txn.reference !== checkout.reference) throw badRequest('La transacción no corresponde a este registro');
      checkout = await loadCheckout(req.params.id, input.token);
      if (checkout.status === 'pending') {
        return res.json({ ...serializeCheckout(checkout, checkout.plan), transactionStatus: txn.status, transactionMessage: txn.statusMessage });
      }
    }
    res.json(serializeCheckout(checkout, checkout.plan));
  })
);

/** Crea el usuario (Dueño) con su correo y contraseña una vez confirmado el pago. */
router.post(
  '/api/public/checkouts/:id/register',
  rateLimit(10, 10 * 60 * 1000),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        token: z.string().min(10),
        name: z.string().trim().min(2).max(120),
        email: z.string().trim().email().max(160),
        password: z.string().min(8, 'La contraseña debe tener al menos 8 caracteres').max(128),
      })
      .parse(req.body);
    const checkout = await loadCheckout(req.params.id, input.token);
    const { user } = await registerFromCheckout(checkout, input);
    res.status(201).json({ token: signToken(user), user: await profileOf(user.id), crmUrl: env.PUBLIC_URL });
  })
);

/** Eventos de Wompi (transaction.updated). Siempre 200 para que Wompi no reintente sin fin. */
router.post(
  '/api/webhooks/wompi',
  asyncHandler(async (req, res) => {
    const event = req.body;
    const check = verifyEventSignature(event);
    if (!check.ok) {
      logger.warn({ reason: check.reason }, 'Evento de Wompi rechazado');
      return res.status(200).json({ ok: false, reason: check.reason });
    }
    if (event.event === 'transaction.updated' && event.data?.transaction) {
      const txn = normalizeTransaction(event.data.transaction);
      let result = await applyTransaction(txn);
      // Si no es una suscripción, puede ser un pedido del motor nativo (referencia ORD-…).
      if (result.ignored === 'referencia desconocida') result = await applyOrderTransaction(txn);
      logger.info({ reference: txn.reference, status: txn.status, applied: result.status ?? result.ignored }, 'Evento de Wompi procesado');
      return res.json({ ok: true });
    }
    res.json({ ok: true, ignored: event.event });
  })
);

export default router;

/** Útil para pruebas: limpia el limitador. */
export const _resetRateLimit = () => hits.clear();

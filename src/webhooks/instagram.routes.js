import express, { Router } from 'express';
import env from '../config/env.js';
import logger from '../lib/logger.js';
import { isValidMetaSignature } from '../lib/signature.js';
import { inboundQueue } from '../queues/index.js';
import { webhookSecrets } from '../services/webhookSecrets.js';
import { noteInstagramWebhook } from '../instagram/diagnostics.js';
import { completeInstagramLogin } from '../instagram/connect.js';

const router = Router();

/** Token de verificación del webhook de Instagram (si no hay uno propio, el de WhatsApp). */
export const igVerifyToken = () => env.IG_WEBHOOK_VERIFY_TOKEN || env.META_WEBHOOK_VERIFY_TOKEN;

/** Secretos con los que Meta puede firmar un webhook de Instagram. */
async function igSecrets(force = false) {
  return [...(await webhookSecrets({ force })), env.INSTAGRAM_APP_SECRET].filter(Boolean);
}

/** Un job por cuenta (entry): así una cuenta lenta no frena a las demás. */
export function instagramJobs(body, options = {}) {
  return (body?.entry ?? []).map((entry) => ({
    name: 'instagram',
    data: { channel: 'instagram', entryId: String(entry.id ?? ''), entry, receivedAt: new Date().toISOString(), options },
  }));
}

/** Verificación: Meta llama una vez al pulsar "Verificar y guardar" en el panel de Instagram. */
router.get('/webhooks/instagram', (req, res) => {
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === igVerifyToken()) {
    logger.info('Webhook de Instagram verificado por Meta');
    return res.status(200).send(req.query['hub.challenge']);
  }
  logger.warn('Verificación del webhook de Instagram rechazada: el token no coincide');
  return res.sendStatus(403);
});

/**
 * Receptor único de Instagram para todas las cuentas conectadas.
 * Igual que el de WhatsApp: firma → 200 inmediato → cola (nada lento aquí).
 */
router.post('/webhooks/instagram', express.raw({ type: '*/*', limit: '5mb' }), async (req, res) => {
  const signature = req.get('X-Hub-Signature-256');
  let valid = isValidMetaSignature(req.body, signature, await igSecrets());
  if (!valid) valid = isValidMetaSignature(req.body, signature, await igSecrets(true));
  if (!valid) {
    logger.warn({ ip: req.ip }, 'Webhook de Instagram con firma inválida (revisa META_APP_SECRET / INSTAGRAM_APP_SECRET)');
    noteInstagramWebhook({ rejected: 'invalid_signature' }).catch(() => {});
    return res.sendStatus(401);
  }

  let body;
  try {
    body = JSON.parse(req.body.toString('utf8'));
  } catch {
    return res.sendStatus(400);
  }
  res.sendStatus(200);

  try {
    if (body.object !== 'instagram') {
      logger.info({ object: body.object }, 'Webhook en /webhooks/instagram que no es de Instagram: se ignora');
      return;
    }
    const jobs = instagramJobs(body);
    if (jobs.length) await inboundQueue.addBulk(jobs);
    noteInstagramWebhook({ body }).catch(() => {});
  } catch (err) {
    logger.error({ err }, 'No se pudieron encolar los eventos de Instagram');
  }
});

/**
 * Redireccionamiento del inicio de sesión unificado: Meta vuelve aquí con ?code=
 * después de que el cliente elige sus cuentas de Instagram. Esta URL es la que
 * se registra en el paso 1 ("URL de redireccionamiento").
 */
router.get('/integrations/instagram/callback', async (req, res) => {
  const base = env.PUBLIC_URL.replace(/\/$/, '');
  try {
    const result = await completeInstagramLogin({
      code: req.query.code ? String(req.query.code) : null,
      state: req.query.state ? String(req.query.state) : null,
      error: req.query.error_description || req.query.error_reason || req.query.error || null,
    });
    const qs = new URLSearchParams({ connected: String(result.connected.length), accounts: result.connected.map((a) => `@${a.username}`).join(','), ...(result.warnings.length ? { warn: result.warnings.join(' · ') } : {}) });
    res.redirect(`${base}/instagram?${qs}`);
  } catch (err) {
    logger.warn({ err: err.message }, 'No se pudo completar la conexión de Instagram');
    res.redirect(`${base}/instagram?error=${encodeURIComponent(err.message)}`);
  }
});

export default router;

import express, { Router } from 'express';
import prisma from '../lib/prisma.js';
import env from '../config/env.js';
import logger from '../lib/logger.js';
import { decryptSecret } from '../lib/crypto.js';
import { isValidMetaSignature } from '../lib/signature.js';
import { decryptRequest, encryptResponse, FlowCryptoError } from '../agent/flowCrypto.js';
import { resolveConfig } from '../agent/config.js';
import { flowDataExchange } from '../agent/checkout.js';

/**
 * Endpoint de Flows de WhatsApp para los chatbots con motor nativo:
 *   POST /webhooks/flows/:botId
 * Meta manda el cuerpo cifrado con la clave pública del número; el CRM lo
 * descifra con la clave privada guardada en el chatbot (Agente IA → Flow),
 * atiende las pantallas del pedido y responde cifrado. Va ANTES del parser
 * JSON global porque la firma se verifica sobre el cuerpo crudo.
 */
const router = Router();

router.post('/webhooks/flows/:botId', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
  const bot = await prisma.botIntegration.findUnique({ where: { id: req.params.botId }, include: { metaIntegration: { select: { metaAppSecretEnc: true } } } }).catch(() => null);
  if (!bot || !bot.active) return res.status(404).send();
  if (!bot.flowPrivateKeyEnc) {
    logger.warn({ botId: bot.id }, 'Flow: el chatbot no tiene clave privada configurada');
    return res.status(421).send();
  }

  const signature = req.get('x-hub-signature-256');
  const secrets = [bot.metaIntegration?.metaAppSecretEnc ? decryptSecret(bot.metaIntegration.metaAppSecretEnc) : null, env.META_APP_SECRET];
  if (signature && !isValidMetaSignature(req.body, signature, secrets)) {
    logger.warn({ botId: bot.id }, 'Flow: firma inválida');
    return res.status(432).send();
  }

  let body;
  try { body = JSON.parse(req.body.toString('utf8')); } catch { return res.status(400).send(); }

  let decrypted;
  try {
    decrypted = decryptRequest(body, decryptSecret(bot.flowPrivateKeyEnc), bot.flowPassphraseEnc ? decryptSecret(bot.flowPassphraseEnc) : undefined);
  } catch (err) {
    logger.warn({ botId: bot.id, err: err.message }, 'Flow: no se pudo descifrar');
    return res.status(err instanceof FlowCryptoError ? err.statusCode : 500).send();
  }

  try {
    const cfg = resolveConfig(bot);
    const response = await flowDataExchange({ bot, cfg, body: decrypted.decryptedBody });
    res.type('text/plain').send(encryptResponse(response, decrypted.aesKeyBuffer, decrypted.initialVectorBuffer));
  } catch (err) {
    logger.error({ botId: bot.id, err: err.message, screen: decrypted.decryptedBody?.screen }, 'Flow: error atendiendo la pantalla');
    res.status(500).send();
  }
});

export default router;

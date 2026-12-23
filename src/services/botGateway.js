import axios from 'axios';
import prisma from '../lib/prisma.js';
import logger from '../lib/logger.js';
import { decryptSecret } from '../lib/crypto.js';
import { signBotPayload } from '../lib/signature.js';
import { botDispatchQueue } from '../queues/index.js';
import { windowExpiresAt } from './conversations.js';
import { phoneOf } from '../whatsapp/identity.js';

/**
 * Bot Gateway: el contrato entre el CRM y tus chatbots.
 *
 *  1. El CRM hace POST del evento normalizado al endpoint del bot, firmado.
 *  2. El bot responde llamando a POST /api/v1/bot/messages con su API key.
 *  3. El CRM decide si ese envío sale: solo él sabe si un agente tomó el chat.
 *
 * Los bots dejan de recibir webhooks de Meta y de manejar tokens de clientes.
 */

export function buildBotEvent({ event, tenant, conversation, contact, message, integration }) {
  return {
    event,
    sentAt: new Date().toISOString(),
    tenant: { id: tenant.id, name: tenant.name },
    conversation: {
      id: conversation.id,
      channel: conversation.channel,
      status: conversation.status,
      pipelineStage: conversation.pipelineStage,
      botActive: conversation.botActive,
      botState: conversation.botState ?? null,
      lastInboundAt: conversation.lastInboundAt,
      windowExpiresAt: windowExpiresAt(conversation),
    },
    contact: {
      id: contact.id,
      // Dirección del cliente: su teléfono o, si escribe solo con @usuario, su BSUID
      // ("CO.1349…"). El bot responde a ese mismo valor y el CRM sabe enviarlo.
      waId: contact.waId,
      phone: phoneOf(contact),          // null si el cliente no muestra su número
      bsuid: conversation.bsuid ?? contact.bsuid ?? null,
      username: contact.username ?? null,
      name: contact.name ?? (contact.username ? `@${contact.username}` : null),
      tags: contact.tags,
    },
    message: message
      ? {
          id: message.id,
          waMessageId: message.waMessageId,
          type: message.type,
          text: message.text,
          // Los bots leen `content.from` como el id del cliente: si Meta no mandó el
          // teléfono (cliente con @usuario), se completa con la dirección del contacto.
          content: withSender(message.content, contact),
          createdAt: message.createdAt,
        }
      : null,
    integration: integration
      ? {
          channel: integration.channel ?? 'whatsapp',
          // En Instagram: ID de la cuenta profesional y "@usuario".
          phoneNumberId: integration.phoneNumberId,
          displayPhoneNumber: integration.displayPhoneNumber,
          wabaId: integration.wabaId,
          username: integration.username ?? null,
        }
      : null,
  };
}

/** Encola el despacho hacia todos los bots activos del tenant en ese canal. */
export async function dispatchToBots({ tenantId, channel, payload, integrationId = null }) {
  // Cada bot atiende su número; los bots sin número asignado reciben todo.
  const bots = await prisma.botIntegration.findMany({
    where: {
      tenantId,
      channel,
      active: true,
      // Los bots con motor nativo los atiende el CRM (src/agent); no se les despacha nada.
      engine: { not: 'native' },
      OR: [{ metaIntegrationId: null }, ...(integrationId ? [{ metaIntegrationId: integrationId }] : [])],
    },
  });

  if (bots.length === 0) return 0;

  await Promise.all(
    bots.map((bot) =>
      botDispatchQueue.add('dispatch', { botId: bot.id, payload }, { jobId: `bot-${bot.id}-${payload.message?.id ?? Date.now()}` })
    )
  );

  return bots.length;
}

/** Entrega efectiva al bot. La ejecuta el worker. */
export async function deliverToBot({ botId, payload }) {
  const bot = await prisma.botIntegration.findUnique({ where: { id: botId } });
  if (!bot || !bot.active) {
    logger.warn({ botId }, 'Bot inexistente o inactivo: se descarta el despacho');
    return { skipped: true };
  }

  const body = JSON.stringify(payload);
  const timestamp = Date.now().toString();
  const signature = signBotPayload(decryptSecret(bot.signingSecret), timestamp, body);

  const response = await axios({
    method: 'POST',
    url: bot.endpointUrl,
    data: body,
    timeout: 15000,
    headers: {
      'Content-Type': 'application/json',
      'X-ValleyTech-Event': payload.event,
      'X-ValleyTech-Timestamp': timestamp,
      'X-ValleyTech-Signature': `sha256=${signature}`,
    },
    validateStatus: (status) => status >= 200 && status < 300,
  });

  await prisma.botIntegration.update({
    where: { id: bot.id },
    data: { lastDispatchAt: new Date() },
  });

  return { status: response.status };
}

/** Copia del mensaje de Meta con `from` siempre presente (teléfono o BSUID). */
function withSender(content, contact) {
  if (!content || typeof content !== 'object' || content.from) return content;
  return { ...content, from: contact.waId };
}

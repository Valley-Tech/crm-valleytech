import logger from '../../lib/logger.js';
import prisma from '../../lib/prisma.js';
import { deliverToBot } from '../../services/botGateway.js';
import { recordFailure } from '../../services/failures.js';

export default async function processBotDispatch(job) {
  const { botId, payload } = job.data;

  try {
    return await deliverToBot({ botId, payload });
  } catch (err) {
    const attempt = job.attemptsMade + 1;
    const attempts = job.opts?.attempts ?? 1;
    logger.warn(
      { botId, attempt, status: err.response?.status, err: err.message },
      'Falló el despacho al bot; se reintentará'
    );
    // Solo al agotar los reintentos: el cliente se quedó sin respuesta del chatbot.
    if (attempt >= attempts) {
      const bot = await prisma.botIntegration.findUnique({ where: { id: botId }, select: { tenantId: true, endpointUrl: true, metaIntegrationId: true } }).catch(() => null);
      if (bot) {
        const status = err.response?.status;
        const body = typeof err.response?.data === 'string' ? err.response.data : err.response?.data ? JSON.stringify(err.response.data) : '';
        const why = status === 401 ? 'el chatbot rechazó la firma (CRM_SIGNING_SECRET distinto al del CRM)'
          : status === 404 ? 'la URL del endpoint no existe en el chatbot (revisa que termine en /crm/events)'
          : status >= 500 ? 'el servidor del chatbot respondió con un error interno'
          : err.code === 'ECONNABORTED' ? 'el chatbot tardó más de 15 s en responder'
          : err.code === 'ENOTFOUND' || err.code === 'ECONNREFUSED' ? 'el servidor del chatbot no está disponible (caído o URL equivocada)'
          : 'el chatbot no aceptó el mensaje';
        await recordFailure({
          tenantId: bot.tenantId,
          botId,
          integrationId: bot.metaIntegrationId,
          conversationId: payload?.conversation?.id ?? null,
          source: 'gateway',
          code: status ? `HTTP ${status}` : err.code ?? 'sin_respuesta',
          title: `El chatbot no recibió el mensaje del cliente: ${why}`,
          detail: [`POST ${bot.endpointUrl}`, `Intentos: ${attempt}`, `Error: ${err.message}`, body ? `Respuesta del chatbot: ${body.slice(0, 2000)}` : ''].filter(Boolean).join('\n'),
          context: { event: payload?.event, tipoMensaje: payload?.message?.type, texto: payload?.message?.text?.slice(0, 300) ?? null },
        });
      }
    }
    throw err;
  }
}

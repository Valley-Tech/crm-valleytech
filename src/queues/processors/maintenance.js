import logger from '../../lib/logger.js';
import { resumeIdleBots } from '../../services/conversations.js';
import { runBillingCycle } from '../../billing/subscriptions.js';
import { runInsightsBatch } from '../../analytics/insights.js';
import { syncAllCatalogs } from '../../agent/catalogSync.js';
import { purgeOldFailures } from '../../services/failures.js';

/**
 * Tareas periódicas del worker (cada minuto).
 *  · resume-idle-bots: reactiva el bot en los chats donde un humano intervino y
 *    ya pasaron los minutos de inactividad configurados en el número.
 *  · billing-cycle (cada hora): fin de pruebas, renovaciones, reintentos y suspensiones (Wompi).
 */
export default async function processMaintenance(job) {
  if (job.name === 'failures-cleanup') {
    const r = await purgeOldFailures(60);
    if (r.events || r.groups) logger.info(r, 'Fallas de más de 60 días borradas');
    return r;
  }
  if (job.name === 'catalog-sync') {
    const r = await syncAllCatalogs();
    if (r.synced || r.failed) logger.info(r, 'Catálogos de Meta sincronizados');
    return r;
  }
  if (job.name === 'analytics-insights') {
    const r = await runInsightsBatch({ limit: 40 });
    if (r.done || r.failed) logger.info(r, 'Lecturas de IA sobre conversaciones');
    return r;
  }
  if (job.name === 'billing-cycle') {
    const summary = await runBillingCycle();
    if (Object.values(summary).some(Boolean)) logger.info(summary, 'Ciclo de cobro de suscripciones');
    return summary;
  }
  if (job.name === 'resume-idle-bots') {
    const resumed = await resumeIdleBots();
    if (resumed) logger.info({ resumed }, 'Bots reactivados por inactividad');
    return { resumed };
  }
  return null;
}

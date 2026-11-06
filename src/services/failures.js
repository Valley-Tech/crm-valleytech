import crypto from 'node:crypto';
import prisma from '../lib/prisma.js';
import logger from '../lib/logger.js';
import { publishEvent } from '../realtime/events.js';
import { notifyTeam } from '../billing/emails.js';

/**
 * Fallas de los chatbots (v3.4).
 *
 * Antes, cuando un chatbot fallaba, el error solo quedaba en el log de Railway:
 * nadie en el CRM se enteraba de que un cliente se quedó sin respuesta. Aquí
 * se registra cada falla con su log y el mensaje que no salió, se agrupan las
 * repetidas (misma huella) y se avisa en tiempo real a la bandeja.
 *
 * Orígenes (source):
 *   bot            el propio chatbot lo reporta (POST /api/v1/bot/errors): excepciones de su código
 *   send           Meta rechazó un mensaje del chatbot (plantilla, ventana de 24 h, parámetros…)
 *   send_rejected  el CRM rechazó el mensaje que mandó el chatbot (datos inválidos, sin conversación…)
 *   gateway        el CRM no pudo entregarle el mensaje del cliente al chatbot (servidor caído, 5xx, timeout)
 *   agent          el motor nativo (ValleyTechBot) falló atendiendo el mensaje
 *
 * recordFailure nunca lanza: registrar una falla no puede romper otra cosa.
 */

export const SOURCE_LABEL = {
  bot: 'Error en el código del chatbot',
  send: 'Meta no entregó el mensaje',
  send_rejected: 'El CRM rechazó el mensaje del chatbot',
  gateway: 'El chatbot no recibió el mensaje',
  agent: 'Error del motor nativo',
};

const MAX = { title: 300, detail: 12000, json: 8000 };

/** Quita tokens y claves antes de guardar o de mandar a la IA. */
export function redact(text) {
  if (text == null) return text;
  return String(text)
    .replace(/EAA[A-Za-z0-9]{20,}/g, 'EAA…[token oculto]')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-]{12,}/gi, '$1[oculto]')
    .replace(/(access_token=|api_key=|key=|token=|secret=|password=)[^&\s"']{6,}/gi, '$1[oculto]')
    .replace(/sk-ant-[A-Za-z0-9_\-]{10,}/g, 'sk-ant-[oculto]')
    .replace(/AIza[0-9A-Za-z_\-]{20,}/g, 'AIza[oculto]')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[clave privada oculta]');
}

function redactJson(value) {
  if (value == null) return null;
  try {
    const text = redact(JSON.stringify(value));
    if (text.length <= MAX.json) return JSON.parse(text);
    return { truncado: true, inicio: text.slice(0, MAX.json) };
  } catch {
    return { valor: String(value).slice(0, MAX.json) };
  }
}

/** Primera línea del stack que pertenece al código del chatbot (no a node_modules ni a Node). */
export function topFrame(detail) {
  const lines = String(detail ?? '').split('\n');
  for (const l of lines) {
    const m = l.match(/\(?((?:file:\/\/)?\/[^()\s]+?\.(?:m?js|cjs|ts)):(\d+)(?::\d+)?\)?/);
    if (m && !/node_modules|node:internal|^node:/.test(m[1])) return `${m[1].replace(/^file:\/\//, '').replace(/^\/app\//, '')}:${m[2]}`;
  }
  return null;
}

/** Normaliza el título para que la misma falla con datos distintos (números, ids) caiga en el mismo grupo. */
function normalizeTitle(title) {
  return String(title ?? '')
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
    .replace(/wamid\.[\w=+/-]+/g, '<wamid>')
    .replace(/\b[A-Z]{2}\.[A-Za-z0-9_-]{6,}\b/gi, '<bsuid>')
    .replace(/\d+/g, '#')
    .replace(/"[^"]{0,80}"|'[^']{0,80}'/g, (q) => (/reading|of undefined|of null/.test(q) ? q : '<txt>'))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

export function fingerprintOf({ botId, source, code, title, detail }) {
  const key = [botId ?? '-', source, code ?? '-', normalizeTitle(title), source === 'bot' || source === 'agent' ? topFrame(detail) ?? '-' : '-'].join('|');
  return crypto.createHash('sha1').update(key).digest('hex');
}

/** Chatbot que atiende un número (para fallas que llegan sin bot, p. ej. un estado "failed" de Meta). */
async function botForIntegration(tenantId, integrationId) {
  if (!integrationId) return null;
  const bot = await prisma.botIntegration.findFirst({
    where: { tenantId, active: true, OR: [{ metaIntegrationId: integrationId }, { metaIntegrationId: null }] },
    orderBy: [{ metaIntegrationId: { sort: 'asc', nulls: 'last' } }],
    select: { id: true },
  });
  return bot?.id ?? null;
}

// Aviso por correo a ValleyTech solo la primera vez que aparece una falla, y máx. uno cada 10 min por chatbot.
const lastMail = new Map();

/**
 * Registra una falla.
 * @returns {Promise<{ event, group, isNew } | null>}
 */
export async function recordFailure({
  tenantId, botId = null, integrationId = null, conversationId = null, messageId = null,
  source, severity = 'error', code = null, title, detail = null, context = null, pendingMessage = null,
}) {
  try {
    if (!tenantId || !source || !title) return null;
    if (!integrationId && conversationId) {
      const conv = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { integrationId: true } });
      integrationId = conv?.integrationId ?? null;
    }
    if (!botId) botId = await botForIntegration(tenantId, integrationId);

    const cleanTitle = redact(String(title)).slice(0, MAX.title);
    const cleanDetail = detail ? redact(String(detail)).slice(0, MAX.detail) : null;
    const codeStr = code == null ? null : String(code).slice(0, 80);
    const fingerprint = fingerprintOf({ botId, source, code: codeStr, title: cleanTitle, detail: cleanDetail });
    const now = new Date();

    const existing = await prisma.failureGroup.findUnique({ where: { tenantId_fingerprint: { tenantId, fingerprint } } });
    const wasResolved = existing?.status === 'resolved';
    const group = existing
      ? await prisma.failureGroup.update({
          where: { id: existing.id },
          // Si estaba resuelta y vuelve a pasar, se reabre: el arreglo no funcionó.
          data: { count: { increment: 1 }, lastSeenAt: now, title: cleanTitle, ...(wasResolved ? { status: 'open', resolvedAt: null } : {}) },
        })
      : await prisma.failureGroup.create({
          data: { tenantId, botId, integrationId, fingerprint, source, severity, code: codeStr, title: cleanTitle, count: 1, firstSeenAt: now, lastSeenAt: now },
        });

    const event = await prisma.failureEvent.create({
      data: {
        tenantId, groupId: group.id, botId, integrationId, conversationId, messageId,
        source, severity, code: codeStr, title: cleanTitle, detail: cleanDetail,
        context: redactJson(context) ?? undefined, pendingMessage: redactJson(pendingMessage) ?? undefined,
      },
    });

    const bot = botId ? await prisma.botIntegration.findUnique({ where: { id: botId }, select: { name: true } }) : null;
    const payload = serializeFailureEvent({ ...event, group, bot });
    await publishEvent({ tenantId, conversationId, integrationId, type: 'bot:failure', payload, adminOnly: true }).catch(() => {});

    logger.warn({ tenantId, botId, source, code: codeStr, groupId: group.id, conversationId }, `Falla de chatbot: ${cleanTitle}`);

    const isNew = !existing || wasResolved;
    if (isNew && severity === 'error') {
      const key = botId ?? tenantId;
      if (Date.now() - (lastMail.get(key) ?? 0) > 10 * 60 * 1000) {
        lastMail.set(key, Date.now());
        notifyTeam(`⚠️ Falla nueva · ${bot?.name ?? 'chatbot'}`, [
          `Tipo: ${SOURCE_LABEL[source] ?? source}`,
          `Error: ${cleanTitle}${codeStr ? ` (${codeStr})` : ''}`,
          `Revísala en Analítica → Fallas para ver la causa y la solución.`,
        ]).catch(() => {});
      }
    }
    return { event, group, isNew };
  } catch (err) {
    logger.warn({ err: err.message, source, title }, 'No se pudo registrar la falla del chatbot');
    return null;
  }
}

/** Resumen legible del mensaje que no salió (para la bandeja). */
export function previewOf(message) {
  if (!message || typeof message !== 'object') return null;
  const m = message.message ?? message;
  // Formato de la Cloud API sin "type" (texto enviado en modo espejo): { to, text: { body } }.
  switch (m.type ?? (m.text ? 'text' : undefined)) {
    case 'text': return m.text?.body ?? m.text ?? null;
    case 'template': return `plantilla ${m.template?.name ?? ''}`.trim();
    case 'interactive': return m.interactive?.body?.text ?? `mensaje interactivo (${m.interactive?.type ?? '?'})`;
    case 'location': return `ubicación: ${m.location?.name ?? ''} ${m.location?.address ?? ''}`.trim();
    case 'image': case 'video': case 'audio': case 'document': case 'sticker': return `${m.type}${m.media?.caption || m[m.type]?.caption ? `: ${m.media?.caption ?? m[m.type]?.caption}` : ''}`;
    case 'contacts': return 'tarjeta de contacto';
    default: return m.type ? `mensaje ${m.type}` : null;
  }
}

export function serializeFailureEvent(e) {
  return {
    id: e.id,
    groupId: e.groupId,
    conversationId: e.conversationId,
    messageId: e.messageId,
    botId: e.botId,
    botName: e.bot?.name ?? null,
    source: e.source,
    sourceLabel: SOURCE_LABEL[e.source] ?? e.source,
    severity: e.severity,
    code: e.code,
    title: e.title,
    detail: e.detail,
    context: e.context ?? null,
    pendingMessage: e.pendingMessage ?? null,
    pendingPreview: previewOf(e.pendingMessage),
    location: topFrame(e.detail),
    createdAt: e.createdAt,
    group: e.group ? { id: e.group.id, count: e.group.count, status: e.group.status, analyzed: Boolean(e.group.analysis) } : undefined,
  };
}

/** Borra fallas viejas (tarea diaria). */
export async function purgeOldFailures(days = 60) {
  const before = new Date(Date.now() - days * 86400000);
  const events = await prisma.failureEvent.deleteMany({ where: { createdAt: { lt: before } } });
  const groups = await prisma.failureGroup.deleteMany({ where: { lastSeenAt: { lt: before } } });
  return { events: events.count, groups: groups.count };
}

import prisma from '../lib/prisma.js';
import logger from '../lib/logger.js';
import { generateText, defaultProvider } from '../agent/llm.js';
import { describeMetaError } from '../lib/metaErrors.js';
import { SOURCE_LABEL, redact, topFrame, previewOf } from '../services/failures.js';

/**
 * Análisis de fallas con IA (v3.4): explica en palabras sencillas qué pasó, la
 * causa raíz y los pasos exactos para arreglarlo. Usa el proveedor por defecto
 * del CRM (Gemini; Claude cuando tenga clave). Sin IA, responde con reglas
 * (códigos de Meta conocidos y causas típicas) para no dejar al usuario sin guía.
 */

const SYSTEM = `Eres el ingeniero de soporte senior de ValleyTech, una empresa colombiana que hace chatbots de WhatsApp (Cloud API de Meta) para restaurantes y tiendas, y los administra desde su CRM.

Arquitectura que debes tener en cuenta:
- Cada chatbot externo es una app Node.js (Express, ESM) desplegada en Railway (código en /app/src). Recibe los mensajes del cliente desde el CRM (Bot Gateway: POST https://<bot>/crm/events, firmado) o directo de Meta (modo espejo, /webhook), y responde llamando al CRM (POST /api/v1/bot/messages) con el mismo formato de la Cloud API (to, type, text/template/interactive/location…).
- message.text solo existe en mensajes de tipo "text"; las respuestas de Flows llegan como type "interactive" con interactive.nfm_reply.response_json (texto JSON); los botones como interactive.button_reply; los pedidos del catálogo como type "order".
- Los Flows con endpoint usan cifrado RSA/AES con la clave privada del bot (PRIVATE_KEY, PASSPHRASE); las plantillas deben enviarse con exactamente las variables aprobadas, sin saltos de línea ni variables vacías.
- Fuera de 24 h desde el último mensaje del cliente solo se pueden enviar plantillas.
- El motor nativo (ValleyTechBot) corre dentro del CRM.

Analiza la falla y responde SOLO con un JSON válido (sin texto alrededor, sin \`\`\`) con estas claves:
{
  "titulo": "título corto y claro de la falla (máx. 80 caracteres)",
  "explicacion": "qué pasó, para el dueño del negocio, sin jerga, 2 o 3 frases. Di qué vio (o no vio) el cliente.",
  "causaRaiz": "la causa técnica exacta y verificable: archivo y línea si aparecen, qué valor era undefined o inválido y por qué",
  "impacto": "a quién afecta y con qué frecuencia (usa el número de ocurrencias)",
  "pasos": ["pasos concretos y en orden para solucionarlo; si es código, di el archivo, la línea y el cambio exacto; si es configuración, dónde se hace (Railway, WhatsApp Manager, CRM)"],
  "codigo": "fragmento de código corregido listo para pegar, o cadena vacía si no aplica",
  "prevencion": "cómo evitar que vuelva a pasar (1 o 2 frases)",
  "gravedad": "baja | media | alta | critica",
  "categoria": "codigo_del_bot | plantilla_meta | flow | configuracion | conexion_servidor | politicas_meta | ventana_24h | datos_del_cliente | ia | otro",
  "responsable": "quién debe actuar: desarrollador del chatbot, administrador del CRM, dueño del negocio o Meta"
}
Reglas: escribe en español de Colombia; no inventes archivos ni datos que no estén en la evidencia; si la evidencia no alcanza, dilo en causaRaiz y pide en los pasos el dato que falta. "critica" = el chatbot deja de responder a todos; "alta" = clientes se quedan sin una respuesta importante (pedido, reserva, pago); "media" = afecta una función secundaria; "baja" = aviso sin impacto para el cliente.`;

function evidenceFor(group, events, bot) {
  const metaCode = Number(group.code);
  const metaHint = Number.isFinite(metaCode) && metaCode > 0 ? describeMetaError(metaCode, '') : null;
  const sample = events.slice(0, 4).map((e, i) => {
    const parts = [`--- Ocurrencia ${i + 1} (${new Date(e.createdAt).toISOString()})`, `Mensaje: ${e.title}`];
    if (e.detail) parts.push(`Log / stack:\n${String(e.detail).split('\n').slice(0, 40).join('\n')}`);
    if (e.context) parts.push(`Contexto (qué hacía el chatbot): ${JSON.stringify(e.context).slice(0, 1800)}`);
    if (e.pendingMessage) parts.push(`Mensaje que se debía enviar al cliente: ${JSON.stringify(e.pendingMessage).slice(0, 1500)}`);
    return parts.join('\n');
  });
  return redact([
    `Chatbot: ${bot?.name ?? 'desconocido'} · motor ${bot?.engine === 'native' ? 'nativo (dentro del CRM)' : 'externo (Railway)'}${bot?.endpointUrl ? ` · endpoint ${safeHost(bot.endpointUrl)}` : ''}`,
    `Tipo de falla: ${SOURCE_LABEL[group.source] ?? group.source}`,
    `Código: ${group.code ?? '—'}${metaHint ? ` · explicación oficial del código de Meta: ${metaHint}` : ''}`,
    `Ubicación en el código: ${topFrame(events[0]?.detail) ?? '—'}`,
    `Ocurrencias: ${group.count} (primera ${new Date(group.firstSeenAt).toISOString()}, última ${new Date(group.lastSeenAt).toISOString()})`,
    `Título: ${group.title}`,
    '',
    ...sample,
  ].join('\n'));
}

function safeHost(url) {
  try { return new URL(url).host; } catch { return '—'; }
}

function parseJson(text) {
  const raw = String(text ?? '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('La IA no devolvió JSON');
  return JSON.parse(raw.slice(start, end + 1));
}

const GRAVEDADES = ['baja', 'media', 'alta', 'critica'];
function normalize(a, extra) {
  const str = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
  return {
    titulo: str(a.titulo, 120),
    explicacion: str(a.explicacion, 800),
    causaRaiz: str(a.causaRaiz, 1200),
    impacto: str(a.impacto, 400),
    pasos: Array.isArray(a.pasos) ? a.pasos.map((p) => String(p).trim()).filter(Boolean).slice(0, 10).map((p) => p.slice(0, 600)) : [],
    codigo: str(a.codigo, 3000),
    prevencion: str(a.prevencion, 500),
    gravedad: GRAVEDADES.includes(a.gravedad) ? a.gravedad : 'media',
    categoria: str(a.categoria, 40) || 'otro',
    responsable: str(a.responsable, 80),
    ...extra,
  };
}

/** Análisis sin IA: reglas para los casos más comunes. */
export function ruleBasedAnalysis(group, events) {
  const e = events[0] ?? {};
  const code = Number(group.code);
  const where = topFrame(e.detail);
  // Códigos numéricos: de Meta (envío rechazado, o error de Meta que el bot reportó en modo espejo).
  if ((group.source === 'send' || group.source === 'bot') && Number.isFinite(code) && code > 0) {
    const hint = describeMetaError(code, group.title);
    return normalize({
      titulo: `Meta rechazó un mensaje del chatbot (código ${code})`,
      explicacion: `El chatbot intentó enviar ${previewOf(e.pendingMessage) ?? 'un mensaje'} y WhatsApp no lo entregó. ${hint}`,
      causaRaiz: hint,
      impacto: `${group.count} mensaje(s) sin entregar.`,
      pasos: code === 132000 || code === 132012
        ? ['Abre WhatsApp Manager → Plantillas y mira cuántas variables ({{1}}, {{2}}…) tiene la plantilla aprobada.', 'En el código del chatbot, envía exactamente esa cantidad de parámetros, sin valores vacíos ni saltos de línea (usa "-" si un dato no existe).', 'Vuelve a probar el flujo completo con un número de prueba.']
        : code === 131047
          ? ['Este cliente no escribió en las últimas 24 h: envía una plantilla aprobada en lugar de texto libre.', 'Si es un aviso automático (confirmación, estado del pedido), crea una plantilla de utilidad para ese aviso.']
          : ['Revisa el mensaje que se debía enviar (abajo) contra el formato de la Cloud API.', 'Corrige el dato indicado por Meta y vuelve a probar.'],
      gravedad: 'alta', categoria: code >= 132000 && code < 133000 ? 'plantilla_meta' : code === 131047 ? 'ventana_24h' : 'otro', responsable: 'desarrollador del chatbot',
    }, { provider: 'reglas', model: null });
  }
  if (group.source === 'gateway') {
    return normalize({
      titulo: 'El servidor del chatbot no respondió',
      explicacion: 'El CRM le pasó el mensaje del cliente al chatbot, pero el servidor del chatbot no contestó o respondió con error. El cliente no recibió respuesta automática.',
      causaRaiz: `${group.title}. Puede estar caído, reiniciándose o con la URL del endpoint equivocada.`,
      impacto: `${group.count} mensaje(s) de clientes sin atender por el bot.`,
      pasos: ['Abre el servicio del chatbot en Railway y revisa que esté "Active" y sin errores en Deploy Logs.', 'Confirma en CRM → Chatbots que el endpoint sea https://<tu-bot>.up.railway.app/crm/events.', 'Verifica que CRM_SIGNING_SECRET del bot sea el mismo que muestra el CRM (si no, responde 401).'],
      gravedad: 'critica', categoria: 'conexion_servidor', responsable: 'desarrollador del chatbot',
    }, { provider: 'reglas', model: null });
  }
  return normalize({
    titulo: group.title.slice(0, 80),
    explicacion: 'El chatbot tuvo un error y no terminó de atender al cliente.',
    causaRaiz: `${group.title}${where ? ` en ${where}` : ''}.`,
    impacto: `${group.count} ocurrencia(s).`,
    pasos: [where ? `Abre ${where} en el código del chatbot.` : 'Revisa el log de la falla (abajo).', 'Protege el acceso al dato que viene vacío (por ejemplo, con ?. y un valor por defecto).', 'Despliega y repite la acción que hizo el cliente.'],
    gravedad: 'alta', categoria: group.source === 'bot' ? 'codigo_del_bot' : 'otro', responsable: 'desarrollador del chatbot',
  }, { provider: 'reglas', model: null });
}

/** Analiza un grupo de fallas (o devuelve el análisis guardado si sigue vigente). */
export async function analyzeFailureGroup({ tenantId, groupId, force = false }) {
  const group = await prisma.failureGroup.findFirst({ where: { id: groupId, tenantId }, include: { bot: true } });
  if (!group) return null;
  if (group.analysis && !force) return { ...group.analysis, cached: true };

  const events = await prisma.failureEvent.findMany({ where: { groupId }, orderBy: { createdAt: 'desc' }, take: 6 });
  let analysis;
  if (!defaultProvider()) {
    analysis = ruleBasedAnalysis(group, events);
  } else {
    try {
      const r = await generateText({ system: SYSTEM, prompt: evidenceFor(group, events, group.bot), temperature: 0.2, maxTokens: 2000 });
      analysis = normalize(parseJson(r.text), { provider: r.provider, model: r.model });
    } catch (err) {
      logger.warn({ err: err.message, groupId }, 'Análisis de falla con IA: se usan reglas');
      analysis = { ...ruleBasedAnalysis(group, events), aviso: `La IA no respondió (${err.message.slice(0, 120)}); este análisis es automático por reglas.` };
    }
  }
  analysis.generadoEn = new Date().toISOString();
  await prisma.failureGroup.update({ where: { id: group.id }, data: { analysis, analyzedAt: new Date(), analyzedCount: group.count } });
  return analysis;
}

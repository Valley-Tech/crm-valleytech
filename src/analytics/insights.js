import prisma from '../lib/prisma.js';
import env from '../config/env.js';
import logger from '../lib/logger.js';
import { generate as geminiGenerate } from '../ai/gemini.js';
import { generate as claudeGenerate } from '../ai/claude.js';
import { defaultProvider } from '../agent/llm.js';

/**
 * Lecturas de la IA sobre conversaciones (satisfacción, intención, resultado,
 * temas, productos, preguntas sin respuesta). Corre en el worker cada hora sobre
 * conversaciones con actividad nueva y ya "en reposo" (30 min sin mensajes), en
 * lotes pequeños, con el proveedor configurado (Gemini por defecto; Claude si no
 * hay clave de Gemini). Un chat se vuelve a analizar solo si recibió mensajes.
 */

const IDLE_MS = 30 * 60 * 1000;
const MAX_MESSAGES = 40;

const SYSTEM = `Analizas conversaciones de WhatsApp entre un negocio (su chatbot o su equipo) y un cliente, en español.
Devuelve ÚNICAMENTE un JSON con esta forma:
{"sentiment":1-5,"intent":"pedido|reserva|consulta_precio|consulta_producto|soporte|queja|saludo|otro","outcome":"compra|pedido|reserva|resuelto|sin_respuesta|abandonado|derivado|otro","topics":["máx 4 temas cortos"],"products":["productos o platos mencionados, nombres cortos"],"unanswered":["preguntas del cliente que NO recibieron respuesta útil"],"summary":"una frase"}
Reglas: sentiment = satisfacción del CLIENTE al final (1 muy insatisfecho, 3 neutral, 5 muy satisfecho). Si no hay señales, 3.
"unanswered" vacío si todo se respondió. No inventes productos.`;

export const aiAvailable = () => Boolean(env.GEMINI_API_KEY || env.ANTHROPIC_API_KEY);

function transcriptOf(messages, { botName } = {}) {
  return messages.map((m) => {
    const who = m.direction === 'inbound' ? 'CLIENTE' : m.source === 'agent' ? 'ASESOR' : (botName ?? 'BOT');
    const text = (m.text ?? `[${m.type}]`).replace(/\s+/g, ' ').slice(0, 400);
    return `${who}: ${text}`;
  }).join('\n');
}

async function classify(transcript) {
  const prompt = `CONVERSACIÓN:\n${transcript}`;
  let raw;
  let model;
  // Proveedor por defecto del CRM (AI_DEFAULT_PROVIDER o el primero con clave).
  if (defaultProvider() === 'gemini') {
    const r = await geminiGenerate({ model: env.GEMINI_MODEL, systemInstruction: SYSTEM, contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: 0, responseMimeType: 'application/json' } });
    raw = r.text; model = r.model;
  } else {
    const r = await claudeGenerate({ system: SYSTEM, messages: [{ role: 'user', content: prompt }], temperature: 0, maxTokens: 600 });
    raw = r.text; model = r.model;
  }
  const text = String(raw ?? '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const start = text.indexOf('{');
  const data = JSON.parse(text.slice(start >= 0 ? start : 0));
  const clampInt = (v) => { const n = Math.round(Number(v)); return n >= 1 && n <= 5 ? n : null; };
  const list = (v) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean).slice(0, 8) : []);
  return {
    sentiment: clampInt(data.sentiment),
    intent: typeof data.intent === 'string' ? data.intent.slice(0, 40) : null,
    outcome: typeof data.outcome === 'string' ? data.outcome.slice(0, 40) : null,
    topics: list(data.topics),
    products: list(data.products),
    unanswered: list(data.unanswered),
    summary: typeof data.summary === 'string' ? data.summary.slice(0, 300) : null,
    model,
  };
}

/** Analiza (o reanaliza) una conversación concreta. */
export async function analyzeConversation(conversationId) {
  const conv = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { id: true, tenantId: true, integrationId: true, lastMessageAt: true, integration: { select: { bots: { where: { active: true }, select: { name: true } } } } } });
  if (!conv) return null;
  const messages = await prisma.message.findMany({ where: { conversationId, type: { notIn: ['reaction'] } }, orderBy: { createdAt: 'desc' }, take: MAX_MESSAGES, select: { direction: true, source: true, type: true, text: true } });
  const inbound = messages.filter((m) => m.direction === 'inbound' && m.text).length;
  if (inbound < 1) return null;
  const result = await classify(transcriptOf(messages.reverse(), { botName: conv.integration?.bots?.[0]?.name }));
  return prisma.conversationInsight.upsert({
    where: { conversationId },
    update: { ...result, integrationId: conv.integrationId, messagesSeen: messages.length, lastMessageAt: conv.lastMessageAt },
    create: { tenantId: conv.tenantId, conversationId, integrationId: conv.integrationId, ...result, messagesSeen: messages.length, lastMessageAt: conv.lastMessageAt },
  });
}

/** Lote del worker: conversaciones con mensajes nuevos, en reposo, sin lectura reciente. */
export async function runInsightsBatch({ limit = 40, tenantId } = {}) {
  if (!aiAvailable()) return { skipped: 'sin clave de IA' };
  const idleBefore = new Date(Date.now() - IDLE_MS);
  // Prisma no compara dos columnas en el where: se traen candidatos recientes y se filtran en memoria.
  const rows = await prisma.conversation.findMany({
    where: { ...(tenantId ? { tenantId } : {}), lastMessageAt: { lte: idleBefore, gte: new Date(Date.now() - 45 * 86400000) } },
    select: { id: true, lastMessageAt: true },
    orderBy: { lastMessageAt: 'desc' },
    take: limit * 3,
  });
  const existing = await prisma.conversationInsight.findMany({ where: { conversationId: { in: rows.map((r) => r.id) } }, select: { conversationId: true, lastMessageAt: true } });
  const seen = new Map(existing.map((e) => [e.conversationId, e.lastMessageAt]));
  const pending = rows.filter((r) => { const prev = seen.get(r.id); return !prev || (r.lastMessageAt && prev < r.lastMessageAt); }).slice(0, limit);

  let done = 0; let failed = 0;
  for (const r of pending) {
    try { if (await analyzeConversation(r.id)) done += 1; } catch (err) { failed += 1; logger.warn({ conversationId: r.id, err: err.message }, 'Insight: fallo al analizar'); }
  }
  return { candidates: pending.length, done, failed };
}

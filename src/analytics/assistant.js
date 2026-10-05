import env from '../config/env.js';
import { generate as geminiGenerate } from '../ai/gemini.js';
import { generate as claudeGenerate } from '../ai/claude.js';

/**
 * Asistente de inteligencia de negocio: responde preguntas del dueño sobre SUS
 * métricas y redacta el informe del periodo. La IA no consulta la base de datos:
 * recibe las métricas ya calculadas (metrics.js) y las lecturas de conversaciones,
 * y solo interpreta y recomienda. Así no inventa números.
 */

const fmt = (n) => (n == null ? '—' : Math.round(n).toLocaleString('es-CO'));
const pct = (n) => (n == null ? '—' : `${Math.round(n * 100)}%`);
const secs = (s) => (s == null ? '—' : s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);

export function metricsDigest(m, { businessName, meta } = {}) {
  const h = m.headline;
  const lines = [
    `Negocio: ${businessName ?? 'el negocio'} · Periodo: ${new Date(m.range.from).toLocaleDateString('es-CO')} a ${new Date(m.range.to).toLocaleDateString('es-CO')}`,
    `Conversaciones: ${fmt(h.conversations)} (periodo anterior ${fmt(h.conversationsPrev)}, variación ${pct(h.conversationsDelta)}) · Contactos nuevos: ${fmt(h.contactsNew)} · Contactos activos: ${fmt(h.contactsActive)}`,
    `Mensajes recibidos: ${fmt(h.messagesIn)} · enviados: ${fmt(h.messagesOut)} (bot ${pct(h.botShare)}) · chats con intervención humana: ${pct(h.handoffRate)}`,
    `Primera respuesta mediana: bot ${secs(h.firstBotSeconds)} · persona ${secs(h.firstHumanSeconds)}`,
    `Pedidos del catálogo: ${fmt(h.orders)} · ingresos: $${fmt(h.revenue)} COP · ticket promedio: $${fmt(h.avgTicket)}`,
    `Productos más vendidos: ${m.sales.topProducts.slice(0, 8).map((p) => `${p.name} (${p.units} und, $${fmt(p.revenue)})`).join('; ') || 'sin pedidos del catálogo en el periodo'}`,
    `Productos del catálogo sin ventas: ${m.sales.notSold.slice(0, 10).map((p) => p.name).join(', ') || '—'} (catálogo: ${m.sales.catalogSize} productos)`,
    `Lecturas de la IA sobre ${m.ai.analyzed} conversaciones: satisfacción promedio ${m.ai.sentimentAvg ? m.ai.sentimentAvg.toFixed(2) : '—'}/5 (distribución ${m.ai.sentimentDist.map((d) => `${d.score}★:${d.count}`).join(' ')})`,
    `Intenciones: ${m.ai.intents.map((i) => `${i.label} ${i.count}`).join(', ') || '—'} · Resultados: ${m.ai.outcomes.map((i) => `${i.label} ${i.count}`).join(', ') || '—'}`,
    `Temas frecuentes: ${m.ai.topics.map((t) => `${t.label} (${t.count})`).join(', ') || '—'}`,
    `Productos/platos más mencionados en los chats: ${m.ai.mentionedProducts.map((t) => `${t.label} (${t.count})`).join(', ') || '—'}`,
    `Preguntas sin respuesta útil: ${m.ai.unanswered.map((t) => `"${t.label}" (${t.count})`).join('; ') || '—'}`,
    `Etapas del embudo: ${m.stages.map((s) => `${s.stage} ${s.count}`).join(', ') || '—'}`,
    `Campañas: ${m.campaigns.map((c) => `${c.name}: ${c.sentCount} enviados, entrega ${pct(c.deliveryRate)}, lectura ${pct(c.readRate)}`).join('; ') || 'ninguna'}`,
  ];
  if (m.heatmap?.length) {
    const byHour = new Map();
    for (const c of m.heatmap) byHour.set(c.hour, (byHour.get(c.hour) ?? 0) + c.n);
    const peak = [...byHour.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([h, n]) => `${h}:00 (${n})`);
    const DOW = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
    const byDow = new Map();
    for (const c of m.heatmap) byDow.set(c.dow, (byDow.get(c.dow) ?? 0) + c.n);
    const peakDays = [...byDow.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([d, n]) => `${DOW[d]} (${n})`);
    lines.push(`Horas pico de mensajes: ${peak.join(', ')} · días pico: ${peakDays.join(', ')}`);
  }
  if (meta?.totals) lines.push(`Meta (WhatsApp Manager): ${fmt(meta.totals.sent)} enviados, ${fmt(meta.totals.delivered)} entregados, ${fmt(meta.totals.conversations)} conversaciones facturables, costo USD ${meta.totals.cost.toFixed(2)}`);
  return lines.join('\n');
}

const SYSTEM = `Eres el analista de negocio de un comercio colombiano que atiende clientes por WhatsApp con un chatbot y un equipo humano. Hablas en español, claro y concreto, como un consultor que conoce el negocio.
Reglas:
- Usa SOLO los datos del resumen que recibes. No inventes cifras; si un dato no está, dilo.
- Da respuestas cortas con formato Markdown sencillo (negritas, listas), máximo 350 palabras.
- Termina SIEMPRE con una sección "Recomendaciones" de 2 a 4 acciones concretas y priorizadas (qué hacer esta semana), ligadas a los datos.
- Si el periodo tiene pocos datos, dilo y sugiere qué medir.`;

async function complete({ system, prompt, maxTokens = 1200 }) {
  if (env.GEMINI_API_KEY) {
    const r = await geminiGenerate({ model: env.GEMINI_MODEL, systemInstruction: system, contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: 0.3 } });
    return { text: r.text, model: r.model };
  }
  if (env.ANTHROPIC_API_KEY) {
    const r = await claudeGenerate({ system, messages: [{ role: 'user', content: prompt }], temperature: 0.3, maxTokens });
    return { text: r.text, model: r.model };
  }
  throw new Error('Configura GEMINI_API_KEY o ANTHROPIC_API_KEY para usar el asistente.');
}

/** Pregunta libre del dueño ("¿qué platos se venden menos?", "¿cómo mejoro la satisfacción?"). */
export async function askAssistant({ question, metrics, businessName, meta }) {
  const digest = metricsDigest(metrics, { businessName, meta });
  const prompt = `RESUMEN DE DATOS:\n${digest}\n\nPREGUNTA DEL DUEÑO: ${question}`;
  const r = await complete({ system: SYSTEM, prompt });
  return { answer: r.text?.trim() ?? '', model: r.model, digest };
}

/** Informe del periodo (BMC: reporte mensual de pedidos capturados, respuesta e ingresos). */
export async function periodReport({ metrics, businessName, meta }) {
  const digest = metricsDigest(metrics, { businessName, meta });
  const prompt = `RESUMEN DE DATOS:\n${digest}\n\nRedacta el informe del periodo para el dueño con estas secciones: **Lo bueno**, **Lo que preocupa**, **Ventas y productos**, **Clientes y satisfacción**, **Recomendaciones**. Incluye cifras del resumen.`;
  const r = await complete({ system: SYSTEM, prompt, maxTokens: 1600 });
  return { report: r.text?.trim() ?? '', model: r.model, digest };
}

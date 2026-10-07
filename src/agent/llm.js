import env from '../config/env.js';
import logger from '../lib/logger.js';
import { generate as geminiGenerate } from '../ai/gemini.js';
import { generate as claudeGenerate } from '../ai/claude.js';

/**
 * Capa de proveedor de IA para el motor nativo: el chatbot elige Gemini o
 * Claude en "IA y conocimiento" (bot.aiProvider) y el agente usa ese mismo
 * proveedor con sus herramientas (function calling en Gemini, tool use en
 * Claude). Si al proveedor elegido le falta la clave y el otro sí la tiene,
 * se usa el otro y se avisa en la traza y en la pantalla.
 */

export const PROVIDERS = ['gemini', 'claude'];
const hasKey = (p) => (p === 'claude' ? Boolean(env.ANTHROPIC_API_KEY) : Boolean(env.GEMINI_API_KEY));

/** Proveedor por defecto del CRM (demos, analítica): AI_DEFAULT_PROVIDER o el primero con clave. */
export function defaultProvider() {
  if (env.AI_DEFAULT_PROVIDER && hasKey(env.AI_DEFAULT_PROVIDER)) return env.AI_DEFAULT_PROVIDER;
  if (hasKey('gemini')) return 'gemini';
  if (hasKey('claude')) return 'claude';
  return null;
}

/**
 * Qué proveedor y modelo usa este chatbot.
 *  { provider, model, configured, wanted, fallback }  · configured=false si no hay ninguna clave.
 */
export function resolveProvider(bot, { modelOverride } = {}) {
  const wanted = PROVIDERS.includes(bot?.aiProvider) ? bot.aiProvider : (defaultProvider() ?? 'gemini');
  let provider = wanted;
  let fallback = null;
  if (!hasKey(wanted)) {
    const other = PROVIDERS.find((p) => p !== wanted && hasKey(p));
    if (other) { provider = other; fallback = `${wanted} sin clave → ${other}`; }
  }
  const configured = hasKey(provider);
  const prefix = provider === 'claude' ? 'claude-' : 'gemini-';
  const pick = (m) => (m && String(m).startsWith(prefix) ? m : null);
  const model = pick(modelOverride) ?? pick(bot?.aiModel) ?? (provider === 'claude' ? env.CLAUDE_MODEL : env.GEMINI_MODEL);
  return { provider, model, configured, wanted, fallback, label: provider === 'claude' ? 'Claude' : 'Gemini' };
}

/** El otro proveedor, si tiene clave (para responder cuando el elegido falla). */
export function otherProvider(provider) {
  const other = provider === 'claude' ? 'gemini' : 'claude';
  if (!hasKey(other)) return null;
  return { provider: other, model: other === 'claude' ? env.CLAUDE_MODEL : env.GEMINI_MODEL };
}

// ---------------------------------------------------------------------------
//  Conversión de herramientas: formato Gemini (el que declara tools.js) → Claude
// ---------------------------------------------------------------------------

function lowerSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  const out = { ...schema };
  if (typeof out.type === 'string') out.type = out.type.toLowerCase();
  if (out.properties) out.properties = Object.fromEntries(Object.entries(out.properties).map(([k, v]) => [k, lowerSchema(v)]));
  if (out.items) out.items = lowerSchema(out.items);
  return out;
}

export function toClaudeTools(geminiTools) {
  const decls = (geminiTools ?? []).flatMap((t) => t.functionDeclarations ?? []);
  return decls.map((d) => ({ name: d.name, description: d.description, input_schema: d.parameters ? lowerSchema(d.parameters) : { type: 'object', properties: {} } }));
}

// ---------------------------------------------------------------------------
//  Bucle del agente (texto + herramientas) con cualquiera de los dos proveedores
// ---------------------------------------------------------------------------

/**
 * runAgentLoop({ provider, model, system, history, userText, tools, temperature, deadline, maxRounds, onCall })
 *  history: [{ role: 'user'|'model', parts:[{text}] }] (formato Gemini; se convierte para Claude)
 *  onCall(name, args) → resultado (objeto) que se devuelve al modelo.
 * Devuelve { texts, calls, usage: { tokensIn, tokensOut }, model }.
 */
export async function runAgentLoop({ provider, model, system, history = [], userText, tools, temperature = 0.5, deadline, maxRounds = 2, onCall }) {
  const texts = [];
  const calls = [];
  const usage = { tokensIn: 0, tokensOut: 0 };
  let usedModel = model;
  const remaining = () => (deadline ? deadline - Date.now() : 60000);

  if (provider === 'claude') {
    const messages = [...history.map((h) => ({ role: h.role === 'model' ? 'assistant' : 'user', content: h.parts.map((p) => p.text).join('\n') })), { role: 'user', content: userText }];
    const claudeTools = toClaudeTools(tools);
    for (let round = 0; round <= maxRounds; round += 1) {
      if (remaining() < 1500) throw new Error('timeout de la IA');
      const r = await claudeGenerate({ model, system, messages, tools: claudeTools, temperature, maxTokens: 1024, timeout: remaining() });
      usedModel = r.model;
      usage.tokensIn += r.usage?.input_tokens ?? 0;
      usage.tokensOut += r.usage?.output_tokens ?? 0;
      if (r.text) texts.push(r.text);
      if (!r.toolUses?.length || round === maxRounds) break;
      messages.push({ role: 'assistant', content: r.content });
      const results = [];
      for (const call of r.toolUses) {
        calls.push(call.name);
        const result = await onCall(call.name, call.args);
        results.push({ type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(result ?? {}).slice(0, 8000) });
      }
      messages.push({ role: 'user', content: results });
    }
    return { texts, calls, usage, model: usedModel };
  }

  // Gemini (function calling)
  const contents = [...history, { role: 'user', parts: [{ text: userText }] }];
  for (let round = 0; round <= maxRounds; round += 1) {
    if (remaining() < 1500) throw new Error('timeout de la IA');
    const r = await geminiGenerate({ model, systemInstruction: system, contents, tools, generationConfig: { temperature }, timeout: remaining() });
    usedModel = r.model;
    usage.tokensIn += r.usage?.promptTokenCount ?? 0;
    usage.tokensOut += r.usage?.candidatesTokenCount ?? 0;
    if (r.text) texts.push(r.text);
    if (!r.functionCalls?.length || round === maxRounds) break;
    contents.push({ role: 'model', parts: r.parts.filter((p) => p.functionCall || (p.text && !p.thought)) });
    const responses = [];
    for (const call of r.functionCalls) {
      calls.push(call.name);
      const result = await onCall(call.name, call.args);
      responses.push({ functionResponse: { name: call.name, response: result && typeof result === 'object' ? result : { result } } });
    }
    contents.push({ role: 'user', parts: responses });
  }
  return { texts, calls, usage, model: usedModel };
}

/** Texto simple sin herramientas con el proveedor por defecto (demos, resúmenes). */
export async function generateText({ provider, model, system, prompt, temperature = 0.4, maxTokens = 1200 }) {
  const p = provider ?? defaultProvider();
  if (!p) throw new Error('Configura GEMINI_API_KEY o ANTHROPIC_API_KEY.');
  if (p === 'claude') {
    const r = await claudeGenerate({ model: model && String(model).startsWith('claude-') ? model : env.CLAUDE_MODEL, system, messages: [{ role: 'user', content: prompt }], temperature, maxTokens });
    return { text: r.text, model: r.model, provider: 'claude' };
  }
  const r = await geminiGenerate({ model: model && String(model).startsWith('gemini-') ? model : env.GEMINI_MODEL, systemInstruction: system, contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature } });
  return { text: r.text, model: r.model, provider: 'gemini' };
}

export function logProvider(bot, resolved) {
  if (resolved.fallback) logger.warn({ botId: bot?.id, fallback: resolved.fallback }, 'Proveedor de IA sin clave: se usa el otro');
}

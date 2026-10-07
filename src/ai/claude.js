import axios from 'axios';
import env from '../config/env.js';
import logger from '../lib/logger.js';

/**
 * Cliente mínimo de la API de Claude (Anthropic) por REST, sin SDK.
 *
 *  - messages: texto, imágenes y PDF como bloques de contenido.
 *  - Caché de prompt (prompt caching): el bloque de conocimiento del negocio
 *    se marca con cache_control y se cobra al 10 % en cada lectura, así una
 *    base de conocimiento de miles de tokens no encarece cada respuesta.
 *
 * Precios de referencia (sep-2026, USD por millón de tokens):
 *  Haiku 4.5  $1 / $5 · Sonnet 5.5  $2 / $10 · lectura de caché 0.1×.
 */

const API = 'https://api.anthropic.com/v1';
const VERSION = '2023-06-01';

/** Modelos a probar en orden si el elegido no existe en la cuenta. */
export const CLAUDE_FALLBACKS = ['claude-sonnet-5-5', 'claude-haiku-4-5-20251001'];

/** Opciones que se muestran en el CRM. */
export const CLAUDE_MODELS = [
  { value: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5 · rápido y económico ($1 / $5 por millón)' },
  { value: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 · más preciso ($2 / $10 por millón)' },
];

export class ClaudeError extends Error {
  constructor(message, { status, type, data } = {}) {
    super(message);
    this.name = 'ClaudeError';
    this.status = status;
    this.type = type;
    this.data = data;
  }
}

function apiKey(key) {
  const k = key || env.ANTHROPIC_API_KEY;
  if (!k) throw new ClaudeError('Falta ANTHROPIC_API_KEY: configúrala en el servidor para usar Claude.', { type: 'no_api_key' });
  return k;
}

async function call(body, { key, timeout = 90000 } = {}) {
  try {
    const response = await axios({
      method: 'POST',
      url: `${API}/messages`,
      data: body,
      timeout,
      headers: {
        'x-api-key': apiKey(key),
        'anthropic-version': VERSION,
        'content-type': 'application/json',
        // Una clave de organización/usuario (sk-ant-usr-…) exige indicar el workspace; una clave de workspace (sk-ant-api03-…) no.
        ...(env.ANTHROPIC_WORKSPACE_ID ? { 'anthropic-workspace-id': env.ANTHROPIC_WORKSPACE_ID } : {}),
      },
      maxBodyLength: Infinity,
    });
    return response.data;
  } catch (err) {
    const data = err.response?.data;
    const e = data?.error;
    let message = e?.message ? `Claude ${err.response.status}: ${e.message}` : err.message;
    if (/not scoped to a workspace/i.test(message)) message += ' — Solución: crea en console.anthropic.com una clave de ESPACIO DE TRABAJO (alcance "Default", empieza por sk-ant-api03-) y úsala en ANTHROPIC_API_KEY, o define ANTHROPIC_WORKSPACE_ID con el id del workspace (wrkspc_…).';
    if (/credit balance|insufficient|billing/i.test(message)) message += ' — La cuenta de Anthropic no tiene saldo: agrega fondos en console.anthropic.com → Facturación.';
    throw new ClaudeError(message, {
      status: err.response?.status,
      type: e?.type,
      data,
    });
  }
}

const isModelNotFound = (err) => err.status === 404 || (err.type === 'not_found_error') || /model/i.test(err.message) && /not found|does not exist|unsupported/i.test(err.message);

/**
 * generate({ model, models, system, messages, maxTokens, temperature })
 *  system: string o array de bloques [{ type:'text', text, cache_control? }]
 *  messages: [{ role:'user'|'assistant', content: string | bloques }]
 * Devuelve { text, model, stopReason, usage, raw }.
 */
export async function generate({ model, models, system, messages, tools, toolChoice, maxTokens = 1024, temperature = 0.4, key, timeout } = {}) {
  const candidates = [...new Set([model, env.CLAUDE_MODEL, ...(models ?? CLAUDE_FALLBACKS)].filter(Boolean))];
  let lastError;
  for (const candidate of candidates) {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const raw = await call({
        model: candidate,
        max_tokens: maxTokens,
        temperature,
        ...(system ? { system } : {}),
        // Herramientas (tool use): [{ name, description, input_schema }]
        ...(tools?.length ? { tools } : {}),
        ...(toolChoice ? { tool_choice: toolChoice } : {}),
        messages,
      }, { key, ...(timeout ? { timeout } : {}) });
      const text = (raw.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      const toolUses = (raw.content ?? []).filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, args: b.input ?? {} }));
      return { text, toolUses, content: raw.content ?? [], model: raw.model ?? candidate, stopReason: raw.stop_reason, usage: raw.usage ?? {}, raw };
    } catch (err) {
      lastError = err;
      if (isModelNotFound(err) && candidates.length > 1) {
        logger.warn({ model: candidate, err: err.message }, 'Modelo de Claude no disponible; se prueba el siguiente');
        break; // siguiente candidato
      }
      // 429 (límite por minuto), 529 (saturado), 5xx o timeout: se espera y se reintenta.
      if (isTransient(err) && attempt < 3) {
        const waitMs = attempt * 1500;
        logger.warn({ model: candidate, status: err.status, attempt, waitMs, err: err.message }, 'Claude no respondió; se reintenta');
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      throw err;
    }
    }
  }
  throw lastError;
}

/** Errores pasajeros: cuota, saturación, caída o tiempo de espera. */
export function isTransient(err) {
  if (!err) return false;
  if ([429, 500, 502, 503, 504, 529].includes(err.status)) return true;
  return /timeout|ECONNABORTED|ECONNRESET|socket hang up|overloaded/i.test(String(err.message ?? ''));
}

/** Bloque de documento PDF (base64) para un mensaje de usuario. */
export const pdfBlock = (buffer, title) => ({
  type: 'document',
  source: { type: 'base64', media_type: 'application/pdf', data: buffer.toString('base64') },
  ...(title ? { title } : {}),
});

/** Bloque de imagen (base64). */
export const imageBlock = (buffer, mediaType) => ({
  type: 'image',
  source: { type: 'base64', media_type: mediaType, data: buffer.toString('base64') },
});

/** Bloque de texto plano de un documento (txt, md, csv, json, html ya convertido…). */
export const textDocumentBlock = (text, title) => ({
  type: 'document',
  source: { type: 'text', media_type: 'text/plain', data: text },
  ...(title ? { title } : {}),
});

export const CACHE_1H = { type: 'ephemeral', ttl: '1h' };

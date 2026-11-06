import prisma from '../lib/prisma.js';
import logger from '../lib/logger.js';
import { sendOutbound } from '../services/messaging.js';
import { pauseBot } from '../services/conversations.js';
import { publishEvent } from '../realtime/events.js';
import { notifyTeam } from '../billing/emails.js';
import { recordFailure } from '../services/failures.js';
import { markAsRead } from '../whatsapp/messages.js';
import { metaCredentials } from '../whatsapp/credentials.js';
import { resolveProvider, runAgentLoop, logProvider, otherProvider } from './llm.js';
import { toWhatsAppText, conversationHistory, loadProducts, aiReadiness } from '../ai/knowledge.js';
import { normalize } from '../ai/products.js';
import { resolveConfig, capabilities } from './config.js';
import { declarations, execute } from './tools.js';
import * as M from './messages.js';
import { createOrderFromCatalog, lastOrder } from './orders.js';
import { startCheckout, handleCheckoutStep, handleFlowReply, CHECKOUT_STEPS } from './checkout.js';
import { contactLabel } from '../whatsapp/identity.js';

/**
 * Motor nativo del CRM: "IA vigilante".
 *
 * Capa 0 (reglas, sin IA): botones y listas por id, respuestas de Flow, carrito
 * del catálogo, pasos del checkout, comandos exactos (asesor, menú), saludo
 * puro, agradecimientos, medios, horario.
 * Capa 1 (IA con herramientas): todo texto libre va a Gemini con la persona del
 * negocio, el historial y las herramientas (catálogo, botones, listas, flow,
 * conocimiento, asesor…). Gemini decide qué decir y qué enviar; el CRM valida y envía.
 * Cada decisión queda en agent_traces.
 */

const GREETING_WORDS = /^(hola|holi|holaa+|buenas|buenos dias|buenos días|buen dia|buen día|buenas tardes|buenas noches|hey|hi|hello|saludos|que tal|qué tal|como estas|cómo estás|ola)\b/;
const THANKS = /^(gracias|muchas gracias|mil gracias|ok gracias|vale gracias|listo gracias|perfecto gracias|genial gracias|gracias!+)\s*[.!]*$/;
const MENU_CMD = /^(menu|menú|inicio|opciones|empezar|volver)\s*[.!]*$/;
const QUESTION_LIKE = /\?|\b(que|qué|cuanto|cuánto|cual|cuál|donde|dónde|como|cómo|cuando|cuándo|precio|vale|tienen|venden|hay|horario|envio|envío)\b/i;

/** Bot nativo que atiende este número (el asignado al número; si no, uno sin número). */
export async function nativeBotFor(integration) {
  const bots = await prisma.botIntegration.findMany({
    where: { tenantId: integration.tenantId, active: true, engine: 'native', OR: [{ metaIntegrationId: integration.id }, { metaIntegrationId: null }] },
    orderBy: { createdAt: 'asc' },
  });
  return bots.find((b) => b.metaIntegrationId === integration.id) ?? bots[0] ?? null;
}

export async function handleAgentInbound({ tenantId, integration, bot, conversation, contact, message, incoming, dryRun = false, history = null }) {
  const started = Date.now();
  const cfg = resolveConfig(bot);
  const ctx = {
    tenantId,
    bot,
    cfg,
    caps: capabilities(cfg, bot),
    integration,
    conversation,
    contact,
    message,
    incoming,
    text: String(message?.text ?? '').trim(),
    replyId: incoming?.interactive?.button_reply?.id ?? incoming?.interactive?.list_reply?.id ?? null,
    state: conversation.botState?.agent ?? { step: 'idle' },
    nextState: null,
    replies: [],
    toolLog: [],
    handoff: null,
    order: null,
    startCheckout: false,
    decision: null,
    kind: 'rule',
    ai: null,
    knowledgeReady: false,
    dryRun,
    history,
  };
  ctx.queue = (msg) => ctx.replies.push(typeof msg === 'string' ? M.text(msg) : msg);
  ctx.setState = (s) => { ctx.nextState = s; };
  let productsCache = null;
  ctx.products = async () => (productsCache ??= await loadProducts(bot.id).catch(() => []));

  if (!dryRun && incoming?.id && integration?.accessTokenEnc) {
    markAsRead({ phoneNumberId: integration.phoneNumberId, accessToken: metaCredentials(integration), waMessageId: incoming.id }).catch(() => {});
  }

  try {
    const handled = await rules(ctx);
    if (!handled) {
      ctx.kind = 'ai';
      await withAi(ctx);
    }
    if (ctx.startCheckout && ctx.order) await startCheckout(ctx, ctx.order);
  } catch (err) {
    logger.error({ err: err.message, stack: err.stack, botId: bot.id }, 'Agente: error atendiendo el mensaje');
    if (!dryRun) {
      recordFailure({
        tenantId, botId: bot.id, conversationId: conversation.id, messageId: message?.id ?? null,
        source: 'agent', code: err.name ?? 'Error', title: `${err.name ?? 'Error'}: ${err.message}`, detail: err.stack ?? err.message,
        context: { entrada: (ctx.text || `[${message?.type ?? incoming?.type ?? '?'}]`).slice(0, 300), paso: ctx.kind, decision: ctx.decision ?? null },
      }).catch(() => {});
    }
    ctx.kind = 'error';
    ctx.decision = `error: ${err.message}`;
    ctx.replies = [M.buttons('Ups, algo falló de mi lado 🙈. ¿Quieres que te atienda una persona?', [{ id: 'menu:human', title: 'Sí, un asesor' }, { id: 'menu:catalog', title: 'Ver catálogo' }])];
  }

  const sent = [];
  if (!dryRun) {
    for (const msg of ctx.replies) {
      try {
        const m = await sendOutbound({ tenantId, conversationId: conversation.id, message: msg, source: 'bot' });
        sent.push(m.id);
      } catch (err) {
        logger.warn({ err: err.message, type: msg.type }, 'Agente: no se pudo enviar una respuesta');
        if (err.code !== 'bot_paused') {
          recordFailure({
            tenantId, botId: bot.id, conversationId: conversation.id, source: 'send_rejected', code: err.code ?? err.name ?? 'Error',
            title: `El motor nativo no pudo enviar una respuesta: ${err.message}`, detail: err.stack ?? err.message, pendingMessage: msg,
          }).catch(() => {});
        }
      }
    }
    const agentState = ctx.nextState ?? ctx.state;
    await prisma.conversation.update({ where: { id: conversation.id }, data: { botState: { ...(conversation.botState ?? {}), agent: { ...agentState, updatedAt: new Date().toISOString() } } } }).catch(() => {});
    if (ctx.handoff) {
      await pauseBot({ tenantId, conversationId: conversation.id, minutes: cfg.handoff.pauseMinutes, reason: 'bot_handoff' }).catch(() => {});
      if (cfg.handoff.notifyEmail) notifyTeam(`Asesor solicitado · ${bot.name}`, [`Cliente: ${contact.name ?? ''} (${contactLabel(contact)})`, `Motivo: ${ctx.handoff}`, `Último mensaje: ${ctx.text || message.type}`]).catch(() => {});
      await publishEvent({ tenantId, conversationId: conversation.id, type: 'agent:handoff', payload: { reason: ctx.handoff } }).catch(() => {});
    }
  }

  const trace = {
    tenantId,
    botId: bot.id,
    conversationId: conversation.id,
    messageId: message?.id ?? null,
    kind: ctx.kind,
    input: (ctx.text || `[${message?.type ?? incoming?.type ?? '?'}]`).slice(0, 500),
    decision: (ctx.decision ?? (ctx.kind === 'ai' ? 'IA' : 'regla')).slice(0, 300),
    tools: ctx.toolLog.length ? ctx.toolLog.map((t) => ({ ...t, args: JSON.stringify(t.args).slice(0, 300) })) : undefined,
    replies: ctx.replies.length,
    model: ctx.ai?.model ?? null,
    tokensIn: ctx.ai?.tokensIn ?? null,
    tokensOut: ctx.ai?.tokensOut ?? null,
    ms: Date.now() - started,
  };
  if (!dryRun) await prisma.agentTrace.create({ data: trace }).catch((err) => logger.warn({ err: err.message }, 'No se pudo guardar la traza'));

  return { handled: true, replies: ctx.replies, sent, trace, state: ctx.nextState ?? ctx.state, handoff: ctx.handoff };
}

// ---------------------------------------------------------------------------
//  Capa 0: reglas
// ---------------------------------------------------------------------------

async function rules(ctx) {
  const { incoming, cfg, state } = ctx;
  const type = incoming?.type ?? ctx.message?.type;
  const t = normalize(ctx.text);
  const id = ctx.replyId;

  // Cosas que no se responden.
  if (['reaction', 'sticker', 'unsupported'].includes(type) || incoming?.errors) { ctx.decision = `sin respuesta (${type})`; ctx.kind = 'skip'; return true; }

  // Flow terminado (formulario de pedido u otro).
  if (incoming?.interactive?.nfm_reply) {
    const ok = await handleFlowReply(ctx, incoming.interactive.nfm_reply);
    ctx.decision = ok ? 'flow de pedido completado' : 'respuesta de flow sin pedido';
    if (!ok) ctx.queue(M.text('Recibí tu formulario ✅. En un momento te confirmo.'));
    return true;
  }

  // Carrito del catálogo de WhatsApp.
  if (type === 'order' && incoming?.order) {
    ctx.order = await createOrderFromCatalog({ tenantId: ctx.tenantId, bot: ctx.bot, conversation: ctx.conversation, contact: ctx.contact, incoming });
    ctx.startCheckout = true;
    ctx.decision = `carrito del catálogo → ${cfg.checkout.mode === 'flow' && cfg.checkout.flow?.flowId ? 'flow de pedido' : 'checkout conversacional'}`;
    return true;
  }

  // Botones/listas del menú.
  if (id === 'menu:catalog') { await sendCatalog(ctx); ctx.decision = 'menú → catálogo'; return true; }
  if (id === 'menu:ask') { ctx.queue(M.text('Claro 🤖 Pregúntame lo que quieras: productos, precios, envíos, horarios…')); ctx.setState({ ...state, step: 'ask' }); ctx.decision = 'menú → preguntar'; return true; }
  if (id === 'menu:human') return handoff(ctx, 'botón Asesor');
  if (id?.startsWith('prod:')) {
    const pid = id.slice(5);
    if (cfg.catalog.catalogId) { ctx.queue(M.product(cfg.catalog.catalogId, pid)); ctx.decision = `producto ${pid}`; return true; }
  }

  // Checkout conversacional en curso (con escape si el cliente pregunta algo).
  if (CHECKOUT_STEPS.includes(state.step)) {
    const looksQuestion = !id && ctx.text.length > 12 && /\?$/.test(ctx.text);
    if (!looksQuestion && (await handleCheckoutStep(ctx))) { ctx.decision = `checkout: ${state.step}`; return true; }
    ctx.pendingNote = 'El cliente está en medio del pedido (faltan datos de envío/pago). Responde su pregunta y recuérdale amablemente el dato pendiente.';
    return false;
  }
  if (state.step === 'flow_pending' && ctx.text) {
    if (/^(cancelar|cancela|ya no)\b/i.test(ctx.text)) {
      await prisma.agentOrder.updateMany({ where: { id: state.orderId, status: 'draft' }, data: { status: 'cancelled' } });
      ctx.queue(M.text('Listo, cancelé el pedido 😊')); ctx.setState({ step: 'idle' }); ctx.decision = 'pedido cancelado'; return true;
    }
    ctx.pendingNote = 'El cliente tiene un formulario de pedido abierto sin terminar. Responde y recuérdale que complete el formulario (o escriba "cancelar").';
  }

  // Comandos exactos.
  if (id?.startsWith('ai:')) { ctx.text = ctx.text || id.split(':').slice(2).join(':'); return false; }
  if (cfg.handoff.keywords.some((k) => t === normalize(k) || t.startsWith(`${normalize(k)} `)) && t.split(' ').length <= 3) return handoff(ctx, 'palabra clave');
  if (MENU_CMD.test(t)) { sendWelcome(ctx, { greet: false }); ctx.decision = 'comando menú'; return true; }
  if (THANKS.test(t)) { ctx.queue(M.text('¡Con gusto! 🤗 Cualquier otra cosa, aquí estoy.')); ctx.decision = 'agradecimiento'; return true; }

  // Horario: aviso de ausencia una vez por turno de 8 h; la IA puede seguir respondiendo.
  if (cfg.hours.enabled && !isOpenNow(cfg.hours)) {
    const last = state.absenceAt ? new Date(state.absenceAt).getTime() : 0;
    if (Date.now() - last > 8 * 3600 * 1000) {
      ctx.queue(M.text(cfg.hours.absenceText));
      ctx.setState({ ...(ctx.nextState ?? state), absenceAt: new Date().toISOString() });
    }
    if (!cfg.hours.aiStillAnswers) { ctx.decision = 'fuera de horario'; return true; }
  }

  // Saludo puro (sin intención): bienvenida + menú del backend.
  if (!id && cfg.welcome.enabled && isPureGreeting(t)) { sendWelcome(ctx, { greet: true }); ctx.decision = 'bienvenida'; return true; }

  // Medios.
  if (type === 'audio') { ctx.queue(M.text('Recibí tu nota de voz 🎧. Por ahora solo leo texto: ¿me lo escribes, por favor?')); ctx.decision = 'nota de voz'; return true; }
  if (type === 'image' || type === 'document') {
    const pending = await lastOrder(ctx.conversation.id);
    if (pending && pending.status === 'pending_payment' && pending.paymentMethod === 'transferencia') {
      ctx.queue(M.text(`Recibimos tu comprobante ✅. Lo verificamos y te confirmamos el pedido *${pending.code}* por aquí mismo.`));
      ctx.handoff = `comprobante de pago del pedido ${pending.code}`;
      ctx.decision = 'comprobante de transferencia';
      return true;
    }
    ctx.text = ctx.text ? `[el cliente envió una ${type === 'image' ? 'imagen' : 'archivo'} con el texto: "${ctx.text}"]` : `[el cliente envió una ${type === 'image' ? 'imagen' : 'archivo'} sin texto]`;
    return false;
  }
  if (type === 'location') { ctx.text = `[el cliente compartió su ubicación: ${incoming.location?.latitude}, ${incoming.location?.longitude}${incoming.location?.address ? ` · ${incoming.location.address}` : ''}]`; return false; }
  if (!ctx.text) { ctx.decision = `sin texto (${type})`; ctx.kind = 'skip'; return true; }
  return false;
}

function isPureGreeting(t) {
  if (!t || t.split(' ').length > 4) return false;
  if (!GREETING_WORDS.test(t)) return false;
  // "hola quiero…" / "buenas, tienen…" ya traen intención → IA.
  return !/\b(quiero|quisiera|necesito|tienen|venden|precio|info|informacion|catalogo|productos|pedido|comprar|hay|me pueden|ayuda)\b/.test(t);
}

function sendWelcome(ctx, { greet }) {
  const { cfg, contact } = ctx;
  if (greet) {
    const name = (contact.name ?? '').trim().split(' ')[0] || '';
    const text = String(cfg.welcome.text ?? '').replace(/\{\{\s*nombre\s*\}\}/g, name).replace(/\{\{\s*negocio\s*\}\}/g, cfg.persona.businessName).replace(/ +!/g, '!').replace(/\s{2,}/g, ' ');
    ctx.queue(M.text(text));
  }
  ctx.queue(M.buttons(greet ? 'Elige una opción 👇' : '¿Qué quieres hacer? 👇', cfg.welcome.menu));
  ctx.setState({ ...(ctx.nextState ?? ctx.state), step: 'idle' });
}

async function sendCatalog(ctx) {
  const { cfg } = ctx;
  if (cfg.catalog.template?.name) { ctx.queue(M.text('Aquí tienes nuestro catálogo 🛍️ Toca *Ver catálogo*, elige lo que quieras y envíanos el carrito.')); ctx.queue(M.catalogTemplate(cfg.catalog.template)); return; }
  if (cfg.catalog.catalogId) { ctx.queue(M.catalogMessage()); return; }
  ctx.queue(M.text('Aún no tengo el catálogo configurado 😅. Cuéntame qué buscas y te ayudo.'));
}

function handoff(ctx, reason) {
  ctx.handoff = reason;
  ctx.queue(M.text(ctx.cfg.handoff.text));
  ctx.setState({ ...(ctx.nextState ?? ctx.state), step: 'idle' });
  ctx.decision = `asesor (${reason})`;
  return true;
}

export function isOpenNow(hours, now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: hours.timezone || 'America/Bogota', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(now);
    const get = (t) => parts.find((p) => p.type === t)?.value;
    const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
    const minutes = Number(get('hour')) % 24 * 60 + Number(get('minute'));
    const ranges = hours.days?.[dow] ?? hours.days?.[String(dow)] ?? [];
    return ranges.some((r) => {
      const [a, b] = r.split('-');
      const toMin = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
      return minutes >= toMin(a) && minutes <= toMin(b);
    });
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
//  Capa 1: IA con herramientas
// ---------------------------------------------------------------------------

export function systemPrompt(ctx) {
  const { cfg, bot, contact } = ctx;
  const p = cfg.persona;
  const b = cfg.business;
  const lines = [
    `Eres el asistente de WhatsApp de "${p.businessName}"${b.city ? `, en ${b.city}` : ''} (Colombia). ${p.description ? `Sobre el negocio: ${p.description}` : ''}`,
    `Tono: ${p.tone}. Hablas en español${contact?.name ? ` y el cliente se llama ${contact.name.split(' ')[0]}` : ''}. Respuestas cortas (máximo 500 caracteres), humanas y cálidas, con formato de WhatsApp (*negrita*), sin Markdown de títulos ni listas con guiones.`,
    bot.aiInstructions?.trim() ? `Instrucciones del negocio:\n${bot.aiInstructions.trim()}` : null,
    b.address ? `Dirección: ${b.address}` : null,
    b.hoursText ? `Horario: ${b.hoursText}` : null,
    b.website ? `Sitio web: ${b.website}` : null,
    b.paymentInfo ? `Pagos: ${b.paymentInfo}` : null,
    b.shippingInfo ? `Envíos: ${b.shippingInfo}` : null,
    p.extraRules ? `Reglas adicionales:\n${p.extraRules}` : null,
    `REGLAS:
- Tú decides cuándo basta con texto y cuándo conviene una herramienta (catálogo, tarjeta de producto, botones, lista, asesor). Usa las herramientas con criterio: no mandes botones para todo.
- Nunca afirmes que un producto existe ni des un precio sin haber llamado a buscar_producto en este turno. Si no está, dilo con sinceridad y ofrece alternativas o el catálogo.
- Si el cliente pide ver productos, el catálogo o "qué venden", responde brevemente y llama a enviar_catalogo (o enviar_productos si ya sabes qué busca).
- Si pregunta por un producto concreto ("¿venden X?"), busca; si existe, confirma y envía la tarjeta con enviar_producto.
- Si quiere comprar algo concreto que no eligió desde el catálogo, usa iniciar_pedido con los ids y cantidades; el CRM se encarga de pedir datos y pago.
- No inventes políticas, promociones, descuentos ni tiempos de entrega; si no lo sabes, usa consultar_conocimiento o di que lo confirmas con el equipo.
- Pide pasar_a_asesor ante quejas, reclamos, pagos con problemas o cuando el cliente lo pida.
- Cuando una herramienta ya envió algo (botones, catálogo, tarjeta), no repitas su contenido en texto; solo acompáñalo con una frase.
- No preguntes "¿resolví tu pregunta?"; cierra con una pregunta natural solo cuando ayude a avanzar.`,
    ctx.pendingNote ? `CONTEXTO: ${ctx.pendingNote}` : null,
  ];
  return lines.filter(Boolean).join('\n\n');
}

async function withAi(ctx) {
  const { cfg, bot } = ctx;
  // El proveedor lo elige el chatbot en "IA y conocimiento" (Gemini o Claude); si le falta la clave, se usa el otro.
  const llm = resolveProvider(bot, { modelOverride: cfg.ai.model });
  if (!llm.configured) {
    ctx.decision = 'IA sin clave → menú';
    ctx.queue(M.buttons('Cuéntame qué necesitas o elige una opción 👇', cfg.welcome.menu));
    return;
  }
  logProvider(bot, llm);
  ctx.knowledgeReady = (await aiReadiness(bot).catch(() => ({ ready: false }))).ready;
  const tools = declarations(ctx);
  const history = ctx.dryRun ? ctx.history ?? [] : await conversationHistory(ctx.conversation.id, cfg.ai.historyTurns);
  const system = systemPrompt(ctx);
  const deadline = Date.now() + (cfg.ai.timeoutMs ?? 15000);

  const loopWith = (provider, model) => runAgentLoop({
    provider,
    model,
    system,
    history,
    userText: ctx.text.slice(0, 4000),
    tools,
    temperature: bot.aiTemperature ?? 0.5,
    deadline,
    maxRounds: cfg.ai.maxToolRounds,
    onCall: (name, args) => execute(ctx, name, args),
  });
  let result;
  let usedProvider = llm.provider;
  let note = llm.fallback ? ` (${llm.fallback})` : '';
  try {
    result = await loopWith(llm.provider, llm.model);
  } catch (err) {
    // Cuota agotada / saturación / saldo del proveedor: si el otro tiene clave, responde él.
    const other = otherProvider(llm.provider);
    if (!other || !(err?.name === 'GeminiError' || err?.name === 'ClaudeError') || deadline - Date.now() < 4000) throw err;
    logger.warn({ botId: bot.id, from: llm.provider, to: other.provider, err: err.message }, 'Agente: el proveedor de IA falló; se responde con el otro');
    ctx.replies = []; ctx.toolLog.push({ name: `${llm.provider}:error`, args: {}, ok: false, error: err.message, ms: 0 });
    result = await loopWith(other.provider, other.model);
    usedProvider = other.provider;
    note = ` (${llm.provider} falló → ${other.provider})`;
  }
  const { texts, calls, usage: u, model } = result;
  const usage = { ...u, model: `${usedProvider}:${model}${note}` };

  ctx.ai = usage;
  // El modelo puede hablar en varias rondas (antes y después de usar herramientas): se juntan sin repetir.
  const unique = [...new Set(texts.map((x) => x.trim()).filter(Boolean))];
  const finalText = toWhatsAppText(unique.join('\n\n'), 900);
  if (finalText) ctx.replies.unshift(M.text(finalText));
  if (!ctx.replies.length) ctx.queue(M.buttons('¿Me cuentas un poco más para ayudarte mejor? 😊', cfg.welcome.menu));
  ctx.decision = `IA${calls.length ? ` + ${[...new Set(calls)].join(', ')}` : ''}${ctx.handoff ? ' → asesor' : ''}`;
}

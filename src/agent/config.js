import { z } from 'zod';

/**
 * Configuración del motor nativo (agente con IA vigilante) de un chatbot.
 * Vive en BotIntegration.agentConfig (JSON). Aquí están los valores por
 * defecto, la validación del PATCH y la normalización que usa el motor.
 */

export const ENGINES = ['external', 'native'];

export const DEFAULT_MENU = [
  { id: 'menu:catalog', title: 'Ver catálogo 🛍️' },
  { id: 'menu:ask', title: 'Preguntar 🤖' },
  { id: 'menu:human', title: 'Asesor 🙋' },
];

export const DEFAULT_CONFIG = {
  persona: {
    businessName: '',
    description: '',
    tone: 'cercano, cálido y profesional; tutea; usa pocos emojis',
    language: 'es',
    extraRules: '',
  },
  welcome: {
    enabled: true,
    text: '¡Hola {{nombre}}! 🤗 Bienvenid@ a *{{negocio}}*.\n\n¿En qué te puedo ayudar?',
    menu: DEFAULT_MENU,
    // Si el primer mensaje ya trae una intención (pregunta por productos, precios…),
    // la IA responde en vez de la bienvenida genérica.
    aiOnFirstIntent: true,
  },
  hours: {
    enabled: false,
    timezone: 'America/Bogota',
    // 0 = domingo … 6 = sábado. Cada día: lista de rangos "HH:MM-HH:MM".
    days: { 1: ['08:00-18:00'], 2: ['08:00-18:00'], 3: ['08:00-18:00'], 4: ['08:00-18:00'], 5: ['08:00-18:00'], 6: ['09:00-13:00'] },
    absenceText: 'En este momento estamos fuera de horario 🕒. Te respondo lo que pueda y el equipo te escribe apenas abramos.',
    aiStillAnswers: true,
  },
  business: {
    address: '',
    city: '',
    hoursText: '',
    website: '',
    paymentInfo: '',
    shippingInfo: '',
  },
  catalog: {
    catalogId: '',
    template: { name: 'catalogos_productos', language: 'Es_Co' },
    useCatalogMessage: false, // true: interactive.catalog_message en vez de la plantilla (dentro de 24 h)
  },
  checkout: {
    mode: 'flow', // flow | conversational
    flow: { flowId: '', cta: 'Pedido', header: 'Datos de envío:', body: 'Haz clic aquí 👇', firstScreen: 'DETAILS', summaryScreen: 'SUMMARY', navigate: false },
    deliveryFee: 0,
    paymentMethods: ['Efectivo', 'Transferencia', 'En línea PSE'],
    bankAccounts: '',
    wompi: true,
    confirmText: '✅ *¡Pedido recibido!* Pronto nos comunicamos contigo para coordinar la entrega 🤗',
  },
  handoff: {
    keywords: ['asesor', 'humano', 'persona', 'agente'],
    pauseMinutes: 30,
    text: 'Te paso con una persona del equipo 🙋. En un momento te atienden por aquí mismo.',
    notifyEmail: true,
  },
  sheets: {
    enabled: false,
    spreadsheetId: '',
    mode: 'daily', // daily: una hoja por día (DD/MM/YYYY) copiada de templateSheet · single: una hoja fija
    templateSheet: 'ORIGINAL',
    sheetName: 'Pedidos',
  },
  location: { enabled: false, latitude: null, longitude: null, name: '', address: '' },
  contact: { enabled: false, name: '', phone: '', email: '', url: '' },
  tools: {
    product: true,
    productList: true,
    catalog: true,
    buttons: true,
    list: true,
    knowledge: true,
    location: true,
    contact: true,
    paymentLink: true,
    handoff: true,
    flow: true,
  },
  ai: { maxToolRounds: 2, timeoutMs: 15000, model: '', historyTurns: 12, satisfactionCheck: false },
};

const str = (max = 2000) => z.string().max(max);

export const configSchema = z
  .object({
    persona: z.object({ businessName: str(120), description: str(2000), tone: str(300), language: str(10), extraRules: str(4000) }).partial(),
    welcome: z
      .object({
        enabled: z.boolean(),
        text: str(1500),
        menu: z.array(z.object({ id: str(40), title: str(20) })).max(3),
        aiOnFirstIntent: z.boolean(),
      })
      .partial(),
    hours: z
      .object({
        enabled: z.boolean(),
        timezone: str(60),
        days: z.record(z.array(z.string().regex(/^\d{2}:\d{2}-\d{2}:\d{2}$/)).max(4)),
        absenceText: str(1000),
        aiStillAnswers: z.boolean(),
      })
      .partial(),
    business: z.object({ address: str(300), city: str(80), hoursText: str(300), website: str(200), paymentInfo: str(1500), shippingInfo: str(1500) }).partial(),
    catalog: z.object({ catalogId: str(40), template: z.object({ name: str(120), language: str(10) }).partial(), useCatalogMessage: z.boolean() }).partial(),
    checkout: z
      .object({
        mode: z.enum(['flow', 'conversational']),
        flow: z.object({ flowId: str(40), cta: str(20), header: str(60), body: str(1024), firstScreen: str(40), summaryScreen: str(40), navigate: z.boolean() }).partial(),
        deliveryFee: z.number().int().min(0).max(10_000_000),
        paymentMethods: z.array(str(20)).max(3),
        bankAccounts: str(1500),
        wompi: z.boolean(),
        confirmText: str(1000),
      })
      .partial(),
    handoff: z.object({ keywords: z.array(str(30)).max(20), pauseMinutes: z.number().int().min(5).max(1440), text: str(500), notifyEmail: z.boolean() }).partial(),
    sheets: z.object({ enabled: z.boolean(), spreadsheetId: str(120), mode: z.enum(['daily', 'single']), templateSheet: str(60), sheetName: str(60) }).partial(),
    location: z.object({ enabled: z.boolean(), latitude: z.number().nullable(), longitude: z.number().nullable(), name: str(120), address: str(300) }).partial(),
    contact: z.object({ enabled: z.boolean(), name: str(120), phone: str(30), email: str(120), url: str(200) }).partial(),
    tools: z.record(z.boolean()),
    ai: z.object({ maxToolRounds: z.number().int().min(1).max(4), timeoutMs: z.number().int().min(3000).max(60000), model: str(80), historyTurns: z.number().int().min(2).max(40), satisfactionCheck: z.boolean() }).partial(),
  })
  .partial();

// Claves que se reemplazan enteras (no se mezclan con el valor por defecto).
const REPLACE_KEYS = new Set(['days', 'menu', 'paymentMethods', 'keywords']);

function merge(base, extra) {
  if (Array.isArray(base) || Array.isArray(extra)) return extra ?? base;
  if (base && typeof base === 'object' && extra && typeof extra === 'object') {
    const out = { ...base };
    for (const [k, v] of Object.entries(extra)) out[k] = REPLACE_KEYS.has(k) ? (v ?? base[k]) : merge(base[k], v);
    return out;
  }
  return extra === undefined ? base : extra;
}

/** Configuración completa del bot (defaults + lo guardado). */
export function resolveConfig(bot) {
  const cfg = merge(DEFAULT_CONFIG, bot?.agentConfig ?? {});
  if (!cfg.persona.businessName) cfg.persona.businessName = bot?.name ?? 'nuestro negocio';
  if (!cfg.welcome.menu?.length) cfg.welcome.menu = DEFAULT_MENU;
  return cfg;
}

/** Aplica un PATCH parcial sobre lo guardado (sin tocar lo que no viene). */
export function applyPatch(current, patch) {
  return merge(current ?? {}, configSchema.parse(patch ?? {}));
}

/** Lo que el motor puede hacer con esta configuración (para avisos en la UI). */
export function capabilities(cfg, bot) {
  return {
    catalog: Boolean(cfg.catalog.template?.name || cfg.catalog.catalogId),
    product: Boolean(cfg.catalog.catalogId),
    flow: Boolean(cfg.checkout.flow?.flowId),
    flowEndpoint: Boolean(bot?.flowPrivateKeyEnc),
    sheets: Boolean(cfg.sheets.enabled && cfg.sheets.spreadsheetId),
    location: Boolean(cfg.location.enabled && cfg.location.latitude != null),
    contact: Boolean(cfg.contact.enabled && cfg.contact.phone),
  };
}

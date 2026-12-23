import { redis } from '../lib/redis.js';

/**
 * Rastro de los webhooks de Instagram para la página "Cuentas de Instagram":
 * cuándo llegó el último, de qué cuentas y qué cuentas escriben sin estar conectadas.
 */
const KEY_LAST = 'crm:ig:webhook:last';
const KEY_REJECTED = 'crm:ig:webhook:rejected';
const KEY_UNKNOWN = 'crm:ig:webhook:unknown';
const TTL = 7 * 24 * 60 * 60;

export async function noteInstagramWebhook({ body, rejected = null }) {
  const at = new Date().toISOString();
  if (rejected) {
    await redis.set(KEY_REJECTED, JSON.stringify({ at, reason: rejected }), 'EX', TTL);
    return;
  }
  const entries = body?.entry ?? [];
  const fields = new Set();
  for (const e of entries) {
    if (e.messaging?.length) fields.add('messaging');
    for (const c of e.changes ?? []) fields.add(c.field);
  }
  await redis.set(KEY_LAST, JSON.stringify({ at, entries: entries.length, accounts: [...new Set(entries.map((e) => String(e.id)))], fields: [...fields] }), 'EX', TTL);
}

export async function noteUnknownInstagramAccount(igId) {
  if (!igId) return;
  await redis.hset(KEY_UNKNOWN, String(igId), new Date().toISOString());
  await redis.expire(KEY_UNKNOWN, TTL);
}

export async function forgetUnknownInstagramAccount(igId) {
  await redis.hdel(KEY_UNKNOWN, String(igId));
}

export async function instagramWebhookStatus() {
  const [last, rejected, unknown] = await Promise.all([redis.get(KEY_LAST), redis.get(KEY_REJECTED), redis.hgetall(KEY_UNKNOWN)]);
  return {
    lastAccepted: last ? JSON.parse(last) : null,
    lastRejected: rejected ? JSON.parse(rejected) : null,
    unknownAccounts: Object.entries(unknown ?? {}).map(([igId, at]) => ({ igId, at })),
  };
}

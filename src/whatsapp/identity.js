import prisma from '../lib/prisma.js';
import logger from '../lib/logger.js';

/**
 * Identidad del cliente en WhatsApp: número de teléfono, BSUID y nombre de usuario.
 *
 * Desde 2026 un cliente de WhatsApp puede activar un nombre de usuario (@usuario)
 * y escribirle al negocio sin mostrar su número. En ese caso Meta:
 *   · omite `messages[].from` y `contacts[].wa_id` en el webhook,
 *   · manda siempre `messages[].from_user_id` / `contacts[].user_id` (BSUID) y
 *     `contacts[].profile.username`,
 *   · permite responder con `recipient: <BSUID>` en lugar de `to: <teléfono>`.
 *
 * BSUID = ID de usuario con alcance de negocio: "CO.13491208655302741918"
 * (país ISO de 2 letras, punto, hasta 128 caracteres alfanuméricos). Es único por
 * portafolio comercial: el mismo cliente tiene otro BSUID con otro negocio.
 * El BSUID "padre" (empresas gestionadas) lleva ENT: "CO.ENT.1181579921288".
 *
 * En el CRM:
 *   · `contacts.wa_id` sigue siendo la "dirección" del contacto: el teléfono si se
 *     conoce, y si no, el BSUID. Así el Bot Gateway y los bots externos no cambian:
 *     reciben un `from` y responden a ese mismo valor.
 *   · `contacts.bsuid` y `contacts.username` guardan el BSUID y el @usuario.
 *   · `conversations.bsuid` guarda el BSUID válido para el número de esa conversación
 *     (cada portafolio tiene el suyo).
 *   · Cuando llega el teléfono (el cliente lo comparte, lo libera la Agenda de Meta
 *     o vuelve a aparecer en el webhook), el contacto pasa a usar el teléfono y, si
 *     existía otro contacto con ese número, se fusionan.
 *
 * Docs: developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids
 */

const BSUID_RE = /^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/;
const PHONE_RE = /^\d{6,15}$/;

export const isBsuid = (value) => typeof value === 'string' && BSUID_RE.test(value);
export const isPhone = (value) => typeof value === 'string' && PHONE_RE.test(value);
export const isParentBsuid = (value) => isBsuid(value) && value.slice(2, 7) === '.ENT.';

/** Limpia un @usuario: sin "@" ni espacios; null si no hay. */
export function cleanUsername(value) {
  const u = String(value ?? '').trim().replace(/^@+/, '');
  return u ? u.slice(0, 64) : null;
}

/**
 * Datos del remitente de un mensaje entrante (webhook `messages`).
 * Sirve con el formato viejo (solo teléfono) y con el nuevo (BSUID y @usuario).
 */
export function senderOf(value, incoming) {
  const contacts = Array.isArray(value?.contacts) ? value.contacts : [];
  const from = incoming?.from ?? null;
  const fromUserId = incoming?.from_user_id ?? null;
  const entry =
    contacts.find((c) => (from && c.wa_id === from) || (fromUserId && c.user_id === fromUserId)) ??
    (contacts.length === 1 ? contacts[0] : undefined);

  const phone = [from, entry?.wa_id].find(isPhone) ?? null;
  const bsuid = [fromUserId, entry?.user_id].find((v) => isBsuid(v) && !isParentBsuid(v)) ?? null;
  const parentBsuid = [incoming?.from_parent_user_id, entry?.parent_user_id].find(isParentBsuid) ?? null;
  return {
    phone,
    bsuid,
    parentBsuid,
    username: cleanUsername(entry?.profile?.username),
    name: entry?.profile?.name?.trim() || null,
  };
}

/** Identidad a partir de un id cualquiera (teléfono o BSUID), p. ej. `to` de un bot o el id de un hilo. */
export function identityFromId(id) {
  const value = String(id ?? '').trim();
  if (isPhone(value.replace(/^\+/, ''))) return { phone: value.replace(/^\+/, ''), bsuid: null };
  if (isBsuid(value)) return { phone: null, bsuid: value };
  return { phone: null, bsuid: null };
}

/** Contacto con ese BSUID (por wa_id, por bsuid o por una conversación que lo use). */
async function findByBsuid(tenantId, channel, bsuid) {
  return (
    (await prisma.contact.findFirst({ where: { tenantId, channel, OR: [{ waId: bsuid }, { bsuid }] }, orderBy: { createdAt: 'asc' } })) ??
    (await prisma.conversation
      .findFirst({ where: { tenantId, channel, bsuid }, select: { contact: true }, orderBy: { createdAt: 'asc' } })
      .then((c) => c?.contact ?? null))
  );
}

/**
 * Pasa todo lo del contacto `from` al contacto `into` y borra `from`.
 * Se usa cuando un cliente que escribió solo con @usuario resulta ser un número
 * que ya estaba en el CRM.
 */
export async function mergeContacts(fromId, intoId) {
  if (!fromId || !intoId || fromId === intoId) return null;
  return prisma.$transaction(async (tx) => {
    const [from, into] = await Promise.all([tx.contact.findUnique({ where: { id: fromId } }), tx.contact.findUnique({ where: { id: intoId } })]);
    if (!from || !into) return into ?? null;

    await tx.conversation.updateMany({ where: { contactId: from.id }, data: { contactId: into.id } });
    await tx.message.updateMany({ where: { contactId: from.id }, data: { contactId: into.id } });
    await tx.agentOrder.updateMany({ where: { contactId: from.id }, data: { contactId: into.id } });
    // Destinatarios de campaña: (campaña, contacto) es único; se conservan los del contacto destino.
    const taken = await tx.campaignRecipient.findMany({ where: { contactId: into.id }, select: { campaignId: true } });
    const takenIds = taken.map((r) => r.campaignId);
    await tx.campaignRecipient.deleteMany({ where: { contactId: from.id, campaignId: { in: takenIds } } });
    await tx.campaignRecipient.updateMany({ where: { contactId: from.id }, data: { contactId: into.id } });

    const merged = await tx.contact.update({
      where: { id: into.id },
      data: {
        name: into.name ?? from.name,
        email: into.email ?? from.email,
        username: into.username ?? from.username,
        bsuid: into.bsuid ?? from.bsuid,
        tags: [...new Set([...(into.tags ?? []), ...(from.tags ?? [])])],
        customFields: into.customFields ?? from.customFields ?? undefined,
        blocked: into.blocked || from.blocked,
      },
    });
    await tx.contact.delete({ where: { id: from.id } });
    logger.info({ from: from.id, into: into.id }, 'Contacto con @usuario fusionado con el contacto de su número');
    return merged;
  });
}

/**
 * Busca o crea el contacto del remitente. Reglas:
 *  1. Con teléfono: el contacto de ese número. Si no existe pero hay uno creado
 *     con el BSUID (escribió antes sin número), ese pasa a usar el teléfono.
 *     Si existen los dos, se fusionan.
 *  2. Sin teléfono: el contacto de ese BSUID; si no existe, se crea con
 *     wa_id = BSUID para que bots y bandeja tengan un identificador estable.
 *  Siempre se actualizan nombre, @usuario y BSUID cuando llegan.
 */
export async function resolveContact({ tenantId, channel, phone, bsuid, username, name, nameFallback = true }) {
  if (!phone && !bsuid) return null;
  const fill = (current) => ({
    ...(name && (nameFallback || !current?.name) ? { name } : {}),
    ...(username ? { username } : {}),
    ...(bsuid ? { bsuid } : {}),
  });

  if (phone) {
    let byPhone = await prisma.contact.findUnique({ where: { tenantId_channel_waId: { tenantId, channel, waId: phone } } });
    const byBsuid = bsuid ? await findByBsuid(tenantId, channel, bsuid) : null;

    if (byBsuid && byPhone && byBsuid.id !== byPhone.id) {
      byPhone = await mergeContacts(byBsuid.id, byPhone.id);
    } else if (byBsuid && !byPhone) {
      // Escribió antes solo con @usuario: ahora se conoce su número.
      return prisma.contact.update({ where: { id: byBsuid.id }, data: { waId: phone, ...fill(byBsuid) } });
    }

    if (byPhone) {
      const data = fill(byPhone);
      return Object.keys(data).length ? prisma.contact.update({ where: { id: byPhone.id }, data }) : byPhone;
    }
    return upsertByWaId({ tenantId, channel, waId: phone, data: fill(null) });
  }

  const existing = await findByBsuid(tenantId, channel, bsuid);
  if (existing) {
    const data = fill(existing);
    return Object.keys(data).length ? prisma.contact.update({ where: { id: existing.id }, data }) : existing;
  }
  return upsertByWaId({ tenantId, channel, waId: bsuid, data: fill(null) });
}

async function upsertByWaId({ tenantId, channel, waId, data }) {
  return prisma.contact.upsert({
    where: { tenantId_channel_waId: { tenantId, channel, waId } },
    update: data,
    create: { tenantId, channel, waId, ...data },
  });
}

/** Contacto por un id que manda un bot o la API (teléfono o BSUID). */
export async function contactForId({ tenantId, channel, id }) {
  const { phone, bsuid } = identityFromId(id);
  if (phone || bsuid) return resolveContact({ tenantId, channel, phone, bsuid });
  // Formato desconocido: se respeta tal cual (compatibilidad con lo de antes).
  return upsertByWaId({ tenantId, channel, waId: String(id), data: {} });
}

/** Guarda en la conversación el BSUID del cliente para ese número (cada portafolio tiene el suyo). */
export async function rememberConversationBsuid(conversation, bsuid) {
  if (!conversation || !bsuid || conversation.bsuid === bsuid) return conversation;
  return prisma.conversation.update({ where: { id: conversation.id }, data: { bsuid } });
}

/**
 * A quién se envía: { to } con teléfono, o { recipient } con BSUID.
 * Prioridad: teléfono del contacto → BSUID de la conversación → BSUID del contacto
 * → wa_id si es un BSUID. Si Meta tuviera los dos, `to` manda (así lo documenta).
 */
export function addressOf({ contact, conversation }) {
  const waId = contact?.waId ?? null;
  if (isPhone(waId)) return { to: waId };
  const bsuid = [conversation?.bsuid, contact?.bsuid, waId].find(isBsuid);
  if (bsuid) return { recipient: bsuid };
  if (waId) return { to: waId }; // formato desconocido: comportamiento anterior
  return {};
}

/** Cómo se le muestra el cliente a una persona: +57 300…, @usuario o "Cliente con @usuario". */
export function contactLabel(contact) {
  if (!contact) return 'cliente';
  if (isPhone(contact.waId)) return `+${contact.waId}`;
  if (contact.username) return `@${contact.username}`;
  return 'cliente de WhatsApp sin número visible';
}

/** Teléfono real del contacto (sin BSUID); null si no se conoce. */
export const phoneOf = (contact) => (isPhone(contact?.waId) ? contact.waId : null);

/** Busca (sin crear) el contacto de un id: teléfono o BSUID, aunque el contacto ya haya cambiado de uno a otro. */
export async function findContactForId({ tenantId, channel, id }) {
  const value = String(id ?? '').trim().replace(/^\+(?=\d)/, '');
  if (!value) return null;
  const byWaId = await prisma.contact.findUnique({ where: { tenantId_channel_waId: { tenantId, channel, waId: value } } });
  if (byWaId) return byWaId;
  return isBsuid(value) ? findByBsuid(tenantId, channel, value) : null;
}

/**
 * Meta cambió el BSUID de un cliente (cambió de número): se actualiza donde esté.
 * Si el contacto usaba el BSUID viejo como wa_id, pasa a usar el nuevo.
 */
export async function replaceBsuid({ tenantId, previous, current, phone = null }) {
  if (!isBsuid(previous) || !isBsuid(current) || previous === current) return 0;
  const contacts = await prisma.contact.findMany({ where: { tenantId, OR: [{ waId: previous }, { bsuid: previous }] } });
  for (const c of contacts) {
    const newWaId = c.waId === previous ? (isPhone(phone) ? phone : current) : undefined;
    const clash = newWaId ? await prisma.contact.findUnique({ where: { tenantId_channel_waId: { tenantId, channel: c.channel, waId: newWaId } } }) : null;
    if (clash && clash.id !== c.id) {
      await mergeContacts(c.id, clash.id);
      await prisma.contact.update({ where: { id: clash.id }, data: { bsuid: current } });
    } else {
      await prisma.contact.update({ where: { id: c.id }, data: { bsuid: current, ...(newWaId ? { waId: newWaId } : {}) } });
    }
  }
  const convs = await prisma.conversation.updateMany({ where: { tenantId, bsuid: previous }, data: { bsuid: current } });
  return contacts.length + convs.count;
}

import crypto from 'node:crypto';
import env from '../config/env.js';
import { metaCredentials } from '../whatsapp/credentials.js';
import { sendIgMessage, sendSenderAction, replyToComment, privateReply } from './graph.js';
import { toInstagramMessages, reactionAction } from './format.js';

/**
 * Envío de un mensaje del CRM por Instagram (lo llama el worker de salida).
 *
 * Devuelve { mid } con el id del (primer) mensaje que Meta aceptó: se guarda en
 * wa_message_id, así el eco del webhook y el "visto" se enganchan a este mensaje.
 */

/** Enlace público y firmado a un archivo del CRM: Instagram descarga los adjuntos desde una URL. */
export function publicMediaUrl(messageId) {
  const sig = crypto.createHmac('sha256', env.JWT_SECRET).update(`media:${messageId}`).digest('hex').slice(0, 32);
  return `${env.PUBLIC_URL.replace(/\/$/, '')}/api/media-public/${messageId}/${sig}`;
}

export function isValidMediaSignature(messageId, sig) {
  const expected = crypto.createHmac('sha256', env.JWT_SECRET).update(`media:${messageId}`).digest('hex').slice(0, 32);
  return typeof sig === 'string' && sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

export async function sendInstagramOutbound({ message, integration, contact }) {
  const auth = metaCredentials(integration);
  const igId = integration.phoneNumberId;
  const content = message.content ?? {};

  // Respuesta a un comentario: pública (en la publicación) o privada (por DM, una vez y hasta 7 días).
  if (content.type === 'comment_reply') {
    if (content.private) {
      const { mid } = await privateReply({ igId, auth, commentId: content.commentId, text: content.text });
      return { mid };
    }
    const { id } = await replyToComment({ commentId: content.commentId, auth, text: content.text });
    return { mid: id ? `igcr_${id}` : null };
  }

  const recipientId = contact?.waId;
  if (!recipientId) throw Object.assign(new Error('El contacto no tiene ID de Instagram para responderle'), { code: 'no_address' });

  if (content.type === 'reaction') {
    const action = reactionAction(content);
    if (!action) throw Object.assign(new Error('La reacción necesita reaction.message_id'), { code: 'bad_reaction' });
    await sendSenderAction({ igId, auth, recipientId, action: action.action, payload: action.payload });
    return { mid: null };
  }

  const hasLocalFile = Boolean(message.mediaStorageKey);
  const parts = toInstagramMessages(content, { mediaUrl: hasLocalFile ? publicMediaUrl(message.id) : null });
  const tag = content.igTag ?? null;

  let first = null;
  for (const part of parts) {
    const { mid } = await sendIgMessage({ igId, auth, recipient: { id: recipientId }, message: part, tag });
    if (!first) first = mid;
  }
  return { mid: first };
}

/** "Escribiendo…" y visto en Instagram (mejor esfuerzo). */
export async function instagramTyping({ integration, contact, on = true }) {
  const auth = metaCredentials(integration);
  await sendSenderAction({ igId: integration.phoneNumberId, auth, recipientId: contact.waId, action: on ? 'typing_on' : 'typing_off' });
}

export async function instagramMarkSeen({ integration, contact }) {
  const auth = metaCredentials(integration);
  await sendSenderAction({ igId: integration.phoneNumberId, auth, recipientId: contact.waId, action: 'mark_seen' });
}

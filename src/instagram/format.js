/**
 * Traductor de mensajes: formato interno del CRM (el mismo de WhatsApp) → Instagram.
 *
 * Así los chatbots y la bandeja mandan lo mismo por los dos canales y el CRM se
 * encarga de las diferencias. Instagram no tiene plantillas, listas ni botones
 * de respuesta como WhatsApp: los botones y las filas de una lista se convierten
 * en respuestas rápidas (quick replies, máx. 13 de 20 caracteres) y lo que no
 * existe en Instagram se manda como texto.
 *
 * Funciones puras (sin red ni base de datos): se prueban solas.
 */

export const IG_TEXT_LIMIT = 1000;
const QUICK_REPLY_MAX = 13;
const QUICK_REPLY_TITLE = 20;

const chars = (s) => [...String(s ?? '')];
const cut = (s, n) => {
  const c = chars(s);
  return c.length <= n ? c.join('') : `${c.slice(0, n - 1).join('')}…`;
};

/** Parte un texto largo en trozos de ≤1000 caracteres, cortando por párrafo, línea o espacio. */
export function splitText(text, limit = IG_TEXT_LIMIT) {
  const out = [];
  let rest = String(text ?? '').trim();
  while (chars(rest).length > limit) {
    const head = chars(rest).slice(0, limit).join('');
    let at = Math.max(head.lastIndexOf('\n\n'), head.lastIndexOf('\n'));
    if (at < limit * 0.4) at = head.lastIndexOf(' ');
    if (at < limit * 0.4) at = head.length;
    out.push(head.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out;
}

const textMessages = (text) => splitText(text).map((t) => ({ text: t }));

function quickReplies(options) {
  return options.slice(0, QUICK_REPLY_MAX).map((o) => ({
    content_type: 'text',
    title: cut(o.title, QUICK_REPLY_TITLE),
    payload: String(o.id ?? o.title).slice(0, 1000),
  }));
}

/** Botones y listas de WhatsApp → texto + respuestas rápidas de Instagram. */
function interactiveToIg(interactive = {}) {
  const head = interactive.header?.text ? `*${interactive.header.text}*\n` : '';
  const foot = interactive.footer?.text ? `\n\n${interactive.footer.text}` : '';
  const body = `${head}${interactive.body?.text ?? ''}${foot}`.trim();
  const action = interactive.action ?? {};

  if (interactive.type === 'button') {
    const options = (action.buttons ?? []).map((b) => ({ id: b.reply?.id ?? b.id, title: b.reply?.title ?? b.title }));
    return withQuickReplies(body, options);
  }
  if (interactive.type === 'list') {
    const rows = (action.sections ?? []).flatMap((s) => s.rows ?? []).map((r) => ({ id: r.id, title: r.title, description: r.description }));
    // Si hay más filas de las que caben como respuestas rápidas, también van numeradas en el texto.
    const listed = rows.length > QUICK_REPLY_MAX
      ? `${body}\n\n${rows.map((r, i) => `${i + 1}. ${r.title}${r.description ? ` — ${r.description}` : ''}`).join('\n')}`
      : body;
    return withQuickReplies(listed, rows);
  }
  if (interactive.type === 'cta_url') {
    const p = action.parameters ?? {};
    return textMessages(`${body}\n\n👉 ${p.display_text ?? 'Abrir'}: ${p.url ?? ''}`.trim());
  }
  if (interactive.type === 'flow') {
    return textMessages(body || 'Responde este mensaje para continuar.');
  }
  // Catálogos, carruseles, pedir número…: no existen en Instagram. Se manda el texto.
  return textMessages(body || '[mensaje interactivo de WhatsApp sin equivalente en Instagram]');
}

function withQuickReplies(text, options) {
  const parts = splitText(text || ' ');
  const last = parts.pop();
  const out = parts.map((t) => ({ text: t }));
  out.push(options.length ? { text: last, quick_replies: quickReplies(options) } : { text: last });
  return out;
}

const IG_ATTACHMENT = { image: 'image', sticker: 'image', video: 'video', audio: 'audio', document: 'file' };

/**
 * Convierte un mensaje del CRM en la lista de mensajes de Instagram que hay que
 * mandar, en orden. `mediaUrl`: URL pública del archivo (Instagram no acepta ids
 * de WhatsApp; necesita un enlace que pueda descargar).
 */
export function toInstagramMessages(message, { mediaUrl = null } = {}) {
  if (!message?.type) throw new Error('Mensaje sin tipo');
  const type = message.type;

  if (type === 'instagram' && message.instagram) {
    return Array.isArray(message.instagram) ? message.instagram : [message.instagram];
  }
  if (type === 'text') return textMessages(typeof message.text === 'string' ? message.text : message.text?.body);
  if (type === 'interactive') return interactiveToIg(message.interactive);

  if (IG_ATTACHMENT[type]) {
    const media = message.media ?? message[type] ?? {};
    const url = media.link ?? mediaUrl;
    if (!url) throw Object.assign(new Error('Instagram necesita un enlace público del archivo (media.link)'), { code: 'ig_media_without_url' });
    const out = [{ attachment: { type: IG_ATTACHMENT[type], payload: { url } } }];
    // Instagram no tiene pie de foto en los adjuntos: el texto va en un mensaje aparte.
    if (media.caption) out.push(...textMessages(media.caption));
    return out;
  }
  if (type === 'location') {
    const l = message.location ?? {};
    return textMessages(`📍 ${l.name ?? 'Ubicación'}${l.address ? `, ${l.address}` : ''}\nhttps://maps.google.com/?q=${l.latitude},${l.longitude}`);
  }
  if (type === 'contacts') {
    const lines = (message.contacts ?? []).map((c) => `👤 ${c.name?.formatted_name ?? ''}${c.phones?.[0]?.phone ? ` · ${c.phones[0].phone}` : ''}`);
    return textMessages(lines.join('\n') || '[contacto]');
  }
  if (type === 'template') {
    throw Object.assign(new Error('Instagram no tiene plantillas: responde con texto mientras la ventana de 24 h esté abierta.'), { code: 'ig_no_templates' });
  }
  throw Object.assign(new Error(`Instagram no admite mensajes de tipo "${type}"`), { code: 'ig_unsupported_type' });
}

/** Emoji → reacción de Instagram (solo admite "love"). */
export function reactionAction(message) {
  const r = message?.reaction ?? {};
  if (!r.message_id) return null;
  return { action: r.emoji ? 'react' : 'unreact', payload: { message_id: r.message_id, ...(r.emoji ? { reaction: 'love' } : {}) } };
}

/** Texto corto para la lista de chats. */
export function igPreview(normalized) {
  if (normalized.text) return normalized.text;
  return { image: '📷 Foto', video: '🎬 Video', audio: '🎤 Audio', document: '📎 Archivo', sticker: '💟 Sticker', story_mention: '📣 Te mencionó en su historia', story_reply: '💬 Respondió tu historia', share: '🔗 Compartió una publicación', reel: '🎞️ Compartió un reel', reaction: 'Reaccionó a un mensaje', comment: '💬 Comentario' }[normalized.type] ?? `[${normalized.type}]`;
}

/**
 * Mensaje entrante de Instagram (webhook `messaging[].message`) → forma tipo
 * WhatsApp que entienden la bandeja y los chatbots, con el original en `instagram`.
 *
 *   { id, from, timestamp, type, text:{body} | image:{link} | interactive:{button_reply} …, instagram }
 */
export function normalizeIncoming(event) {
  const m = event.message ?? {};
  const base = { id: m.mid, from: event.sender?.id, timestamp: String(Math.floor(Number(event.timestamp ?? Date.now()) / 1000)), instagram: event };
  if (m.reply_to?.mid) base.context = { id: m.reply_to.mid };

  // Respuesta rápida: igual que un botón de WhatsApp (id = payload).
  if (m.quick_reply?.payload) {
    return { ...base, type: 'interactive', text: m.text ?? null, interactive: { type: 'button_reply', button_reply: { id: m.quick_reply.payload, title: m.text ?? m.quick_reply.payload } } };
  }

  const att = m.attachments?.[0];
  if (att) {
    const url = att.payload?.url ?? null;
    const kind = {
      image: 'image', video: 'video', audio: 'audio', file: 'document', animated_image: 'image', sticker: 'sticker',
      share: 'share', story_mention: 'story_mention', ig_reel: 'reel', reel: 'reel', ig_story: 'story_reply',
    }[att.type] ?? 'unsupported';
    const caption = m.text ?? null;
    if (['image', 'video', 'audio', 'document', 'sticker'].includes(kind)) {
      return { ...base, type: kind, [kind]: { link: url, caption: caption ?? undefined, mime_type: undefined }, text: caption };
    }
    return { ...base, type: kind, link: url, title: att.payload?.title ?? null, text: caption };
  }

  // Respuesta a una historia: viene como texto con reply_to.story.
  if (m.reply_to?.story) {
    return { ...base, type: 'story_reply', text: m.text ?? null, link: m.reply_to.story.url ?? null, storyId: m.reply_to.story.id ?? null };
  }
  if (m.text != null) return { ...base, type: 'text', text: { body: m.text } };
  if (m.is_unsupported) return { ...base, type: 'unsupported', errors: [{ title: 'Mensaje no compatible con la API de Instagram' }] };
  return { ...base, type: 'unsupported' };
}

/** Postback (botón de una plantilla o de las preguntas frecuentes) → respuesta de botón. */
export function normalizePostback(event) {
  const p = event.postback ?? {};
  return {
    id: p.mid ?? `pb_${event.sender?.id}_${event.timestamp}`,
    from: event.sender?.id,
    timestamp: String(Math.floor(Number(event.timestamp ?? Date.now()) / 1000)),
    type: 'interactive',
    interactive: { type: 'button_reply', button_reply: { id: p.payload ?? p.title, title: p.title ?? p.payload } },
    instagram: event,
  };
}

/** Texto útil de un mensaje ya normalizado. */
export function textOf(n) {
  if (typeof n.text === 'string') return n.text;
  if (n.text?.body) return n.text.body;
  if (n.interactive?.button_reply) return n.interactive.button_reply.title;
  return null;
}

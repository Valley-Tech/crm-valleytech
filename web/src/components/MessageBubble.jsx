import React, { useState } from 'react';
import { mediaUrl } from '../api.js';
import { fmtTime, fmtFull, STATUS_LABEL } from './ui.jsx';
import { I, ChannelIcon } from './Icons.jsx';

/**
 * Pinta cualquier mensaje de WhatsApp: texto, multimedia, ubicación, contactos,
 * respuestas a botones/listas/flows, pedidos del catálogo, reacciones,
 * plantillas y mensajes interactivos salientes. Los entrantes vienen con el
 * formato crudo de Meta; los salientes con el formato interno del CRM.
 */

const MEDIA = new Set(['image', 'video', 'audio', 'document', 'sticker']);
const money = (amount, currency) =>
  amount == null ? '' : new Intl.NumberFormat('es-CO', { style: 'currency', currency: currency || 'COP', maximumFractionDigits: 0 }).format(amount);

/**
 * Reproductor de audio con estado de error legible. Si el archivo no carga
 * (se perdió del servidor, formato no soportado…), en vez del "Error" mudo del
 * navegador muestra el motivo, un botón para reintentar y la descarga.
 */
function AudioPlayer({ src, voice = false }) {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(null);
  const url = attempt ? `${src}&r=${attempt}` : src;

  if (failed) {
    return (
      <div className="audio-failed">
        <span>{failed}</span>
        <span className="row" style={{ gap: 6 }}>
          <button type="button" className="btn sm" onClick={() => { setFailed(null); setAttempt((a) => a + 1); }}>Reintentar</button>
          <a className="btn sm" href={url} download>Descargar</a>
        </span>
      </div>
    );
  }
  return (
    <audio
      key={url}
      src={url}
      controls
      preload="metadata"
      title={voice ? 'Nota de voz' : 'Audio'}
      onError={(e) => {
        const code = e.currentTarget?.error?.code;
        // 4 = formato no soportado o archivo no disponible (404); 2 = red.
        setFailed(code === 4 ? 'No se pudo cargar el audio: el archivo no está disponible o este navegador no reproduce el formato.' : 'No se pudo cargar el audio (error de red).');
      }}
    />
  );
}

function Media({ message, raw }) {
  const type = message.type;
  const info = raw?.[type] ?? message.content?.media ?? {};
  const caption = info.caption ?? null;
  // Con id de Meta basta: si el archivo no está en el servidor, el CRM lo vuelve a pedir.
  const hasFile = Boolean(message.mediaStorageKey || message.mediaId);
  const src = hasFile ? mediaUrl(message.id) : info.link ?? null;
  const filename = message.mediaFilename ?? info.filename ?? 'archivo';

  if (!src) {
    return (
      <div className="doc">
        <I.doc />
        <div>
          <div>{type === 'sticker' ? 'Sticker' : filename}</div>
          <div className="tiny faint">{hasFile ? '' : 'Archivo pendiente de descarga'}</div>
        </div>
      </div>
    );
  }
  if (type === 'image' || type === 'sticker') {
    return (
      <>
        <a href={src} target="_blank" rel="noreferrer"><img className="media" src={src} alt={caption ?? 'Imagen'} loading="lazy" /></a>
        {caption ? <div className="caption">{caption}</div> : null}
      </>
    );
  }
  if (type === 'video') {
    return (
      <>
        <video className="media" src={src} controls preload="metadata" />
        {caption ? <div className="caption">{caption}</div> : null}
      </>
    );
  }
  if (type === 'audio') {
    return <AudioPlayer src={src} voice={Boolean(info.voice)} />;
  }
  return (
    <a className="doc" href={src} target="_blank" rel="noreferrer" download={filename}>
      <I.doc />
      <div>
        <div>{filename}</div>
        <div className="tiny faint">{message.mediaMimeType ?? 'Documento'}{message.mediaSizeBytes ? ` · ${Math.round(message.mediaSizeBytes / 1024)} KB` : ''}</div>
      </div>
    </a>
  );
}

function InteractiveInbound({ interactive }) {
  if (interactive.type === 'button_reply') return <div><span className="badge accent">Botón</span> {interactive.button_reply?.title}</div>;
  if (interactive.type === 'list_reply') {
    return (
      <div>
        <span className="badge accent">Opción</span> {interactive.list_reply?.title}
        {interactive.list_reply?.description ? <div className="small muted">{interactive.list_reply.description}</div> : null}
      </div>
    );
  }
  if (interactive.type === 'nfm_reply') {
    let data = {};
    try { data = JSON.parse(interactive.nfm_reply?.response_json ?? '{}'); } catch { data = {}; }
    const entries = Object.entries(data).filter(([k]) => k !== 'flow_token');
    return (
      <div>
        <span className="badge info">Formulario (Flow)</span>
        {interactive.nfm_reply?.body ? <div className="small muted">{interactive.nfm_reply.body}</div> : null}
        {entries.length ? (
          <dl className="kv">
            {entries.map(([k, v]) => (
              <React.Fragment key={k}><dt>{k}</dt><dd>{typeof v === 'object' ? JSON.stringify(v) : String(v)}</dd></React.Fragment>
            ))}
          </dl>
        ) : null}
      </div>
    );
  }
  return <div className="muted">[respuesta interactiva]</div>;
}

function InteractiveOutbound({ interactive }) {
  const header = interactive.header?.text ?? null;
  const body = interactive.body?.text ?? '';
  const footer = interactive.footer?.text ?? null;
  const action = interactive.action ?? {};
  return (
    <div>
      {header ? <div className="ihead">{header}</div> : null}
      <div>{body}</div>
      {footer ? <div className="ifoot">{footer}</div> : null}
      {(action.buttons ?? []).map((b, i) => (
        <span key={i} className="ibtn">{b.reply?.title ?? b.title ?? 'Botón'}</span>
      ))}
      {action.button ? <span className="ibtn">☰ {action.button}</span> : null}
      {(action.sections ?? []).map((s, i) => (
        <div key={i} className="small muted" style={{ marginTop: 6 }}>
          {s.title ? <div style={{ fontWeight: 500 }}>{s.title}</div> : null}
          {(s.rows ?? []).map((r) => <div key={r.id}>• {r.title}</div>)}
        </div>
      ))}
      {interactive.type === 'carousel' ? <span className="ibtn">🛍️ Carrusel · {(action.cards ?? []).length} productos</span> : null}
      {interactive.type === 'product' ? <span className="ibtn">🛍️ Ver producto</span> : null}
      {interactive.type === 'product_list' ? <span className="ibtn">🛒 {(action.sections ?? []).reduce((n, s) => n + (s.product_items?.length ?? 0), 0)} productos</span> : null}
      {interactive.type === 'flow' ? <span className="ibtn">{action.parameters?.flow_cta ?? 'Abrir formulario'}</span> : null}
      {interactive.type === 'request_contact_info' ? <span className="ibtn">📱 Compartir número</span> : null}
      {interactive.type === 'cta_url' ? <a className="ibtn" href={action.parameters?.url} target="_blank" rel="noreferrer">{action.parameters?.display_text ?? 'Abrir enlace'}</a> : null}
    </div>
  );
}

function Template({ template }) {
  const params = (template.components ?? [])
    .flatMap((c) => (c.parameters ?? []).map((p) => p.text ?? p.payload ?? (p.image ? '[imagen]' : p.document ? '[documento]' : '')))
    .filter(Boolean);
  return (
    <div>
      <div className="tpl">plantilla · {template.name} · {template.language}</div>
      {params.length ? <div className="small">{params.join(' · ')}</div> : <div className="small muted">Sin parámetros</div>}
    </div>
  );
}

function Order({ order }) {
  const items = order.product_items ?? [];
  const total = items.reduce((sum, it) => sum + (Number(it.item_price) || 0) * (Number(it.quantity) || 0), 0);
  const currency = items[0]?.currency;
  return (
    <div>
      <span className="badge info">Pedido del catálogo</span>
      {order.text ? <div className="small muted" style={{ marginTop: 4 }}>{order.text}</div> : null}
      <div style={{ marginTop: 6 }}>
        {items.map((it, i) => (
          <div key={i} className="order-line">
            <span>{it.quantity} × {it.product_retailer_id}</span>
            <span className="tabular">{money(it.item_price * it.quantity, it.currency)}</span>
          </div>
        ))}
      </div>
      <div className="order-total"><span>Total estimado</span><span className="tabular">{money(total, currency)}</span></div>
    </div>
  );
}

/** Mensaje nativo de Instagram enviado por el bot: texto con respuestas rápidas, botones o carrusel. */
function IgNative({ ig }) {
  const m = Array.isArray(ig) ? ig[0] : ig ?? {};
  const p = m.attachment?.payload;
  const btn = (b, i) => (b.type === 'web_url'
    ? <a key={i} className="ibtn" href={b.url} target="_blank" rel="noreferrer">🔗 {b.title}</a>
    : <span key={i} className="ibtn">{b.title}</span>);
  if (p?.template_type === 'button') {
    return <div><div>{p.text}</div>{(p.buttons ?? []).map(btn)}</div>;
  }
  if (p?.template_type === 'generic') {
    return (
      <div className="ig-cards">
        {(p.elements ?? []).map((e, i) => (
          <div key={i} className="ig-card">
            {e.image_url ? <img src={e.image_url} alt="" loading="lazy" /> : null}
            <strong>{e.title}</strong>
            {e.subtitle ? <div className="small muted">{e.subtitle}</div> : null}
            {(e.buttons ?? []).map(btn)}
          </div>
        ))}
      </div>
    );
  }
  return (
    <div>
      <div>{m.text ?? '[mensaje de Instagram]'}</div>
      {m.quick_replies?.length ? <div className="ig-qr">{m.quick_replies.map((q, i) => <span key={i} className="ig-qr-chip">{q.title}</span>)}</div> : null}
    </div>
  );
}

/** Historia de Instagram (mención o respuesta): la vista previa caduca con la historia (24 h). */
function IgStory({ raw, label, text = null }) {
  return (
    <div>
      <div className="ig-kicker">{label}</div>
      {raw.link ? <a href={raw.link} target="_blank" rel="noreferrer"><img className="media story" src={raw.link} alt="Historia" loading="lazy" onError={(e) => { e.currentTarget.replaceWith(Object.assign(document.createElement('span'), { className: 'tiny faint', textContent: 'La historia ya no está disponible (duran 24 h).' })); }} /></a> : null}
      {text ? <div style={{ marginTop: 6 }}>{text}</div> : null}
    </div>
  );
}

/** Comentario en una publicación: se responde en público o por privado desde la bandeja. */
const CommentActions = React.createContext(null);
export const CommentActionsProvider = CommentActions.Provider;

function IgComment({ message }) {
  const actions = React.useContext(CommentActions);
  const c = message.content?.comment ?? {};
  const raw = message.content ?? {};
  const expired = Date.now() - new Date(message.createdAt).getTime() > 7 * 24 * 60 * 60 * 1000;
  return (
    <div className="ig-comment">
      <div className="ig-kicker"><I.instagram /> Comentó {c.live ? 'en tu transmisión en vivo' : c.mediaType === 'REELS' ? 'tu reel' : 'tu publicación'}{c.parentId ? ' (respuesta a otro comentario)' : ''}</div>
      <div>{c.text ?? message.text}</div>
      {actions ? (
        <div className="ig-comment-actions">
          <button type="button" className="btn sm" onClick={() => actions.reply(message, false)} disabled={!actions.canWrite}><I.reply /> Responder en público{raw.publicReplyAt ? ' ✓' : ''}</button>
          <button type="button" className="btn sm" onClick={() => actions.reply(message, true)} disabled={!actions.canWrite || Boolean(raw.privateReplyAt) || expired} title={raw.privateReplyAt ? 'Instagram permite una sola respuesta privada por comentario' : expired ? 'Pasaron más de 7 días desde el comentario' : 'Le llega un mensaje directo'}><I.lock /> {raw.privateReplyAt ? 'DM enviado ✓' : 'Responder por DM'}</button>
        </div>
      ) : null}
    </div>
  );
}

function Body({ message }) {
  const raw = message.content ?? {};
  const type = message.type;
  const isInternal = message.direction === 'outbound' && (message.source === 'agent' || message.source === 'bot' || message.source === 'campaign');

  if (isInternal) {
    if (type === 'text') return <div>{message.text ?? raw.text}</div>;
    if (type === 'comment_reply') {
      return (
        <div>
          <div className="ig-kicker">{raw.private ? <><I.lock /> Respuesta privada (DM) al comentario</> : <><I.reply /> Respuesta pública al comentario</>}</div>
          <div>{raw.text}</div>
        </div>
      );
    }
    if (type === 'instagram') return <IgNative ig={raw.instagram} />;
    if (type === 'template' && raw.template) return <Template template={raw.template} />;
    if (type === 'interactive' && raw.interactive) return <InteractiveOutbound interactive={raw.interactive} />;
    if (MEDIA.has(type)) return <Media message={message} raw={null} />;
    if (type === 'location' && raw.location) return <div><I.pin /> {raw.location.name ?? `${raw.location.latitude}, ${raw.location.longitude}`}</div>;
    if (type === 'contacts' && Array.isArray(raw.contacts)) {
      return (
        <div>
          {raw.contacts.map((c, i) => (
            <div key={i}>
            {c.origin === 'contact_request' ? <span className="badge accent">Compartió su número</span> : null} <I.user /> {c.name?.formatted_name}{c.phones?.[0]?.phone ? ` · ${c.phones[0].phone}` : ''}
          </div>
          ))}
        </div>
      );
    }
    if (type === 'reaction') return <div style={{ fontSize: '1.4rem' }}>{raw.reaction?.emoji ?? '👍'}</div>;
    return <div className="muted">[{type}]</div>;
  }

  // Formato crudo de Meta (entrantes, ecos de la app, historial)
  if (type === 'text') return <div>{raw.text?.body ?? message.text}</div>;
  if (MEDIA.has(type)) return <Media message={message} raw={raw} />;
  if (type === 'interactive' && raw.interactive) return <InteractiveInbound interactive={raw.interactive} />;
  if (type === 'button') return <div><span className="badge accent">Respuesta rápida</span> {raw.button?.text}</div>;
  if (type === 'order' && raw.order) return <Order order={raw.order} />;
  if (type === 'location' && raw.location) {
    const { latitude, longitude, name, address } = raw.location;
    return (
      <a href={`https://maps.google.com/?q=${latitude},${longitude}`} target="_blank" rel="noreferrer" className="row">
        <I.pin /> <span>{name ?? 'Ubicación'}{address ? ` · ${address}` : ''}</span>
      </a>
    );
  }
  if (type === 'contacts' && Array.isArray(raw.contacts)) {
    return (
      <div>
        {raw.contacts.map((c, i) => (
          <div key={i}>{c.origin === 'contact_request' ? <><span className="badge accent">Compartió su número</span>{' '}</> : null}<I.user /> {c.name?.formatted_name}{c.phones?.[0]?.phone ? ` · ${c.phones[0].phone}` : ''}</div>
        ))}
      </div>
    );
  }
  if (type === 'reaction') return <div style={{ fontSize: '1.4rem' }}>{raw.reaction?.emoji ?? '👍'}</div>;
  if (type === 'system') return <div>{raw.system?.body ?? 'Evento del sistema'}</div>;
  // v3.5 · Instagram
  if (type === 'comment') return <IgComment message={message} />;
  if (type === 'story_mention') return <IgStory raw={raw} label="📣 Te mencionó en su historia" />;
  if (type === 'story_reply') return <IgStory raw={raw} label="💬 Respondió a tu historia" text={raw.text} />;
  if (type === 'share' || type === 'reel') {
    return (
      <div>
        <div className="ig-kicker">{type === 'reel' ? '🎞️ Compartió un reel' : '🔗 Compartió una publicación'}</div>
        {raw.title ? <div className="small">{raw.title}</div> : null}
        {raw.link ? <a className="small" href={raw.link} target="_blank" rel="noreferrer">Abrir en Instagram</a> : null}
        {raw.text ? <div>{raw.text}</div> : null}
      </div>
    );
  }
  if (type === 'unsupported' || raw.errors) return <Unsupported error={raw.errors?.[0]} />;
  if (type === 'template') return <Template template={raw.template ?? { name: 'plantilla', language: '' }} />;
  return <div className="muted">[{type}]</div>;
}

/**
 * Mensaje que WhatsApp no entrega a la API (código 131051 "Message type unknown"
 * o "This message is unavailable"): encuestas, eventos, fotos/videos de "ver una
 * vez", mensajes temporales, mensajes eliminados o algunos reenvíos. El CRM no
 * puede mostrar su contenido; solo pedirle al cliente que lo reenvíe.
 */
function Unsupported({ error }) {
  const title = error?.title ?? '';
  const unavailable = /unavailable/i.test(title) || /unavailable/i.test(error?.message ?? '');
  return (
    <div className="unsupported">
      <div className="row" style={{ gap: 6 }}><I.info /> <strong>{unavailable ? 'Mensaje no disponible' : 'Mensaje no compatible'}</strong></div>
      <div className="small">
        {unavailable
          ? 'El cliente envió algo que WhatsApp no entrega a las aplicaciones (foto o video de "ver una vez", mensaje temporal o eliminado).'
          : 'El cliente envió un tipo de mensaje que WhatsApp no entrega a las aplicaciones (encuesta, evento, "ver una vez", mensaje temporal o algunos reenvíos).'}
        {' '}Pídele que lo reenvíe como texto, foto normal o documento.
      </div>
      {title ? <div className="tiny faint mono">{title}{error?.code ? ` · ${error.code}` : ''}</div> : null}
    </div>
  );
}

/**
 * Quién mandó un mensaje saliente (v3.5): la IA con el nombre del chatbot, la
 * persona del equipo con su nombre, o la app de WhatsApp/Instagram.
 */
function Sender({ message, botName }) {
  if (message.direction !== 'outbound') return null;
  if (message.source === 'bot') return <span className="who ai" title="Respondido por la IA"><I.sparkle />{botName ? `IA · ${botName}` : 'Respondido por la IA'}</span>;
  if (message.source === 'agent') return <span className="who human" title="Respondido por una persona del equipo"><I.user />{message.sentByName ?? 'Equipo'}</span>;
  if (message.source === 'smb_echo') return <span className="who app"><ChannelIcon channel={message.channel} size={11} />{message.channel === 'instagram' ? 'Desde la app de Instagram' : 'Desde la app'}</span>;
  if (message.source === 'campaign') return <span className="who">campaña</span>;
  if (message.source === 'history') return <span className="who">historial</span>;
  return null;
}

export function MessageBubble({ message, botName = null }) {
  const raw = message.content ?? {};
  const isSystem = message.type === 'system' || message.type === 'reaction';
  const cls = isSystem ? 'system' : message.direction;
  const reactions = [raw.customerReaction, raw.businessReaction].filter(Boolean);

  return (
    <div className={`msg ${cls} ${message.channel === 'instagram' ? 'ig' : ''} ${message.type === 'comment' ? 'comment' : ''} ${raw.deleted ? 'deleted' : ''}`} data-msg={message.id}>
      {raw.context?.id ? <div className="reply-ref">↩ En respuesta a un mensaje anterior</div> : null}
      {raw.deleted ? <div className="deleted-note"><I.trash /> El cliente eliminó este mensaje</div> : null}
      <Body message={message} />
      {reactions.length ? <span className="msg-reactions" title="Reacción">{reactions.join(' ')}</span> : null}
      <div className="meta">
        <Sender message={message} botName={botName} />
        {raw.edited ? <span>editado</span> : null}
        <span title={fmtFull(message.createdAt)}>{fmtTime(message.createdAt)}</span>
        {message.direction === 'outbound' && !isSystem ? <span className="status">{STATUS_LABEL[message.status] ?? message.status}</span> : null}
      </div>
      {message.status === 'failed' || message.errorMessage ? (
        <div className="msg-error" role="alert">
          <strong>No se entregó.</strong> {explainError(message.errorCode, message.errorMessage)}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Mensajes guardados antes de la v2.6 tienen el título en inglés de Meta
 * ("Re-engagement message"). Los códigos más comunes se traducen aquí también.
 */
const CLIENT_ERRORS = {
  131047: 'Fuera de la ventana de 24 h: este número no le escribió al bot en las últimas 24 h, así que WhatsApp solo acepta una plantilla aprobada.',
  470: 'Fuera de la ventana de 24 h: solo se acepta una plantilla aprobada.',
  131026: 'No se pudo entregar: el número no tiene WhatsApp o bloqueó al negocio.',
  131049: 'WhatsApp limitó el envío de marketing a este usuario. Reintenta más tarde.',
  131050: 'El usuario pidió no recibir mensajes de marketing.',
  132000: 'La cantidad de variables no coincide con la plantilla aprobada.',
  132001: 'La plantilla no existe en ese idioma o no está aprobada.',
  132012: 'Una variable de la plantilla tiene formato inválido (saltos de línea o espacios seguidos).',
  133010: 'El número no está registrado en la Cloud API.',
  190: 'El token de Meta venció: reconecta el número.',
};
function explainError(code, message) {
  const known = CLIENT_ERRORS[Number(code)];
  if (known && !(message || '').startsWith(known.slice(0, 20))) return `${known} (${message || `código ${code}`})`;
  return message || (code ? `código ${code}` : 'sin detalle');
}

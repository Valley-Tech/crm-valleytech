import React, { useEffect, useRef, useState } from 'react';
import { ChannelIcon, I } from './Icons.jsx';

export function Button({ variant = '', size = '', className = '', loading = false, children, ...rest }) {
  return (
    <button className={`btn ${variant} ${size} ${className}`.trim()} disabled={loading || rest.disabled} {...rest}>
      {loading ? <span className="spinner" aria-hidden="true" /> : null}
      {children}
    </button>
  );
}

export function Badge({ tone = '', mono = false, children }) {
  return <span className={`badge ${tone} ${mono ? 'mono' : ''}`.trim()}>{children}</span>;
}

export function Field({ label, hint, children }) {
  return (
    <label className="field">
      {label ? <span className="label">{label}</span> : null}
      {children}
      {hint ? <span className="hint">{hint}</span> : null}
    </label>
  );
}

export function Switch({ on, onChange, label, disabled = false }) {
  return (
    <span className="row">
      <button
        type="button"
        role="switch"
        aria-checked={on}
        className={`switch ${on ? 'on' : ''}`}
        onClick={() => !disabled && onChange(!on)}
        disabled={disabled}
      />
      {label ? <span className="small">{label}</span> : null}
    </span>
  );
}

export function Modal({ title, onClose, children, footer, wide = false }) {
  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose?.();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose?.()}>
      <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="btn ghost icon" onClick={onClose} aria-label="Cerrar">✕</button>
        </div>
        <div className="modal-body">{children}</div>
        {footer ? <div className="modal-foot">{footer}</div> : null}
      </div>
    </div>
  );
}

export function Empty({ title, children, icon = null }) {
  return (
    <div className="empty">
      {icon}
      <h3>{title}</h3>
      {children ? <p className="small">{children}</p> : null}
    </div>
  );
}

export function Loading({ label = 'Cargando…' }) {
  return (
    <div className="empty">
      <span className="spinner" />
      <p className="small">{label}</p>
    </div>
  );
}

export function Tabs({ value, onChange, items }) {
  return (
    <div className="tabs" role="tablist">
      {items.map((item) => (
        <button key={item.value} role="tab" aria-selected={value === item.value} className={value === item.value ? 'active' : ''} onClick={() => onChange(item.value)}>
          {item.label}
          {item.count != null ? <span className="badge" style={{ marginLeft: 6 }}>{item.count}</span> : null}
        </button>
      ))}
    </div>
  );
}

export function Chips({ value, onChange, items }) {
  return (
    <div className="chips">
      {items.map((item) => (
        <button key={item.value} className={`chip ${value === item.value ? 'active' : ''}`} onClick={() => onChange(item.value)}>
          {item.label}
        </button>
      ))}
    </div>
  );
}

/**
 * Avatar: foto de perfil (Instagram la entrega; WhatsApp no) o iniciales,
 * con el logo del canal en la esquina, como en Business Suite.
 */
export function Avatar({ name, size = '', src = null, channel = null }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => { setBroken(false); }, [src]);
  const initials = (name || '?')
    .replace(/^@/, '')
    .split(/[\s._]+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('');
  return (
    <span className={`avatar ${size} ${src && !broken ? 'photo' : ''}`} style={{ '--h': hueOf(String(name ?? '')) }}>
      {src && !broken ? <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setBroken(true)} /> : initials || '?'}
      {channel ? <span className="avatar-chan"><ChannelIcon channel={channel} size={size === 'lg' ? 18 : 14} /></span> : null}
    </span>
  );
}

/* ---------- v3.5 · etiquetas de atención (como "Respondido por la IA" de Business Suite) ---------- */
export const ATTENTION = {
  ai: { label: 'Respondido por la IA', short: 'IA', tone: 'ai', Icon: I.sparkle, hint: 'El chatbot está respondiendo a este cliente. No tienes que hacer nada.' },
  handoff: { label: 'Transferido por la IA', short: 'Transferido', tone: 'handoff', Icon: I.handoff, hint: 'El chatbot dejó de responder y el cliente espera a una persona.' },
  human: { label: 'Atendido por una persona', short: 'Persona', tone: 'human', Icon: I.user, hint: 'Alguien del equipo respondió de último.' },
};

export function AttentionBadge({ attention, compact = false }) {
  const a = ATTENTION[attention];
  if (!a) return null;
  return (
    <span className={`att att-${a.tone}`} title={a.hint}>
      <a.Icon />{compact ? a.short : a.label}
    </span>
  );
}

/** "hace 4 min", "hace 2 h", "hace 3 d" (para "Esperando respuesta"). */
export function sinceLabel(value, now = Date.now()) {
  if (!value) return '';
  const min = Math.max(0, Math.round((now - new Date(value).getTime()) / 60000));
  if (min < 1) return 'ahora';
  if (min < 60) return `hace ${min} min`;
  const h = Math.round(min / 60);
  if (h < 24) return `hace ${h} h`;
  return `hace ${Math.round(h / 24)} d`;
}

/** Cómo se muestra el cliente: nombre, @usuario de Instagram o teléfono de WhatsApp. */
export function contactTitle(contact, channel) {
  if (contact?.name) return contact.name;
  if (channel === 'instagram') return contact?.username ? `@${contact.username}` : 'Usuario de Instagram';
  return fmtPhone(contact?.waId, contact?.username) || 'Sin nombre';
}
export function contactHandle(contact, channel) {
  if (channel === 'instagram') return contact?.username ? `@${contact.username}` : 'Usuario de Instagram';
  return fmtPhone(contact?.waId, contact?.username);
}

export function Progress({ parts, total }) {
  const safe = Math.max(total, 1);
  return (
    <div className="progress" role="img" aria-label="Progreso">
      {parts.map((p) => (
        <span key={p.key} style={{ width: `${(p.value / safe) * 100}%`, background: p.color }} title={`${p.label}: ${p.value}`} />
      ))}
    </div>
  );
}

/* ---------- utilidades de formato compartidas ---------- */
const MONTHS = ['Ene.', 'Feb.', 'Mar.', 'Abr.', 'May.', 'Jun.', 'Jul.', 'Ago.', 'Sep.', 'Oct.', 'Nov.', 'Dic.'];
const clock = (d) => d.toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit' });
/**
 * Partes de la fecha de un mensaje: { day, time }.
 *   hoy        → { day: '',                time: '3:15 p. m.' }
 *   ayer       → { day: 'Ayer',            time: '3:15 p. m.' }
 *   este año   → { day: '7 de Oct.',       time: '3:15 p. m.' }
 *   otro año   → { day: '7 de Oct. 2025',  time: '3:15 p. m.' }
 */
export function stampParts(value) {
  if (!value) return { day: '', time: '' };
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { day: '', time: '' };
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const time = clock(date);
  if (date.toDateString() === now.toDateString()) return { day: '', time };
  if (date.toDateString() === yesterday.toDateString()) return { day: 'Ayer', time };
  const year = date.getFullYear() === now.getFullYear() ? '' : ` ${date.getFullYear()}`;
  return { day: `${date.getDate()} de ${MONTHS[date.getMonth()]}${year}`, time };
}
/** "3:15 p. m." (hoy) · "Ayer 3:15 p. m." · "7 de Oct. 3:15 p. m." · "7 de Oct. 2025 3:15 p. m." */
export function fmtTime(value) {
  const { day, time } = stampParts(value);
  return day ? `${day} ${time}` : time;
}
/** Fecha completa para el tooltip: "miércoles, 7 de octubre de 2026, 3:15 p. m." */
export function fmtFull(value) {
  if (!value) return '';
  return new Date(value).toLocaleString('es-CO', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}
export function fmtDateTime(value) {
  if (!value) return '—';
  return new Date(value).toLocaleString('es-CO', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}
export function fmtDuration(seconds) {
  if (seconds == null) return '—';
  if (seconds < 60) return `${Math.round(seconds)} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
}
/** ¿El wa_id es un teléfono? (si no, es el BSUID de un cliente que escribe con @usuario). */
export const isPhoneId = (waId) => /^\d{6,15}$/.test(String(waId ?? ''));
/**
 * Teléfono legible; para clientes con nombre de usuario sin número visible
 * (wa_id = BSUID "CO.1349…") devuelve "@usuario" o "Sin número visible".
 */
export function fmtPhone(waId, username) {
  if (!waId) return username ? `@${username}` : '';
  const s = String(waId);
  if (!isPhoneId(s)) return username ? `@${username}` : 'Sin número visible';
  return s.startsWith('57') && s.length === 12 ? `+57 ${s.slice(2, 5)} ${s.slice(5, 8)} ${s.slice(8)}` : `+${s}`;
}
export const STATUS_LABEL = { queued: 'en cola', sent: 'enviado', delivered: 'entregado', read: 'leído', failed: 'falló', received: 'recibido' };
export const CONV_STATUS = { open: 'abierta', pending: 'pendiente', closed: 'cerrada' };
export const STAGES = ['nuevo', 'contactado', 'calificado', 'negociacion', 'ganado', 'perdido'];

/**
 * Menú desplegable (⋮). Se cierra al hacer clic fuera o con Escape.
 * items: [{ label, icon, onClick, danger, disabled, divider }]
 */
export function Menu({ trigger, items, align = 'right', label = 'Más opciones' }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown, { passive: true });
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('touchstart', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);
  return (
    <span className="menu-wrap" ref={ref}>
      <span onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }} aria-haspopup="menu" aria-expanded={open} aria-label={label} role="button">
        {trigger}
      </span>
      {open ? (
        <div className={`menu ${align}`} role="menu" onClick={(e) => e.stopPropagation()}>
          {items.filter(Boolean).map((it, i) =>
            it.divider ? <div key={i} className="menu-divider" /> : (
              <button key={i} type="button" role="menuitem" className={`menu-item ${it.danger ? 'danger' : ''}`} disabled={it.disabled} onClick={() => { setOpen(false); it.onClick?.(); }}>
                {it.icon ? <span className="menu-icon">{it.icon}</span> : null}
                <span>{it.label}</span>
              </button>
            )
          )}
        </div>
      ) : null}
    </span>
  );
}

/** Diálogo de confirmación (como la hoja de WhatsApp al eliminar un chat). */
export function Confirm({ title, children, confirmLabel = 'Confirmar', danger = false, busy = false, onConfirm, onClose }) {
  return (
    <Modal title={title} onClose={onClose} footer={
      <div className="row end" style={{ gap: 8 }}>
        <Button type="button" onClick={onClose}>Cancelar</Button>
        <Button type="button" variant={danger ? 'danger' : 'primary'} loading={busy} onClick={onConfirm}>{confirmLabel}</Button>
      </div>
    }>
      <div className="small" style={{ lineHeight: 1.5 }}>{children}</div>
    </Modal>
  );
}

/** true cuando la ventana cumple el media query (para decidir vistas móviles en JS). */
export function useMediaQuery(query) {
  const get = () => (typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(query).matches : false);
  const [matches, setMatches] = useState(get);
  useEffect(() => {
    if (!window.matchMedia) return undefined;
    const mq = window.matchMedia(query);
    const onChange = () => setMatches(mq.matches);
    onChange();
    mq.addEventListener ? mq.addEventListener('change', onChange) : mq.addListener(onChange);
    return () => { mq.removeEventListener ? mq.removeEventListener('change', onChange) : mq.removeListener(onChange); };
  }, [query]);
  return matches;
}

export const MOBILE_QUERY = '(max-width: 860px)';

/* ------------------------------------------------------------------------ */
/* Etiqueta de canal: qué chatbot / número atiende un chat o un contacto.    */
/* ------------------------------------------------------------------------ */

/** Tono estable (0-359) a partir de un id: el mismo número siempre tiene el mismo color. */
export function hueOf(id = '') {
  let h = 0;
  for (let i = 0; i < id.length; i += 1) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h % 360;
}

/** Nombre corto del canal: bot > nombre verificado > número. */
export function channelLabel({ bot, integration } = {}) {
  if (bot?.name) return bot.name;
  if (integration?.verifiedName) return integration.verifiedName;
  if (integration?.displayPhoneNumber) return integration.displayPhoneNumber;
  return null;
}

/**
 * Chip de color con el chatbot y el número del negocio.
 * Sin número asignado muestra "sin número" en rojo (no se puede responder).
 */
/** "SamuelitoBot · +57 311 3328433" para un número de WhatsApp (con su chatbot). */
export const numberLabel = (n) => `${n?.bots?.length ? n.bots.map((b) => b.name).join(', ') : n?.verifiedName || 'Sin chatbot'} · ${n?.displayPhoneNumber ?? ''}`;

/**
 * Etiqueta de contacto al estilo de la app de WhatsApp Business: mayúsculas,
 * color fijo por nombre (la misma etiqueta siempre se ve igual en todo el CRM).
 * `onRemove` añade la × para quitarla.
 */
export function Tag({ name, onRemove, className = '' }) {
  const hue = hueOf(String(name).toLowerCase());
  return (
    <span className={`ctag ${className}`} style={{ '--h': hue }} title={name}>
      <span className="truncate">{name}</span>
      {onRemove ? <button type="button" onClick={(e) => { e.stopPropagation(); onRemove(name); }} aria-label={`Quitar ${name}`}>×</button> : null}
    </span>
  );
}

/** Hasta `max` etiquetas y un "+N" con el resto (para listas). */
export function TagList({ tags = [], max = 3, className = '' }) {
  if (!tags.length) return null;
  const shown = tags.slice(0, max);
  const rest = tags.length - shown.length;
  return (
    <>
      {shown.map((t) => <Tag key={t} name={t} className={className} />)}
      {rest > 0 ? <span className="ctag more" title={tags.slice(max).join(', ')}>+{rest}</span> : null}
    </>
  );
}

export function ChannelTag({ bot, integration, full = false, className = '' }) {
  if (!integration && !bot) {
    return <span className={`chan none ${className}`} title="Este chat no tiene número ni cuenta asignada">sin número</span>;
  }
  const label = channelLabel({ bot, integration });
  const hue = hueOf(integration?.id ?? bot?.id ?? '');
  const detail = [bot?.name && integration?.verifiedName ? integration.verifiedName : null, integration?.displayPhoneNumber].filter(Boolean).join(' · ');
  const isIg = integration?.channel === 'instagram';
  return (
    <span className={`chan ${integration?.active === false ? 'off' : ''} ${className}`} style={{ '--h': hue }} title={detail ? `${label} · ${detail}` : label}>
      {isIg ? <ChannelIcon channel="instagram" size={11} /> : <span className="chan-dot" aria-hidden="true" />}
      <span className="truncate">{label}</span>
      {full && detail ? <span className="chan-detail truncate">{detail}</span> : null}
    </span>
  );
}

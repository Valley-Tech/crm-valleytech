import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { get, post, patch, del, api } from '../api.js';
import { getSocket } from '../socket.js';
import { useRouter } from '../router.jsx';
import { useAuth, useToast, hasRole } from '../store.jsx';
import { Avatar, Badge, Button, Empty, Loading, Switch, Menu, Confirm, Modal, ChannelTag, useMediaQuery, MOBILE_QUERY, fmtTime, fmtFull, stampParts, fmtDateTime, fmtPhone, isPhoneId, CONV_STATUS, STAGES, Tag, TagList, AttentionBadge, ATTENTION, sinceLabel, contactTitle, contactHandle } from '../components/ui.jsx';
import { MessageBubble, CommentActionsProvider } from '../components/MessageBubble.jsx';
import { ChannelIcon } from '../components/Icons.jsx';
import { TemplatePicker } from '../components/TemplatePicker.jsx';
import AgentTracesModal from '../components/AgentTraces.jsx';
import { I } from '../components/Icons.jsx';
import { FailureCard } from '../components/Failures.jsx';

/* Filtros rápidos (siempre visibles) y el resto en "Más filtros", como en Business Suite. */
const QUICK_FILTERS = [
  { value: 'all', label: 'Todas' },
  { value: 'unread', label: 'No leídas' },
  { value: 'priority', label: 'Prioridad', count: 'priority' },
  { value: 'awaiting', label: 'Esperando respuesta' },
  { value: 'handoff', label: 'Transferidas por la IA', count: 'handoff' },
];
const MORE_FILTERS = [
  { value: 'mine', label: 'Asignadas a mí' },
  { value: 'unassigned', label: 'Sin asignar' },
  { value: 'ai', label: 'Respondidas por la IA' },
  { value: 'human', label: 'Atendidas por una persona' },
  { value: 'pending', label: 'Pendientes' },
  { value: 'bot', label: 'Bot activo' },
  { value: 'closed', label: 'Cerradas' },
];
const FILTER_LABEL = Object.fromEntries([...QUICK_FILTERS, ...MORE_FILTERS].map((f) => [f.value, f.label]));

function filterQuery(filter, userId) {
  switch (filter) {
    case 'unread': return 'unread=true';
    case 'priority': return 'priority=true';
    case 'awaiting': return 'awaiting=true';
    case 'handoff': return 'attention=handoff';
    case 'ai': return 'attention=ai';
    case 'human': return 'attention=human';
    case 'mine': return `assignedUserId=${userId}`;
    case 'unassigned': return 'unassigned=true&status=open';
    case 'pending': return 'status=pending';
    case 'bot': return 'botActive=true';
    case 'closed': return 'status=closed';
    default: return '';
  }
}

/* Pestañas por canal (Todos · WhatsApp · Instagram) con sus no leídos. */
const CHANNEL_TABS = [
  { value: '', label: 'Todos', countKey: 'all' },
  { value: 'whatsapp', label: 'WhatsApp', countKey: 'whatsapp' },
  { value: 'instagram', label: 'Instagram', countKey: 'instagram' },
];

/** Minutos que lleva el cliente esperando: ámbar desde 15 min, rojo desde 1 h. */
function WaitingTag({ conversation: c }) {
  if (!c.awaitingReply || c.status === 'closed' || c.botActive) return null;
  const min = (Date.now() - new Date(c.lastInboundAt).getTime()) / 60000;
  const tone = min >= 60 ? 'crit' : min >= 15 ? 'warn' : '';
  return <span className={`wait ${tone}`} title="El cliente escribió de último y nadie le ha respondido"><I.clock />{sinceLabel(c.lastInboundAt)}</span>;
}

function dayKey(value) {
  return new Date(value).toLocaleDateString('es-CO', { weekday: 'long', day: 'numeric', month: 'long' });
}

/* ========================================================================== */
export default function Inbox({ params }) {
  const { user } = useAuth();
  const { navigate } = useRouter();
  const toast = useToast();
  const conversationId = params.conversationId ?? null;

  const [filter, setFilter] = useState('all');
  const [tab, setTab] = useState(''); // v3.5: '' todos los canales · 'whatsapp' · 'instagram'
  const [counts, setCounts] = useState(null);
  const [replyTo, setReplyTo] = useState(null); // comentario de Instagram que se está respondiendo
  const [channel, setChannel] = useState(''); // '' = todos los números · 'none' = sin número · id
  const [channels, setChannels] = useState({ items: [], botsForAll: [], withoutNumber: 0 });
  const [query, setQuery] = useState('');
  const [list, setList] = useState({ items: [], total: 0, loading: true });
  const [current, setCurrent] = useState(null);
  const [messages, setMessages] = useState([]);
  const [loadingThread, setLoadingThread] = useState(false);
  const [notes, setNotes] = useState([]);
  const [failures, setFailures] = useState([]); // v3.4: fallas del chatbot en esta conversación
  const [users, setUsers] = useState([]);
  const [quickReplies, setQuickReplies] = useState([]);
  const [showPanel, setShowPanel] = useState(true);   // escritorio: tercera columna
  const [panelMobile, setPanelMobile] = useState(false); // móvil: info del contacto a pantalla completa
  const [bots, setBots] = useState([]);
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState(() => new Set());
  const [confirm, setConfirm] = useState(null); // { kind: 'delete' | 'clear' | 'bulk', ids, name }
  const [busy, setBusy] = useState(false);
  const isMobile = useMediaQuery(MOBILE_QUERY);

  /* ---------------- lista ---------------- */
  const loadList = useCallback(async () => {
    const qs = [filterQuery(filter, user.id), tab ? `channel=${tab}` : '', channel ? `integrationId=${encodeURIComponent(channel)}` : '', query ? `q=${encodeURIComponent(query)}` : '', 'limit=60'].filter(Boolean).join('&');
    try {
      const data = await get(`/api/conversations?${qs}`);
      setList({ items: data.items, total: data.total, loading: false });
    } catch (err) {
      toast(err.message, { error: true });
      setList((s) => ({ ...s, loading: false }));
    }
  }, [filter, tab, channel, query, user.id, toast]);

  useEffect(() => { loadList(); }, [loadList]);

  const loadCounts = useCallback(() => { get('/api/inbox/counts').then(setCounts).catch(() => {}); }, []);
  useEffect(() => { loadCounts(); }, [loadCounts]);
  // Al cambiar de canal, el filtro por número solo tiene sentido si ese número es del canal.
  useEffect(() => { setChannel(''); }, [tab]);

  const loadChannels = useCallback(() => {
    get('/api/inbox/channels').then((d) => {
      setChannels(d);
      // Todos los chatbots activos (por número o para todos): sirve para saber si hay Bot Gateway.
      const all = new Map();
      for (const i of d.items) for (const b of i.bots) all.set(b.id, b);
      for (const b of d.botsForAll) all.set(b.id, b);
      setBots([...all.values()]);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    // Datos auxiliares que cambian poco.
    get('/api/quick-replies').then((d) => setQuickReplies(d.items)).catch(() => {});
    loadChannels();
    // Dueños, administradores y superadmin pueden asignar chats a su equipo.
    if (hasRole(user, 'owner')) {
      get('/api/agents').then((d) => setUsers(d.items)).catch(() => {});
    }
  }, [user, loadChannels]);

  /* ---------------- hilo ---------------- */
  const loadThread = useCallback(async (id) => {
    setLoadingThread(true);
    try {
      const [conv, msgs, nts] = await Promise.all([
        get(`/api/conversations/${id}`),
        get(`/api/conversations/${id}/messages?limit=100`),
        get(`/api/conversations/${id}/notes`),
      ]);
      setCurrent(conv);
      setMessages(msgs.items);
      setNotes(nts.items);
      setFailures([]);
      // Fallas del chatbot (log + mensaje que no salió): solo Administrador y SuperAdmin. No bloquea el hilo.
      if (hasRole(user, 'admin')) get(`/api/conversations/${id}/failures`).then((f) => setFailures(f.items ?? [])).catch(() => {});
      if (conv.unreadCount > 0) {
        post(`/api/conversations/${id}/read`).then(() => {
          setList((s) => ({ ...s, items: s.items.map((c) => (c.id === id ? { ...c, unreadCount: 0 } : c)) }));
        }).catch(() => {});
      }
    } catch (err) {
      toast(err.message, { error: true });
      navigate('/inbox', { replace: true });
    } finally {
      setLoadingThread(false);
    }
  }, [toast, navigate, user]);

  useEffect(() => {
    setPanelMobile(false);
    if (conversationId) loadThread(conversationId);
    else { setCurrent(null); setMessages([]); setNotes([]); setFailures([]); }
  }, [conversationId, loadThread]);

  /* ---------------- tiempo real ---------------- */
  useEffect(() => {
    const socket = getSocket();
    if (!socket) return undefined;
    let timer = null;
    const refreshList = () => { clearTimeout(timer); timer = setTimeout(() => { loadList(); loadCounts(); }, 250); };

    const onCreated = (message) => {
      if (message.conversationId === conversationId) {
        setMessages((prev) => (prev.some((m) => m.id === message.id) ? prev : [...prev, message]));
        if (message.direction === 'inbound') post(`/api/conversations/${conversationId}/read`).catch(() => {});
      }
      refreshList();
    };
    const onStatus = (payload) => {
      setMessages((prev) => prev.map((m) => (m.id === payload.id ? { ...m, ...payload } : m)));
    };
    const onConv = (payload) => {
      if (payload.id === conversationId) setCurrent((c) => (c ? { ...c, ...payload } : c));
      refreshList();
    };
    const onDeleted = (payload) => {
      setList((s) => ({ ...s, items: s.items.filter((c) => c.id !== payload.id), total: Math.max(0, s.total - 1) }));
      if (payload.id === conversationId) navigate('/inbox', { replace: true });
    };
    const onCleared = (payload) => {
      if (payload.id === conversationId) { setMessages([]); setFailures([]); }
      refreshList();
    };
    const onFailure = (f) => {
      if (f.conversationId && f.conversationId === conversationId) {
        setFailures((prev) => (prev.some((x) => x.id === f.id) ? prev : [...prev, f]));
      }
    };
    socket.on('message:created', onCreated);
    socket.on('message:status', onStatus);
    socket.on('conversation:updated', onConv);
    socket.on('conversation:deleted', onDeleted);
    socket.on('conversation:cleared', onCleared);
    socket.on('bot:failure', onFailure);
    return () => {
      socket.off('bot:failure', onFailure);
      clearTimeout(timer);
      socket.off('message:created', onCreated);
      socket.off('message:status', onStatus);
      socket.off('conversation:updated', onConv);
      socket.off('conversation:deleted', onDeleted);
      socket.off('conversation:cleared', onCleared);
    };
  }, [conversationId, loadList, loadCounts, navigate]);

  /* ---------------- acciones ---------------- */
  async function updateConversation(data) {
    const updated = await patch(`/api/conversations/${current.id}`, data);
    setCurrent(updated);
    setList((s) => ({ ...s, items: s.items.map((c) => (c.id === updated.id ? updated : c)) }));
    return updated;
  }

  async function togglePriority(conv = current) {
    try {
      const updated = await patch(`/api/conversations/${conv.id}`, { priority: !conv.priority });
      if (current?.id === updated.id) setCurrent(updated);
      setList((s) => ({ ...s, items: s.items.map((c) => (c.id === updated.id ? updated : c)) }));
      loadCounts();
      toast(updated.priority ? 'Marcado como prioridad' : 'Ya no es prioridad');
    } catch (err) { toast(err.message, { error: true }); }
  }

  async function markUnread(conv) {
    try {
      const updated = await post(`/api/conversations/${conv.id}/unread`);
      setList((s) => ({ ...s, items: s.items.map((c) => (c.id === updated.id ? updated : c)) }));
      if (conv.id === conversationId) navigate('/inbox');
      loadCounts();
    } catch (err) { toast(err.message, { error: true }); }
  }

  async function sendCommentReply({ text, isPrivate }) {
    const m = await post(`/api/conversations/${current.id}/messages/${replyTo.message.id}/comment-reply`, { text, private: isPrivate });
    setMessages((prev) => [...prev.map((x) => (x.id === replyTo.message.id ? { ...x, content: { ...x.content, [isPrivate ? 'privateReplyAt' : 'publicReplyAt']: new Date().toISOString() } } : x)), m]);
    toast(isPrivate ? 'Respuesta privada enviada por DM' : 'Respuesta publicada en el comentario');
    setReplyTo(null);
  }

  async function toggleBot() {
    const action = current.botActive ? 'pause' : 'resume';
    const r = await post(`/api/conversations/${current.id}/bot/${action}`);
    setCurrent((c) => ({ ...c, botActive: r.botActive, botPausedUntil: r.botPausedUntil }));
    toast(r.botActive ? 'Bot reactivado en esta conversación' : 'Bot pausado: el CRM no dejará que responda aquí');
  }

  const nameOf = (c) => contactTitle(c?.contact, c?.channel) || 'este chat';

  async function runConfirm() {
    if (!confirm) return;
    setBusy(true);
    try {
      if (confirm.kind === 'clear') {
        const r = await post(`/api/conversations/${confirm.ids[0]}/clear`);
        if (confirm.ids[0] === conversationId) { setMessages([]); setCurrent((c) => (c ? { ...c, lastMessagePreview: null } : c)); }
        setList((s) => ({ ...s, items: s.items.map((c) => (c.id === confirm.ids[0] ? { ...c, lastMessagePreview: null, unreadCount: 0 } : c)) }));
        toast(`Chat vaciado (${r.deletedMessages} mensajes)`);
      } else {
        const r = confirm.ids.length === 1
          ? await del(`/api/conversations/${confirm.ids[0]}`)
          : await post('/api/conversations/bulk-delete', { ids: confirm.ids });
        const gone = new Set(confirm.ids);
        setList((s) => ({ ...s, items: s.items.filter((c) => !gone.has(c.id)), total: Math.max(0, s.total - r.deleted) }));
        toast(r.deleted === 1 ? 'Chat eliminado' : `${r.deleted} chats eliminados`);
        if (gone.has(conversationId)) navigate('/inbox', { replace: true });
        setSelectMode(false); setSelected(new Set());
      }
      setConfirm(null);
    } catch (err) {
      toast(err.message, { error: true });
    } finally { setBusy(false); }
  }

  function toggleSelected(id) {
    setSelected((prev) => { const next = new Set(prev); next.has(id) ? next.delete(id) : next.add(id); return next; });
  }
  function startSelect(id) {
    setSelectMode(true);
    setSelected(new Set(id ? [id] : []));
  }
  function exitSelect() { setSelectMode(false); setSelected(new Set()); }

  const canWrite = hasRole(user, 'agent');
  const hasInstagram = channels.items.some((i) => i.channel === 'instagram') || Boolean(counts?.unread?.instagram);
  const visibleNumbers = tab ? channels.items.filter((i) => (i.channel ?? 'whatsapp') === tab) : channels.items;
  const showList = !conversationId;
  const mobileView = !conversationId ? 'list' : panelMobile ? 'contact' : 'thread';
  const panelVisible = Boolean(current) && (isMobile ? panelMobile : showPanel);

  return (
    <div className={`inbox ${!isMobile && showPanel && current ? 'show-panel' : 'no-panel'} mobile-${mobileView}`}>
      {/* ------------------------------------------------ lista */}
      <section className={`pane conv-list ${showList ? '' : 'hide-mobile'}`}>
        {selectMode ? (
          <div className="pane-head select-head">
            <div className="row between">
              <div className="row">
                <Button variant="ghost" className="icon" onClick={exitSelect} aria-label="Cancelar selección"><I.close /></Button>
                <strong>{selected.size} seleccionada{selected.size === 1 ? '' : 's'}</strong>
              </div>
              <div className="row">
                <Button size="sm" onClick={() => setSelected(new Set(list.items.map((c) => c.id)))}>Todas</Button>
                <Button size="sm" variant="danger" disabled={selected.size === 0} onClick={() => setConfirm({ kind: 'bulk', ids: [...selected] })}><I.trash /> Eliminar</Button>
              </div>
            </div>
          </div>
        ) : (
          <div className="pane-head">
            <div className="row between">
              <h2>Bandeja</h2>
              <div className="row">
                <span className="badge">{list.total}</span>
                {canWrite ? (
                  <Menu
                    trigger={<Button variant="ghost" className="icon" aria-label="Opciones de la bandeja"><I.more /></Button>}
                    items={[
                      { label: 'Seleccionar chats', icon: <I.checkSquare />, onClick: () => startSelect(null), disabled: list.items.length === 0 },
                      { label: 'Actualizar', icon: <I.refresh />, onClick: loadList },
                    ]}
                  />
                ) : null}
              </div>
            </div>
            {hasInstagram ? (
              <div className="channel-tabs" role="tablist" aria-label="Canal">
                {CHANNEL_TABS.map((t) => (
                  <button key={t.value || 'all'} type="button" role="tab" aria-selected={tab === t.value} className={`ctab ${tab === t.value ? 'active' : ''}`} onClick={() => setTab(t.value)}>
                    {t.value ? <ChannelIcon channel={t.value} size={15} /> : null}
                    <span>{t.label}</span>
                    {counts?.unread?.[t.countKey] ? <span className="ctab-count">{counts.unread[t.countKey]}</span> : null}
                  </button>
                ))}
              </div>
            ) : null}
            <input id="inbox-search" className="input" type="search" placeholder={tab === 'instagram' ? 'Buscar por nombre o @usuario' : 'Buscar por nombre, número o @usuario'} value={query} onChange={(e) => setQuery(e.target.value)} />
            {visibleNumbers.length > 1 || channels.withoutNumber > 0 ? (
              <div className="channel-filter">
                <select id="inbox-channel" className="select" value={channel} onChange={(e) => setChannel(e.target.value)} aria-label="Filtrar por número o chatbot">
                  <option value="">{tab === 'instagram' ? 'Todas las cuentas de Instagram' : tab === 'whatsapp' ? 'Todos los números de WhatsApp' : 'Todos los números, cuentas y chatbots'}</option>
                  {visibleNumbers.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.channel === 'instagram' ? 'Instagram · ' : ''}{[i.bots.map((b) => b.name).join(' + ') || null, i.verifiedName, i.displayPhoneNumber].filter(Boolean).join(' · ')}{i.active ? '' : ' (desactivado)'}
                    </option>
                  ))}
                  {channels.withoutNumber > 0 ? <option value="none">Sin número asignado ({channels.withoutNumber})</option> : null}
                </select>
              </div>
            ) : null}
            <div className="filter-row">
              <div className="chips">
                {QUICK_FILTERS.map((f) => (
                  <button key={f.value} type="button" className={`chip ${filter === f.value ? 'active' : ''} ${f.value === 'handoff' && counts?.handoff ? 'hot' : ''}`} onClick={() => setFilter(f.value)}>
                    {f.value === 'priority' ? <I.star /> : f.value === 'handoff' ? <I.handoff /> : f.value === 'awaiting' ? <I.clock /> : null}
                    {f.label}{f.count && counts?.[f.count] ? <span className="chip-count">{counts[f.count]}</span> : null}
                  </button>
                ))}
                {MORE_FILTERS.some((f) => f.value === filter) ? <button type="button" className="chip active" onClick={() => setFilter('all')} title="Quitar filtro">{FILTER_LABEL[filter]} ×</button> : null}
              </div>
              <Menu
                trigger={<Button variant="ghost" className="icon" aria-label="Más filtros" title="Más filtros"><I.filter /></Button>}
                items={MORE_FILTERS.map((f) => ({ label: f.label, icon: filter === f.value ? <I.check /> : f.value === 'ai' ? <I.sparkle /> : f.value === 'human' ? <I.user /> : <span style={{ width: 18 }} />, onClick: () => setFilter(f.value) }))}
              />
            </div>
          </div>
        )}
        <div className="pane-scroll">
          {list.loading ? <Loading /> : null}
          {!list.loading && list.items.length === 0 ? (
            <Empty title={filter === 'all' ? 'Sin conversaciones' : `Nada en "${FILTER_LABEL[filter]}"`}>{filter === 'all' ? 'Cuando un cliente escriba a un número o a una cuenta conectada, aparecerá aquí.' : 'Prueba con otro filtro o con "Todas".'}</Empty>
          ) : null}
          {list.items.map((c) => (
            <ConversationRow
              key={c.id}
              conversation={c}
              active={c.id === conversationId}
              selectMode={selectMode}
              selected={selected.has(c.id)}
              canWrite={canWrite}
              onClick={() => (selectMode ? toggleSelected(c.id) : navigate(`/inbox/${c.id}`))}
              onLongPress={() => canWrite && !selectMode && startSelect(c.id)}
              onClear={() => setConfirm({ kind: 'clear', ids: [c.id], name: nameOf(c) })}
              onDelete={() => setConfirm({ kind: 'delete', ids: [c.id], name: nameOf(c) })}
              onSelect={() => startSelect(c.id)}
              onPriority={() => togglePriority(c)}
              onUnread={() => markUnread(c)}
            />
          ))}
        </div>
      </section>

      {/* ------------------------------------------------ hilo */}
      <section className={`pane thread ${showList ? 'hide-mobile' : ''}`}>
        {!conversationId ? (
          <Empty title="Elige una conversación" icon={<I.inbox />}>Los mensajes nuevos llegan en tiempo real.</Empty>
        ) : loadingThread || !current ? (
          <Loading />
        ) : (
          <Thread
            conversation={current}
            messages={messages}
            failures={failures}
            onBack={() => navigate('/inbox')}
            onTogglePanel={() => (isMobile ? setPanelMobile(true) : setShowPanel((v) => !v))}
            onToggleBot={toggleBot}
            onClear={() => setConfirm({ kind: 'clear', ids: [current.id], name: nameOf(current) })}
            onDelete={() => setConfirm({ kind: 'delete', ids: [current.id], name: nameOf(current) })}
            isMobile={isMobile}
            hasBots={bots.length > 0}
            quickReplies={quickReplies}
            onSent={(m) => setMessages((prev) => (prev.some((x) => x.id === m.id) ? prev : [...prev, m]))}
            onUpdate={updateConversation}
            onPriority={() => togglePriority(current)}
            onReplyComment={(m) => setReplyTo(m)}
            users={users}
          />
        )}
      </section>

      {/* ------------------------------------------------ contacto */}
      {panelVisible ? (
        <ContactPanel
          conversation={current}
          notes={notes}
          users={users}
          hasBots={bots.length > 0}
          mobile={isMobile}
          onClose={() => (isMobile ? setPanelMobile(false) : setShowPanel(false))}
          onClear={() => setConfirm({ kind: 'clear', ids: [current.id], name: nameOf(current) })}
          onDelete={() => setConfirm({ kind: 'delete', ids: [current.id], name: nameOf(current) })}
          onUpdate={updateConversation}
          onToggleBot={toggleBot}
          onContactUpdate={(contact) => setCurrent((c) => ({ ...c, contact: { ...c.contact, ...contact } }))}
          onNoteAdded={(note) => setNotes((n) => [note, ...n])}
        />
      ) : null}

      {replyTo ? <CommentReplyModal comment={replyTo.message} initialPrivate={replyTo.private} contact={current?.contact} onClose={() => setReplyTo(null)} onSend={sendCommentReply} /> : null}

      {confirm ? (
        <Confirm
          title={confirm.kind === 'clear' ? '¿Vaciar este chat?' : confirm.ids.length > 1 ? `¿Eliminar ${confirm.ids.length} chats?` : `¿Eliminar el chat con ${confirm.name}?`}
          confirmLabel={confirm.kind === 'clear' ? 'Vaciar chat' : confirm.ids.length > 1 ? `Eliminar ${confirm.ids.length} chats` : 'Eliminar chat'}
          danger
          busy={busy}
          onConfirm={runConfirm}
          onClose={() => setConfirm(null)}
        >
          {confirm.kind === 'clear' ? (
            <>Se borran todos los mensajes y archivos de esta conversación. Se conservan el contacto, las etiquetas, las notas internas y la asignación. Los mensajes <strong>no se borran del WhatsApp del cliente</strong>.</>
          ) : (
            <>Se eliminan la conversación, sus mensajes, archivos y notas internas del CRM. El contacto se conserva; si vuelve a escribir, se abrirá un chat nuevo. Esto no afecta al WhatsApp del cliente ni al historial en Meta.</>
          )}
        </Confirm>
      ) : null}
    </div>
  );
}

/* ========================================================================== */
function ConversationRow({ conversation: c, active, selectMode, selected, canWrite, onClick, onLongPress, onClear, onDelete, onSelect, onPriority, onUnread }) {
  const name = contactTitle(c.contact, c.channel);
  const stamp = stampParts(c.lastMessageAt);
  const pressTimer = useRef(null);
  const pressed = useRef(false);

  // Mantener pulsado (como en WhatsApp) entra en modo selección.
  const startPress = () => {
    pressed.current = false;
    clearTimeout(pressTimer.current);
    pressTimer.current = setTimeout(() => { pressed.current = true; onLongPress?.(); }, 500);
  };
  const endPress = () => clearTimeout(pressTimer.current);
  const handleClick = () => { if (pressed.current) { pressed.current = false; return; } onClick(); };

  return (
    <div
      className={`conv ${active ? 'active' : ''} ${selected ? 'selected' : ''} ${selectMode ? 'selecting' : ''}`}
      onClick={handleClick}
      onTouchStart={startPress}
      onTouchEnd={endPress}
      onTouchMove={endPress}
      onContextMenu={(e) => { if (canWrite) { e.preventDefault(); onLongPress?.(); } }}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => e.key === 'Enter' && onClick()}
    >
      {selectMode ? (
        <span className={`select-dot ${selected ? 'on' : ''}`} aria-hidden="true">{selected ? <I.check /> : null}</span>
      ) : (
        <Avatar name={c.contact?.name || c.contact?.username || c.contact?.waId} src={c.contact?.avatarUrl} channel={c.channel} />
      )}
      <div className="grow" style={{ minWidth: 0 }}>
        <div className="row between">
          <span className={`name truncate ${c.unreadCount > 0 ? 'unread' : ''}`}>{c.priority ? <span className="prio" title="Prioridad"><I.starFill /></span> : null}{name}</span>
          {/* Hoy: solo la hora. Otros días: la fecha arriba y la hora debajo, para no recortar el nombre. */}
          <span className={`time ${c.unreadCount > 0 ? 'unread' : ''}`} title={fmtFull(c.lastMessageAt)}>{stamp.day || stamp.time}</span>
        </div>
        <div className="row between" style={{ gap: 6 }}>
          <div className="preview truncate">{c.lastMessagePreview || '—'}</div>
          {stamp.day ? <span className="time" title={fmtFull(c.lastMessageAt)}>{stamp.time}</span> : null}
          {c.unreadCount > 0 ? <span className="badge solid">{c.unreadCount}</span> : null}
        </div>
        <div className="meta">
          <AttentionBadge attention={c.attention} compact />
          <WaitingTag conversation={c} />
          <ChannelTag bot={c.bot} integration={c.integration} />
          <TagList tags={c.contact?.tags ?? []} max={2} />
          {/* "pendiente" lo pone la pausa del bot: con la etiqueta de atención ya se entiende. */}
          {c.status === 'closed' || (c.status === 'pending' && !c.attention) ? <span className={`badge ${c.status === 'pending' ? 'warn' : ''}`}>{CONV_STATUS[c.status]}</span> : null}
          {c.assignedUser ? <span className="badge">{c.assignedUser.name.split(' ')[0]}</span> : null}
          {c.botActive ? (c.attention !== 'ai' ? <span className="badge accent" title={c.bot ? `${c.bot.name} responde en este chat` : 'bot activo'}>{c.bot ? 'bot activo' : 'bot'}</span> : null) : c.botPausedUntil && !c.attention ? <span className="badge warn">bot en pausa</span> : null}
        </div>
      </div>
      {canWrite && !selectMode ? (
        <span className="row-menu">
          <Menu
            trigger={<button type="button" className="btn ghost icon sm" aria-label="Opciones del chat"><I.more /></button>}
            items={[
              { label: 'Abrir chat', icon: <I.inbox />, onClick: onClick },
              { label: c.priority ? 'Quitar prioridad' : 'Marcar como prioridad', icon: c.priority ? <I.starFill /> : <I.star />, onClick: onPriority },
              c.unreadCount > 0 ? null : { label: 'Marcar como no leído', icon: <I.mailUnread />, onClick: onUnread },
              { label: 'Seleccionar', icon: <I.checkSquare />, onClick: onSelect },
              { divider: true },
              { label: 'Vaciar chat', icon: <I.broom />, onClick: onClear },
              { label: 'Eliminar chat', icon: <I.trash />, onClick: onDelete, danger: true },
            ]}
          />
        </span>
      ) : null}
    </div>
  );
}

/* ========================================================================== */
function Thread({ conversation: c, messages, failures = [], onBack, onTogglePanel, onToggleBot, onClear, onDelete, hasBots, quickReplies, onSent, onUpdate, onPriority, onReplyComment, users = [], isMobile }) {
  const { user } = useAuth();
  const toast = useToast();
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [showTemplates, setShowTemplates] = useState(false);
  const [showTraces, setShowTraces] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const scrollRef = useRef(null);
  const fileRef = useRef(null);
  const textRef = useRef(null);
  const canWrite = hasRole(user, 'agent');
  const isIg = c.channel === 'instagram';
  // Instagram + Human Agent: una persona puede responder hasta 7 días.
  const windowOpen = c.withinServiceWindow || (isIg && c.humanAgentWindow);
  const commentActions = useMemo(() => ({ canWrite, reply: (m, isPrivate) => onReplyComment?.({ message: m, private: isPrivate }) }), [canWrite, onReplyComment]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, failures.length, c.id]);

  // Mensajes y fallas del chatbot en una sola línea de tiempo. Solo se muestran
  // las fallas desde el mensaje más antiguo cargado (si no, quedarían arriba del todo).
  const grouped = useMemo(() => {
    const oldest = messages.length ? new Date(messages[0].createdAt).getTime() : 0;
    const items = [
      ...messages.map((m) => ({ at: new Date(m.createdAt).getTime(), message: m, key: m.id })),
      ...failures.filter((f) => new Date(f.createdAt).getTime() >= oldest).map((f) => ({ at: new Date(f.createdAt).getTime(), failure: f, key: `f-${f.id}` })),
    ].sort((a, b) => a.at - b.at);
    const out = [];
    let lastDay = null;
    for (const it of items) {
      const day = dayKey(it.at);
      if (day !== lastDay) { out.push({ sep: day, key: `sep-${day}` }); lastDay = day; }
      out.push(it);
    }
    return out;
  }, [messages, failures]);

  const pickerMatches = useMemo(() => {
    if (!draft.startsWith('/')) return [];
    const term = draft.slice(1).toLowerCase();
    return quickReplies.filter((q) => q.shortcut.startsWith(term) || q.title.toLowerCase().includes(term)).slice(0, 8);
  }, [draft, quickReplies]);

  useEffect(() => { setPickerOpen(pickerMatches.length > 0); }, [pickerMatches]);

  async function sendText() {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      const m = await post(`/api/conversations/${c.id}/messages`, { type: 'text', text });
      onSent(m);
      setDraft('');
      if (c.botActive) onUpdate({}).catch(() => {});
    } catch (err) {
      toast(err.message, { error: true });
    } finally {
      setSending(false);
      textRef.current?.focus();
    }
  }

  async function sendTemplate({ name, language, components }) {
    try {
      const m = await post(`/api/conversations/${c.id}/messages`, { type: 'template', template: { name, language, components } });
      onSent(m);
      toast('Plantilla en cola de envío');
    } catch (err) {
      toast(err.message, { error: true });
      throw err;
    }
  }

  async function sendFile(file) {
    if (!file) return;
    setSending(true);
    try {
      const form = new FormData();
      form.append('file', file);
      const m = await api(`/api/conversations/${c.id}/media`, { method: 'POST', body: form, raw: true });
      onSent(m);
      toast('Archivo en cola de envío');
    } catch (err) {
      toast(err.message, { error: true });
    } finally {
      setSending(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  function onKey(e) {
    if (e.key === 'Enter' && !e.shiftKey && !pickerOpen) { e.preventDefault(); sendText(); }
    if (e.key === 'Escape') setPickerOpen(false);
    if (pickerOpen && e.key === 'Enter') { e.preventDefault(); applyQuick(pickerMatches[0]); }
  }
  function applyQuick(q) {
    if (!q) return;
    setDraft(q.body.replace(/\{\{\s*contact\.name\s*\}\}/g, c.contact?.name ?? ''));
    setPickerOpen(false);
    textRef.current?.focus();
  }

  const title = contactTitle(c.contact, c.channel);
  const handle = contactHandle(c.contact, c.channel);
  const assignable = users.filter((u) => !u.integrationIds || (c.integration && u.integrationIds.includes(c.integration.id)) || u.id === c.assignedUser?.id);

  return (
    <>
      <div className="thread-head">
        <div className="row thread-title" style={{ minWidth: 0 }} onClick={onTogglePanel} role="button" tabIndex={0} title="Ver info del contacto">
          <button className="btn ghost icon" onClick={(e) => { e.stopPropagation(); onBack(); }} aria-label="Volver" style={{ display: 'inline-flex' }}><I.back /></button>
          <Avatar name={c.contact?.name || c.contact?.username || c.contact?.waId} src={c.contact?.avatarUrl} channel={c.channel} />
          <div style={{ minWidth: 0 }}>
            <div className="truncate thread-name">{title}</div>
            <div className="tiny faint row" style={{ gap: 6, flexWrap: 'nowrap' }}>
              {!isMobile ? <AttentionBadge attention={c.attention} compact /> : null}
              <ChannelTag bot={c.bot} integration={c.integration} />
              {!isMobile && canWrite && assignable.length ? (
                // Como en Business Suite: "Asignar esta conversación" justo debajo del nombre.
                <select className="assign-select" value={c.assignedUser?.id ?? ''} onClick={(e) => e.stopPropagation()} onChange={(e) => onUpdate({ assignedUserId: e.target.value || null })} title="Asignar esta conversación" aria-label="Asignar esta conversación">
                  <option value="">Asignar esta conversación</option>
                  {assignable.map((u) => <option key={u.id} value={u.id}>Asignada a {u.name}</option>)}
                </select>
              ) : null}
              <span className="truncate">
                {isMobile ? (ATTENTION[c.attention]?.short ?? (c.botActive ? 'bot activo' : c.botPausedUntil ? 'bot en pausa' : CONV_STATUS[c.status])) : handle}
                {isMobile ? ' · toca para ver info' : ''}
              </span>
              {!isMobile ? <TagList tags={c.contact?.tags ?? []} max={2} /> : null}
            </div>
          </div>
        </div>
        <div className="row" style={{ flex: 'none' }}>
          {canWrite ? (
            <button type="button" className={`btn ghost icon prio-btn ${c.priority ? 'on' : ''}`} onClick={onPriority} aria-pressed={c.priority} title={c.priority ? 'Quitar prioridad' : 'Marcar como prioridad'}>{c.priority ? <I.starFill /> : <I.star />}</button>
          ) : null}
          <span className="desktop-only row">
            {!canWrite ? (c.botActive ? <Badge tone="accent">bot activo</Badge> : c.botPausedUntil ? <Badge tone="warn">bot en pausa</Badge> : null) : null}
            {canWrite ? (
              <Button size="sm" onClick={onToggleBot} title={hasBots ? '' : 'No hay chatbots conectados por el Bot Gateway'}>
                {c.botActive ? <><I.pause /> Pausar bot</> : <><I.play /> Reactivar bot</>}
              </Button>
            ) : null}
            {c.status === 'closed' && canWrite ? <Button size="sm" onClick={() => onUpdate({ status: 'open' })}>Reabrir</Button> : null}
            <Button size="sm" variant="ghost" className="icon" onClick={onTogglePanel} aria-label="Panel de contacto" title="Info del contacto"><I.user /></Button>
          </span>
          <Menu
            trigger={<Button variant="ghost" className="icon" aria-label="Más opciones"><I.more /></Button>}
            items={[
              { label: 'Info del contacto', icon: <I.info />, onClick: onTogglePanel },
              { label: '¿Por qué respondió el bot?', icon: <I.bots />, onClick: () => setShowTraces(true) },
              canWrite ? { label: c.botActive ? 'Pausar bot' : 'Reactivar bot', icon: c.botActive ? <I.pause /> : <I.play />, onClick: onToggleBot } : null,
              canWrite ? { label: c.status === 'closed' ? 'Reabrir conversación' : 'Cerrar conversación', icon: <I.archive />, onClick: () => onUpdate({ status: c.status === 'closed' ? 'open' : 'closed' }) } : null,
              canWrite ? { divider: true } : null,
              canWrite ? { label: 'Vaciar chat', icon: <I.broom />, onClick: onClear } : null,
              canWrite ? { label: 'Eliminar chat', icon: <I.trash />, onClick: onDelete, danger: true } : null,
            ]}
          />
        </div>
      </div>

      {c.integration === null || c.integration?.active === false ? (
        <div className="notice" style={{ background: 'var(--crit-soft)', color: 'var(--crit)' }}>
          <span>{isIg
            ? (c.integration === null ? 'Este chat no tiene una cuenta de Instagram conectada (se desconectó o se eliminó). Se conserva el historial, pero no se puede responder hasta volver a conectar la cuenta.' : `La cuenta ${c.integration.displayPhoneNumber} está desactivada: actívala en Cuentas de Instagram para responder.`)
            : (c.integration === null ? 'Este chat no tiene número de WhatsApp asignado: lo abrió un chatbot antes de que el CRM supiera por qué número salía, o el número se eliminó. Se conserva el historial, pero no se puede responder. Un administrador puede asignarlo en Números de WhatsApp → "Asignar chats sin número".' : `El número ${c.integration.displayPhoneNumber} está desactivado: actívalo en Números de WhatsApp para responder.`)}</span>
        </div>
      ) : null}

      {c.attention === 'handoff' && !c.botActive ? (
        <div className="notice handoff-notice">
          <span><I.handoff /> <strong>Transferido por la IA:</strong> el chatbot dejó de responder y {title} espera a una persona.</span>
        </div>
      ) : null}

      {!windowOpen ? (
        isIg ? (
          <div className="notice">
            <span>Pasaron más de 24 h desde el último mensaje del cliente: Instagram no deja escribirle hasta que vuelva a hacerlo. Puedes seguir respondiendo sus comentarios.</span>
          </div>
        ) : (
          <div className="notice">
            <span>La ventana de 24 h está cerrada. Solo puedes enviar una plantilla aprobada hasta que el cliente vuelva a escribir.</span>
            {canWrite ? <Button size="sm" onClick={() => setShowTemplates(true)}><I.template /> Enviar plantilla</Button> : null}
          </div>
        )
      ) : isIg && !c.withinServiceWindow && c.humanAgentWindow ? (
        <div className="notice" style={{ background: 'var(--info-soft)', color: 'var(--info)' }}>
          <span>Pasaron más de 24 h: como persona del equipo puedes responder hasta 7 días después del último mensaje (Human Agent). El chatbot ya no puede.</span>
        </div>
      ) : null}

      {!hasBots && c.botActive ? (
        <div className="notice" style={{ background: 'var(--info-soft)', color: 'var(--info)' }}>
          <span>No hay chatbots conectados por el Bot Gateway. Si este número responde con la IA de Meta desde la app, el CRM no puede pausarla: solo muestra sus mensajes.</span>
        </div>
      ) : null}

      <CommentActionsProvider value={commentActions}>
        <div className={`messages ${isIg ? 'ig-thread' : ''}`} ref={scrollRef}>
          {grouped.map((g) => (g.sep ? <div key={g.key} className="day-sep">{g.sep}</div> : g.failure ? <FailureCard key={g.key} failure={g.failure} /> : <MessageBubble key={g.key} message={g.message} botName={c.bot?.name ?? null} />))}
          {messages.length === 0 ? <Empty title="Sin mensajes todavía" /> : null}
        </div>
      </CommentActionsProvider>

      {canWrite ? (
        <div className="composer">
          <div className="bar" style={{ position: 'relative' }}>
            {pickerOpen ? (
              <div className="picker">
                {pickerMatches.map((q, i) => (
                  <button key={q.id} className={i === 0 ? 'active' : ''} onClick={() => applyQuick(q)}>
                    <span className="sc">/{q.shortcut}</span> · {q.title}
                    <div className="small muted truncate">{q.body}</div>
                  </button>
                ))}
              </div>
            ) : null}
            <div className="tools">
              <input ref={fileRef} type="file" hidden onChange={(e) => sendFile(e.target.files?.[0])} accept={isIg ? 'image/*,video/*,audio/*,.pdf' : 'image/*,video/*,audio/*,.pdf,.doc,.docx,.xls,.xlsx'} />
              <Button variant="ghost" size="icon" className="icon" onClick={() => fileRef.current?.click()} disabled={!windowOpen || sending} title="Adjuntar archivo"><I.clip /></Button>
              {!isIg ? <Button variant="ghost" className="icon" onClick={() => setShowTemplates(true)} title="Enviar plantilla"><I.template /></Button> : null}
              <Button variant="ghost" className="icon" onClick={() => setDraft('/')} title="Respuestas rápidas (escribe /)"><I.bolt /></Button>
            </div>
            <textarea
              id="composer"
              ref={textRef}
              className="textarea"
              rows={1}
              placeholder={windowOpen ? (isIg ? 'Responde en Instagram…' : 'Escribe un mensaje… ( / para respuestas rápidas )') : isIg ? 'Ventana de 24 h cerrada' : 'Ventana cerrada: usa una plantilla'}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={onKey}
              disabled={!windowOpen || sending}
            />
            <Button id="send-btn" variant="primary" onClick={sendText} disabled={!windowOpen || !draft.trim()} loading={sending}><I.send /><span className="send-label"> Enviar</span></Button>
          </div>
        </div>
      ) : null}

      {showTemplates ? <TemplatePicker onClose={() => setShowTemplates(false)} onSend={sendTemplate} contact={c.contact} integrationId={c.integration?.id ?? null} /> : null}
      {showTraces ? <AgentTracesModal conversationId={c.id} onClose={() => setShowTraces(false)} /> : null}
    </>
  );
}

/* ========================================================================== */
function ContactPanel({ conversation: c, notes, users, hasBots, mobile = false, onClose, onClear, onDelete, onUpdate, onToggleBot, onContactUpdate, onNoteAdded }) {
  const { user } = useAuth();
  const toast = useToast();
  const canWrite = hasRole(user, 'agent');
  const [name, setName] = useState(c.contact?.name ?? '');
  const [tag, setTag] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);

  useEffect(() => { setName(c.contact?.name ?? ''); }, [c.contact?.id, c.contact?.name]);

  async function saveName() {
    if (name === (c.contact?.name ?? '')) return;
    try {
      const updated = await patch(`/api/contacts/${c.contact.id}`, { name: name.trim() });
      onContactUpdate(updated);
      toast('Nombre guardado');
    } catch (err) { toast(err.message, { error: true }); }
  }
  async function addTag() {
    const t = tag.trim().toLowerCase();
    if (!t) return;
    const tags = Array.from(new Set([...(c.contact.tags ?? []), t]));
    const updated = await patch(`/api/contacts/${c.contact.id}`, { tags });
    onContactUpdate(updated);
    setTag('');
  }
  async function removeTag(t) {
    const tags = (c.contact.tags ?? []).filter((x) => x !== t);
    const updated = await patch(`/api/contacts/${c.contact.id}`, { tags });
    onContactUpdate(updated);
  }
  // Botón "Compartir número" de WhatsApp (REQUEST_CONTACT_INFO) para clientes sin número visible.
  async function requestPhone() {
    setAsking(true);
    try {
      await post(`/api/conversations/${c.id}/messages`, {
        type: 'interactive',
        keepBotActive: true,
        interactive: { type: 'request_contact_info', body: { text: '¿Nos compartes tu número de celular? Así podemos llamarte o confirmar tu pedido. Toca el botón 👇' }, action: { name: 'request_contact_info' } },
      });
      toast('Le enviamos el botón para compartir su número');
    } catch (err) { toast(err.message, { error: true }); } finally { setAsking(false); }
  }
  async function addNote() {
    if (!note.trim()) return;
    setBusy(true);
    try {
      const created = await post(`/api/conversations/${c.id}/notes`, { body: note.trim() });
      onNoteAdded(created);
      setNote('');
    } catch (err) { toast(err.message, { error: true }); } finally { setBusy(false); }
  }

  return (
    <aside className="pane contact-panel">
      {mobile ? (
        <div className="pane-head">
          <div className="row">
            <button className="btn ghost icon" onClick={onClose} aria-label="Volver al chat"><I.back /></button>
            <h2>Info del contacto</h2>
          </div>
        </div>
      ) : null}
      <div className="pane-scroll">
        <div className="section" style={{ alignItems: 'center', textAlign: 'center' }}>
          <Avatar name={c.contact?.name || c.contact?.username || c.contact?.waId} size="lg" src={c.contact?.avatarUrl} channel={c.channel} />
          {canWrite ? (
            <input className="input" style={{ textAlign: 'center', fontWeight: 600 }} value={name} placeholder="Nombre del contacto" onChange={(e) => setName(e.target.value)} onBlur={saveName} onKeyDown={(e) => e.key === 'Enter' && e.target.blur()} />
          ) : (
            <strong>{c.contact?.name || 'Sin nombre'}</strong>
          )}
          {c.channel === 'instagram' ? (
            c.contact?.username ? <a className="small" href={`https://instagram.com/${c.contact.username}`} target="_blank" rel="noreferrer">@{c.contact.username}</a> : <span className="small faint">Usuario de Instagram</span>
          ) : isPhoneId(c.contact?.waId) ? (
            <>
              <a className="mono small" href={`https://wa.me/${c.contact?.waId}`} target="_blank" rel="noreferrer">{fmtPhone(c.contact?.waId)}</a>
              {c.contact?.username ? <span className="small faint">@{c.contact.username}</span> : null}
            </>
          ) : (
            <>
              <span className="mono small">{c.contact?.username ? `@${c.contact.username}` : 'Cliente con nombre de usuario'}</span>
              <span className="tiny faint" style={{ maxWidth: 240 }}>Escribe con su nombre de usuario de WhatsApp y no muestra su número. El bot y tu equipo le responden igual.</span>
              {canWrite ? <Button size="sm" variant="ghost" loading={asking} onClick={requestPhone} title="Le llega un botón de WhatsApp para compartir su número con un toque">Pedir su número</Button> : null}
            </>
          )}
          {!mobile ? <button className="btn ghost sm" onClick={onClose}>Ocultar panel</button> : null}
        </div>

        {c.channel === 'instagram' ? <InstagramProfile contact={c.contact} /> : null}

        <div className="section">
          <h4>Etiquetas</h4>
          <div className="chips">
            {(c.contact?.tags ?? []).map((t) => (
              <Tag key={t} name={t} onRemove={canWrite ? removeTag : undefined} />
            ))}
            {(c.contact?.tags ?? []).length === 0 ? <span className="small faint">Sin etiquetas</span> : null}
          </div>
          {canWrite ? (
            <div className="row">
              <input className="input" placeholder="Nueva etiqueta" value={tag} onChange={(e) => setTag(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && addTag()} />
              <Button size="sm" onClick={addTag}><I.plus /></Button>
            </div>
          ) : null}
        </div>

        <div className="section">
          <h4>Conversación</h4>
          <label className="field"><span className="label">Estado</span>
            <select className="select" value={c.status} disabled={!canWrite} onChange={(e) => onUpdate({ status: e.target.value })}>
              {Object.entries(CONV_STATUS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </label>
          <label className="field"><span className="label">Etapa del embudo</span>
            <select className="select" value={c.pipelineStage} disabled={!canWrite} onChange={(e) => onUpdate({ pipelineStage: e.target.value })}>
              {Array.from(new Set([...STAGES, c.pipelineStage])).map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </label>
          {users.length ? (
            <label className="field"><span className="label">Asignada a</span>
              <select className="select" value={c.assignedUser?.id ?? ''} onChange={(e) => onUpdate({ assignedUserId: e.target.value || null })}>
                <option value="">Sin asignar</option>
                {/* Solo quienes administran el número de este chat (el superadmin siempre). */}
                {users.filter((u) => !u.integrationIds || (c.integration && u.integrationIds.includes(c.integration.id)) || u.id === c.assignedUser?.id).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
              </select>
            </label>
          ) : null}
          <div className="row between">
            <span className="small">Bot activo</span>
            <Switch on={c.botActive} onChange={onToggleBot} disabled={!canWrite} />
          </div>
          {!hasBots ? <p className="tiny faint">Solo aplica a chatbots conectados por el Bot Gateway.</p> : null}
          {c.botPausedUntil && !c.botActive ? <p className="tiny faint">En pausa por intervención humana. Se reactiva solo a las {fmtTime(c.botPausedUntil)} si nadie escribe antes; cada mensaje reinicia la cuenta.</p> : null}
        </div>

        <div className="section">
          <h4>Atendido por</h4>
          <ChannelTag bot={c.bot} integration={c.integration} />
          {c.integration ? (
            <p className="tiny faint" style={{ margin: '6px 0 0' }}>
              {c.bot ? `Chatbot ${c.bot.name} · ` : 'Sin chatbot por Bot Gateway · '}número <span className="mono">{c.integration.displayPhoneNumber}</span>{c.integration.verifiedName ? ` (${c.integration.verifiedName})` : ''}
            </p>
          ) : (
            <p className="tiny faint" style={{ margin: '6px 0 0' }}>Sin número asignado: no se puede responder desde el CRM.</p>
          )}
        </div>

        <div className="section">
          <h4>Atención</h4>
          {c.attention ? <AttentionBadge attention={c.attention} /> : <span className="small faint">Nadie ha respondido todavía</span>}
          {c.attentionAt ? <p className="tiny faint" style={{ margin: 0 }}>{ATTENTION[c.attention]?.hint} · {fmtDateTime(c.attentionAt)}</p> : null}
        </div>

        <div className="section">
          <h4>Ventana de 24 h</h4>
          {c.withinServiceWindow ? (
            <p className="small"><Badge tone="ok">abierta</Badge> hasta {fmtDateTime(c.windowExpiresAt)}</p>
          ) : (
            <p className="small"><Badge tone="warn">cerrada</Badge> último mensaje del cliente: {fmtDateTime(c.lastInboundAt)}</p>
          )}
          {c.channel === 'instagram' ? <p className="tiny faint" style={{ margin: 0 }}>Instagram no tiene plantillas: fuera de las 24 h solo se pueden responder comentarios{c.humanAgentWindow ? ' (o, como persona, hasta 7 días con Human Agent)' : ''}.</p> : null}
        </div>

        <div className="section">
          <h4>Notas internas</h4>
          {canWrite ? (
            <div className="col">
              <textarea className="textarea" style={{ minHeight: 60 }} placeholder="Solo las ve tu equipo" value={note} onChange={(e) => setNote(e.target.value)} />
              <Button size="sm" onClick={addNote} loading={busy} disabled={!note.trim()}>Guardar nota</Button>
            </div>
          ) : null}
          {notes.map((n) => (
            <div key={n.id} className="note">
              {n.body}
              <div className="by">{n.user?.name} · {fmtDateTime(n.createdAt)}</div>
            </div>
          ))}
          {notes.length === 0 ? <span className="small faint">Sin notas</span> : null}
        </div>

        {canWrite ? (
          <div className="section">
            <button type="button" className="panel-action" onClick={onClear}><I.broom /> Vaciar chat</button>
            <button type="button" className="panel-action danger" onClick={onDelete}><I.trash /> Eliminar chat</button>
          </div>
        ) : null}
      </div>
    </aside>
  );
}

/* ========================================================================== */
/** Tarjeta "Perfil de Instagram" del panel de contacto (como en Business Suite). */
function InstagramProfile({ contact }) {
  const p = contact?.profile ?? {};
  const fmt = (n) => (n == null ? null : new Intl.NumberFormat('es-CO', { notation: n >= 10000 ? 'compact' : 'standard' }).format(n));
  return (
    <div className="section ig-profile">
      <h4><ChannelIcon channel="instagram" size={13} /> Perfil de Instagram</h4>
      {contact?.username ? <a href={`https://instagram.com/${contact.username}`} target="_blank" rel="noreferrer" className="small">@{contact.username} · Ver perfil</a> : <span className="small faint">Sin @usuario visible</span>}
      <div className="ig-stats">
        {p.followerCount != null ? <span><strong>{fmt(p.followerCount)}</strong> seguidores</span> : null}
        {p.followsBusiness != null ? <span className={`badge ${p.followsBusiness ? 'ok' : ''}`}>{p.followsBusiness ? 'Te sigue' : 'No te sigue'}</span> : null}
        {p.businessFollows ? <span className="badge">Lo sigues</span> : null}
        {p.verified ? <span className="badge info">Verificado</span> : null}
      </div>
      {p.followerCount == null && p.followsBusiness == null ? <p className="tiny faint" style={{ margin: 0 }}>Instagram no compartió más datos de este perfil.</p> : null}
    </div>
  );
}

/** Responder un comentario de Instagram: en público (debajo del comentario) o por DM (una vez). */
function CommentReplyModal({ comment, initialPrivate = false, contact, onClose, onSend }) {
  const [isPrivate, setPrivate] = useState(initialPrivate);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const c = comment.content?.comment ?? {};
  const privateUsed = Boolean(comment.content?.privateReplyAt);
  async function submit() {
    if (!text.trim()) return;
    setBusy(true);
    try { await onSend({ text: text.trim(), isPrivate }); } catch (err) { toast(err.message, { error: true }); } finally { setBusy(false); }
  }
  return (
    <Modal title="Responder comentario" onClose={onClose} footer={<><Button onClick={onClose}>Cancelar</Button><Button variant="primary" loading={busy} disabled={!text.trim()} onClick={submit}>{isPrivate ? <><I.lock /> Enviar por DM</> : <><I.reply /> Publicar respuesta</>}</Button></>}>
      <div className="quote">
        <div className="tiny faint">{contact?.username ? `@${contact.username}` : 'Cliente'} comentó:</div>
        <div>{c.text ?? comment.text}</div>
      </div>
      <div className="seg" role="radiogroup" aria-label="Tipo de respuesta">
        <button type="button" className={!isPrivate ? 'on' : ''} onClick={() => setPrivate(false)}><I.reply /> En público</button>
        <button type="button" className={isPrivate ? 'on' : ''} onClick={() => !privateUsed && setPrivate(true)} disabled={privateUsed}><I.lock /> Por DM (privado)</button>
      </div>
      <p className="tiny faint" style={{ margin: 0 }}>{isPrivate ? 'Le llega como mensaje directo y abre la conversación. Instagram permite una sola respuesta privada por comentario y hasta 7 días después.' : 'Se publica debajo del comentario y la ven todos.'}</p>
      <textarea className="textarea" rows={4} autoFocus placeholder={isPrivate ? 'Hola, te escribimos por aquí…' : 'Gracias por comentar…'} value={text} maxLength={1000} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit(); }} />
    </Modal>
  );
}

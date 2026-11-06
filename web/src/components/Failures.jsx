import React, { useEffect, useMemo, useState } from 'react';
import { Link } from '../router.jsx';
import { get, post, patch } from '../api.js';
import { useToast } from '../store.jsx';
import { Badge, Button, Chips, Loading, fmtDateTime, fmtTime, fmtFull } from './ui.jsx';
import { GroupedBars, HBars } from './Charts.jsx';
import { I } from './Icons.jsx';

/**
 * Fallas de los chatbots (v3.4).
 *  · FailureCard: tarjeta roja dentro de la conversación (bandeja), con el log y el mensaje que no salió.
 *  · FailuresTab: Analítica → Fallas: grupos de fallas, ocurrencias y análisis con IA (causa raíz + solución).
 */

const GRAVEDAD = { baja: { label: 'baja', tone: '' }, media: { label: 'media', tone: 'warn' }, alta: { label: 'alta', tone: 'crit' }, critica: { label: 'crítica', tone: 'crit' } };
const STATUS = { open: 'abierta', resolved: 'resuelta', ignored: 'ignorada' };
export const failureLink = (groupId) => `/analytics?tab=fallas&falla=${groupId}`;

function contextLines(ctx) {
  if (!ctx || typeof ctx !== 'object') return [];
  const LABEL = { event: 'Evento', step: 'Paso', to: 'Cliente', tipoMensaje: 'Mensaje del cliente', texto: 'Texto del cliente', entrada: 'Mensaje del cliente', http: 'HTTP', url: 'URL', subcodigo: 'Subcódigo', type: 'Tipo', etapa: 'Etapa', endpoint: 'Endpoint', status: 'HTTP', messageType: 'Tipo de mensaje', inbound: 'Mensaje del cliente', funcion: 'Función', handler: 'Función' };
  return Object.entries(ctx)
    .filter(([, v]) => v != null && v !== '')
    .slice(0, 8)
    .map(([k, v]) => [LABEL[k] ?? k, k === 'entrada' && typeof v === 'object' ? entradaText(v) : typeof v === 'object' ? JSON.stringify(v).slice(0, 200) : String(v).slice(0, 200)]);
}

/** Mensaje del cliente que el bot estaba atendiendo (lo manda reportarFallas.js). */
function entradaText(e) {
  const TIPO = { text: 'texto', interactive: 'botón / formulario', image: 'imagen', order: 'pedido del catálogo', audio: 'audio', location: 'ubicación' };
  const extra = e.texto ? `"${e.texto}"` : e.boton ? `botón ${e.boton}` : e.flow ? 'respuesta de un Flow' : e.pedido ?? '';
  return `${TIPO[e.tipo] ?? e.tipo ?? '?'}${extra ? ` · ${extra}` : ''}`;
}

/** Tarjeta de falla dentro del hilo de la bandeja. */
export function FailureCard({ failure: f }) {
  const [open, setOpen] = useState(false);
  const ctx = contextLines(f.context);
  return (
    <div className={`failure-card ${f.severity === 'warning' ? 'warn' : ''}`} role="alert" data-failure={f.id}>
      <div className="failure-head">
        <span className="failure-icon" aria-hidden="true">⚠️</span>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div className="failure-kicker">{f.sourceLabel}{f.botName ? ` · ${f.botName}` : ''}{f.code ? <> · <code>{f.code}</code></> : null}</div>
          <div className="failure-title">{f.title}</div>
          {f.location ? <div className="tiny faint">en <code>{f.location}</code></div> : null}
        </div>
        <span className="tiny faint" title={fmtFull(f.createdAt)}>{fmtTime(f.createdAt)}</span>
      </div>
      {f.pendingPreview ? <div className="failure-pending small"><strong>Mensaje que no le llegó al cliente:</strong> {f.pendingPreview}</div> : null}
      {ctx.length ? <div className="failure-ctx tiny">{ctx.map(([k, v]) => <span key={k}><b>{k}:</b> {v}</span>)}</div> : null}
      <div className="row wrap" style={{ gap: 8, marginTop: 6 }}>
        {f.detail || f.pendingMessage ? <button type="button" className="linklike tiny" onClick={() => setOpen((v) => !v)}>{open ? 'Ocultar log' : 'Ver log del error'}</button> : null}
        {f.groupId ? <Link className="tiny" to={failureLink(f.groupId)}>Ver causa y solución (IA){f.group?.count > 1 ? ` · ${f.group.count} veces` : ''}</Link> : null}
      </div>
      {open ? (
        <div className="failure-log">
          {f.detail ? <pre>{f.detail}</pre> : null}
          {f.pendingMessage ? <><div className="tiny faint">Mensaje completo que se debía enviar:</div><pre>{JSON.stringify(f.pendingMessage, null, 2)}</pre></> : null}
        </div>
      ) : null}
    </div>
  );
}

function KPI({ value, label, detail, tone }) {
  return <div className="kpi"><span className="v" style={tone ? { color: `var(--${tone})` } : undefined}>{value}</span><span className="k">{label}</span>{detail ? <span className="d">{detail}</span> : null}</div>;
}

const RANGES = [{ value: 1, label: '24 h' }, { value: 7, label: '7 días' }, { value: 30, label: '30 días' }];
const STATUS_CHIPS = [{ value: 'open', label: 'Abiertas' }, { value: 'resolved', label: 'Resueltas' }, { value: 'ignored', label: 'Ignoradas' }, { value: 'all', label: 'Todas' }];

/** Analítica → Fallas. */
export function FailuresTab({ initialGroupId = null }) {
  const toast = useToast();
  const [days, setDays] = useState(7);
  const [status, setStatus] = useState('open');
  const [botId, setBotId] = useState('');
  const [summary, setSummary] = useState(null);
  const [groups, setGroups] = useState(null);
  const [selected, setSelected] = useState(initialGroupId);
  const range = useMemo(() => { const to = new Date(); return { from: new Date(to.getTime() - days * 86400000).toISOString(), to: to.toISOString() }; }, [days]);
  const qs = `from=${range.from}&to=${range.to}${botId ? `&botId=${botId}` : ''}`;

  const load = () => {
    get(`/api/failures/summary?${qs}`).then(setSummary).catch((e) => toast(e.message, { error: true }));
    get(`/api/failures/groups?${qs}&status=${status}`).then((d) => setGroups(d.items)).catch((e) => { toast(e.message, { error: true }); setGroups([]); });
  };
  useEffect(() => { setGroups(null); load(); }, [qs, status]);
  useEffect(() => { if (initialGroupId) setSelected(initialGroupId); }, [initialGroupId]);

  const t = summary?.totals;
  return (
    <div className="col" style={{ gap: 16 }}>
      <div className="row wrap between" style={{ gap: 10 }}>
        <div className="row wrap" style={{ gap: 8 }}>
          <Chips value={days} onChange={setDays} items={RANGES} />
          {summary?.byBot?.length > 1 || botId ? (
            <select className="select" style={{ width: 'auto', minWidth: 200 }} value={botId} onChange={(e) => setBotId(e.target.value)} aria-label="Chatbot">
              <option value="">Todos los chatbots</option>
              {(summary?.byBot ?? []).filter((b) => b.botId).map((b) => <option key={b.botId} value={b.botId}>{b.name}</option>)}
            </select>
          ) : null}
        </div>
        <Button size="sm" onClick={load}><I.refresh /> Actualizar</Button>
      </div>

      {!summary ? <Loading label="Revisando fallas…" /> : (
        <>
          <div className="kpis">
            <KPI value={t.errors} label="Fallas" tone={t.errors ? 'crit' : undefined} detail={`${t.events - t.errors} avisos`} />
            <KPI value={t.openGroups} label="Problemas abiertos" detail="fallas distintas sin resolver" />
            <KPI value={t.undelivered} label="Mensajes sin entregar" detail="el cliente no recibió la respuesta" />
            <KPI value={t.conversationsAffected} label="Clientes afectados" />
            <KPI value={t.botsAffected} label="Chatbots con fallas" />
          </div>
          {t.events ? (
            <div className="ana-grid">
              <div className="card pad"><h3 style={{ marginTop: 0 }}>Fallas por día</h3><GroupedBars data={summary.byDay} keys={['errors', 'warnings']} colors={['var(--crit)', 'var(--warn)']} /><div className="row" style={{ gap: 16, marginTop: 6 }}><span className="small"><i className="swatch" style={{ background: 'var(--crit)' }} /> fallas</span><span className="small"><i className="swatch" style={{ background: 'var(--warn)' }} /> avisos</span></div></div>
              <div className="card pad"><h3 style={{ marginTop: 0 }}>Dónde fallan</h3><HBars rows={summary.bySource} color="var(--crit)" /><h3 style={{ marginTop: 14 }}>Por chatbot</h3><HBars rows={summary.byBot.map((b) => ({ label: b.name, count: b.count }))} color="var(--viz-2)" /></div>
            </div>
          ) : null}
        </>
      )}

      <div className="card pad">
        <div className="row wrap between" style={{ gap: 8, marginBottom: 10 }}>
          <h3 style={{ margin: 0 }}>Problemas detectados</h3>
          <Chips value={status} onChange={setStatus} items={STATUS_CHIPS} />
        </div>
        {groups === null ? <Loading /> : groups.length === 0 ? (
          <p className="small faint" style={{ margin: 0 }}>{status === 'open' ? '✅ Sin fallas abiertas en este periodo. Tus chatbots están respondiendo bien.' : 'No hay fallas con este filtro.'}</p>
        ) : (
          <div className="failure-list">
            {groups.map((g) => (
              <button type="button" key={g.id} className={`failure-row ${selected === g.id ? 'on' : ''}`} onClick={() => setSelected(selected === g.id ? null : g.id)}>
                <span className="row wrap" style={{ gap: 6 }}>
                  <Badge tone={g.severity === 'warning' ? 'warn' : 'crit'}>{g.count}×</Badge>
                  {g.analysis?.gravedad ? <Badge tone={GRAVEDAD[g.analysis.gravedad]?.tone}>{GRAVEDAD[g.analysis.gravedad]?.label}</Badge> : null}
                  {g.status !== 'open' ? <Badge>{STATUS[g.status]}</Badge> : null}
                  <span className="tiny faint">{g.botName ?? 'Sin chatbot'} · {g.sourceLabel}</span>
                </span>
                <strong className="failure-row-title">{g.analysis?.titulo || g.title}</strong>
                <span className="tiny faint">Última vez {fmtDateTime(g.lastSeenAt)}{g.code ? ` · ${g.code}` : ''}{g.analysis ? ' · analizada con IA' : ''}{g.analysisStale ? ' (hay ocurrencias nuevas)' : ''}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {selected ? <FailureDetail id={selected} aiAvailable={summary?.aiAvailable} onChange={load} onClose={() => setSelected(null)} /> : null}
    </div>
  );
}

function FailureDetail({ id, aiAvailable, onChange, onClose }) {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [analysis, setAnalysis] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setData(null); setAnalysis(null);
    get(`/api/failures/groups/${id}`).then((d) => { setData(d); setAnalysis(d.group.analysis ?? null); }).catch((e) => { toast(e.message, { error: true }); onClose(); });
  }, [id]);

  async function analyze(force = false) {
    setBusy(true);
    try { const r = await post(`/api/failures/groups/${id}/analyze`, { force }); setAnalysis(r.analysis); onChange(); } catch (err) { toast(err.message, { error: true }); } finally { setBusy(false); }
  }
  async function setStatus(status) {
    try { await patch(`/api/failures/groups/${id}`, { status }); toast(status === 'resolved' ? 'Marcada como resuelta: si vuelve a pasar, se reabre sola' : status === 'ignored' ? 'Falla ignorada' : 'Falla reabierta'); setData((d) => ({ ...d, group: { ...d.group, status } })); onChange(); } catch (err) { toast(err.message, { error: true }); }
  }
  // Primera vez que se abre una falla sin análisis: se analiza sola.
  useEffect(() => { if (data && !data.group.analysis && !busy) analyze(false); }, [data?.group?.id]);

  if (!data) return <div className="card pad"><Loading /></div>;
  const g = data.group;
  const grav = GRAVEDAD[analysis?.gravedad];
  return (
    <div className="card pad failure-detail" id="failure-detail">
      <div className="row between wrap" style={{ gap: 8 }}>
        <div style={{ minWidth: 0 }}>
          <div className="tiny faint">{g.botName ?? 'Sin chatbot'} · {g.sourceLabel}{g.code ? ` · ${g.code}` : ''} · {g.count} {g.count === 1 ? 'vez' : 'veces'} · desde {fmtDateTime(g.firstSeenAt)}</div>
          <h3 style={{ margin: '4px 0 0' }}>{analysis?.titulo || g.title}</h3>
        </div>
        <span className="row" style={{ gap: 6 }}>
          {g.status === 'open'
            ? <><Button size="sm" variant="primary" onClick={() => setStatus('resolved')}><I.check /> Ya lo resolví</Button><Button size="sm" onClick={() => setStatus('ignored')}>Ignorar</Button></>
            : <Button size="sm" onClick={() => setStatus('open')}>Reabrir</Button>}
          <Button size="sm" onClick={onClose} aria-label="Cerrar detalle"><I.close /></Button>
        </span>
      </div>

      <div className="failure-ai">
        <div className="row between wrap" style={{ gap: 8 }}>
          <span className="row" style={{ gap: 8 }}><strong>Diagnóstico {analysis?.provider === 'reglas' ? 'automático' : 'con IA'}</strong>{grav ? <Badge tone={grav.tone}>gravedad {grav.label}</Badge> : null}{analysis?.responsable ? <Badge>{analysis.responsable}</Badge> : null}</span>
          <Button size="sm" loading={busy} onClick={() => analyze(true)}><I.refresh /> {analysis ? 'Volver a analizar' : 'Analizar con IA'}</Button>
        </div>
        {busy && !analysis ? <Loading label="La IA está leyendo el log…" /> : !analysis ? <p className="small faint">{aiAvailable ? 'Pulsa "Analizar con IA".' : 'Sin clave de IA en el servidor: se usa el diagnóstico automático.'}</p> : (
          <div className="col" style={{ gap: 10, marginTop: 8 }}>
            {analysis.aviso ? <div className="callout warn small">{analysis.aviso}</div> : null}
            <section><h4>Qué pasó</h4><p className="small">{analysis.explicacion}</p></section>
            <section><h4>Causa raíz</h4><p className="small">{analysis.causaRaiz}</p></section>
            {analysis.impacto ? <section><h4>Impacto</h4><p className="small">{analysis.impacto}</p></section> : null}
            <section><h4>Cómo solucionarlo</h4><ol className="small failure-steps">{(analysis.pasos ?? []).map((p, i) => <li key={i}>{p}</li>)}</ol></section>
            {analysis.codigo ? <section><div className="row between"><h4>Código corregido</h4><Button size="sm" onClick={() => navigator.clipboard?.writeText(analysis.codigo).then(() => toast('Código copiado'))}>Copiar</Button></div><pre className="failure-code">{analysis.codigo}</pre></section> : null}
            {analysis.prevencion ? <section><h4>Para que no vuelva a pasar</h4><p className="small">{analysis.prevencion}</p></section> : null}
            <div className="tiny faint">{analysis.provider === 'reglas' ? 'Diagnóstico por reglas' : `Analizado con ${analysis.model ?? analysis.provider}`}{analysis.generadoEn ? ` · ${fmtDateTime(analysis.generadoEn)}` : ''}{analysis.cached ? ' · guardado' : ''} · Revisa los pasos antes de aplicarlos.</div>
          </div>
        )}
      </div>

      <h4 style={{ margin: '16px 0 6px' }}>Ocurrencias recientes</h4>
      <div className="col" style={{ gap: 8 }}>
        {data.events.map((e) => (
          <div key={e.id} className="failure-occ">
            <div className="row between wrap" style={{ gap: 6 }}>
              <span className="tiny">{fmtDateTime(e.createdAt)}{e.location ? <> · <code>{e.location}</code></> : null}</span>
              {e.conversationId ? <Link className="tiny" to={`/inbox/${e.conversationId}`}>Abrir conversación</Link> : null}
            </div>
            {e.pendingPreview ? <div className="small"><strong>No se envió:</strong> {e.pendingPreview}</div> : null}
            <details><summary className="tiny">Log y datos</summary>{e.detail ? <pre>{e.detail}</pre> : null}{e.context ? <pre>{JSON.stringify(e.context, null, 2)}</pre> : null}{e.pendingMessage ? <pre>{JSON.stringify(e.pendingMessage, null, 2)}</pre> : null}</details>
          </div>
        ))}
      </div>
    </div>
  );
}

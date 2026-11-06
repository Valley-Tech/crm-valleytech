import React, { useEffect, useMemo, useRef, useState } from 'react';
import { get, post } from '../api.js';
import { useAuth, useToast, hasRole } from '../store.jsx';
import { Badge, Button, Chips, Loading, Tabs, fmtDuration, fmtDateTime, numberLabel } from '../components/ui.jsx';
import { LineArea, GroupedBars, HBars, Heatmap, StackedBar } from '../components/Charts.jsx';
import { I } from '../components/Icons.jsx';
import { FailuresTab } from '../components/Failures.jsx';
import { useRouter } from '../router.jsx';

/**
 * Analítica de negocio (BMC): pedidos y productos, clientes y satisfacción,
 * operación del chatbot, estadísticas de Meta y asistente de IA.
 */
const RANGES = [{ value: 7, label: '7 días' }, { value: 30, label: '30 días' }, { value: 90, label: '90 días' }];
const cop = (n) => `$${Math.round(Number(n) || 0).toLocaleString('es-CO')}`;
const pct = (n) => (n == null ? '—' : `${Math.round(n * 100)}%`);
const num = (n) => (n == null ? '—' : Math.round(n).toLocaleString('es-CO'));
const INTENT = { pedido: 'Pedido', reserva: 'Reserva', consulta_precio: 'Consulta de precio', consulta_producto: 'Consulta de producto', soporte: 'Soporte', queja: 'Queja', saludo: 'Saludo', otro: 'Otro' };
const OUTCOME = { compra: 'Compra', pedido: 'Pedido', reserva: 'Reserva', resuelto: 'Resuelto', sin_respuesta: 'Sin respuesta', abandonado: 'Abandonado', derivado: 'Pasó a asesor', otro: 'Otro' };

function KPI({ value, label, detail, tone }) {
  return <div className="kpi"><span className="v" style={tone ? { color: `var(--${tone})` } : undefined}>{value}</span><span className="k">{label}</span>{detail ? <span className="d">{detail}</span> : null}</div>;
}

/** Markdown mínimo (negritas, listas, títulos) para las respuestas del asistente. */
function Md({ text }) {
  const html = useMemo(() => {
    const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const lines = esc(text ?? '').split('\n');
    let out = ''; let inList = false;
    for (const raw of lines) {
      const line = raw.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
      if (/^\s*[-*•]\s+/.test(line)) { if (!inList) { out += '<ul>'; inList = true; } out += `<li>${line.replace(/^\s*[-*•]\s+/, '')}</li>`; continue; }
      if (inList) { out += '</ul>'; inList = false; }
      if (/^#{1,4}\s/.test(line)) out += `<h4>${line.replace(/^#{1,4}\s/, '')}</h4>`;
      else if (line.trim()) out += `<p>${line}</p>`;
    }
    if (inList) out += '</ul>';
    return out;
  }, [text]);
  return <div className="ana-md small" dangerouslySetInnerHTML={{ __html: html }} />;
}

export default function Analytics() {
  const { user } = useAuth();
  const toast = useToast();
  const [days, setDays] = useState(30);
  const [numbers, setNumbers] = useState([]);
  const [numberId, setNumberId] = useState('');
  const { search, navigate } = useRouter();
  const params = useMemo(() => new URLSearchParams(search), [search]);
  const canFailures = hasRole(user, 'admin'); // Fallas (IA): solo Administrador y SuperAdmin
  const [tab, setTabState] = useState(() => (params.get('tab') === 'fallas' && canFailures ? 'fallas' : 'resumen'));
  const falla = params.get('falla');
  // Enlace directo desde la bandeja: /analytics?tab=fallas&falla=<id>
  useEffect(() => { if (params.get('tab') === 'fallas' && canFailures) setTabState('fallas'); }, [params, canFailures]);
  const setTab = (t) => { setTabState(t); if (search) navigate('/analytics', { replace: true }); };
  const [data, setData] = useState(null);
  const [meta, setMeta] = useState(null);
  const range = useMemo(() => { const to = new Date(); return { from: new Date(to.getTime() - days * 86400000).toISOString(), to: to.toISOString() }; }, [days]);
  const qs = `from=${range.from}&to=${range.to}${numberId ? `&integrationId=${numberId}` : ''}`;

  useEffect(() => { get('/api/inbox/channels').then((d) => setNumbers(d.items)).catch(() => {}); }, []);
  useEffect(() => {
    setData(null); setMeta(null);
    get(`/api/analytics/overview?${qs}`).then(setData).catch((e) => toast(e.message, { error: true }));
    get(`/api/analytics/meta?${qs}`).then(setMeta).catch(() => setMeta({ items: [], totals: null }));
  }, [qs, toast]);

  const daily = useMemo(() => data?.sales?.ordersByDay ?? [], [data]);

  return (
    <>
      <div className="row wrap between" style={{ gap: 10, marginBottom: 12 }}>
        {tab === 'fallas' ? <span /> : <div className="row wrap" style={{ gap: 8 }}>
          <Chips value={days} onChange={setDays} items={RANGES} />
          {numbers.length > 1 ? (
            <select className="select" value={numberId} onChange={(e) => setNumberId(e.target.value)}>
              <option value="">Todos mis números</option>
              {numbers.map((n) => <option key={n.id} value={n.id}>{numberLabel(n)}</option>)}
            </select>
          ) : null}
        </div>}
        <Tabs value={tab} onChange={setTab} items={[{ value: 'resumen', label: 'Resumen' }, { value: 'ventas', label: 'Ventas y productos' }, { value: 'clientes', label: 'Clientes y satisfacción' }, { value: 'meta', label: 'Meta' }, { value: 'ia', label: 'Asistente IA' }, ...(canFailures ? [{ value: 'fallas', label: 'Fallas (IA)' }] : [])]} />
      </div>

      {tab === 'fallas' ? <FailuresTab initialGroupId={falla} /> : !data ? <Loading label="Calculando…" /> : (
        <>
          {tab === 'resumen' ? <Resumen data={data} meta={meta} daily={daily} /> : null}
          {tab === 'ventas' ? <Ventas data={data} daily={daily} /> : null}
          {tab === 'clientes' ? <Clientes data={data} qs={qs} canRun={hasRole(user, 'owner')} /> : null}
          {tab === 'meta' ? <MetaTab meta={meta} /> : null}
          {tab === 'ia' ? <Asistente range={range} numberId={numberId} aiAvailable={data.aiAvailable} /> : null}
        </>
      )}
    </>
  );
}

function Resumen({ data, meta, daily }) {
  const h = data.headline;
  const delta = h.conversationsDelta;
  return (
    <>
      <div className="kpis" style={{ marginBottom: 16 }}>
        <KPI value={num(h.conversations)} label="Conversaciones" detail={delta == null ? 'sin periodo anterior' : `${delta >= 0 ? '▲' : '▼'} ${pct(Math.abs(delta))} vs periodo anterior`} />
        <KPI value={num(h.orders)} label="Pedidos del catálogo" detail={h.revenue ? `${cop(h.revenue)} · ticket ${cop(h.avgTicket)}` : 'sin pedidos del catálogo'} />
        <KPI value={h.sentimentAvg ? `${h.sentimentAvg.toFixed(1)} / 5` : '—'} label="Satisfacción (IA)" detail={`${num(h.insightsCount)} chats analizados`} />
        <KPI value={pct(h.botShare)} label="Respondido por el bot" detail={`${pct(h.handoffRate)} de chats con asesor`} />
        <KPI value={h.firstBotSeconds != null ? fmtDuration(h.firstBotSeconds) : '—'} label="1.ª respuesta del bot" detail={h.firstHumanSeconds != null ? `asesor: ${fmtDuration(h.firstHumanSeconds)}` : 'sin respuestas de asesor'} />
        <KPI value={num(h.contactsNew)} label="Clientes nuevos" detail={`${num(h.contactsActive)} activos en el periodo`} />
      </div>
      <div className="ana-grid">
        <div className="card pad"><h3 style={{ marginTop: 0 }}>Ingresos por día (pedidos del catálogo)</h3><LineArea data={daily} valueKey="revenue" format={(v) => cop(v)} ariaLabel="Ingresos por día" /></div>
        <div className="card pad"><h3 style={{ marginTop: 0 }}>Cuándo te escriben</h3><p className="small muted" style={{ marginTop: 0 }}>Mensajes recibidos por día y hora (hora de Colombia). Úsalo para turnos y promociones.</p><Heatmap cells={data.heatmap} /></div>
        <div className="card pad"><h3 style={{ marginTop: 0 }}>Quién responde</h3><StackedBar parts={[{ label: 'Chatbot', value: data.bySource.bot }, { label: 'Asesores', value: data.bySource.agent }, { label: 'Otros', value: data.bySource.other }]} colors={['var(--viz-1)', 'var(--viz-2)', 'var(--viz-3)']} /><p className="tiny faint" style={{ marginTop: 10 }}>Mensajes enviados en el periodo. Un bot alto con buena satisfacción es la meta; si sube la intervención humana, revisa las "preguntas sin respuesta".</p></div>
        <div className="card pad"><h3 style={{ marginTop: 0 }}>Embudo</h3><HBars rows={data.stages.map((s) => ({ label: s.stage, count: s.count }))} /></div>
        <div className="card pad"><h3 style={{ marginTop: 0 }}>Lo que más piden (según la IA)</h3><HBars rows={data.ai.mentionedProducts} color="var(--viz-1)" /><p className="tiny faint" style={{ marginTop: 8 }}>Productos o platos mencionados en las conversaciones analizadas, incluso cuando el pedido no pasa por el catálogo de WhatsApp.</p></div>
        <div className="card pad"><h3 style={{ marginTop: 0 }}>Meta · WhatsApp Manager</h3>{meta?.totals ? <div className="kpis"><KPI value={num(meta.totals.sent)} label="Enviados" /><KPI value={num(meta.totals.delivered)} label="Entregados" detail={meta.totals.sent ? pct(meta.totals.delivered / meta.totals.sent) : null} /><KPI value={num(meta.totals.conversations)} label="Conversaciones facturables" /><KPI value={`US$ ${meta.totals.cost.toFixed(2)}`} label="Costo Meta" /></div> : <span className="small faint">{meta ? 'Sin datos de Meta para estos números.' : 'Consultando a Meta…'}</span>}</div>
      </div>
    </>
  );
}

function Ventas({ data, daily }) {
  const s = data.sales;
  return (
    <div className="ana-grid">
      <div className="card pad" style={{ gridColumn: '1 / -1' }}><h3 style={{ marginTop: 0 }}>Pedidos e ingresos por día</h3><GroupedBars data={daily} keys={['orders']} colors={['var(--viz-1)']} /><div className="row" style={{ gap: 16, marginTop: 6 }}><span className="small"><i className="swatch" style={{ background: 'var(--viz-1)' }} /> pedidos por día</span><span className="small faint">Total {num(data.headline.orders)} pedidos · {cop(data.headline.revenue)}</span></div></div>
      <div className="card pad"><h3 style={{ marginTop: 0 }}>Más vendidos</h3>{s.topProducts.length ? <table className="table"><thead><tr><th>Producto</th><th>Unidades</th><th>Ingresos</th></tr></thead><tbody>{s.topProducts.map((p) => <tr key={p.id}><td>{p.name}{p.category ? <div className="tiny faint">{p.category}</div> : null}</td><td>{p.units}</td><td>{cop(p.revenue)}</td></tr>)}</tbody></table> : <span className="small faint">Aún no hay pedidos por el catálogo de WhatsApp en este periodo. Los pedidos que llegan por texto o formularios se ven en "Lo que más piden" (IA).</span>}</div>
      <div className="card pad"><h3 style={{ marginTop: 0 }}>Sin ventas en el periodo</h3><p className="small muted" style={{ marginTop: 0 }}>Productos de tu catálogo cargado en el CRM que nadie pidió. Candidatos a promoción, rotación o retiro.</p>{s.catalogSize ? (s.notSold.length ? <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>{s.notSold.map((p) => <li key={p.id}>{p.name}{p.category ? <span className="faint"> · {p.category}</span> : null}</li>)}</ul> : <span className="small faint">¡Todo el catálogo tuvo ventas!</span>) : <span className="small faint">Carga tu catálogo en Chatbots → IA y conocimiento → Catálogo de productos para ver qué no se vende.</span>}</div>
      <div className="card pad" style={{ gridColumn: '1 / -1' }}><h3 style={{ marginTop: 0 }}>Últimos pedidos del catálogo</h3>{s.orders.length ? <table className="table"><thead><tr><th>Fecha</th><th>Ítems</th><th>Total</th></tr></thead><tbody>{s.orders.slice(0, 15).map((o) => <tr key={o.id}><td>{fmtDateTime(o.at)}</td><td>{o.items}</td><td>{cop(o.total)}</td></tr>)}</tbody></table> : <span className="small faint">Sin pedidos del catálogo.</span>}</div>
      {data.campaigns.length ? <div className="card pad" style={{ gridColumn: '1 / -1' }}><h3 style={{ marginTop: 0 }}>Campañas</h3><table className="table"><thead><tr><th>Campaña</th><th>Enviados</th><th>Entrega</th><th>Lectura</th><th>Estado</th></tr></thead><tbody>{data.campaigns.map((c) => <tr key={c.id}><td>{c.name}</td><td>{c.sentCount}/{c.totalRecipients}</td><td>{pct(c.deliveryRate)}</td><td>{pct(c.readRate)}</td><td><Badge>{c.status}</Badge></td></tr>)}</tbody></table></div> : null}
    </div>
  );
}

function Clientes({ data, qs, canRun }) {
  const toast = useToast();
  const ai = data.ai;
  const [insights, setInsights] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = () => get(`/api/analytics/insights?${qs}`).then((d) => setInsights(d.items)).catch(() => setInsights([]));
  useEffect(() => { load(); }, [qs]);
  async function run() {
    setBusy(true);
    try { const r = await post('/api/analytics/insights/run', { limit: 30 }); toast(r.skipped ? r.skipped : `${r.done} conversaciones analizadas`); load(); } catch (err) { toast(err.message, { error: true }); } finally { setBusy(false); }
  }
  const maxDist = Math.max(1, ...ai.sentimentDist.map((d) => d.count));
  return (
    <div className="ana-grid">
      <div className="card pad">
        <div className="row between"><h3 style={{ margin: 0 }}>Satisfacción de clientes</h3>{canRun ? <Button size="sm" loading={busy} onClick={run} title="Analizar conversaciones recientes ahora"><I.refresh /> Analizar ahora</Button> : null}</div>
        <div className="row" style={{ gap: 16, alignItems: 'flex-end', marginTop: 10 }}>
          <div><div className="kpi"><span className="v">{ai.sentimentAvg ? ai.sentimentAvg.toFixed(1) : '—'}<span className="small faint"> / 5</span></span><span className="k">promedio</span><span className="d">{ai.analyzed} conversaciones leídas por la IA</span></div></div>
          <div style={{ flex: 1 }}><div className="sent-bar" role="img" aria-label="Distribución de satisfacción">{ai.sentimentDist.map((d) => <div key={d.score} style={{ height: `${(d.count / maxDist) * 100}%` }} title={`${d.score} estrellas: ${d.count}`} />)}</div><div className="row between tiny faint"><span>1 ★ muy insatisfecho</span><span>5 ★ muy satisfecho</span></div></div>
        </div>
        <p className="tiny faint" style={{ marginTop: 10 }}>La IA lee cada conversación terminada (cada hora) y estima la satisfacción final del cliente, su intención y si quedó algo sin responder. No envía nada al cliente.</p>
      </div>
      <div className="card pad"><h3 style={{ marginTop: 0 }}>Qué vienen a hacer</h3><HBars rows={ai.intents.map((i) => ({ label: INTENT[i.label] ?? i.label, count: i.count }))} color="var(--viz-2)" /><h3 style={{ marginTop: 14 }}>Cómo terminan</h3><HBars rows={ai.outcomes.map((i) => ({ label: OUTCOME[i.label] ?? i.label, count: i.count }))} color="var(--viz-3)" /></div>
      <div className="card pad"><h3 style={{ marginTop: 0 }}>Preguntas sin respuesta útil</h3><p className="small muted" style={{ marginTop: 0 }}>Agrega estas respuestas a la base de conocimiento de tu chatbot y la satisfacción sube.</p><HBars rows={ai.unanswered} color="var(--viz-3)" /></div>
      <div className="card pad"><h3 style={{ marginTop: 0 }}>Temas frecuentes</h3><HBars rows={ai.topics} color="var(--viz-1)" /></div>
      <div className="card pad" style={{ gridColumn: '1 / -1' }}><h3 style={{ marginTop: 0 }}>Últimas conversaciones leídas</h3>{insights === null ? <Loading /> : insights.length === 0 ? <span className="small faint">Todavía no hay lecturas. {canRun ? 'Pulsa "Analizar ahora" o espera al proceso de cada hora.' : ''}</span> : (
        <table className="table"><thead><tr><th>Cliente</th><th>Satisf.</th><th>Intención</th><th>Resultado</th><th>Resumen</th><th>Fecha</th></tr></thead><tbody>{insights.map((i) => <tr key={i.id}><td>{i.contact?.name ?? i.contact?.waId ?? '—'}</td><td>{i.sentiment ? `${i.sentiment} ★` : '—'}</td><td>{INTENT[i.intent] ?? i.intent ?? '—'}</td><td>{OUTCOME[i.outcome] ?? i.outcome ?? '—'}</td><td className="small">{i.summary}{i.unanswered?.length ? <div className="tiny" style={{ color: 'var(--crit)' }}>Sin responder: {i.unanswered.join(' · ')}</div> : null}</td><td className="small">{fmtDateTime(i.updatedAt)}</td></tr>)}</tbody></table>
      )}</div>
    </div>
  );
}

function MetaTab({ meta }) {
  if (!meta) return <Loading label="Consultando a Meta…" />;
  const CAT = { MARKETING: 'Marketing', UTILITY: 'Utilidad', AUTHENTICATION: 'Autenticación', SERVICE: 'Servicio', UNKNOWN: 'Otra' };
  const TYPE = { REGULAR: 'Pagas', FREE_TIER: 'Gratis (1.000/mes)', FREE_ENTRY_POINT: 'Gratis (punto de entrada)', UNKNOWN: 'Otra' };
  return (
    <div className="col" style={{ gap: 16 }}>
      <p className="small muted" style={{ margin: 0 }}>Las mismas estadísticas de WhatsApp Manager, por número: mensajes enviados y entregados por día, y conversaciones facturables por categoría con su costo en dólares según Meta.</p>
      {meta.items.length === 0 ? <div className="card pad"><span className="small faint">No hay números activos en tu alcance.</span></div> : null}
      {meta.items.map((m) => (
        <div className="card pad" key={m.integrationId}>
          <div className="row between wrap"><h3 style={{ margin: 0 }}>{m.displayPhoneNumber}</h3>{m.qualityRating ? <Badge tone={m.qualityRating === 'GREEN' ? 'ok' : m.qualityRating === 'YELLOW' ? 'warn' : 'crit'}>calidad {m.qualityRating}</Badge> : null}</div>
          {m.error ? <div className="callout warn small" style={{ marginTop: 10 }}>Meta no devolvió estadísticas: {m.error}</div> : (
            <>
              <div className="kpis" style={{ margin: '12px 0' }}><KPI value={num(m.sent)} label="Enviados" /><KPI value={num(m.delivered)} label="Entregados" detail={m.sent ? pct(m.delivered / m.sent) : null} /><KPI value={num(m.conversations)} label="Conversaciones" /><KPI value={`US$ ${m.cost.toFixed(2)}`} label="Costo" /><KPI value={m.messagingTier?.replace('TIER_', '') ?? '—'} label="Límite de envío" /></div>
              <GroupedBars data={m.daily} keys={['sent', 'delivered']} colors={['var(--viz-2)', 'var(--viz-1)']} />
              <div className="row" style={{ gap: 16, margin: '6px 0 12px' }}><span className="small"><i className="swatch" style={{ background: 'var(--viz-2)' }} /> enviados</span><span className="small"><i className="swatch" style={{ background: 'var(--viz-1)' }} /> entregados</span></div>
              <div className="ana-grid">
                <div><h4 style={{ margin: '0 0 6px' }}>Por categoría</h4><table className="table"><tbody>{m.byCategory.map((c) => <tr key={c.category}><td>{CAT[c.category] ?? c.category}</td><td>{c.conversations}</td><td>US$ {c.cost.toFixed(2)}</td></tr>)}</tbody></table></div>
                <div><h4 style={{ margin: '0 0 6px' }}>Por tipo</h4><table className="table"><tbody>{m.byType.map((c) => <tr key={c.type}><td>{TYPE[c.type] ?? c.type}</td><td>{c.conversations}</td><td>US$ {c.cost.toFixed(2)}</td></tr>)}</tbody></table></div>
              </div>
            </>
          )}
        </div>
      ))}
    </div>
  );
}

function Asistente({ range, numberId, aiAvailable }) {
  const toast = useToast();
  const [msgs, setMsgs] = useState([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState(null);
  const boxRef = useRef(null);
  useEffect(() => { if (boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight; }, [msgs]);
  const SUGGESTIONS = ['¿Qué productos se venden menos y qué hago con ellos?', '¿Cómo está la satisfacción de mis clientes y por qué?', '¿A qué horas debería tener más personal atendiendo?', '¿Qué preguntas no está respondiendo mi chatbot?', '¿Qué promoción me recomiendas esta semana?'];
  async function ask(q) {
    const question = (q ?? draft).trim();
    if (!question || busy) return;
    setMsgs((m) => [...m, { role: 'user', text: question }]); setDraft(''); setBusy(true);
    try { const r = await post('/api/analytics/ask', { question, from: range.from, to: range.to, integrationId: numberId || undefined }); setMsgs((m) => [...m, { role: 'ai', text: r.answer, model: r.model }]); } catch (err) { toast(err.message, { error: true }); setMsgs((m) => [...m, { role: 'ai', text: `⚠️ ${err.message}` }]); } finally { setBusy(false); }
  }
  async function makeReport() {
    setBusy(true);
    try { setReport(await post('/api/analytics/report', { from: range.from, to: range.to, integrationId: numberId || undefined })); } catch (err) { toast(err.message, { error: true }); } finally { setBusy(false); }
  }
  if (!aiAvailable) return <div className="card pad"><span className="small">Para usar el asistente, configura <code>GEMINI_API_KEY</code> o <code>ANTHROPIC_API_KEY</code> en el servidor.</span></div>;
  return (
    <div className="ana-grid">
      <div className="card pad col" style={{ gap: 10 }}>
        <h3 style={{ margin: 0 }}>Pregúntale a tus datos</h3>
        <p className="small muted" style={{ margin: 0 }}>El asistente solo usa las métricas de este periodo y las lecturas de tus conversaciones; no inventa cifras. Responde con recomendaciones accionables.</p>
        <div className="row wrap" style={{ gap: 6 }}>{SUGGESTIONS.map((s) => <button key={s} type="button" className="chip" onClick={() => ask(s)} disabled={busy}>{s}</button>)}</div>
        <div className="kb-play-box" ref={boxRef} style={{ minHeight: 220 }}>
          {msgs.length === 0 ? <span className="small faint">Elige una pregunta sugerida o escribe la tuya.</span> : msgs.map((m, i) => <div key={i} className={`msg ${m.role === 'user' ? 'outbound' : 'inbound'}`} style={{ maxWidth: '92%' }}>{m.role === 'ai' ? <Md text={m.text} /> : <div>{m.text}</div>}{m.model ? <div className="meta"><span>{m.model}</span></div> : null}</div>)}
          {busy ? <div className="msg inbound"><span className="spinner" /></div> : null}
        </div>
        <form className="row" style={{ gap: 8 }} onSubmit={(e) => { e.preventDefault(); ask(); }}>
          <input className="input" placeholder="Escribe tu pregunta…" value={draft} onChange={(e) => setDraft(e.target.value)} style={{ flex: 1 }} />
          <Button type="submit" variant="primary" loading={busy} disabled={!draft.trim()}><I.send /></Button>
        </form>
      </div>
      <div className="card pad col" style={{ gap: 10 }}>
        <div className="row between"><h3 style={{ margin: 0 }}>Informe del periodo</h3><Button size="sm" variant="primary" loading={busy} onClick={makeReport}>Generar informe</Button></div>
        <p className="small muted" style={{ margin: 0 }}>Lo bueno, lo que preocupa, ventas y productos, clientes y satisfacción, recomendaciones. Ideal para el cierre de mes.</p>
        {report ? <><Md text={report.report} /><div className="tiny faint">Generado con {report.model}</div><Button size="sm" onClick={() => navigator.clipboard?.writeText(report.report).then(() => toast('Informe copiado'))}>Copiar</Button></> : <span className="small faint">Aún no has generado el informe de este periodo.</span>}
      </div>
    </div>
  );
}

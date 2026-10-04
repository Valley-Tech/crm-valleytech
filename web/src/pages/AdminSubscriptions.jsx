import React, { useEffect, useState } from 'react';
import { get, patch, post } from '../api.js';
import { useToast } from '../store.jsx';
import { Badge, Button, Field, Loading, Modal, Chips, fmtDateTime } from '../components/ui.jsx';
import { I } from '../components/Icons.jsx';
import { SUB_STATUS } from './Billing.jsx';

/** SuperAdmin: clientes del sitio, su plan, estado, pagos y acciones (marcar pagado, extender, chatbot listo). */
const cop = (n) => `$${Math.round(n).toLocaleString('es-CO')}`;
const fmtDate = (d) => (d ? new Date(d).toLocaleDateString('es-CO') : '—');

export default function AdminSubscriptions() {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [plans, setPlans] = useState([]);
  const [filter, setFilter] = useState('');
  const [open, setOpen] = useState(null);
  const [editPlans, setEditPlans] = useState(false);

  const load = () => Promise.all([get('/api/admin/subscriptions'), get('/api/admin/plans')]).then(([d, p]) => { setData(d); setPlans(p.items); }).catch((e) => toast(e.message, { error: true }));
  useEffect(() => { load(); }, []);
  if (!data) return <Loading />;

  const items = data.items.filter((s) => !filter || s.status === filter);
  const t = data.totals;

  return (
    <>
      <div className="page-head">
        <div><h2 style={{ margin: 0 }}>Suscripciones</h2><p>Clientes que llegaron por el sitio. Cada uno es un usuario Dueño: conéctale su número (o deja que lo haga él) y créale su chatbot.</p></div>
        <div className="row" style={{ gap: 8 }}>
          <MailTest />
          <Button onClick={() => setEditPlans(true)}><I.settings /> Planes y precios</Button>
        </div>
      </div>
      <div className="kpis">
        <div className="kpi"><div className="tiny faint">MRR (activas + prueba)</div><strong>{cop(t.mrr)} COP</strong></div>
        {['trialing', 'active', 'past_due', 'suspended', 'cancelled'].map((k) => <div className="kpi" key={k}><div className="tiny faint">{SUB_STATUS[k].label}</div><strong>{t[k] ?? 0}</strong></div>)}
      </div>
      <Chips value={filter} onChange={setFilter} items={[{ value: '', label: 'Todas' }, ...Object.entries(SUB_STATUS).map(([value, v]) => ({ value, label: v.label }))]} />

      <div className="card">
        {!items.length ? <div className="empty"><h3>Sin suscripciones{filter ? ' en este estado' : ' todavía'}</h3></div> : (
          <table className="table">
            <thead><tr><th>Negocio</th><th>Contacto</th><th>Plan</th><th>Estado</th><th>Periodo</th><th>Onboarding</th><th>Tarjeta</th><th /></tr></thead>
            <tbody>
              {items.map((s) => {
                const st = SUB_STATUS[s.status] ?? {};
                const ob = s.onboarding ?? {};
                return (
                  <tr key={s.id}>
                    <td><strong>{s.businessName}</strong><div className="tiny faint">{fmtDate(s.createdAt)}</div></td>
                    <td>{s.user?.name}<div className="tiny faint">{s.customerEmail}{s.customerPhone ? ` · ${s.customerPhone}` : ''}</div></td>
                    <td>{s.plan.name}<div className="tiny faint">{cop(s.plan.priceCop)}/mes</div></td>
                    <td><Badge tone={st.tone}>{st.label}</Badge>{s.cancelAtPeriodEnd ? <div className="tiny faint">cancela al final</div> : null}{s.lastChargeError ? <div className="tiny" style={{ color: 'var(--crit)' }}>{s.lastChargeError}</div> : null}</td>
                    <td className="small">{s.status === 'trialing' ? `prueba hasta ${fmtDate(s.trialEndsAt)}` : `hasta ${fmtDate(s.currentPeriodEnd)}`}</td>
                    <td className="small">
                      <div>{ob.metaConnected ? '✅' : '⬜'} Meta</div>
                      <div>{ob.botRequest ? '✅' : '⬜'} Solicitud</div>
                      <div>{ob.botReady ? '✅' : '⬜'} Chatbot listo</div>
                    </td>
                    <td className="small">{s.card ? `${s.card.brand ?? ''} ···${s.card.last4}` : <span className="faint">sin tarjeta</span>}</td>
                    <td><Button size="sm" onClick={() => setOpen(s)}>Gestionar</Button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {data.pendingCheckouts?.length ? (
        <div className="card pad">
          <h3 style={{ marginTop: 0 }}>Registros sin terminar</h3>
          <p className="small muted">Personas que empezaron en el sitio y no completaron el pago o la creación de usuario. Un buen momento para escribirles.</p>
          <table className="table">
            <thead><tr><th>Negocio</th><th>Contacto</th><th>Plan</th><th>Modo</th><th>Estado</th><th>Creado</th></tr></thead>
            <tbody>{data.pendingCheckouts.map((c) => <tr key={c.id}><td>{c.businessName}</td><td>{c.contactName}<div className="tiny faint">{c.email}{c.phone ? ` · ${c.phone}` : ''}</div></td><td>{c.plan}</td><td>{c.mode === 'trial' ? 'prueba' : 'pago'}</td><td><Badge tone={c.status === 'paid' ? 'ok' : ''}>{c.status === 'paid' ? 'pagado, sin usuario' : 'pendiente de pago'}</Badge></td><td className="small">{fmtDateTime(c.createdAt)}</td></tr>)}</tbody>
          </table>
        </div>
      ) : null}

      {open ? <ManageModal sub={open} plans={plans} onClose={() => setOpen(null)} onChanged={(s) => { setOpen(s); load(); }} /> : null}
      {editPlans ? <PlansModal plans={plans} onClose={() => setEditPlans(false)} onChanged={load} /> : null}
    </>
  );
}

/** Diagnóstico de correo (Brevo): envía una prueba y muestra la respuesta tal cual. */
function MailTest() {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState(null);
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  useEffect(() => { if (open) get('/api/admin/mail/status').then((st) => { setStatus(st); setTo((t) => t || st.notifyEmail || ''); }).catch((e) => toast(e.message, { error: true })); }, [open]);
  async function send() {
    setBusy(true);
    try { const r = await post('/api/admin/mail/test', to ? { to } : {}); setResult(r); setStatus(r.status); } catch (err) { toast(err.message, { error: true }); } finally { setBusy(false); }
  }
  return (
    <>
      <Button onClick={() => setOpen(true)}>Probar correo</Button>
      {open ? (
        <Modal title="Correo transaccional (Brevo)" onClose={() => setOpen(false)}>
          {!status ? <Loading /> : (
            <div className="col" style={{ gap: 10 }}>
              <div className="small">
                <div>Configurado: <Badge tone={status.configured ? 'ok' : 'crit'}>{status.configured ? 'sí' : 'no'}</Badge></div>
                <div>Remitente: <span className="mono">{status.from ?? '—'}</span> ({status.fromName})</div>
                <div>Avisos internos a: <span className="mono">{status.notifyEmail ?? '— (NOTIFY_EMAIL vacío)'}</span></div>
                {status.lastAt ? <div style={{ marginTop: 6 }}>Último envío {fmtDateTime(status.lastAt)} a <span className="mono">{(status.lastTo ?? []).join(', ')}</span>: {status.lastResult?.ok ? <Badge tone="ok">enviado</Badge> : <Badge tone="crit">{status.lastResult?.error ?? status.lastResult?.skipped ?? 'sin resultado'}</Badge>}{status.lastResult?.hint ? <div className="tiny" style={{ color: 'var(--crit)', marginTop: 4 }}>{status.lastResult.hint}</div> : null}</div> : <div className="faint" style={{ marginTop: 6 }}>Aún no se ha intentado enviar ningún correo desde este arranque.</div>}
              </div>
              <Field label="Enviar prueba a"><input className="input" type="email" value={to} onChange={(e) => setTo(e.target.value)} placeholder="tu@correo.com" /></Field>
              <div className="row end"><Button variant="primary" loading={busy} onClick={send}>Enviar correo de prueba</Button></div>
              {result ? (
                <div className={`callout ${result.result?.ok ? 'ok' : 'warn'} small`}>
                  {result.result?.ok ? <>Brevo aceptó el correo (id {result.result.messageId}). Revisa la bandeja y la carpeta Spam de {result.to}.</> : <><strong>Brevo lo rechazó:</strong> {result.result?.error ?? result.result?.skipped}{result.result?.hint ? <div style={{ marginTop: 4 }}>{result.result.hint}</div> : null}</>}
                </div>
              ) : null}
              <p className="tiny faint" style={{ margin: 0 }}>Con un remitente de Gmail, Google puede dejar el correo en Spam ("No conforme" en Brevo). La solución definitiva es un dominio propio autenticado en Brevo.</p>
            </div>
          )}
        </Modal>
      ) : null}
    </>
  );
}

function ManageModal({ sub, plans, onClose, onChanged }) {
  const toast = useToast();
  const [detail, setDetail] = useState(null);
  const [form, setForm] = useState({ planCode: sub.plan.code, status: sub.status, notes: sub.notes ?? '', extendDays: '' });
  const [busy, setBusy] = useState(false);
  useEffect(() => { get(`/api/admin/subscriptions/${sub.id}`).then((d) => setDetail(d.subscription)).catch(() => {}); }, [sub.id]);

  async function save(extra = {}) {
    setBusy(true);
    try {
      const body = { ...extra };
      if (form.planCode !== sub.plan.code) body.planCode = form.planCode;
      if (form.status !== sub.status) body.status = form.status;
      if (form.notes !== (sub.notes ?? '')) body.notes = form.notes;
      if (form.extendDays) body.extendDays = Number(form.extendDays);
      const r = await patch(`/api/admin/subscriptions/${sub.id}`, body);
      onChanged(r.subscription); setDetail(r.subscription); toast('Suscripción actualizada');
    } catch (err) { toast(err.message, { error: true }); } finally { setBusy(false); }
  }
  async function charge() {
    setBusy(true);
    try { const r = await post(`/api/admin/subscriptions/${sub.id}/charge`); onChanged(r.subscription); setDetail(r.subscription); toast(r.subscription.status === 'active' ? 'Cobro aprobado' : `Cobro no aprobado: ${r.subscription.lastChargeError ?? ''}`); } catch (err) { toast(err.message, { error: true }); } finally { setBusy(false); }
  }
  const ob = (detail ?? sub).onboarding ?? {};
  const br = ob.botRequest;

  return (
    <Modal title={`${sub.businessName} · ${sub.user?.email ?? ''}`} onClose={onClose} wide>
      <div className="row wrap" style={{ gap: 16, alignItems: 'flex-start' }}>
        <div className="col" style={{ gap: 10, flex: 1, minWidth: 280 }}>
          <div className="row wrap" style={{ gap: 10 }}>
            <Field label="Plan"><select className="select" value={form.planCode} onChange={(e) => setForm((f) => ({ ...f, planCode: e.target.value }))}>{plans.map((p) => <option key={p.code} value={p.code}>{p.name} · {cop(p.priceCop)}</option>)}</select></Field>
            <Field label="Estado"><select className="select" value={form.status} onChange={(e) => setForm((f) => ({ ...f, status: e.target.value }))}>{Object.entries(SUB_STATUS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}</select></Field>
            <Field label="Extender (días)" hint="p. ej. pago en efectivo"><input className="input" type="number" min={1} max={366} value={form.extendDays} onChange={(e) => setForm((f) => ({ ...f, extendDays: e.target.value }))} style={{ width: 100 }} /></Field>
          </div>
          <Field label="Notas internas"><textarea className="textarea" rows={3} value={form.notes} onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))} /></Field>
          <div className="row wrap" style={{ gap: 8 }}>
            <Button variant="primary" loading={busy} onClick={() => save()}>Guardar</Button>
            {!ob.botReady ? <Button loading={busy} onClick={() => save({ botReady: true })}><I.check /> Marcar chatbot listo</Button> : <Button loading={busy} onClick={() => save({ botReady: false })}>Quitar "chatbot listo"</Button>}
            {sub.card ? <Button loading={busy} onClick={charge}>Cobrar ahora a la tarjeta</Button> : null}
          </div>
          <div className="small muted">Usuario: {sub.user?.name} · rol Dueño. Para conectarle el número o crear su chatbot: <strong>Números de WhatsApp</strong> → asignar al usuario, y <strong>Chatbots</strong> → nuevo con ese número.</div>
        </div>
        <div className="col" style={{ gap: 10, flex: 1, minWidth: 280 }}>
          <h4 style={{ margin: 0 }}>Solicitud de chatbot</h4>
          {!br ? <span className="small faint">El cliente todavía no la envía.</span> : (
            <div className="small col" style={{ gap: 4 }}>
              <div><strong>Tipo:</strong> {br.businessType} · <strong>Tono:</strong> {br.tone}</div>
              <div><strong>Objetivos:</strong> {(br.goals ?? []).join(', ') || '—'}</div>
              <div><strong>Web:</strong> {br.website || '—'} · <strong>Menú:</strong> {br.menuUrl || '—'} · <strong>Horario:</strong> {br.hours || '—'}</div>
              <div style={{ whiteSpace: 'pre-wrap' }}><strong>Descripción:</strong> {br.description}</div>
              <div className="tiny faint">Enviada {fmtDateTime(ob.botRequestedAt)}</div>
            </div>
          )}
          <h4 style={{ margin: '8px 0 0' }}>Uso</h4>
          {detail?.usage ? <div className="small">{Object.entries(detail.usage).map(([k, v]) => <span key={k} style={{ marginRight: 10 }}>{k}: <strong>{v.used}</strong>{v.limit ? `/${v.limit}` : ''}</span>)}</div> : <span className="spinner" />}
          <h4 style={{ margin: '8px 0 0' }}>Pagos</h4>
          {detail?.payments?.length ? <div className="small col" style={{ gap: 2 }}>{detail.payments.map((p) => <div key={p.id}>{fmtDate(p.paidAt ?? p.createdAt)} · {p.amountLabel} · {p.description ?? p.kind} · <Badge tone={p.status === 'approved' ? 'ok' : p.status === 'pending' ? 'info' : 'crit'}>{p.status}</Badge></div>)}</div> : <span className="small faint">Sin pagos.</span>}
        </div>
      </div>
    </Modal>
  );
}

function PlansModal({ plans, onClose, onChanged }) {
  const toast = useToast();
  const [rows, setRows] = useState(plans.map((p) => ({ ...p, features: (p.features ?? []).join('\n'), limitsText: JSON.stringify(p.limits) })));
  const [busy, setBusy] = useState(false);
  const set = (code, k, v) => setRows((r) => r.map((p) => (p.code === code ? { ...p, [k]: v } : p)));
  async function save(p) {
    setBusy(true);
    try {
      let limits;
      try { limits = JSON.parse(p.limitsText); } catch { throw new Error('Límites: JSON inválido'); }
      await patch(`/api/admin/plans/${p.code}`, { name: p.name, tagline: p.tagline || null, priceCop: Number(p.priceCop), setupFeeCop: Number(p.setupFeeCop), trialDays: Number(p.trialDays), features: p.features.split('\n').map((s) => s.trim()).filter(Boolean), highlight: Boolean(p.highlight), active: Boolean(p.active), limits });
      toast(`Plan ${p.name} guardado`); onChanged();
    } catch (err) { toast(err.message, { error: true }); } finally { setBusy(false); }
  }
  return (
    <Modal title="Planes y precios (en COP)" onClose={onClose} wide>
      <p className="small muted">Lo que cambies aquí se refleja de inmediato en el sitio y en los nuevos cobros. Las suscripciones existentes conservan su plan.</p>
      <div className="col" style={{ gap: 14 }}>
        {rows.map((p) => (
          <div key={p.code} className="card pad col" style={{ gap: 8 }}>
            <div className="row wrap" style={{ gap: 8 }}>
              <Field label="Código"><input className="input mono" value={p.code} disabled style={{ width: 100 }} /></Field>
              <Field label="Nombre"><input className="input" value={p.name} onChange={(e) => set(p.code, 'name', e.target.value)} style={{ width: 140 }} /></Field>
              <Field label="Mensualidad COP"><input className="input" type="number" value={p.priceCop} onChange={(e) => set(p.code, 'priceCop', e.target.value)} style={{ width: 130 }} /></Field>
              <Field label="Setup único COP"><input className="input" type="number" value={p.setupFeeCop} onChange={(e) => set(p.code, 'setupFeeCop', e.target.value)} style={{ width: 130 }} /></Field>
              <Field label="Días de prueba"><input className="input" type="number" value={p.trialDays} onChange={(e) => set(p.code, 'trialDays', e.target.value)} style={{ width: 90 }} /></Field>
              <label className="checkbox small"><input type="checkbox" checked={Boolean(p.highlight)} onChange={(e) => set(p.code, 'highlight', e.target.checked)} /> Recomendado</label>
              <label className="checkbox small"><input type="checkbox" checked={Boolean(p.active)} onChange={(e) => set(p.code, 'active', e.target.checked)} /> Activo</label>
            </div>
            <Field label="Frase"><input className="input" value={p.tagline ?? ''} onChange={(e) => set(p.code, 'tagline', e.target.value)} /></Field>
            <div className="row wrap" style={{ gap: 8 }}>
              <Field label="Características (una por línea)"><textarea className="textarea" rows={5} value={p.features} onChange={(e) => set(p.code, 'features', e.target.value)} style={{ minWidth: 320 }} /></Field>
              <Field label="Límites (JSON)" hint="numbers, users, bots, contacts, conversationsPerMonth, ai, campaigns"><textarea className="textarea mono" rows={5} value={p.limitsText} onChange={(e) => set(p.code, 'limitsText', e.target.value)} style={{ minWidth: 320 }} /></Field>
            </div>
            <div className="row end"><Button variant="primary" loading={busy} onClick={() => save(p)}>Guardar {p.name}</Button></div>
          </div>
        ))}
      </div>
    </Modal>
  );
}

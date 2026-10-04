import React, { useEffect, useState } from 'react';
import { get, post } from '../api.js';
import { useToast, useAuth } from '../store.jsx';
import { Badge, Button, Loading, Confirm, fmtDateTime } from '../components/ui.jsx';
import WompiCard from '../components/WompiCard.jsx';

/** Suscripción del cliente del SaaS: plan, estado, tarjeta, pagos, cancelar/reactivar. */
export const SUB_STATUS = {
  trialing: { label: 'Prueba gratis', tone: 'info' },
  active: { label: 'Activa', tone: 'ok' },
  past_due: { label: 'Pago pendiente', tone: 'warn' },
  suspended: { label: 'Pausada', tone: 'crit' },
  cancelled: { label: 'Cancelada', tone: '' },
};
const cop = (n) => `$${Math.round(n).toLocaleString('es-CO')}`;
const fmtDate = (d) => (d ? new Date(d).toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric' }) : '—');

export default function Billing() {
  const toast = useToast();
  const { refreshBilling } = useAuth();
  const [data, setData] = useState(null);
  const [card, setCard] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = () => get('/api/billing/me').then((d) => { setData(d); refreshBilling?.(); }).catch((e) => toast(e.message, { error: true }));
  useEffect(() => { load(); }, []);

  if (!data) return <Loading />;
  const s = data.subscription;
  const st = SUB_STATUS[s.status] ?? SUB_STATUS.active;
  const u = s.usage ?? {};

  async function payNow() {
    setBusy(true);
    try { const r = await post('/api/billing/pay-now'); window.location.href = r.url; } catch (err) { toast(err.message, { error: true }); setBusy(false); }
  }
  async function saveCard(tok) {
    const r = await post('/api/billing/card', tok);
    setData((d) => ({ ...d, subscription: r.subscription }));
    setCard(false);
    toast(r.subscription.status === 'active' ? 'Tarjeta guardada y suscripción al día' : 'Tarjeta guardada');
    refreshBilling?.();
  }
  async function cancel() {
    setBusy(true);
    try { const r = await post('/api/billing/cancel'); setData((d) => ({ ...d, subscription: r.subscription })); setConfirm(false); toast('Cancelación programada'); } catch (err) { toast(err.message, { error: true }); } finally { setBusy(false); }
  }
  async function resume() {
    try { const r = await post('/api/billing/resume'); setData((d) => ({ ...d, subscription: r.subscription })); toast('Suscripción reanudada'); } catch (err) { toast(err.message, { error: true }); }
  }

  const Usage = ({ label, item }) => (
    <div className="kpi">
      <div className="tiny faint">{label}</div>
      <div><strong>{item?.used ?? 0}</strong>{item?.limit ? <span className="muted"> / {item.limit.toLocaleString('es-CO')}</span> : null}</div>
      {item?.limit ? <div className="progress-bar" aria-hidden="true"><span style={{ width: `${Math.min(100, (item.used / item.limit) * 100)}%` }} /></div> : null}
    </div>
  );

  return (
    <div className="col" style={{ gap: 16, maxWidth: 960 }}>
      {['past_due', 'suspended'].includes(s.status) ? (
        <div className="callout warn" id="billing-alert">
          <strong>{s.status === 'suspended' ? 'Tu cuenta está pausada por falta de pago.' : 'No pudimos cobrar tu mensualidad.'}</strong>{' '}
          {s.lastChargeError ? `Motivo: ${s.lastChargeError}. ` : ''}
          {s.status === 'past_due' && s.graceUntil ? `Tienes hasta el ${fmtDate(s.graceUntil)} antes de que se pause. ` : ''}
          Paga ahora con cualquier medio o actualiza la tarjeta.
          <div className="row" style={{ gap: 8, marginTop: 10 }}>
            <Button variant="primary" loading={busy} onClick={payNow}>Pagar ahora</Button>
            <Button onClick={() => setCard(true)}>Actualizar tarjeta</Button>
          </div>
        </div>
      ) : null}

      <div className="card pad">
        <div className="row between wrap" style={{ gap: 10 }}>
          <div>
            <div className="row" style={{ gap: 8 }}><h2 style={{ margin: 0 }}>Plan {s.plan.name}</h2><Badge tone={st.tone}>{st.label}</Badge>{s.cancelAtPeriodEnd ? <Badge>termina al final del periodo</Badge> : null}</div>
            <div className="muted small" style={{ marginTop: 4 }}>{s.businessName} · {cop(s.plan.priceCop)} COP / mes{!s.setupFeePaid && s.plan.setupFeeCop ? ` + ${cop(s.plan.setupFeeCop)} de onboarding en el primer cobro` : ''}</div>
          </div>
          <div className="small" style={{ textAlign: 'right' }}>
            {s.status === 'trialing' ? <>Prueba gratis hasta el <strong>{fmtDate(s.trialEndsAt)}</strong><br /><span className="muted">ese día se hace el primer cobro</span></> : <>Periodo actual hasta el <strong>{fmtDate(s.currentPeriodEnd)}</strong><br /><span className="muted">{s.cancelAtPeriodEnd ? 'no se renovará' : s.card ? 'se renueva automáticamente' : 'te enviaremos el enlace de pago'}</span></>}
          </div>
        </div>
        <div className="kpis" style={{ marginTop: 16 }}>
          <Usage label="Números de WhatsApp" item={u.numbers} />
          <Usage label="Asesores" item={u.users} />
          <Usage label="Chatbots" item={u.bots} />
          <Usage label="Contactos" item={u.contacts} />
          <Usage label="Conversaciones / 30 días" item={u.conversationsPerMonth} />
        </div>
      </div>

      <div className="row wrap" style={{ gap: 16, alignItems: 'flex-start' }}>
        <div className="card pad" style={{ flex: 1, minWidth: 300 }}>
          <h3 style={{ marginTop: 0 }}>Método de pago</h3>
          {s.card ? <p className="small">Tarjeta <strong>{s.card.brand ?? ''}</strong> terminada en <span className="mono">{s.card.last4}</span>. Se cobra automáticamente cada mes.</p> : <p className="small muted">No tienes tarjeta guardada: cada mes te enviamos un enlace de Wompi para pagar con tarjeta, PSE, Nequi o Bancolombia.</p>}
          {card ? (
            <div style={{ marginTop: 10 }}>
              <WompiCard onToken={saveCard} submitLabel={s.card ? 'Reemplazar tarjeta' : 'Guardar tarjeta'} />
              <Button size="sm" style={{ marginTop: 8 }} onClick={() => setCard(false)}>Cancelar</Button>
            </div>
          ) : (
            <div className="row wrap" style={{ gap: 8 }}>
              <Button onClick={() => setCard(true)}>{s.card ? 'Cambiar tarjeta' : 'Guardar una tarjeta'}</Button>
              {s.status !== 'trialing' ? <Button onClick={payNow} loading={busy}>Pagar con otro medio</Button> : null}
            </div>
          )}
        </div>
        <div className="card pad" style={{ flex: 1, minWidth: 300 }}>
          <h3 style={{ marginTop: 0 }}>Tu plan</h3>
          <ul className="small" style={{ margin: '0 0 10px', paddingLeft: 18 }}>{(s.plan.features ?? []).map((f) => <li key={f}>{f}</li>)}</ul>
          <p className="tiny faint">¿Necesitas más números, asesores o Instagram/Messenger? Escríbenos y cambiamos tu plan sin perder nada.</p>
          <div className="row wrap" style={{ gap: 8 }}>
            <a className="btn" href="https://wa.me/573225435157?text=Hola%2C%20quiero%20cambiar%20mi%20plan%20de%20ValleyTech" target="_blank" rel="noreferrer">Hablar con ValleyTech</a>
            {s.cancelAtPeriodEnd ? <Button onClick={resume}>Reanudar suscripción</Button> : s.status !== 'cancelled' ? <Button variant="ghost" onClick={() => setConfirm(true)}>Cancelar suscripción</Button> : null}
          </div>
        </div>
      </div>

      <div className="card pad">
        <h3 style={{ marginTop: 0 }}>Pagos</h3>
        {!s.payments?.length ? <span className="small faint">Todavía no hay pagos.</span> : (
          <table className="table">
            <thead><tr><th>Fecha</th><th>Concepto</th><th>Monto</th><th>Medio</th><th>Estado</th><th>Referencia</th></tr></thead>
            <tbody>
              {s.payments.map((p) => (
                <tr key={p.id}><td>{fmtDateTime(p.paidAt ?? p.createdAt)}</td><td>{p.description ?? p.kind}</td><td>{p.amountLabel}</td><td>{p.method ?? '—'}</td><td><Badge tone={p.status === 'approved' ? 'ok' : p.status === 'pending' ? 'info' : 'crit'}>{{ approved: 'aprobado', pending: 'pendiente', declined: 'rechazado', voided: 'anulado', error: 'error' }[p.status] ?? p.status}</Badge></td><td className="mono tiny">{p.reference}</td></tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {confirm ? (
        <Confirm title="¿Cancelar la suscripción?" confirmLabel="Sí, cancelar al final del periodo" danger busy={busy} onConfirm={cancel} onClose={() => setConfirm(false)}>
          Tu chatbot y tu bandeja seguirán funcionando hasta el {fmtDate(s.currentPeriodEnd)}. Después la cuenta se pausa; tus chats y contactos se conservan 90 días por si vuelves.
        </Confirm>
      ) : null}
    </div>
  );
}

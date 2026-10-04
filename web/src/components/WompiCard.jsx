import React, { useEffect, useState } from 'react';
import { get } from '../api.js';
import { Button, Field } from './ui.jsx';

/**
 * Formulario de tarjeta que tokeniza directamente con Wompi desde el navegador
 * (el número de la tarjeta nunca pasa por el CRM). Devuelve el token y los
 * tokens de aceptación para crear la fuente de pago en el servidor.
 *
 * <WompiCard configUrl="/api/billing/wompi" onToken={({ cardToken, acceptanceToken, personalAuthToken, brand, last4 }) => …} />
 */
export default function WompiCard({ configUrl = '/api/billing/wompi', onToken, submitLabel = 'Guardar tarjeta', busy: outerBusy = false }) {
  const [cfg, setCfg] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ number: '', name: '', exp: '', cvc: '', accept: false });
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));

  useEffect(() => { get(configUrl).then(setCfg).catch((e) => setError(e.message)); }, [configUrl]);

  async function submit(e) {
    e.preventDefault();
    setError('');
    const number = form.number.replace(/\s+/g, '');
    const [mm, yy] = form.exp.split('/').map((s) => s.trim());
    if (!/^\d{13,19}$/.test(number)) return setError('Número de tarjeta inválido');
    if (!/^\d{2}$/.test(mm ?? '') || !/^\d{2}$/.test(yy ?? '')) return setError('Vencimiento en formato MM/AA');
    if (!/^\d{3,4}$/.test(form.cvc)) return setError('CVC inválido');
    if (!form.accept) return setError('Debes aceptar los términos de Wompi');
    setBusy(true);
    try {
      const res = await fetch(`${cfg.apiBase}/tokens/cards`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.publicKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ number, cvc: form.cvc, exp_month: mm, exp_year: yy, card_holder: form.name.trim() }),
      });
      const data = await res.json();
      if (!res.ok || !data?.data?.id) throw new Error(data?.error?.messages ? JSON.stringify(data.error.messages) : data?.error?.reason ?? 'Wompi rechazó la tarjeta');
      await onToken({ cardToken: data.data.id, acceptanceToken: cfg.acceptanceToken, personalAuthToken: cfg.personalAuthToken, brand: data.data.brand, last4: data.data.last_four });
      setForm({ number: '', name: '', exp: '', cvc: '', accept: false });
    } catch (err) {
      setError(err.message);
    } finally { setBusy(false); }
  }

  if (error && !cfg) return <div className="callout warn small">{error}</div>;
  if (!cfg) return <span className="spinner" />;

  return (
    <form className="col" style={{ gap: 10 }} onSubmit={submit} id="wompi-card">
      <Field label="Número de tarjeta"><input className="input mono" inputMode="numeric" autoComplete="cc-number" placeholder="4242 4242 4242 4242" value={form.number} onChange={set('number')} required /></Field>
      <Field label="Nombre en la tarjeta"><input className="input" autoComplete="cc-name" value={form.name} onChange={set('name')} required minLength={3} /></Field>
      <div className="row" style={{ gap: 10 }}>
        <Field label="Vence (MM/AA)"><input className="input mono" inputMode="numeric" autoComplete="cc-exp" placeholder="08/29" value={form.exp} onChange={set('exp')} required style={{ width: 110 }} /></Field>
        <Field label="CVC"><input className="input mono" inputMode="numeric" autoComplete="cc-csc" placeholder="123" value={form.cvc} onChange={set('cvc')} required style={{ width: 90 }} /></Field>
      </div>
      <label className="checkbox small">
        <input type="checkbox" checked={form.accept} onChange={set('accept')} /> Acepto el <a href={cfg.acceptancePermalink} target="_blank" rel="noreferrer">reglamento de Wompi</a>{cfg.personalAuthPermalink ? <> y la <a href={cfg.personalAuthPermalink} target="_blank" rel="noreferrer">autorización de datos personales</a></> : null}.
      </label>
      {error ? <div className="small" style={{ color: 'var(--crit)' }}>{error}</div> : null}
      <div className="row between">
        <span className="tiny faint">Pago seguro procesado por Wompi (Bancolombia). {cfg.env === 'sandbox' ? 'Modo pruebas.' : ''}</span>
        <Button type="submit" variant="primary" loading={busy || outerBusy}>{submitLabel}</Button>
      </div>
    </form>
  );
}

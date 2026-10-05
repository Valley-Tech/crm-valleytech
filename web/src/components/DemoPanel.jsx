import React, { useEffect, useState } from 'react';
import { get, post, patch } from '../api.js';
import { useToast } from '../store.jsx';
import { Badge, Button, Field, fmtDateTime } from './ui.jsx';
import { I } from './Icons.jsx';

/**
 * Chatbot demo del cliente del SaaS: elige un vertical, personaliza nombre,
 * horario, pagos y productos, y lo prueba desde su propio WhatsApp contra la
 * línea de demos de ValleyTech. Muestra la conversación en vivo.
 */
const cop = (n) => `$${Math.round(Number(n) || 0).toLocaleString('es-CO')}`;
const PAY_OPTIONS = ['Efectivo', 'Nequi', 'Daviplata', 'Tarjeta', 'PSE', 'Contraentrega', 'Transferencia'];

export default function DemoPanel({ compact = false }) {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [vertical, setVertical] = useState('restaurant');
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [transcript, setTranscript] = useState([]);

  const load = () => get('/api/demo').then((d) => {
    setData(d);
    if (d.demo) { setVertical(d.demo.vertical); setForm({ ...d.demo.profile, ownerPhone: d.demo.ownerPhone }); }
    else { const v = d.verticals.find((x) => x.code === 'restaurant'); setForm({ ...v.sample, ownerPhone: d.subscription?.phone ?? '' }); }
  }).catch((e) => toast(e.message, { error: true }));
  useEffect(() => { load(); }, []);

  // Conversación en vivo mientras el demo esté activo.
  useEffect(() => {
    if (!data?.demo || data.demo.status !== 'active') return undefined;
    const tick = () => get('/api/demo/transcript').then((d) => setTranscript(d.items)).catch(() => {});
    tick();
    const t = setInterval(tick, 5000);
    return () => clearInterval(t);
  }, [data?.demo?.id, data?.demo?.status]);

  if (!data || !form) return null;
  const { demo, verticals, line, available, subscription } = data;

  function pickVertical(code) {
    setVertical(code);
    const v = verticals.find((x) => x.code === code);
    setForm((f) => ({ ...v.sample, businessName: f.businessName || v.sample.businessName, ownerPhone: f.ownerPhone, address: f.address, hours: f.hours, description: f.description }));
  }
  const setItem = (i, k, v) => setForm((f) => ({ ...f, items: f.items.map((it, j) => (j === i ? { ...it, [k]: k === 'price' ? Number(v) : v } : it)) }));
  const addItem = () => setForm((f) => ({ ...f, items: [...f.items, { name: '', price: 0, category: f.categories?.[0] ?? 'General' }] }));
  const removeItem = (i) => setForm((f) => ({ ...f, items: f.items.filter((_, j) => j !== i) }));
  const togglePay = (p) => setForm((f) => ({ ...f, paymentMethods: f.paymentMethods.includes(p) ? f.paymentMethods.filter((x) => x !== p) : [...f.paymentMethods, p].slice(0, 6) }));

  const cleanProfile = () => ({
    businessName: form.businessName?.trim(),
    description: form.description ?? '',
    address: form.address ?? '',
    hours: form.hours ?? '',
    paymentMethods: form.paymentMethods ?? [],
    deliveryFee: Number(form.deliveryFee) || 0,
    tone: form.tone ?? 'Cercano y amable',
    items: (form.items ?? []).filter((i) => i.name?.trim()).map((i) => ({ id: i.id, name: i.name.trim(), price: Number(i.price) || 0, category: (i.category || 'General').trim(), description: i.description || undefined })),
    ownerPhone: form.ownerPhone,
  });

  async function activate() {
    setBusy(true);
    try { const r = await post('/api/demo', { vertical, profile: cleanProfile() }); setData((d) => ({ ...d, demo: r.demo })); setEditing(false); toast('¡Demo activado! Escríbele desde tu WhatsApp'); } catch (err) { toast(err.message, { error: true }); } finally { setBusy(false); }
  }
  async function save() {
    setBusy(true);
    try { const r = await patch('/api/demo', { profile: cleanProfile() }); setData((d) => ({ ...d, demo: r.demo })); setEditing(false); toast('Demo actualizado'); } catch (err) { toast(err.message, { error: true }); } finally { setBusy(false); }
  }

  if (!available) {
    return (
      <div className="card pad" id="demo-panel">
        <h3 style={{ marginTop: 0 }}>🤖 Chatbot demo</h3>
        <p className="small muted" style={{ margin: 0 }}>Muy pronto podrás probar un chatbot de ejemplo desde tu WhatsApp mientras conectamos el tuyo. {line ? '' : 'ValleyTech aún no ha habilitado la línea de demos.'} Si quieres verlo ya, escríbenos al +57 322 543 5157.</p>
      </div>
    );
  }

  const showForm = !demo || editing;

  return (
    <div className="card pad col" style={{ gap: 14 }} id="demo-panel">
      <div className="row between wrap" style={{ gap: 8 }}>
        <div>
          <h3 style={{ margin: 0 }}>🤖 {demo ? `Tu chatbot demo: ${demo.businessName}` : 'Prueba un chatbot demo ahora mismo'}</h3>
          <p className="small muted" style={{ margin: '4px 0 0' }}>{demo ? `${demo.verticalName} · activo hasta el ${new Date(demo.activeUntil).toLocaleDateString('es-CO')}` : 'Mientras conectas tu WhatsApp, prueba desde tu celular cómo atendería un chatbot a tus clientes: menú, pedidos, reservas y preguntas con IA. Solo te responde a ti.'}</p>
        </div>
        {demo ? <Badge tone={demo.status === 'active' ? 'ok' : 'crit'}>{demo.status === 'active' ? 'Activo' : demo.status === 'expired' ? 'Vencido' : 'Pausado'}</Badge> : null}
      </div>

      {demo && !editing ? (
        <div className="row wrap" style={{ gap: 16, alignItems: 'flex-start' }}>
          <div className="col" style={{ gap: 10, flex: 1, minWidth: 260 }}>
            <div className="callout ok">
              <strong>Escríbele "Hola" al {demo.line?.phone}</strong> desde tu WhatsApp <span className="mono">{demo.ownerPhone}</span>.
              <div className="row wrap" style={{ gap: 8, marginTop: 10 }}>
                {demo.line?.waLink ? <a className="btn primary" href={demo.line.waLink} target="_blank" rel="noreferrer">Abrir WhatsApp</a> : null}
                <Button onClick={() => setEditing(true)}><I.edit /> Editar negocio y productos</Button>
              </div>
            </div>
            <div className="small muted">Prueba a escribir: <em>"menú"</em>, <em>"quiero {demo.profile.items?.[0]?.name?.toLowerCase() ?? 'algo'}"</em>, <em>"¿hacen domicilios?"</em>{demo.vertical === 'restaurant' ? ', "reservar"' : ''} o cualquier pregunta: la IA responde con los datos de tu negocio.</div>
            <div className="small"><strong>{demo.stats.messages}</strong> mensajes · <strong>{demo.stats.orders.length}</strong> pedidos de prueba{demo.stats.orders.length ? ` · último ${demo.stats.orders.at(-1).code} por ${cop(demo.stats.orders.at(-1).total)}` : ''}</div>
            <p className="tiny faint" style={{ margin: 0 }}>Este demo usa un número de ValleyTech y datos de ejemplo que tú editas. Tu chatbot real se conecta a tu número y lo construimos con tu información cuando completes el paso 2.</p>
          </div>
          <div className="kb-play-box" style={{ flex: 1, minWidth: 260, maxHeight: 360 }} id="demo-transcript">
            {transcript.length === 0 ? <span className="small faint">Aquí verás la conversación en vivo cuando le escribas.</span> : transcript.map((m) => (
              <div key={m.id} className={`msg ${m.direction === 'inbound' ? 'outbound' : 'inbound'}`} style={{ maxWidth: '88%' }}>
                <div style={{ whiteSpace: 'pre-wrap' }}>{m.text}</div>
                <div className="meta"><span>{m.direction === 'inbound' ? 'Tú' : 'Chatbot'} · {fmtDateTime(m.createdAt)}</span></div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {showForm ? (
        <form className="col" style={{ gap: 12 }} onSubmit={(e) => { e.preventDefault(); (demo ? save : activate)(); }} id="demo-form">
          {!demo ? (
            <div className="grid cols-3" style={{ gap: 10 }}>
              {verticals.map((v) => (
                <button type="button" key={v.code} className={`card pad vertical-pick ${vertical === v.code ? 'on' : ''}`} onClick={() => pickVertical(v.code)}>
                  <div style={{ fontSize: '1.6rem' }}>{v.emoji}</div>
                  <strong>{v.name}</strong>
                  <div className="tiny faint">{v.code === 'restaurant' ? 'Carta, pedidos a domicilio, reservas' : v.code === 'store' ? 'Búsqueda de productos, carrito, domicilio' : 'Catálogo, tallas, carrito y seguimiento'}</div>
                </button>
              ))}
            </div>
          ) : null}
          <div className="row wrap" style={{ gap: 10 }}>
            <Field label="Nombre del negocio"><input className="input" value={form.businessName ?? ''} onChange={(e) => setForm((f) => ({ ...f, businessName: e.target.value }))} required minLength={2} /></Field>
            <Field label="Tu WhatsApp (con indicativo)" hint="Solo este número puede hablar con el demo"><input className="input mono" value={form.ownerPhone ?? ''} onChange={(e) => setForm((f) => ({ ...f, ownerPhone: e.target.value }))} placeholder="573001234567" required minLength={10} /></Field>
            <Field label="Costo de domicilio / envío"><input className="input" type="number" min={0} value={form.deliveryFee ?? 0} onChange={(e) => setForm((f) => ({ ...f, deliveryFee: e.target.value }))} style={{ width: 130 }} /></Field>
          </div>
          <div className="row wrap" style={{ gap: 10 }}>
            <Field label="Dirección"><input className="input" value={form.address ?? ''} onChange={(e) => setForm((f) => ({ ...f, address: e.target.value }))} placeholder="Calle 10 # 5-20" /></Field>
            <Field label="Horario"><input className="input" value={form.hours ?? ''} onChange={(e) => setForm((f) => ({ ...f, hours: e.target.value }))} placeholder="Lun–Dom 11 a. m. – 10 p. m." /></Field>
            <Field label="Tono"><select className="select" value={form.tone ?? 'Cercano y amable'} onChange={(e) => setForm((f) => ({ ...f, tone: e.target.value }))}>{['Cercano y amable', 'Formal y profesional', 'Divertido y juvenil', 'Directo y breve'].map((t) => <option key={t}>{t}</option>)}</select></Field>
          </div>
          <Field label="Medios de pago"><div className="row wrap" style={{ gap: 6 }}>{PAY_OPTIONS.map((p) => <button type="button" key={p} className={`chip ${form.paymentMethods?.includes(p) ? 'on' : ''}`} onClick={() => togglePay(p)}>{p}</button>)}</div></Field>
          <Field label="Descripción corta (la usa la IA para responder)"><textarea className="textarea" rows={2} value={form.description ?? ''} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} placeholder="Qué vendes, qué te hace especial, promociones…" /></Field>
          <Field label={`${vertical === 'restaurant' ? 'Platos' : 'Productos'} de ejemplo (edítalos con los tuyos)`} hint="Hasta 40. Categoría, nombre y precio.">
            <div className="col" style={{ gap: 6 }}>
              {(form.items ?? []).map((it, i) => (
                <div key={i} className="row" style={{ gap: 6 }}>
                  <input className="input" value={it.category} onChange={(e) => setItem(i, 'category', e.target.value)} placeholder="Categoría" style={{ width: 150 }} />
                  <input className="input" value={it.name} onChange={(e) => setItem(i, 'name', e.target.value)} placeholder="Nombre" style={{ flex: 1 }} />
                  <input className="input" type="number" min={0} value={it.price} onChange={(e) => setItem(i, 'price', e.target.value)} style={{ width: 120 }} />
                  <Button size="sm" variant="danger" type="button" onClick={() => removeItem(i)} title="Quitar"><I.trash /></Button>
                </div>
              ))}
              {(form.items ?? []).length < 40 ? <div><Button size="sm" type="button" onClick={addItem}><I.plus /> Agregar</Button></div> : null}
            </div>
          </Field>
          <div className="row end" style={{ gap: 8 }}>
            {demo ? <Button type="button" onClick={() => { setEditing(false); setForm({ ...demo.profile, ownerPhone: demo.ownerPhone }); }}>Cancelar</Button> : null}
            <Button type="submit" variant="primary" loading={busy}>{demo ? 'Guardar cambios' : `Activar mi demo gratis${subscription?.trialEndsAt ? ` (${Math.max(1, Math.ceil((new Date(subscription.trialEndsAt) - Date.now()) / 86400000))} días)` : ''}`}</Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

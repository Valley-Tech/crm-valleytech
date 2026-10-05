import React, { useEffect, useState } from 'react';
import { get, post } from '../api.js';
import { useRouter } from '../router.jsx';
import { useAuth, useToast } from '../store.jsx';
import { Badge, Button, Field, Loading, Tabs } from '../components/ui.jsx';
import { I } from '../components/Icons.jsx';
import { useEmbeddedSignup } from '../lib/embeddedSignup.js';
import DemoPanel from '../components/DemoPanel.jsx';

/**
 * Bienvenida del cliente del SaaS (primer inicio de sesión):
 *  1. Conectar su cuenta de Meta (registro insertado) → queda asignado a su número.
 *  2. Contarnos de su negocio → ValleyTech crea y conecta el chatbot.
 *  3. Invitar a su equipo / entrar a la bandeja.
 */
const GOALS = ['Tomar pedidos', 'Reservas', 'Responder preguntas frecuentes', 'Catálogo y precios', 'Soporte a clientes', 'Pasar a un asesor', 'Campañas y promociones'];

export default function Welcome() {
  const { user, config, refreshBilling } = useAuth();
  const { navigate } = useRouter();
  const toast = useToast();
  const [status, setStatus] = useState(null);
  const [tab, setTab] = useState('signup');
  const [form, setForm] = useState({ businessType: '', description: '', website: '', menuUrl: '', hours: '', goals: [], tone: 'Cercano y amable' });
  const [busy, setBusy] = useState(false);

  const load = () => get('/api/billing/status').then((d) => { setStatus(d.subscription); refreshBilling?.(); });
  useEffect(() => { load().catch((e) => toast(e.message, { error: true })); }, []);

  const signup = useEmbeddedSignup({ config, onDone: () => { toast('¡WhatsApp conectado!'); load(); } });

  if (!status) return <Loading />;
  const ob = status.onboarding ?? {};
  const step = !ob.metaConnected ? 1 : !ob.botRequest ? 2 : 3;

  async function sendRequest(e) {
    e.preventDefault();
    setBusy(true);
    try { await post('/api/billing/onboarding/bot-request', form); toast('¡Solicitud enviada! Te avisamos cuando tu chatbot esté listo.'); await load(); } catch (err) { toast(err.message, { error: true }); } finally { setBusy(false); }
  }
  const toggleGoal = (g) => setForm((f) => ({ ...f, goals: f.goals.includes(g) ? f.goals.filter((x) => x !== g) : [...f.goals, g] }));

  return (
    <div className="col" style={{ gap: 16, maxWidth: 860 }}>
      <div className="card pad">
        <h2 style={{ margin: '0 0 6px' }}>¡Hola, {user.name.split(' ')[0]}! Vamos a dejar tu chatbot funcionando</h2>
        <p className="muted" style={{ margin: 0 }}>Plan <strong>{status.plan}</strong>{status.status === 'trialing' ? ` · prueba gratis hasta el ${new Date(status.trialEndsAt).toLocaleDateString('es-CO')}` : ''}. Tres pasos y listo.</p>
        <ol className="steps" style={{ marginTop: 14 }}>
          {['Conecta tu WhatsApp', 'Cuéntanos de tu negocio', 'Empieza a atender'].map((label, i) => (
            <li key={label} className={step > i + 1 ? 'done' : step === i + 1 ? 'current' : ''}><span className="step-n">{step > i + 1 ? <I.check /> : i + 1}</span>{label}</li>
          ))}
        </ol>
      </div>

      {step === 1 ? (
        <div className="card pad" id="onboarding-meta">
          <h3 style={{ marginTop: 0 }}>1 · Conecta tu cuenta de Meta (Facebook)</h3>
          <p className="small muted">Inicia sesión con el Facebook dueño de tu negocio. Meta te guiará para elegir o crear tu cuenta de WhatsApp Business y tu número. Al terminar, el CRM queda conectado a ese número y solo tú (y tu equipo) lo verán.</p>
          <Tabs value={tab} onChange={setTab} items={[{ value: 'signup', label: 'Número nuevo o cuenta propia' }, { value: 'coexistence', label: 'Ya uso la app WhatsApp Business' }]} />
          {tab === 'coexistence' ? (
            <div className="callout info small">Si hoy atiendes desde la app de WhatsApp Business en tu celular y quieres seguir usándola, elige esta opción: el número queda en <strong>coexistencia</strong> (app + CRM). Necesitas la app actualizada y el celular a la mano para escanear un código.</div>
          ) : (
            <div className="callout small">Si tu número ya está en la app de WhatsApp (normal o Business) y no lo quieres mantener ahí, primero elimina la cuenta en la app; de lo contrario usa la pestaña "Ya uso la app WhatsApp Business".</div>
          )}
          <div className="row" style={{ gap: 12, marginTop: 12 }}>
            <Button id="connect-meta" variant="primary" loading={signup.busy} disabled={!config?.embeddedSignupConfigId} onClick={() => signup.start(tab === 'coexistence')}>Conectar con Facebook</Button>
            <span className={`small ${signup.state.step === 'error' ? '' : 'muted'}`} style={signup.state.step === 'error' ? { color: 'var(--crit)' } : undefined}>{signup.state.detail}</span>
          </div>
          {!config?.embeddedSignupConfigId ? <div className="callout warn small" style={{ marginTop: 10 }}>El registro insertado no está configurado en el servidor (META_EMBEDDED_SIGNUP_CONFIG_ID).</div> : null}
          <p className="tiny faint" style={{ marginTop: 14 }}>¿Prefieres que lo hagamos contigo? Escríbenos por WhatsApp al +57 322 543 5157 y conectamos tu número en una videollamada de 15 minutos.</p>
        </div>
      ) : null}

      {step === 2 ? (
        <form className="card pad col" style={{ gap: 12 }} onSubmit={sendRequest} id="onboarding-bot">
          <h3 style={{ margin: 0 }}>2 · Cuéntanos de tu negocio</h3>
          <p className="small muted" style={{ margin: 0 }}>Con esto creamos y conectamos tu chatbot (menús, catálogo, respuestas e IA). Nosotros hacemos la configuración; tú solo revisas y apruebas.</p>
          <div className="callout ok small"><I.check /> WhatsApp conectado{status.numbers ? ` (${status.numbers} número${status.numbers === 1 ? '' : 's'})` : ''}.</div>
          <div className="row wrap" style={{ gap: 12 }}>
            <Field label="Tipo de negocio"><input className="input" placeholder="Restaurante, tienda de ropa, clínica…" value={form.businessType} onChange={(e) => setForm((f) => ({ ...f, businessType: e.target.value }))} required /></Field>
            <Field label="Tono del chatbot">
              <select className="select" value={form.tone} onChange={(e) => setForm((f) => ({ ...f, tone: e.target.value }))}>
                {['Cercano y amable', 'Formal y profesional', 'Divertido y juvenil', 'Directo y breve'].map((t) => <option key={t}>{t}</option>)}
              </select>
            </Field>
          </div>
          <Field label="¿Qué quieres que haga el chatbot?">
            <div className="row wrap" style={{ gap: 6 }}>
              {GOALS.map((g) => <button type="button" key={g} className={`chip ${form.goals.includes(g) ? 'on' : ''}`} onClick={() => toggleGoal(g)}>{g}</button>)}
            </div>
          </Field>
          <Field label="Describe tu negocio, productos y cómo atiendes hoy" hint="Dirección, horario, medios de pago, domicilios, lo que más preguntan tus clientes…">
            <textarea className="textarea" rows={5} value={form.description} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} required minLength={10} />
          </Field>
          <div className="row wrap" style={{ gap: 12 }}>
            <Field label="Sitio web o Instagram (opcional)"><input className="input" value={form.website} onChange={(e) => setForm((f) => ({ ...f, website: e.target.value }))} placeholder="https://…" /></Field>
            <Field label="Menú o catálogo (enlace, opcional)"><input className="input" value={form.menuUrl} onChange={(e) => setForm((f) => ({ ...f, menuUrl: e.target.value }))} placeholder="PDF, Drive, Shopify…" /></Field>
            <Field label="Horario de atención"><input className="input" value={form.hours} onChange={(e) => setForm((f) => ({ ...f, hours: e.target.value }))} placeholder="Lun–Sáb 10:00–20:00" /></Field>
          </div>
          <div className="row end"><Button type="submit" variant="primary" loading={busy}>Enviar solicitud de chatbot</Button></div>
        </form>
      ) : null}

      {/* Chatbot demo: disponible desde el primer día, mientras se conecta el número real. */}
      <DemoPanel />

      {step === 3 ? (
        <div className="card pad col" style={{ gap: 12 }} id="onboarding-done">
          <h3 style={{ margin: 0 }}>3 · {ob.botReady ? '¡Tu chatbot está listo!' : 'Estamos creando tu chatbot'}</h3>
          {ob.botReady ? (
            <p className="small muted" style={{ margin: 0 }}>Ya responde en tu WhatsApp. Desde la bandeja ves cada conversación, puedes intervenir cuando quieras y el bot vuelve solo tras unos minutos de inactividad.</p>
          ) : (
            <p className="small muted" style={{ margin: 0 }}>Recibimos tu solicitud el {new Date(ob.botRequestedAt).toLocaleDateString('es-CO')}. En menos de 24 horas hábiles lo configuramos con tu información y te avisamos por WhatsApp y correo. Mientras tanto, tu bandeja ya recibe los mensajes de tu número.</p>
          )}
          <div className="row wrap" style={{ gap: 8 }}>
            <Badge tone={ob.botReady ? 'ok' : 'info'}>{ob.botReady ? 'Chatbot activo' : 'Chatbot en preparación'}</Badge>
            <Badge tone="ok">WhatsApp conectado</Badge>
          </div>
          <div className="row wrap" style={{ gap: 8 }}>
            <Button variant="primary" onClick={() => navigate('/inbox')}><I.inbox /> Ir a la bandeja</Button>
            <Button onClick={() => navigate('/bots')}><I.bots /> Ver mi chatbot</Button>
            <Button onClick={() => navigate('/suscripcion')}>Mi suscripción</Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

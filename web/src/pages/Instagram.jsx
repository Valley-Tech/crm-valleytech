import React, { useCallback, useEffect, useState } from 'react';
import { get, post, patch, del } from '../api.js';
import { useToast } from '../store.jsx';
import { useRouter } from '../router.jsx';
import { Avatar, Badge, Button, Empty, Field, Loading, Modal, Switch, Confirm, fmtDateTime } from '../components/ui.jsx';
import { I, ChannelIcon } from '../components/Icons.jsx';

/**
 * v3.5 · Cuentas de Instagram conectadas al CRM.
 *
 * Conectar = inicio de sesión unificado de Meta (el cliente entra con Instagram
 * o Facebook y elige sus cuentas). Alternativa: pegar el token del panel de Meta.
 * Desde aquí también se copian la URL de redireccionamiento y la del webhook.
 */
export default function Instagram() {
  const toast = useToast();
  const { search, navigate } = useRouter();
  const [setup, setSetup] = useState(null);
  const [data, setData] = useState(null);
  const [manual, setManual] = useState(false);
  const [diagnosing, setDiagnosing] = useState(null);
  const [removing, setRemoving] = useState(null);
  const [connecting, setConnecting] = useState(false);

  const load = useCallback(() => {
    get('/api/instagram/accounts').then(setData).catch((e) => { toast(e.message, { error: true }); setData({ items: [] }); });
  }, [toast]);

  useEffect(() => {
    load();
    get('/api/instagram/setup').then(setSetup).catch(() => {});
  }, [load]);

  // Resultado del redireccionamiento de Meta (?connected=… o ?error=…).
  useEffect(() => {
    const q = new URLSearchParams(search);
    if (q.get('connected')) toast(`Instagram conectado: ${q.get('accounts') || q.get('connected') + ' cuenta(s)'}`);
    if (q.get('warn')) toast(q.get('warn'), { error: true });
    if (q.get('error')) toast(q.get('error'), { error: true });
    if (q.get('connected') || q.get('error')) navigate('/instagram', { replace: true });
  }, [search, toast, navigate]);

  async function connect() {
    setConnecting(true);
    try {
      const { url } = await get('/api/instagram/login-url');
      window.location.href = url;
    } catch (err) {
      toast(err.message, { error: true });
      setConnecting(false);
    }
  }

  async function resubscribe(account) {
    try {
      const r = await post(`/api/instagram/accounts/${account.id}/subscribe`);
      toast(r.warning ? `Webhooks activos (${r.fields.length} campos). ${r.warning}` : `Webhooks activos: ${r.fields.join(', ')}`);
      load();
    } catch (err) { toast(err.message, { error: true }); }
  }

  async function toggle(account, field, value) {
    try {
      await patch(`/api/instagram/accounts/${account.id}`, { [field]: value });
      load();
    } catch (err) { toast(err.message, { error: true }); }
  }

  async function remove(unsubscribe) {
    try {
      const r = await del(`/api/instagram/accounts/${removing.id}?unsubscribe=${unsubscribe}`);
      toast(`Cuenta desconectada. ${r.detached.conversations} chat(s) conservan su historial.`);
      setRemoving(null);
      load();
    } catch (err) { toast(err.message, { error: true }); }
  }

  const copy = (v) => navigator.clipboard?.writeText(v).then(() => toast('Copiado'));
  const lastWebhook = data?.webhook?.lastAccepted;

  return (
    <div className="page">
      <div className="ig-hero">
        <div className="ig-hero-logo"><ChannelIcon channel="instagram" size={34} /></div>
        <div>
          <h2>Cuentas de Instagram</h2>
          <p>Los mensajes directos y comentarios llegan a la misma bandeja que WhatsApp. El chatbot responde y tu equipo toma el control cuando haga falta.</p>
        </div>
        <div className="row wrap">
          <Button onClick={connect} loading={connecting} disabled={setup && !setup.loginConfigured} title={setup && !setup.loginConfigured ? 'Falta META_IG_LOGIN_CONFIG_ID en Railway' : ''}><ChannelIcon channel="instagram" size={16} /> Conectar Instagram</Button>
          <Button className="ig-hero-alt" onClick={() => setManual(true)}>Conectar manualmente</Button>
        </div>
      </div>

      {setup && !setup.loginConfigured ? (
        <div className="callout warn small">
          <strong>Falta un paso para el botón "Conectar Instagram":</strong> crea la configuración del inicio de sesión unificado en la app de Meta (Instagram → API setup with Unified login → paso 1 → Crear nueva configuración) y pon su ID en la variable <code>META_IG_LOGIN_CONFIG_ID</code> del servicio web en Railway. Mientras tanto puedes usar "Conectar manualmente".
        </div>
      ) : null}

      <div className="card">
        <div className="card-head">
          <h3>Cuentas conectadas</h3>
          <span className="small faint">{lastWebhook ? `Último webhook: ${fmtDateTime(lastWebhook.at)}` : 'Sin webhooks de Instagram todavía'}</span>
        </div>
        {!data ? <Loading /> : data.items.length === 0 ? (
          <Empty title="Aún no hay cuentas de Instagram" icon={<I.instagram />}>Pulsa "Conectar Instagram" e inicia sesión con la cuenta profesional del negocio.</Empty>
        ) : data.items.map((a) => (
          <div key={a.id} className="ig-account">
            <Avatar name={a.username || a.name} src={a.avatarUrl} size="lg" channel="instagram" />
            <div style={{ minWidth: 0 }}>
              <div className="row wrap" style={{ gap: 8 }}>
                <strong>@{a.username ?? a.igId}</strong>
                {a.name ? <span className="small faint">{a.name}</span> : null}
                {a.active ? <Badge tone="ok">activa</Badge> : <Badge tone="warn">desactivada</Badge>}
                <Badge tone={a.tokenType === 'system_user' ? 'info' : 'warn'}>{a.tokenType === 'system_user' ? 'token sin vencimiento' : `token de 60 días${a.tokenExpiresAt ? ` · vence ${fmtDateTime(a.tokenExpiresAt)}` : ''}`}</Badge>
              </div>
              <div className="small faint">
                ID <span className="mono">{a.igId}</span> · {a.conversations} chat(s) · {a.bots.length ? `Chatbot: ${a.bots.map((b) => b.name).join(', ')}` : 'sin chatbot (créalo en Chatbots con canal Instagram)'} · {a.lastWebhookAt ? `último evento ${fmtDateTime(a.lastWebhookAt)}` : 'sin eventos todavía'}
              </div>
              <div className="fields">
                {a.webhookFields.length ? a.webhookFields.map((f) => <span key={f} className="badge mono">{f}</span>) : <Badge tone="crit">webhooks sin activar</Badge>}
                {!a.webhookFields.includes('comments') && a.webhookFields.length ? <span className="tiny faint">comentarios: pendientes de Acceso avanzado</span> : null}
              </div>
              <div className="row wrap" style={{ gap: 14, marginTop: 6 }}>
                <label className="row small" title="Si alguien responde desde la app de Instagram, el bot se pausa en ese chat"><Switch on={a.echoPausesBot} onChange={(v) => toggle(a, 'echoPausesBot', v)} /> Responder desde la app pausa el bot</label>
                <label className="row small"><Switch on={a.active} onChange={(v) => toggle(a, 'active', v)} /> Activa</label>
              </div>
            </div>
            <div className="row wrap">
              <Button size="sm" onClick={() => setDiagnosing(a)}><I.info /> Diagnosticar</Button>
              <Button size="sm" onClick={() => resubscribe(a)}><I.refresh /> Reactivar webhooks</Button>
              <Button size="sm" variant="ghost" className="icon" onClick={() => setRemoving(a)} title="Desconectar"><I.trash /></Button>
            </div>
          </div>
        ))}
        {data?.webhook?.unknownAccounts?.length ? (
          <div className="card-body">
            <div className="callout info small">Llegan webhooks de cuentas que no están conectadas: {data.webhook.unknownAccounts.map((u) => <code key={u.igId} style={{ marginRight: 6 }}>{u.igId}</code>)}. Conéctalas con "Conectar Instagram" o "Conectar manualmente".</div>
          </div>
        ) : null}
      </div>

      {setup ? <SetupCard setup={setup} copy={copy} /> : null}

      {manual ? <ManualModal onClose={() => setManual(false)} onDone={(r) => { setManual(false); toast(r.warning ? `@${r.username} conectada. ${r.warning}` : `@${r.username} conectada`); load(); }} /> : null}
      {diagnosing ? <DiagnoseModal account={diagnosing} onClose={() => setDiagnosing(null)} /> : null}
      {removing ? (
        <Confirm title={`¿Desconectar @${removing.username}?`} confirmLabel="Desconectar" danger onConfirm={() => remove(true)} onClose={() => setRemoving(null)}>
          Se borra el token del CRM y se retira la suscripción de webhooks de la cuenta. Los chats conservan su historial, pero no se podrá responder hasta volver a conectarla. Los chatbots que la atendían pasan a "todas las cuentas".
        </Confirm>
      ) : null}
    </div>
  );
}

/** Lo que hay que copiar en la app de Meta, con los pasos en orden. */
function SetupCard({ setup, copy }) {
  const Row = ({ label, value, hint }) => (
    <div className="copy-row">
      <div><div className="small" style={{ fontWeight: 600 }}>{label}</div>{hint ? <div className="tiny faint">{hint}</div> : null}</div>
      <input className="input" readOnly value={value} onFocus={(e) => e.target.select()} />
      <Button size="sm" onClick={() => copy(value)}>Copiar</Button>
    </div>
  );
  return (
    <div className="grid cols-2">
      <div className="card">
        <div className="card-head"><h3>Datos para la app de Meta</h3><span className="small faint">App {setup.appId}</span></div>
        <div className="card-body">
          <Row label="URL de redireccionamiento" value={setup.redirectUri} hint="Paso 1 del inicio de sesión unificado" />
          <Row label="URL del webhook" value={setup.webhookUrl} hint="Paso 3 · Configurar webhooks" />
          <Row label="Token de verificación" value={setup.ownVerifyToken ? 'IG_WEBHOOK_VERIFY_TOKEN (variable de Railway)' : 'META_WEBHOOK_VERIFY_TOKEN (el mismo de WhatsApp)'} hint="Pega el valor de esa variable" />
          <Row label="Campos del webhook" value={setup.fields.join(', ')} hint="Suscríbete a estos campos" />
        </div>
      </div>
      <div className="card">
        <div className="card-head"><h3>Cómo dejarlo funcionando</h3></div>
        <div className="card-body">
          <ol className="steps">
            <li><div>En la app de Meta → Instagram → <em>API setup with Unified login</em> → paso 1: crea la configuración y registra la URL de redireccionamiento. Copia el ID de la configuración a <code>META_IG_LOGIN_CONFIG_ID</code>{setup.loginConfigured ? ' ✓' : ''}.</div></li>
            <li><div>Paso 3 (webhooks): pega la URL del webhook y el token de verificación, pulsa <em>Verificar y guardar</em> y activa los campos.</div></li>
            <li><div>Publica la app (modo <em>Activo</em>): Meta solo envía webhooks a apps publicadas.</div></li>
            <li><div>En la app de Instagram del negocio: Configuración → Mensajes y respuestas a historias → Herramientas conectadas → <em>Permitir acceso a los mensajes</em>.</div></li>
            <li><div>Pulsa <em>Conectar Instagram</em> aquí arriba y crea el chatbot en <em>Chatbots</em> con canal Instagram.</div></li>
          </ol>
          {setup.humanAgent ? <p className="small" style={{ marginTop: 10 }}><Badge tone="ok">Human Agent activo</Badge> el equipo puede responder hasta 7 días.</p> : null}
        </div>
      </div>
    </div>
  );
}

function ManualModal({ onClose, onDone }) {
  const toast = useToast();
  const [form, setForm] = useState({ accessToken: '', igId: '' });
  const [busy, setBusy] = useState(false);
  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    try { onDone(await post('/api/instagram/accounts', form)); } catch (err) { toast(err.message, { error: true }); } finally { setBusy(false); }
  }
  return (
    <Modal title="Conectar Instagram manualmente" onClose={onClose}>
      <form className="col" style={{ gap: 12 }} onSubmit={submit}>
        <div className="callout small">Usa el token que genera el panel de Meta (paso 2 del inicio de sesión unificado: "Generar token"). Los tokens de usuario del sistema no vencen; los del inicio de sesión de Instagram vencen a los 60 días.</div>
        <Field label="Token de acceso"><input className="input mono" value={form.accessToken} onChange={(e) => setForm((f) => ({ ...f, accessToken: e.target.value.trim() }))} required minLength={20} autoComplete="off" /></Field>
        <Field label="ID de la cuenta de Instagram (opcional)" hint="Los números debajo del nombre de la cuenta en el panel de Meta (17841…). Si el token tiene una sola cuenta, se detecta solo.">
          <input className="input mono" inputMode="numeric" value={form.igId} onChange={(e) => setForm((f) => ({ ...f, igId: e.target.value.replace(/\D/g, '') }))} />
        </Field>
        <div className="row end"><Button variant="primary" type="submit" loading={busy}>Conectar</Button></div>
      </form>
    </Modal>
  );
}

function DiagnoseModal({ account, onClose }) {
  const [report, setReport] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { get(`/api/instagram/accounts/${account.id}/diagnose`).then(setReport).catch((e) => setError(e.message)); }, [account.id]);
  return (
    <Modal title={`Diagnóstico de @${account.username}`} onClose={onClose}>
      {error ? <div className="callout crit small">{error}</div> : !report ? <Loading label="Consultando a Meta…" /> : (
        <div className="check-list">
          {report.checks.map((c) => (
            <div key={c.key} className="check-item">
              <span className={`dot ${c.ok ? 'ok' : 'bad'}`}>{c.ok ? '✓' : '!'}</span>
              <div><strong>{c.label}</strong><div className="small muted">{c.detail}</div></div>
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { get, post, patch, del } from '../api.js';
import { useRouter } from '../router.jsx';
import { useAuth, useToast, isSuperAdmin } from '../store.jsx';
import { Badge, Button, Field, Loading, Switch, Tabs, fmtDateTime } from '../components/ui.jsx';
import { I } from '../components/Icons.jsx';

/**
 * Motor nativo / Agente IA de un chatbot (v3.2): el CRM atiende el número con
 * reglas (bienvenida, botones, carrito, Flow de pedido, horario, asesor) y con
 * la IA vigilante (Gemini con herramientas) para todo texto libre.
 */

const TABS = [
  { value: 'negocio', label: 'Negocio y bienvenida' },
  { value: 'catalogo', label: 'Catálogo y pedidos' },
  { value: 'pagos', label: 'Pagos, hoja y datos' },
  { value: 'horario', label: 'Horario y asesor' },
  { value: 'herramientas', label: 'Herramientas de la IA' },
  { value: 'probar', label: 'Probar' },
];
const DAYS = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
const TOOL_LABEL = {
  product: 'Tarjeta de un producto (interactive.product)',
  productList: 'Lista de productos con carrito (product_list)',
  catalog: 'Botón "Ver catálogo" (plantilla / catalog_message)',
  buttons: 'Botones de respuesta rápida',
  list: 'Menú desplegable (lista)',
  knowledge: 'Consultar la base de conocimiento',
  location: 'Enviar ubicación',
  contact: 'Enviar contacto',
  paymentLink: 'Enlace de pago (Wompi)',
  handoff: 'Pasar a asesor',
  flow: 'Abrir Flows',
};

export default function BotAgent({ params }) {
  const { navigate } = useRouter();
  const { user } = useAuth();
  const toast = useToast();
  const botId = params.botId;
  const [data, setData] = useState(null);
  const [cfg, setCfg] = useState(null);
  const [tab, setTab] = useState('negocio');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const d = await get(`/api/bots/${botId}/agent`);
      setData(d);
      setCfg(d.config);
    } catch (err) { toast(err.message, { error: true }); navigate('/bots'); }
  }, [botId, toast, navigate]);
  useEffect(() => { load(); }, [load]);

  const set = (section, key, value) => setCfg((c) => ({ ...c, [section]: { ...c[section], [key]: value } }));
  const setDeep = (section, sub, key, value) => setCfg((c) => ({ ...c, [section]: { ...c[section], [sub]: { ...(c[section]?.[sub] ?? {}), [key]: value } } }));

  async function save(sections) {
    setSaving(true);
    try {
      const config = Object.fromEntries(sections.map((s) => [s, cfg[s]]));
      const d = await patch(`/api/bots/${botId}/agent`, { config });
      setData(d); setCfg(d.config);
      toast('Guardado');
    } catch (err) { toast(err.message, { error: true }); } finally { setSaving(false); }
  }

  async function setEngine(engine) {
    try {
      const d = await patch(`/api/bots/${botId}/agent`, { engine });
      setData(d);
      toast(engine === 'native' ? 'Motor nativo activado: el CRM atiende este número' : 'Motor externo: el bot responde desde su servidor');
    } catch (err) { toast(err.message, { error: true }); }
  }

  if (!data || !cfg) return <Loading />;
  const { bot, status, capabilities: caps, flow } = data;
  const native = bot.engine === 'native';

  return (
    <>
      <div className="page-head">
        <div>
          <div className="row" style={{ gap: 10 }}>
            <Button size="sm" variant="ghost" onClick={() => navigate('/bots')}><I.back /> Chatbots</Button>
            <h2 style={{ margin: 0 }}>{bot.name} · Agente IA</h2>
            {native ? <Badge tone="ok">motor nativo</Badge> : <Badge>motor externo</Badge>}
          </div>
          <p className="small muted" style={{ margin: '6px 0 0' }}>
            {bot.integration ? <>Atiende <span className="mono">{bot.integration.displayPhoneNumber}</span> · </> : 'Sin número asignado · '}
            El CRM responde con reglas (bienvenida, botones, carrito, Flow, horario) y con la IA para todo lo demás. <a href={`#/bots/${botId}/ai`} onClick={(e) => { e.preventDefault(); navigate(`/bots/${botId}/ai`); }}>Conocimiento y catálogo de productos →</a>
          </p>
        </div>
        {isSuperAdmin(user) ? (
          <div className="row">
            <span className="small muted">Motor</span>
            <select className="input small" value={bot.engine} onChange={(e) => setEngine(e.target.value)} id="engine-select">
              <option value="external">Externo (Bot Gateway)</option>
              <option value="native">Nativo (CRM + IA)</option>
            </select>
          </div>
        ) : null}
      </div>

      <div className="card pad">
        <div className="row wrap" style={{ gap: 8 }}>
          {status.ai?.configured ? (
            status.ai.fallback
              ? <Badge tone="warn" title={status.ai.fallback}>{status.ai.wanted === 'claude' ? 'Claude' : 'Gemini'} sin clave → usa {status.ai.label}</Badge>
              : <Badge tone="ok" title="Se cambia en IA y conocimiento → Proveedor de IA">IA: {status.ai.label} · {status.ai.model}</Badge>
          ) : <Badge tone="crit">Sin clave de IA (GEMINI_API_KEY o ANTHROPIC_API_KEY)</Badge>}
          <Badge tone={status.products ? 'ok' : 'warn'}>{status.products ? `${status.products} productos en el CRM` : 'Sin productos en el CRM (sincroniza desde Meta)'}</Badge>
          <Badge tone={status.knowledge?.ready ? 'ok' : ''}>{status.knowledge?.ready ? 'Conocimiento listo' : 'Sin conocimiento indexado'}</Badge>
          <Badge tone={caps.catalog ? 'ok' : 'warn'}>{caps.catalog ? 'Catálogo de WhatsApp' : 'Catálogo sin configurar'}</Badge>
          <Badge tone={caps.flow ? 'ok' : ''}>{caps.flow ? `Flow de pedido${flow.hasKey ? ' + endpoint' : ''}` : 'Sin Flow (checkout conversacional)'}</Badge>
          <Badge tone={status.wompi ? 'ok' : ''}>{status.wompi ? 'Wompi' : 'Wompi sin llaves'}</Badge>
          <Badge tone={caps.sheets ? 'ok' : ''}>{caps.sheets ? 'Google Sheets' : status.sheets ? 'Sheets listo (sin hoja)' : 'Sheets sin credenciales'}</Badge>
        </div>
        {!native ? <div className="callout warn small" style={{ marginTop: 10 }}>Este chatbot sigue respondiendo desde su servidor (motor externo). Configura todo aquí, prueba en la pestaña "Probar" y cuando esté listo cambia el motor a <strong>Nativo</strong>.</div> : null}
      </div>

      <Tabs value={tab} onChange={setTab} items={TABS} />

      {tab === 'negocio' ? (
        <div className="card pad col" style={{ gap: 12 }}>
          <h3 style={{ margin: 0 }}>Persona del chatbot</h3>
          <div className="grid2">
            <Field label="Nombre del negocio"><input className="input" value={cfg.persona.businessName} onChange={(e) => set('persona', 'businessName', e.target.value)} /></Field>
            <Field label="Ciudad"><input className="input" value={cfg.business.city} onChange={(e) => set('business', 'city', e.target.value)} /></Field>
          </div>
          <Field label="Qué hace el negocio" hint="Dos o tres frases: a qué se dedica, qué vende, qué lo hace especial."><textarea className="input" rows={3} value={cfg.persona.description} onChange={(e) => set('persona', 'description', e.target.value)} /></Field>
          <Field label="Tono"><input className="input" value={cfg.persona.tone} onChange={(e) => set('persona', 'tone', e.target.value)} /></Field>
          <Field label="Reglas adicionales para la IA" hint="Lo que nunca debe hacer, promociones vigentes, cómo tratar reclamos… (las instrucciones de la pestaña Conocimiento también se usan)."><textarea className="input" rows={4} value={cfg.persona.extraRules} onChange={(e) => set('persona', 'extraRules', e.target.value)} /></Field>
          <div className="grid2">
            <Field label="Dirección"><input className="input" value={cfg.business.address} onChange={(e) => set('business', 'address', e.target.value)} /></Field>
            <Field label="Horario (texto para la IA)"><input className="input" value={cfg.business.hoursText} onChange={(e) => set('business', 'hoursText', e.target.value)} placeholder="Lun–Sáb 8 a. m. a 6 p. m." /></Field>
            <Field label="Sitio web"><input className="input" value={cfg.business.website} onChange={(e) => set('business', 'website', e.target.value)} /></Field>
            <Field label="Cómo se paga (texto para la IA)"><input className="input" value={cfg.business.paymentInfo} onChange={(e) => set('business', 'paymentInfo', e.target.value)} placeholder="Efectivo contra entrega, transferencia o PSE" /></Field>
          </div>
          <Field label="Envíos (texto para la IA)"><input className="input" value={cfg.business.shippingInfo} onChange={(e) => set('business', 'shippingInfo', e.target.value)} placeholder="Domicilio en la ciudad $8.000; envíos nacionales 2–4 días" /></Field>

          <h3 style={{ margin: '8px 0 0' }}>Bienvenida (sin IA)</h3>
          <Switch on={cfg.welcome.enabled} onChange={(v) => set('welcome', 'enabled', v)} label="Responder un saludo simple (hola, buenas…) con la bienvenida y el menú del backend" />
          <Field label="Texto de bienvenida" hint="Variables: {{nombre}} (del contacto) y {{negocio}}. Si el primer mensaje ya trae una pregunta, responde la IA en vez de este texto."><textarea className="input" rows={3} value={cfg.welcome.text} onChange={(e) => set('welcome', 'text', e.target.value)} /></Field>
          <Field label="Botones del menú (máx. 3, 20 caracteres)">
            <div className="row wrap" style={{ gap: 8 }}>
              {cfg.welcome.menu.map((m, i) => (
                <input key={m.id} className="input" style={{ width: 200 }} maxLength={20} value={m.title} onChange={(e) => set('welcome', 'menu', cfg.welcome.menu.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)))} title={m.id} />
              ))}
            </div>
            <span className="tiny faint">Ver catálogo abre el catálogo · Preguntar deja que la IA responda · Asesor pausa el bot.</span>
          </Field>
          <div className="row end"><Button variant="primary" loading={saving} onClick={() => save(['persona', 'business', 'welcome'])}>Guardar</Button></div>
        </div>
      ) : null}

      {tab === 'catalogo' ? (
        <div className="card pad col" style={{ gap: 12 }}>
          <h3 style={{ margin: 0 }}>Catálogo de WhatsApp</h3>
          <div className="grid2">
            <Field label="Catalog ID (Commerce Manager)" hint="Necesario para enviar tarjetas de producto; el id de cada producto (product_retailer_id) debe coincidir con el Catálogo de productos cargado en Conocimiento."><input className="input mono" value={cfg.catalog.catalogId} onChange={(e) => set('catalog', 'catalogId', e.target.value)} /></Field>
            <Field label="Plantilla con botón de catálogo" hint="Debe estar aprobada en la WABA de este número.">
              <div className="row" style={{ gap: 6 }}>
                <input className="input mono" list="tpl-list" value={cfg.catalog.template?.name ?? ''} onChange={(e) => setDeep('catalog', 'template', 'name', e.target.value)} style={{ flex: 1 }} />
                <input className="input mono" style={{ width: 90 }} value={cfg.catalog.template?.language ?? ''} onChange={(e) => setDeep('catalog', 'template', 'language', e.target.value)} title="Código de idioma tal como aparece en el administrador de plantillas" />
              </div>
              <datalist id="tpl-list">{status.templates.map((t) => <option key={`${t.name}-${t.language}`} value={t.name}>{t.language} · {t.category}</option>)}</datalist>
            </Field>
          </div>
          <Switch on={cfg.catalog.useCatalogMessage} onChange={(v) => set('catalog', 'useCatalogMessage', v)} label="Dentro de las 24 h usar el mensaje de catálogo nativo (catalog_message) en vez de la plantilla" />
          <CatalogSync botId={botId} status={status} catalogId={cfg.catalog.catalogId} onDone={load} />

          <h3 style={{ margin: '8px 0 0' }}>Cierre del pedido</h3>
          <Field label="Cómo se toman los datos de envío y pago">
            <select className="input" value={cfg.checkout.mode} onChange={(e) => set('checkout', 'mode', e.target.value)}>
              <option value="flow">Flow de WhatsApp (formulario, como Samuelito / Mishabella / MerkCentro)</option>
              <option value="conversational">Conversacional (nombre → celular → dirección → pago → confirmar)</option>
            </select>
          </Field>
          {cfg.checkout.mode === 'flow' ? (
            <>
              <div className="grid2">
                <Field label="Flow ID"><input className="input mono" value={cfg.checkout.flow?.flowId ?? ''} onChange={(e) => setDeep('checkout', 'flow', 'flowId', e.target.value)} /></Field>
                <Field label="Texto del botón (CTA)"><input className="input" maxLength={20} value={cfg.checkout.flow?.cta ?? ''} onChange={(e) => setDeep('checkout', 'flow', 'cta', e.target.value)} /></Field>
                <Field label="Encabezado"><input className="input" value={cfg.checkout.flow?.header ?? ''} onChange={(e) => setDeep('checkout', 'flow', 'header', e.target.value)} /></Field>
                <Field label="Cuerpo"><input className="input" value={cfg.checkout.flow?.body ?? ''} onChange={(e) => setDeep('checkout', 'flow', 'body', e.target.value)} /></Field>
                <Field label="Primera pantalla (si el Flow usa endpoint)"><input className="input mono" value={cfg.checkout.flow?.firstScreen ?? ''} onChange={(e) => setDeep('checkout', 'flow', 'firstScreen', e.target.value)} placeholder="DETAILS" /></Field>
                <Field label="Pantalla de resumen"><input className="input mono" value={cfg.checkout.flow?.summaryScreen ?? ''} onChange={(e) => setDeep('checkout', 'flow', 'summaryScreen', e.target.value)} placeholder="SUMMARY" /></Field>
              </div>
              <FlowKey botId={botId} flow={flow} onChange={load} />
            </>
          ) : null}
          <div className="grid2">
            <Field label="Costo del domicilio (COP)" hint="Se suma cuando hay dirección de entrega; 0 si no se cobra."><input className="input" type="number" min={0} value={cfg.checkout.deliveryFee} onChange={(e) => set('checkout', 'deliveryFee', Number(e.target.value) || 0)} /></Field>
            <Field label="Medios de pago (botones, máx. 3)">
              <div className="row" style={{ gap: 6 }}>
                {[0, 1, 2].map((i) => <input key={i} className="input" maxLength={20} value={cfg.checkout.paymentMethods[i] ?? ''} onChange={(e) => set('checkout', 'paymentMethods', [0, 1, 2].map((j) => (j === i ? e.target.value : cfg.checkout.paymentMethods[j] ?? '')).filter((x, j) => x || j < 1))} />)}
              </div>
              <span className="tiny faint">Se reconocen por palabra: efectivo/contra entrega · transferencia/Nequi · PSE/en línea/tarjeta (Wompi).</span>
            </Field>
          </div>
          <Field label="Cuentas para transferencia" hint="Se envían tal cual cuando el cliente elige Transferencia."><textarea className="input" rows={3} value={cfg.checkout.bankAccounts} onChange={(e) => set('checkout', 'bankAccounts', e.target.value)} placeholder={'Bancolombia Ahorros: …\nNequi / Daviplata: …'} /></Field>
          <Switch on={cfg.checkout.wompi} onChange={(v) => set('checkout', 'wompi', v)} label="Pago en línea con Wompi (usa las llaves del CRM; el webhook confirma el pago y avisa al cliente)" disabled={!status.wompi} />
          <Field label="Mensaje al recibir un pedido en efectivo"><input className="input" value={cfg.checkout.confirmText} onChange={(e) => set('checkout', 'confirmText', e.target.value)} /></Field>
          <div className="row end"><Button variant="primary" loading={saving} onClick={() => save(['catalog', 'checkout'])}>Guardar</Button></div>
        </div>
      ) : null}

      {tab === 'pagos' ? (
        <div className="card pad col" style={{ gap: 12 }}>
          <h3 style={{ margin: 0 }}>Google Sheets (pedidos)</h3>
          <p className="small muted" style={{ margin: 0 }}>Cada pedido queda en el CRM y, si lo activas, en tu hoja: WhatsApp · nombre · pedido · celular · dirección · pago · fecha · total · estado · notas · código. El estado se actualiza cuando Wompi confirma. {status.sheets ? '' : 'Faltan GOOGLE_CLIENT_EMAIL y GOOGLE_PRIVATE_KEY en el servidor.'}</p>
          <Switch on={cfg.sheets.enabled} onChange={(v) => set('sheets', 'enabled', v)} label="Registrar pedidos en Google Sheets" disabled={!status.sheets} />
          <div className="grid2">
            <Field label="ID de la hoja de cálculo" hint="De la URL: docs.google.com/spreadsheets/d/<ID>/…; compártela con el correo de la cuenta de servicio."><input className="input mono" value={cfg.sheets.spreadsheetId} onChange={(e) => set('sheets', 'spreadsheetId', e.target.value)} /></Field>
            <Field label="Organización">
              <select className="input" value={cfg.sheets.mode} onChange={(e) => set('sheets', 'mode', e.target.value)}>
                <option value="daily">Una pestaña por día (DD/MM/AAAA) copiada de la plantilla</option>
                <option value="single">Una sola pestaña</option>
              </select>
            </Field>
            {cfg.sheets.mode === 'daily' ? <Field label="Pestaña plantilla"><input className="input" value={cfg.sheets.templateSheet} onChange={(e) => set('sheets', 'templateSheet', e.target.value)} /></Field> : <Field label="Nombre de la pestaña"><input className="input" value={cfg.sheets.sheetName} onChange={(e) => set('sheets', 'sheetName', e.target.value)} /></Field>}
          </div>
          <div className="row"><SheetsTest botId={botId} /></div>

          <h3 style={{ margin: '8px 0 0' }}>Ubicación y contacto (herramientas de la IA)</h3>
          <Switch on={cfg.location.enabled} onChange={(v) => set('location', 'enabled', v)} label="La IA puede enviar la ubicación del local" />
          <div className="grid2">
            <Field label="Latitud"><input className="input" type="number" step="any" value={cfg.location.latitude ?? ''} onChange={(e) => set('location', 'latitude', e.target.value === '' ? null : Number(e.target.value))} /></Field>
            <Field label="Longitud"><input className="input" type="number" step="any" value={cfg.location.longitude ?? ''} onChange={(e) => set('location', 'longitude', e.target.value === '' ? null : Number(e.target.value))} /></Field>
            <Field label="Nombre del lugar"><input className="input" value={cfg.location.name} onChange={(e) => set('location', 'name', e.target.value)} /></Field>
            <Field label="Dirección"><input className="input" value={cfg.location.address} onChange={(e) => set('location', 'address', e.target.value)} /></Field>
          </div>
          <Switch on={cfg.contact.enabled} onChange={(v) => set('contact', 'enabled', v)} label="La IA puede enviar la tarjeta de contacto" />
          <div className="grid2">
            <Field label="Nombre"><input className="input" value={cfg.contact.name} onChange={(e) => set('contact', 'name', e.target.value)} /></Field>
            <Field label="Teléfono (con 57)"><input className="input mono" value={cfg.contact.phone} onChange={(e) => set('contact', 'phone', e.target.value)} /></Field>
            <Field label="Correo"><input className="input" value={cfg.contact.email} onChange={(e) => set('contact', 'email', e.target.value)} /></Field>
            <Field label="Sitio web"><input className="input" value={cfg.contact.url} onChange={(e) => set('contact', 'url', e.target.value)} /></Field>
          </div>
          <div className="row end"><Button variant="primary" loading={saving} onClick={() => save(['sheets', 'location', 'contact'])}>Guardar</Button></div>
        </div>
      ) : null}

      {tab === 'horario' ? (
        <div className="card pad col" style={{ gap: 12 }}>
          <h3 style={{ margin: 0 }}>Horario de atención</h3>
          <Switch on={cfg.hours.enabled} onChange={(v) => set('hours', 'enabled', v)} label="Enviar un mensaje de ausencia fuera del horario (una vez cada 8 h por cliente)" />
          <div className="table-wrap">
            <table className="table small">
              <thead><tr><th>Día</th><th>Franjas (HH:MM-HH:MM, separadas por coma; vacío = cerrado)</th></tr></thead>
              <tbody>
                {DAYS.map((d, i) => (
                  <tr key={d}><td>{d}</td><td><input className="input mono" value={(cfg.hours.days?.[i] ?? cfg.hours.days?.[String(i)] ?? []).join(', ')} onChange={(e) => set('hours', 'days', { ...cfg.hours.days, [i]: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })} placeholder="08:00-18:00" /></td></tr>
                ))}
              </tbody>
            </table>
          </div>
          <Field label="Mensaje de ausencia"><textarea className="input" rows={2} value={cfg.hours.absenceText} onChange={(e) => set('hours', 'absenceText', e.target.value)} /></Field>
          <Switch on={cfg.hours.aiStillAnswers} onChange={(v) => set('hours', 'aiStillAnswers', v)} label="Fuera de horario la IA sigue respondiendo (si no, solo se envía el aviso)" />

          <h3 style={{ margin: '8px 0 0' }}>Pasar a asesor</h3>
          <Field label="Palabras clave (separadas por coma)" hint="Si el cliente escribe solo esto, el bot se pausa sin pasar por la IA."><input className="input" value={cfg.handoff.keywords.join(', ')} onChange={(e) => set('handoff', 'keywords', e.target.value.split(',').map((s) => s.trim()).filter(Boolean))} /></Field>
          <div className="grid2">
            <Field label="Minutos en pausa"><input className="input" type="number" min={5} max={1440} value={cfg.handoff.pauseMinutes} onChange={(e) => set('handoff', 'pauseMinutes', Number(e.target.value) || 30)} /></Field>
            <Field label="Mensaje al cliente"><input className="input" value={cfg.handoff.text} onChange={(e) => set('handoff', 'text', e.target.value)} /></Field>
          </div>
          <Switch on={cfg.handoff.notifyEmail} onChange={(v) => set('handoff', 'notifyEmail', v)} label="Avisar por correo (NOTIFY_EMAIL) cada traspaso y cada pedido" />
          <div className="row end"><Button variant="primary" loading={saving} onClick={() => save(['hours', 'handoff'])}>Guardar</Button></div>
        </div>
      ) : null}

      {tab === 'herramientas' ? (
        <div className="card pad col" style={{ gap: 12 }}>
          <h3 style={{ margin: 0 }}>Qué puede hacer la IA</h3>
          <p className="small muted" style={{ margin: 0 }}>La IA decide cuándo usar cada herramienta; el CRM valida los datos (ids del catálogo, límites de WhatsApp) antes de enviar. Buscar en el catálogo, iniciar pedidos y consultar el estado del pedido están siempre disponibles.</p>
          <div className="grid2">
            {Object.keys(TOOL_LABEL).map((k) => <Switch key={k} on={cfg.tools[k] !== false} onChange={(v) => set('tools', k, v)} label={TOOL_LABEL[k]} />)}
          </div>
          <h3 style={{ margin: '8px 0 0' }}>Ajustes de la IA</h3>
          <div className="grid2">
            <Field label="Modelo (vacío = el elegido en IA y conocimiento)" hint="El proveedor (Gemini o Claude) se elige en IA y conocimiento → Proveedor de IA; aquí solo puedes fijar otro modelo del mismo proveedor."><input className="input mono" value={cfg.ai.model} onChange={(e) => set('ai', 'model', e.target.value)} placeholder={status.ai?.provider === 'claude' ? 'claude-haiku-4-5-20251001' : 'gemini-3.8-flash'} /></Field>
            <Field label="Rondas de herramientas por mensaje (1–4)"><input className="input" type="number" min={1} max={4} value={cfg.ai.maxToolRounds} onChange={(e) => set('ai', 'maxToolRounds', Number(e.target.value) || 2)} /></Field>
            <Field label="Tiempo máximo (ms)"><input className="input" type="number" min={3000} max={60000} step={1000} value={cfg.ai.timeoutMs} onChange={(e) => set('ai', 'timeoutMs', Number(e.target.value) || 15000)} /></Field>
            <Field label="Mensajes de historial que ve la IA"><input className="input" type="number" min={2} max={40} value={cfg.ai.historyTurns} onChange={(e) => set('ai', 'historyTurns', Number(e.target.value) || 12)} /></Field>
          </div>
          <div className="row end"><Button variant="primary" loading={saving} onClick={() => save(['tools', 'ai'])}>Guardar</Button></div>
        </div>
      ) : null}

      {tab === 'probar' ? <Console botId={botId} disabled={!status.ai?.configured} /> : null}
    </>
  );
}

/* ========================================================================== */
/** Trae los productos del catálogo de Meta al CRM (lo que la IA busca y envía como tarjetas). */
function CatalogSync({ botId, status, catalogId, onDone }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const m = status.metaCatalog;
  async function run() {
    setBusy(true); setResult(null);
    try {
      const r = await post(`/api/bots/${botId}/agent/catalog/sync`, { catalogId });
      setResult(r);
      toast(`${r.available} productos disponibles (${r.total} en el catálogo)`);
      onDone?.();
    } catch (err) { toast(err.message, { error: true }); setResult({ error: err.message }); } finally { setBusy(false); }
  }
  return (
    <div className="callout small col" style={{ gap: 8 }}>
      <div>
        <strong>Productos en el CRM: {status.products}</strong>. El catálogo de WhatsApp vive en Meta; para que la IA pueda buscar productos y enviar tarjetas individuales necesita una copia aquí (id = product_retailer_id, nombre, precio, categoría). Se refresca sola cada 6 horas; también puedes cargarla a mano en Conocimiento → Catálogo de productos.
        {m ? <div className="tiny faint" style={{ marginTop: 4 }}>Última sincronización: {m.syncedAt ? fmtDateTime(m.syncedAt) : '—'} · {m.products} productos{m.total != null ? ` de ${m.total}` : ''} · indexación: {m.status}{m.error ? ` · ${m.error}` : ''}</div> : null}
      </div>
      <div className="row" style={{ gap: 8 }}>
        <Button size="sm" variant="primary" loading={busy} onClick={run} disabled={!catalogId} id="catalog-sync">Sincronizar desde Meta ahora</Button>
        {!catalogId ? <span className="tiny faint">Escribe el Catalog ID primero.</span> : null}
      </div>
      {result?.sample?.length ? <div className="tiny faint">Ejemplo: {result.sample.map((p) => `${p.name} (${p.id}${p.price != null ? `, $${Number(p.price).toLocaleString('es-CO')}` : ''})`).join(' · ')}</div> : null}
      {result?.error ? <div className="tiny" style={{ color: 'var(--crit)' }}>{result.error}</div> : null}
    </div>
  );
}

function FlowKey({ botId, flow, onChange }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [key, setKey] = useState('');
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState(false);
  async function save() {
    setBusy(true);
    try { const r = await post(`/api/bots/${botId}/agent/flow-key`, { privateKey: key, passphrase: pass || undefined }); toast('Clave guardada'); setOpen(false); setKey(''); setPass(''); onChange?.(r); } catch (err) { toast(err.message, { error: true }); } finally { setBusy(false); }
  }
  async function remove() { try { await del(`/api/bots/${botId}/agent/flow-key`); toast('Clave eliminada'); onChange?.(); } catch (err) { toast(err.message, { error: true }); } }
  return (
    <div className="callout info small col" style={{ gap: 8 }}>
      <div><strong>Endpoint del Flow</strong> (solo si tu Flow intercambia datos con un servidor): en el constructor de Flows → Configuración → URL del endpoint pon <code>{flow.endpointUrl}</code>. La clave pública del número debe ser la pareja de la clave privada que guardes aquí (la misma que usaba el bot: <code>PRIVATE_KEY</code>).</div>
      <div className="row" style={{ gap: 8 }}>
        {flow.hasKey ? <Badge tone="ok">clave privada guardada</Badge> : <Badge tone="warn">sin clave privada</Badge>}
        <Button size="sm" onClick={() => setOpen((o) => !o)}>{flow.hasKey ? 'Reemplazar clave' : 'Pegar clave privada'}</Button>
        {flow.hasKey ? <Button size="sm" variant="danger" onClick={remove}>Quitar</Button> : null}
      </div>
      {open ? (
        <div className="col" style={{ gap: 8 }}>
          <textarea className="input mono" rows={6} value={key} onChange={(e) => setKey(e.target.value)} placeholder="-----BEGIN PRIVATE KEY-----&#10;…&#10;-----END PRIVATE KEY-----" />
          <input className="input" type="password" value={pass} onChange={(e) => setPass(e.target.value)} placeholder="Passphrase (solo si la clave está cifrada)" />
          <div className="row end"><Button variant="primary" loading={busy} onClick={save} disabled={key.length < 100}>Guardar clave</Button></div>
        </div>
      ) : null}
    </div>
  );
}

function SheetsTest({ botId }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  async function run() {
    setBusy(true);
    try { const r = await post(`/api/bots/${botId}/agent/sheets/test`, {}); setResult(r); toast(`Hoja "${r.title}" accesible`); } catch (err) { setResult(null); toast(err.message, { error: true }); } finally { setBusy(false); }
  }
  return (
    <span className="row" style={{ gap: 8 }}>
      <Button size="sm" loading={busy} onClick={run}>Probar conexión con la hoja</Button>
      {result ? <span className="small muted">"{result.title}" · pestañas: {result.sheets.join(', ')}</span> : null}
    </span>
  );
}

/** Consola: simula la conversación completa (reglas + IA + botones) sin enviar nada. */
function Console({ botId, disabled }) {
  const toast = useToast();
  const [msgs, setMsgs] = useState([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [showTrace, setShowTrace] = useState(true);
  const boxRef = useRef(null);
  useEffect(() => { if (boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight; }, [msgs]);

  async function send({ text, buttonId }) {
    if (busy) return;
    setMsgs((m) => [...m, { role: 'user', text: text ?? buttonId }]);
    setDraft('');
    setBusy(true);
    try {
      const r = await post(`/api/bots/${botId}/agent/test`, { text, buttonId });
      setMsgs((m) => [...m, ...r.replies.map((rep) => ({ role: 'model', text: rep.text, raw: rep.raw })), { role: 'trace', trace: r.trace, state: r.state, handoff: r.handoff }]);
    } catch (err) {
      toast(err.message, { error: true });
      setMsgs((m) => [...m, { role: 'model', text: `⚠️ ${err.message}` }]);
    } finally { setBusy(false); }
  }
  async function reset() { await post(`/api/bots/${botId}/agent/test`, { reset: true }).catch(() => {}); setMsgs([]); }

  const buttonsOf = (raw) => raw?.interactive?.type === 'button' ? raw.interactive.action.buttons.map((b) => ({ id: b.reply.id, title: b.reply.title })) : raw?.interactive?.type === 'list' ? raw.interactive.action.sections.flatMap((s) => s.rows.map((r) => ({ id: r.id, title: r.title }))) : [];

  return (
    <div className="card pad col" style={{ gap: 12 }} id="agent-console">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div>
          <h3 style={{ margin: 0 }}>Probar el chatbot</h3>
          <p className="small muted" style={{ margin: '4px 0 0' }}>Conversa como un cliente. Se ejecutan las mismas reglas y la misma IA que en WhatsApp; no se envía nada ni se registran pedidos en la hoja. Toca los botones para responderlos.</p>
        </div>
        <Switch on={showTrace} onChange={setShowTrace} label="Ver por qué respondió" />
      </div>
      <div className="kb-play-box" ref={boxRef} style={{ minHeight: 260 }}>
        {msgs.length === 0 ? <span className="small faint">Prueba con "Hola", "Vengo de Instagram y quiero info de sus productos", "¿Venden cascos de moto?" o "quiero un asesor".</span> : null}
        {msgs.map((m, i) => m.role === 'trace' ? (
          showTrace ? <div key={i} className="tiny faint" style={{ alignSelf: 'center', textAlign: 'center' }}>↳ {m.trace.kind === 'ai' ? '🤖 IA' : m.trace.kind === 'rule' ? '⚙️ regla' : m.trace.kind} · {m.trace.decision}{m.trace.model ? ` · ${m.trace.model}` : ''}{m.trace.tokensIn ? ` · ${m.trace.tokensIn}+${m.trace.tokensOut} tokens` : ''} · {m.trace.ms} ms · paso: {m.state?.step ?? 'idle'}{m.handoff ? ' · ⏸ bot en pausa' : ''}{m.trace.tools?.length ? ` · herramientas: ${m.trace.tools.map((t) => `${t.name}${t.ok ? '' : ' ✘'}`).join(', ')}` : ''}</div> : null
        ) : (
          <div key={i} className={`msg ${m.role === 'user' ? 'outbound' : 'inbound'}`} style={{ maxWidth: '85%' }}>
            <div style={{ whiteSpace: 'pre-wrap' }}>{m.text}</div>
            {buttonsOf(m.raw).length ? <div className="row wrap" style={{ gap: 6, marginTop: 6 }}>{buttonsOf(m.raw).map((b) => <Button key={b.id} size="sm" onClick={() => send({ text: b.title, buttonId: b.id })}>{b.title}</Button>)}</div> : null}
          </div>
        ))}
        {busy ? <div className="msg inbound"><span className="spinner" /></div> : null}
      </div>
      <form className="row" style={{ gap: 8 }} onSubmit={(e) => { e.preventDefault(); if (draft.trim()) send({ text: draft.trim() }); }}>
        <input className="input" placeholder="Escribe como un cliente…" value={draft} onChange={(e) => setDraft(e.target.value)} style={{ flex: 1 }} id="agent-console-input" />
        <Button type="submit" variant="primary" loading={busy} disabled={!draft.trim()}><I.send /></Button>
        <Button type="button" onClick={reset}>Reiniciar</Button>
      </form>
      {disabled ? <div className="callout warn small">Sin clave de IA (GEMINI_API_KEY o ANTHROPIC_API_KEY) la IA no responde: solo funcionan las reglas (bienvenida, menú, carrito, asesor).</div> : null}
    </div>
  );
}

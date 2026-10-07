import React, { useEffect, useState } from 'react';
import { get } from '../api.js';
import { Badge, Button, Loading, Modal, fmtDateTime } from '../components/ui.jsx';

/** "¿Por qué respondió así?": trazas del motor nativo para una conversación. */
export default function AgentTracesModal({ conversationId, onClose }) {
  const [items, setItems] = useState(null);
  const [error, setError] = useState(null);
  const load = () => get(`/api/conversations/${conversationId}/agent/traces`).then((d) => setItems(d.items)).catch((e) => setError(e.message));
  useEffect(() => { load(); }, [conversationId]);
  const KIND = { ai: { label: 'IA', tone: 'accent' }, rule: { label: 'regla', tone: '' }, error: { label: 'error', tone: 'crit' }, skip: { label: 'sin respuesta', tone: '' } };
  return (
    <Modal title="¿Por qué respondió el chatbot?" onClose={onClose} wide footer={<span className="row" style={{ gap: 8 }}><Button onClick={load}>Actualizar</Button><Button variant="primary" onClick={onClose}>Cerrar</Button></span>}>
      {error ? <div className="callout crit small">{error}</div> : items === null ? <Loading /> : items.length === 0 ? (
        <p className="small muted">No hay trazas: este chat no lo atiende el motor nativo del CRM (o aún no ha respondido nada).</p>
      ) : (
        <div className="trace-list" id="agent-traces">
          {items.map((t) => {
            const k = KIND[t.kind] ?? KIND.rule;
            return (
              <div key={t.id} className="trace-item">
                <div className="row" style={{ gap: 8, justifyContent: 'space-between' }}>
                  <span className="row" style={{ gap: 8 }}><Badge tone={k.tone}>{k.label}</Badge><strong>{t.decision}</strong></span>
                  <span className="tiny faint">{fmtDateTime(t.createdAt)} · {t.ms} ms{t.model ? ` · ${t.model}` : ''}{t.tokensIn ? ` · ${t.tokensIn}+${t.tokensOut ?? 0} tokens` : ''} · {t.replies} respuesta{t.replies === 1 ? '' : 's'}</span>
                </div>
                <div className="small muted" style={{ marginTop: 4 }}>Cliente: <em>{t.input}</em></div>
                {Array.isArray(t.tools) && t.tools.length ? (
                  <div className="tools col" style={{ gap: 2 }}>
                    {t.tools.map((x, i) => <div key={i} className="tiny"><code>{x.name}({x.args})</code> → {x.ok ? <span>{x.result ?? 'ok'}</span> : <span style={{ color: 'var(--crit)' }}>✘ {x.error}</span>} <span className="faint">{x.ms} ms</span></div>)}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </Modal>
  );
}

import { useEffect, useRef, useState, useCallback } from 'react';
import { post } from '../api.js';

/**
 * Registro insertado de Meta reutilizable (misma lógica que Números de WhatsApp),
 * para el onboarding de los clientes del SaaS: el cliente conecta su propia
 * cuenta de Facebook/WhatsApp y el CRM lo asigna a ese número.
 */
let sdkPromise = null;
export function loadFacebookSdk(appId, version) {
  if (window.FB) return Promise.resolve(window.FB);
  if (sdkPromise) return sdkPromise;
  sdkPromise = new Promise((resolve, reject) => {
    window.fbAsyncInit = () => {
      window.FB.init({ appId, autoLogAppEvents: true, xfbml: true, version });
      resolve(window.FB);
    };
    const script = document.createElement('script');
    script.src = 'https://connect.facebook.net/es_LA/sdk.js';
    script.async = true;
    script.defer = true;
    script.crossOrigin = 'anonymous';
    script.onerror = () => { sdkPromise = null; reject(new Error('No se pudo cargar el SDK de Meta. Revisa bloqueadores de anuncios.')); };
    document.body.appendChild(script);
  });
  return sdkPromise;
}

/**
 * useEmbeddedSignup({ config, endpoint, onDone }) → { state, start(coexistence) }
 * state.step: idle | loading | dialog | session | exchange | error
 */
export function useEmbeddedSignup({ config, endpoint = '/api/billing/onboarding/meta', onDone }) {
  const [state, setState] = useState({ step: 'idle', detail: '' });
  const sessionRef = useRef({});

  useEffect(() => {
    const onMessage = (event) => {
      if (typeof event.origin !== 'string' || !event.origin.endsWith('facebook.com')) return;
      try {
        const data = JSON.parse(event.data);
        if (data?.type !== 'WA_EMBEDDED_SIGNUP') return;
        if (data.event === 'FINISH' || data.event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING') {
          sessionRef.current = { ...data.data, coexistence: data.event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' };
          setState({ step: 'session', detail: 'Número listo, esperando el código de Meta…' });
        } else if (data.event === 'CANCEL') {
          setState({ step: 'idle', detail: `Cancelaste en el paso ${data.data?.current_step ?? '?'}` });
        } else if (data.event === 'ERROR') {
          setState({ step: 'error', detail: data.data?.error_message ?? 'Error en el diálogo de Meta' });
        }
      } catch { /* otros mensajes */ }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const start = useCallback(async (coexistence = false) => {
    if (!config?.embeddedSignupConfigId) { setState({ step: 'error', detail: 'El registro insertado no está configurado en el servidor.' }); return; }
    setState({ step: 'loading', detail: 'Cargando el SDK de Meta…' });
    try {
      const FB = await loadFacebookSdk(config.metaAppId, config.metaGraphVersion);
      const loginOptions = {
        config_id: config.embeddedSignupConfigId,
        response_type: 'code',
        override_default_response_type: true,
        extras: { setup: {}, sessionInfoVersion: '3', version: 'v4', ...(coexistence ? { featureType: 'whatsapp_business_app_onboarding' } : {}) },
      };
      setState({ step: 'dialog', detail: 'Completa el registro en la ventana de Meta…' });
      const onLogin = (response) => {
        const code = response?.authResponse?.code;
        if (!code) { setState({ step: 'idle', detail: 'La ventana se cerró sin completar el registro.' }); return; }
        setState({ step: 'exchange', detail: 'Conectando tu número al CRM…' });
        const s = sessionRef.current;
        post(endpoint, { code, wabaId: s.waba_id, phoneNumberId: s.phone_number_id, coexistence: Boolean(s.coexistence || coexistence) })
          .then((result) => { setState({ step: 'done', detail: 'Número conectado' }); onDone?.(result); })
          .catch((err) => setState({ step: 'error', detail: err.message }));
      };
      FB.login(onLogin, loginOptions);
    } catch (err) {
      setState({ step: 'error', detail: err.message });
    }
  }, [config, endpoint, onDone]);

  return { state, start, busy: ['loading', 'dialog', 'exchange', 'session'].includes(state.step) };
}

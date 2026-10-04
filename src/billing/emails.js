import env from '../config/env.js';
import { sendMail, layout, button } from '../lib/mailer.js';
import { formatCop } from './wompi.js';

/** Correos del ciclo de vida de una suscripción. Todos son best-effort: nunca rompen el flujo. */

const crmUrl = () => env.PUBLIC_URL.replace(/\/$/, '');
const fmtDate = (d) => new Date(d).toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric' });

export async function sendWelcome({ user, subscription, plan }) {
  const trial = subscription.status === 'trialing';
  const body = `
    <p>Hola ${user.name.split(' ')[0]}, tu cuenta de <strong>${subscription.businessName}</strong> ya está creada en ValleyTech.</p>
    <p>Plan <strong>${plan.name}</strong>${trial ? ` · prueba gratis hasta el <strong>${fmtDate(subscription.trialEndsAt)}</strong>. Ese día se cobrará ${formatCop((plan.priceCop + (subscription.setupFeePaid ? 0 : plan.setupFeeCop)) * 100)} a la tarjeta guardada.` : ` · próximo cobro el ${fmtDate(subscription.currentPeriodEnd)}.`}</p>
    <p><strong>Tus siguientes pasos:</strong></p>
    <ol><li>Entra al CRM e inicia sesión con tu correo.</li><li>Conecta tu cuenta de Meta (Facebook) con el botón "Conectar WhatsApp".</li><li>Cuéntanos de tu negocio y nosotros creamos y conectamos tu chatbot.</li></ol>
    ${button(`${crmUrl()}/bienvenida`, 'Entrar a mi CRM')}
    <p>¿Dudas? Responde este correo o escríbenos por WhatsApp.</p>`;
  return sendMail({ to: user.email, subject: `Bienvenido a ValleyTech, ${subscription.businessName} 🎉`, html: layout({ title: '¡Tu cuenta está lista!', body }) });
}

export async function sendReceipt({ subscription, payment }) {
  const body = `
    <p>Recibimos tu pago de <strong>${formatCop(payment.amountCents)}</strong> (${payment.description ?? 'suscripción ValleyTech'}).</p>
    <p>Referencia: <code>${payment.reference}</code> · Transacción Wompi: <code>${payment.wompiTransactionId ?? '—'}</code></p>
    <p>Tu plan sigue activo hasta el <strong>${fmtDate(subscription.currentPeriodEnd)}</strong>.</p>
    ${button(`${crmUrl()}/suscripcion`, 'Ver mi suscripción')}`;
  return sendMail({ to: subscription.customerEmail, subject: `Pago recibido · ${formatCop(payment.amountCents)}`, html: layout({ title: 'Gracias por tu pago', body }) });
}

export async function sendTrialEnding({ subscription, plan }) {
  const body = `
    <p>Tu prueba gratis de <strong>${plan.name}</strong> termina el <strong>${fmtDate(subscription.trialEndsAt)}</strong>.</p>
    <p>${subscription.paymentSourceId ? `Ese día cobraremos ${formatCop((plan.priceCop + (subscription.setupFeePaid ? 0 : plan.setupFeeCop)) * 100)} a tu tarjeta terminada en ${subscription.cardLast4 ?? '····'}. No tienes que hacer nada.` : 'Para seguir usando tu chatbot, realiza el primer pago desde tu CRM.'}</p>
    ${button(`${crmUrl()}/suscripcion`, 'Ver mi suscripción')}`;
  return sendMail({ to: subscription.customerEmail, subject: 'Tu prueba gratis termina mañana', html: layout({ title: 'Mañana termina tu prueba', body }) });
}

export async function sendPaymentFailed({ subscription, plan, payUrl, reason }) {
  const body = `
    <p>No pudimos cobrar la mensualidad de <strong>${plan.name}</strong>${reason ? ` (${reason})` : ''}.</p>
    <p>Tienes hasta el <strong>${fmtDate(subscription.graceUntil)}</strong> para ponerte al día; después la cuenta se pausa (tus chats y datos se conservan).</p>
    ${button(payUrl, 'Pagar ahora')}
    <p>También puedes actualizar la tarjeta desde tu CRM → Suscripción.</p>`;
  return sendMail({ to: subscription.customerEmail, subject: 'No pudimos procesar tu pago', html: layout({ title: 'Pago pendiente', body }) });
}

export async function sendSuspended({ subscription, payUrl }) {
  const body = `
    <p>La suscripción de <strong>${subscription.businessName}</strong> quedó pausada por falta de pago. Tu chatbot dejó de responder y la bandeja está bloqueada, pero no se borró nada.</p>
    ${button(payUrl, 'Reactivar mi cuenta')}`;
  return sendMail({ to: subscription.customerEmail, subject: 'Tu cuenta está pausada', html: layout({ title: 'Cuenta pausada', body }) });
}

/** Aviso interno a ValleyTech: cliente nuevo o solicitud de chatbot. */
export async function notifyTeam(subject, lines) {
  if (!env.NOTIFY_EMAIL) return { skipped: 'NOTIFY_EMAIL vacío' };
  const body = `<ul>${lines.map((l) => `<li>${l}</li>`).join('')}</ul>${button(`${crmUrl()}/subscriptions`, 'Abrir Suscripciones')}`;
  return sendMail({ to: env.NOTIFY_EMAIL, subject, html: layout({ title: subject, body }) });
}

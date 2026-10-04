import axios from 'axios';
import env from '../config/env.js';
import logger from './logger.js';

/**
 * Correo transaccional por la API REST de Brevo (gratis hasta 300 correos/día,
 * no exige dominio propio: basta con verificar el remitente, p. ej. tu Gmail).
 *
 * Variables: BREVO_API_KEY, MAIL_FROM_EMAIL (remitente verificado en Brevo),
 * MAIL_FROM_NAME. Sin clave, el correo no se envía y queda en el log (la
 * plataforma funciona igual: el registro no depende del correo).
 */
export const mailConfigured = () => Boolean(env.BREVO_API_KEY && env.MAIL_FROM_EMAIL);

export async function sendMail({ to, subject, html, text, replyTo }) {
  const recipients = (Array.isArray(to) ? to : [to]).filter(Boolean).map((email) => ({ email }));
  if (!recipients.length) return { skipped: 'sin destinatario' };
  if (!mailConfigured()) {
    logger.info({ to: recipients.map((r) => r.email), subject }, 'Correo no enviado: configura BREVO_API_KEY y MAIL_FROM_EMAIL');
    return { skipped: 'sin configurar' };
  }
  try {
    const { data } = await axios.post(
      'https://api.brevo.com/v3/smtp/email',
      {
        sender: { email: env.MAIL_FROM_EMAIL, name: env.MAIL_FROM_NAME },
        to: recipients,
        subject,
        htmlContent: html,
        textContent: text ?? html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
        ...(replyTo ? { replyTo: { email: replyTo } } : {}),
      },
      { headers: { 'api-key': env.BREVO_API_KEY, 'content-type': 'application/json' }, timeout: 20000 }
    );
    return { messageId: data?.messageId ?? null };
  } catch (err) {
    const detail = err.response?.data?.message ?? err.message;
    logger.error({ to: recipients.map((r) => r.email), subject, err: detail }, 'No se pudo enviar el correo');
    return { error: detail };
  }
}

/** Envoltura HTML sencilla con la marca (funciona en todos los clientes de correo). */
export function layout({ title, body, footer = '' }) {
  return `<!doctype html><html lang="es"><body style="margin:0;background:#0b1220;font-family:Inter,Segoe UI,Arial,sans-serif;color:#e5eef7">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#0b1220;padding:32px 12px"><tr><td align="center">
<table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#111a2b;border:1px solid #1f2b40;border-radius:16px;overflow:hidden">
<tr><td style="padding:22px 28px;background:linear-gradient(90deg,#0f2a1f,#102a44)"><span style="font-size:20px;font-weight:800;letter-spacing:.3px;color:#fff">Valley<span style="color:#34d399">Tech</span></span></td></tr>
<tr><td style="padding:28px"><h1 style="margin:0 0 14px;font-size:22px;color:#fff">${title}</h1><div style="font-size:15px;line-height:1.6;color:#cbd5e1">${body}</div></td></tr>
<tr><td style="padding:16px 28px 24px;font-size:12px;color:#7c8aa5;border-top:1px solid #1f2b40">${footer || 'ValleyTech · Chatbots de WhatsApp con IA · Colombia'}</td></tr>
</table></td></tr></table></body></html>`;
}

export const button = (href, label) => `<p style="margin:22px 0"><a href="${href}" style="display:inline-block;background:#22c55e;color:#06231a;font-weight:700;text-decoration:none;padding:12px 22px;border-radius:999px">${label}</a></p>`;

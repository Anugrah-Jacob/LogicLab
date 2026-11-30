import { enc, b64u, seal, unseal, validEmail } from './util.js';

const RESEND_API = 'https://api.resend.com/emails';

export async function resolveResendKey(env, settings) {
  if (settings.resendKeyBlob) {
    try {
      return await unseal(env, settings.resendKeyBlob);
    } catch {
      return '';
    }
  }
  return env.RESEND_API_KEY || '';
}

export async function saveResendKey(env, value) {
  const blob = value ? await seal(env, value) : '';
  await env.DB.prepare('INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v')
    .bind('resend_key', blob)
    .run();
}

export const emailKeyHint = (key) => (key ? '••••' + key.slice(-4) : '');

export async function sendEmail(env, settings, { to, subject, text, html }) {
  const key = await resolveResendKey(env, settings);
  if (!key || !validEmail(settings.emailFrom))
    throw new Error(
      'Email delivery is not configured. Ask the administrator to configure Resend and a verified sender email.'
    );

  const response = await fetch(RESEND_API, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + key,
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      from: 'LogicLab <' + settings.emailFrom + '>',
      to: [to],
      subject,
      text,
      html
    })
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(
      typeof body.message === 'string'
        ? 'Email delivery failed: ' + body.message.slice(0, 240)
        : 'Email delivery failed. Check the Resend key and verified sender address.'
    );
  }
}

export async function makeAuthToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = b64u(bytes);
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(token));
  const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return { token, hash };
}

export async function hashAuthToken(token) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export const escapeHtml = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );

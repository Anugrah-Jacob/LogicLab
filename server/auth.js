// Accounts and sessions: sign-up, login, logout, and "who is calling?".
import {
  b64u,
  unb64u,
  enc,
  dec,
  json,
  fail,
  readJson,
  validEmail,
  validPassword,
  makePasswordRecord,
  checkPassword,
  hashPassword
} from './util.js';
import { escapeHtml, hashAuthToken, makeAuthToken, resolveResendKey, sendEmail } from './email.js';

const COOKIE = 'll_session';
const DAY = 864e5;

async function hmacKey(env) {
  if (!env.JWT_SECRET || env.JWT_SECRET.length < 16) throw new Error('JWT_SECRET is missing or too short');
  return crypto.subtle.importKey(
    'raw',
    enc.encode(env.JWT_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}
async function makeToken(env, uid) {
  const version = await env.DB.prepare('SELECT auth_version FROM users WHERE id=?').bind(uid).first();
  const payload = b64u(
    enc.encode(JSON.stringify({ uid, ver: version?.auth_version || 0, exp: Date.now() + 30 * DAY }))
  );
  return payload + '.' + b64u(await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(payload)));
}
const sessionCookie = (value, maxAge) =>
  `${COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;

/** Returns the identity from a valid session cookie, or null. */
async function readUid(env, request) {
  const m = new RegExp('(?:^|;\\s*)' + COOKIE + '=([^;]+)').exec(request.headers.get('cookie') || '');
  if (!m) return null;
  const [payload, sig] = m[1].split('.');
  if (!payload || !sig) return null;
  try {
    if (!(await crypto.subtle.verify('HMAC', await hmacKey(env), unb64u(sig), enc.encode(payload))))
      return null;
    const data = JSON.parse(dec.decode(unb64u(payload)));
    if (data.exp <= Date.now() || typeof data.uid !== 'string') return null;
    return { uid: data.uid, version: Number(data.ver) || 0 };
  } catch {
    return null;
  }
}

export const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, role: u.role });

/** The signed-in user row (null when not signed in or disabled). Refreshes last_login at most every 6 hours. */
export async function getAuth(env, request) {
  const session = await readUid(env, request);
  if (!session) return null;
  const user = await env.DB.prepare(
    'SELECT id,email,name,role,disabled,ai_limit,last_login,auth_version FROM users WHERE id=?'
  )
    .bind(session.uid)
    .first();
  if (!user || user.disabled || (Number(user.auth_version) || 0) !== session.version) return null;
  if (!user.last_login || Date.now() - user.last_login > 6 * 3600e3) {
    await env.DB.prepare('UPDATE users SET last_login=? WHERE id=?').bind(Date.now(), user.id).run();
  }
  return user;
}

/* ---- login throttle: 8 failed attempts per email per 15 minutes ---- */
async function throttled(env, key) {
  const r = await env.DB.prepare('SELECT n, ts FROM attempts WHERE k=?').bind(key).first();
  return !!r && Date.now() - r.ts < 15 * 60e3 && r.n >= 8;
}
async function noteFailure(env, key) {
  const r = await env.DB.prepare('SELECT n, ts FROM attempts WHERE k=?').bind(key).first();
  const n = r && Date.now() - r.ts < 15 * 60e3 ? r.n + 1 : 1;
  await env.DB.prepare('INSERT INTO attempts(k,n,ts) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET n=?, ts=?')
    .bind(key, n, Date.now(), n, Date.now())
    .run();
}

export async function signup(request, env, settings) {
  if (!settings.signupsOpen) return fail(403, 'Sign-ups are closed. Ask the administrator for an account.');
  const body = await readJson(request);
  const email = String(body.email || '')
    .trim()
    .toLowerCase();
  const name =
    String(body.name || '')
      .trim()
      .slice(0, 60) || email.split('@')[0];
  if (!validEmail(email)) return fail(400, 'Enter a valid email address.');
  if (!validPassword(body.password)) return fail(400, 'Password must be 8 to 128 characters.');
  if (
    settings.emailVerification &&
    (!(await resolveResendKey(env, settings)) || !validEmail(settings.emailFrom))
  )
    return fail(
      503,
      'Email verification is enabled but email delivery is not configured. Contact the administrator.'
    );
  if (await env.DB.prepare('SELECT 1 FROM users WHERE email=?').bind(email).first())
    return fail(409, 'An account with this email already exists.');
  const id = crypto.randomUUID();
  await env.DB.prepare(
    'INSERT INTO users(id,email,name,pass,created,last_login,email_verified) VALUES(?,?,?,?,?,?,?)'
  )
    .bind(
      id,
      email,
      name,
      await makePasswordRecord(body.password),
      Date.now(),
      Date.now(),
      settings.emailVerification ? 0 : 1
    )
    .run();
  if (settings.emailVerification) {
    try {
      await sendOneTimeEmail(request, env, settings, { id, email, name }, 'verify');
    } catch (e) {
      console.error('verification email delivery failed:', e.message);
      return fail(
        502,
        'Your account was created, but the verification email could not be sent. Use “Resend verification email” to try again.'
      );
    }
    return json({ verificationRequired: true });
  }
  return json({ user: { id, name, email, role: 'user' } }, 200, {
    'set-cookie': sessionCookie(await makeToken(env, id), 2592000)
  });
}

export async function login(request, env, settings) {
  const body = await readJson(request);
  const email = String(body.email || '')
    .trim()
    .toLowerCase();
  const key = 'login:' + email;
  if (await throttled(env, key)) return fail(429, 'Too many attempts. Try again in a few minutes.');
  const user = await env.DB.prepare('SELECT * FROM users WHERE email=?').bind(email).first();
  let ok = false;
  if (user) ok = await checkPassword(String(body.password || ''), user.pass);
  else await hashPassword('x', new Uint8Array(16)); // equalise timing for unknown emails
  if (!user) {
    await noteFailure(env, key);
    return fail(404, 'Account not found. Please sign up to create an account.');
  }
  if (!ok) {
    await noteFailure(env, key);
    return fail(401, 'Wrong email or password.');
  }
  if (user.disabled) return fail(403, 'This account has been disabled. Contact the administrator.');
  if (settings.emailVerification && !user.email_verified)
    return fail(
      403,
      'Verify your email address before signing in. You can resend the verification email below.'
    );
  await env.DB.prepare('DELETE FROM attempts WHERE k=?').bind(key).run();
  await env.DB.prepare('UPDATE users SET last_login=? WHERE id=?').bind(Date.now(), user.id).run();
  return json({ user: publicUser(user) }, 200, {
    'set-cookie': sessionCookie(await makeToken(env, user.id), 2592000)
  });
}

export const logout = () => json({ ok: true }, 200, { 'set-cookie': sessionCookie('', 0) });

const TOKEN_AGE = { verify: 24 * 3600e3, reset: 3600e3 };
const normalizedEmail = (value) =>
  String(value || '')
    .trim()
    .toLowerCase();

async function sendOneTimeEmail(request, env, settings, user, purpose) {
  const existing = await env.DB.prepare(
    'SELECT created FROM auth_tokens WHERE user_id=? AND purpose=? ORDER BY created DESC LIMIT 1'
  )
    .bind(user.id, purpose)
    .first();
  if (existing && Date.now() - existing.created < 60_000)
    throw new Error('Please wait before requesting another email.');
  const { token, hash } = await makeAuthToken();
  const now = Date.now();
  await env.DB.prepare('DELETE FROM auth_tokens WHERE user_id=? AND purpose=?').bind(user.id, purpose).run();
  await env.DB.prepare(
    'INSERT INTO auth_tokens(token_hash,user_id,purpose,expires,created) VALUES(?,?,?,?,?)'
  )
    .bind(hash, user.id, purpose, now + TOKEN_AGE[purpose], now)
    .run();
  const url = new URL('/', request.url);
  url.searchParams.set(purpose === 'verify' ? 'verify' : 'reset', token);
  const verification = purpose === 'verify';
  const action = verification ? 'Verify your email' : 'Reset your password';
  try {
    await sendEmail(env, settings, {
      to: user.email,
      subject: verification ? 'Verify your LogicLab email' : 'Reset your LogicLab password',
      text: `${verification ? 'Verify your LogicLab email address' : 'Reset your LogicLab password'} using this link: ${url}\n\nThis link expires in ${verification ? '24 hours' : '1 hour'}. If you did not request this, you can ignore this email.`,
      html: `<p>${action} for your LogicLab account:</p><p><a href="${escapeHtml(url)}">${action}</a></p><p>This link expires in ${verification ? '24 hours' : '1 hour'}. If you did not request this, you can ignore this email.</p>`
    });
  } catch (e) {
    await env.DB.prepare('DELETE FROM auth_tokens WHERE token_hash=?').bind(hash).run();
    throw e;
  }
}

export async function resendVerification(request, env, settings) {
  const body = await readJson(request);
  const email = normalizedEmail(body.email);
  if (validEmail(email)) {
    const user = await env.DB.prepare('SELECT id,email,name,email_verified FROM users WHERE email=?')
      .bind(email)
      .first();
    if (user && !user.email_verified) {
      try {
        await sendOneTimeEmail(request, env, settings, user, 'verify');
      } catch (e) {
        if (!e.message.startsWith('Please wait')) {
          console.error('verification email delivery failed:', e.message);
        }
      }
    }
  }
  return json({ message: 'If that account needs verification, a verification email has been sent.' });
}

export async function verifyEmail(request, env) {
  const { token } = await readJson(request);
  if (typeof token !== 'string' || token.length < 20)
    return fail(400, 'This verification link is invalid or expired.');
  const hash = await hashAuthToken(token);
  const record = await env.DB.prepare(
    "SELECT t.user_id,t.expires,u.id,u.email,u.name,u.role FROM auth_tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=? AND t.purpose='verify'"
  )
    .bind(hash)
    .first();
  if (!record || record.expires <= Date.now()) {
    if (record) await env.DB.prepare('DELETE FROM auth_tokens WHERE token_hash=?').bind(hash).run();
    return fail(400, 'This verification link is invalid or expired. Request a new one.');
  }
  const consumed = await env.DB.prepare(
    "DELETE FROM auth_tokens WHERE token_hash=? AND purpose='verify' AND expires>?"
  )
    .bind(hash, Date.now())
    .run();
  if (!consumed.meta.changes)
    return fail(400, 'This verification link is invalid or expired. Request a new one.');
  await env.DB.prepare('UPDATE users SET email_verified=1 WHERE id=?').bind(record.user_id).run();
  const user = { id: record.id, name: record.name, email: record.email, role: record.role };
  return json({ user }, 200, { 'set-cookie': sessionCookie(await makeToken(env, user.id), 2592000) });
}

export async function forgotPassword(request, env, settings) {
  const body = await readJson(request);
  const email = normalizedEmail(body.email);
  if (validEmail(email)) {
    const user = await env.DB.prepare('SELECT id,email,name FROM users WHERE email=?').bind(email).first();
    if (user) {
      try {
        await sendOneTimeEmail(request, env, settings, user, 'reset');
      } catch (e) {
        if (!e.message.startsWith('Please wait')) {
          console.error('password reset email delivery failed:', e.message);
        }
      }
    }
  }
  return json({ message: 'If an account exists for that email, a password reset link has been sent.' });
}

export async function resetPassword(request, env) {
  const body = await readJson(request);
  if (typeof body.token !== 'string' || body.token.length < 20)
    return fail(400, 'This password reset link is invalid or expired.');
  if (!validPassword(body.password)) return fail(400, 'Password must be 8 to 128 characters.');
  const hash = await hashAuthToken(body.token);
  const record = await env.DB.prepare(
    "SELECT t.user_id,t.expires,u.id,u.email,u.name,u.role FROM auth_tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=? AND t.purpose='reset'"
  )
    .bind(hash)
    .first();
  if (!record || record.expires <= Date.now()) {
    if (record) await env.DB.prepare('DELETE FROM auth_tokens WHERE token_hash=?').bind(hash).run();
    return fail(400, 'This password reset link is invalid or expired. Request a new one.');
  }
  const consumed = await env.DB.prepare(
    "DELETE FROM auth_tokens WHERE token_hash=? AND purpose='reset' AND expires>?"
  )
    .bind(hash, Date.now())
    .run();
  if (!consumed.meta.changes)
    return fail(400, 'This password reset link is invalid or expired. Request a new one.');
  await env.DB.prepare('UPDATE users SET pass=?,auth_version=auth_version+1,email_verified=1 WHERE id=?')
    .bind(await makePasswordRecord(body.password), record.user_id)
    .run();
  await env.DB.prepare("DELETE FROM attempts WHERE k=(SELECT 'login:' || email FROM users WHERE id=?)")
    .bind(record.user_id)
    .run();
  await env.DB.prepare("DELETE FROM auth_tokens WHERE user_id=? AND purpose IN ('reset','verify')")
    .bind(record.user_id)
    .run();
  const user = { id: record.id, name: record.name, email: record.email, role: record.role };
  return json({ user }, 200, { 'set-cookie': sessionCookie(await makeToken(env, user.id), 2592000) });
}

// HTTP API (runs inside the Hub Durable Object). Same routes as the original Node server.
import { Hono } from 'hono';
import { setCookie, deleteCookie } from 'hono/cookie';
import { z } from 'zod';
import { coinPacks, publicUser, safeHost, firstIdSince } from './db.js';
import { hashPassword, verifyPassword, signJwt, randomToken, randomHex, sha256Hex, safeEqual } from './crypto.js';
import { vapidKeys } from './push.js';
import { verifySupabaseSession, supabaseProviders } from './supabase.js';
import { ensureLevel, applyRate, levelsTable, saveLevelsTable, tierOf, weekOf, dayOf, earningsBetween, onlineSecondsToday, addAlert, inviteCodeFor } from './host-program.js';
import { findContact, CONTACT_ERROR } from './safety.js';
import {
  razorpayEnabled, createRazorpayOrder, verifyCheckoutSignature, verifyWebhookSignature, sendEmail, emailEnabled, iceServersFor,
  bokapgEnabled, createBokapgTransaction, bokapgStatus,
} from './services.js';
import { appOf, cookieName } from './hub.js';

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const LANG_RE = /^[\p{L} ,]{0,200}$/u;
const MAX_UPLOAD = 2 * 1024 * 1024;

export function buildApi(h) {
  const db = h.db;
  const env = h.env;
  const app = new Hono().basePath('/api');
  const fresh = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  const ip = (c) => c.req.header('cf-connecting-ip') || 'local';
  const isHttps = (c) => new URL(c.req.url).protocol === 'https:';
  const adminEmails = () => (env.ADMIN_EMAILS || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);

  // route wrapper: returned objects become JSON; thrown errors become { error }
  const R = (fn) => async (c) => {
    try {
      const out = await fn(c);
      return out instanceof Response ? out : c.json(out ?? { ok: true });
    } catch (e) {
      if (e instanceof z.ZodError) return c.json({ error: e.issues[0]?.message || 'Invalid input' }, 400);
      if (!e.status) console.error(e);
      return c.json({ error: e.status ? e.message : 'Something went wrong', ...(e.extra || {}) }, e.status || 500);
    }
  };
  const body = async (c) => { try { return await c.req.json(); } catch { return {}; } };
  const parse = (schema, data) => schema.parse(data ?? {});
  const auth = (...roles) => async (c, next) => {
    const u = await h.userFor(c.req.raw);
    if (!u) return c.json({ error: 'Please log in again' }, 401);
    if (roles.length && !roles.includes(u.role)) return c.json({ error: 'Not allowed' }, 403);
    c.set('user', u);
    return next();
  };
  const limit = (name, max, minutes) => async (c, next) => {
    if (h.limited(`${name}:${ip(c)}`, max, minutes * 60_000)) return c.json({ error: 'Too many attempts. Please wait a few minutes.' }, 429);
    return next();
  };
  const APP_LABEL = { user: 'Julo Milo', host: 'Julo Milo Host', admin: 'Julo Milo Admin' };
  const startSession = async (c, u) => {
    const app = appOf(c.req.raw);
    if (u.role === 'admin' && !h.isAdminEmail(u.email)) throw bad('Admin access for this account has been removed.', 403);
    if (u.role !== app) throw Object.assign(bad(`This is a ${u.role === 'user' ? 'member' : u.role} account. Please use the ${APP_LABEL[u.role]} app.`, 403), { extra: { code: 'WRONG_APP', role: u.role } });
    const token = await signJwt({ id: u.id, role: u.role, app, tv: u.token_version || 0 }, env.JWT_SECRET);
    setCookie(c, cookieName(app), token, { httpOnly: true, sameSite: 'Lax', secure: isHttps(c), maxAge: 30 * 24 * 3600, path: '/' });
    return token;
  };
  const endSession = (c) => deleteCookie(c, cookieName(appOf(c.req.raw)), { path: '/' });

  app.use('*', async (c, next) => {
    if (!env.JWT_SECRET || env.JWT_SECRET.length < 32) return c.json({ error: 'Server not configured: set the JWT_SECRET secret (32+ characters).' }, 500);
    return next();
  });

  app.get('/health', R(() => { db.prepare('SELECT 1').get(); return { ok: true }; }));

  // ================= auth & account =================
  const registerSchema = z.object({
    name: z.string().trim().min(2, 'Enter your name').max(40, 'Name can be up to 40 characters'),
    email: z.string().trim().toLowerCase().email('Enter a valid email').max(120, 'Email is too long'),
    password: z.string().min(8, 'Password must be at least 8 characters').max(100, 'Password can be up to 100 characters'),
    gender: z.enum(['', 'female', 'male', 'other']).default(''),
    languages: z.string().regex(LANG_RE).default('Hindi,English'),
    birthDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter your date of birth'),
    acceptTerms: z.boolean({ message: 'Please accept the Terms and Privacy Policy' }).refine((v) => v === true, { message: 'Please accept the Terms and Privacy Policy' }),
    refCode: z.string().trim().toUpperCase().max(12).optional(),
  });
  /** New host: default rates, and the inviting host (if a valid invite code was used). */
  const createHostProfile = (id, refCode) => {
    const referrer = refCode ? db.prepare('SELECT user_id FROM host_profiles WHERE invite_code = ?').get(refCode) : null;
    db.prepare('INSERT INTO host_profiles (user_id, audio_rate, video_rate, referrer_id) VALUES (?,?,?,?)').run(id, h.setting('default_audio_rate'), h.setting('default_video_rate'), referrer?.user_id ?? null);
    if (referrer) addAlert(h, referrer.user_id, 'referral', 'A host joined with your invite 🎉', `You'll earn ${h.setting('referral_pct')}% of what they earn.`, '/host/invite');
  };
  const age = (d) => {
    const b = new Date(d); const n = new Date();
    let a = n.getFullYear() - b.getFullYear();
    if (n.getMonth() < b.getMonth() || (n.getMonth() === b.getMonth() && n.getDate() < b.getDate())) a--;
    return a;
  };

  app.post('/auth/register', limit('auth', 20, 15), R(async (c) => {
    const f = parse(registerSchema, await body(c));
    if (Number.isNaN(Date.parse(f.birthDate)) || age(f.birthDate) < 18) throw bad('You must be 18 or older to use Julo Milo');
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(f.email)) throw bad('An account with this email already exists');
    // The app decides the account type: the friends app makes members, the host app makes hosts,
    // and the admin app only accepts emails listed in ADMIN_EMAILS.
    const role = appOf(c.req.raw);
    if (role === 'admin' && !adminEmails().includes(f.email)) throw bad('Admin accounts can only be created for approved admin emails.', 403);
    const pw = await hashPassword(f.password);
    const id = db.prepare('INSERT INTO users (role, name, email, password_hash, gender, languages, birth_date) VALUES (?,?,?,?,?,?,?)')
      .run(role, f.name, f.email, pw, f.gender, f.languages, f.birthDate).lastInsertRowid;
    if (role === 'host') createHostProfile(id, f.refCode);
    if (role === 'user' && h.setting('signup_bonus') > 0) h.moveCoins(id, h.setting('signup_bonus'), 'bonus', 'Welcome bonus');
    const u = fresh(id);
    if (role === 'user') h.toHosts('customer:joined', h.customerCard(u));
    const token = await startSession(c, u);
    return { user: h.me(u), token };
  }));

  app.post('/auth/login', limit('auth', 20, 15), R(async (c) => {
    const { email, password } = parse(z.object({ email: z.string().trim().toLowerCase(), password: z.string() }), await body(c));
    let u = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (u && !String(u.password_hash || '').startsWith('pbkdf2$')) throw bad('This account uses Google sign-in. Tap "Continue with Google", or use "Forgot password" to set a password.', 401);
    if (!u || !(await verifyPassword(password, u.password_hash))) throw bad('Wrong email or password', 401);
    if (u.status === 'blocked') throw bad(u.block_reason ? `This account has been blocked: ${u.block_reason}. Contact support.` : 'This account has been blocked. Contact support.', 403);
    if (appOf(c.req.raw) === 'admin' && adminEmails().includes(email) && u.role !== 'admin') {
      db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(u.id);
      db.prepare('DELETE FROM host_profiles WHERE user_id = ?').run(u.id);
      u = fresh(u.id);
    }
    const token = await startSession(c, u);
    return { user: h.me(u), token };
  }));

  // Sign in / sign up with Google via Supabase Auth. The app sends the Supabase access token; new people get
  // { needsProfile } first, then send it again with date of birth, languages and terms (the 18+ rule still applies).
  // Sign in / sign up with Google or phone OTP via Supabase Auth. The app sends the Supabase access token; new people
  // get { needsProfile } first, then send it again with name (phone), date of birth, languages and terms (18+ rule applies).
  const socialSchema = z.object({
    accessToken: z.string().min(20).max(8000),
    name: z.string().trim().max(40, 'Name can be up to 40 characters').optional(),
    birthDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    gender: z.enum(['', 'female', 'male', 'other']).default(''),
    languages: z.string().regex(LANG_RE).default('Hindi,English'),
    acceptTerms: z.boolean().optional(),
    refCode: z.string().trim().toUpperCase().max(12).optional(),
  });
  const socialSignIn = async (c, want) => {
    const b = parse(socialSchema, await body(c));
    const g = await verifySupabaseSession(b.accessToken, env, want);
    const app = appOf(c.req.raw);

    let u = db.prepare('SELECT * FROM users WHERE supabase_id = ?').get(g.id);
    if (!u) {
      // Same verified email / phone already registered: link this sign-in method to that account.
      u = g.email ? db.prepare('SELECT * FROM users WHERE email = ?').get(g.email) : db.prepare('SELECT * FROM users WHERE phone = ?').get(g.phone);
      if (u) {
        if (u.supabase_id && u.supabase_id !== g.id) throw bad(g.email ? 'This email is linked to a different Google account.' : 'This number is linked to a different account.', 409);
        db.prepare('UPDATE users SET supabase_id = ? WHERE id = ?').run(g.id, u.id);
        u = fresh(u.id);
      }
    }
    if (u) {
      if (u.status === 'blocked') throw bad(u.block_reason ? `This account has been blocked: ${u.block_reason}. Contact support.` : 'This account has been blocked. Contact support.', 403);
      if (app === 'admin' && g.email && adminEmails().includes(u.email) && u.role !== 'admin') {
        db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(u.id);
        db.prepare('DELETE FROM host_profiles WHERE user_id = ?').run(u.id);
        u = fresh(u.id);
      }
      const token = await startSession(c, u);
      return { user: h.me(u), token };
    }

    // New account
    if (app === 'admin' && !(g.email && adminEmails().includes(g.email))) throw bad('Admin accounts can only be created for approved admin emails.', 403);
    const needsName = g.provider === 'phone';
    if (!b.birthDate || b.acceptTerms !== true || (needsName && !(b.name && b.name.length >= 2))) {
      return { needsProfile: true, needsName, name: g.name, email: g.email, phone: g.phone };
    }
    if (Number.isNaN(Date.parse(b.birthDate)) || age(b.birthDate) < 18) throw bad('You must be 18 or older to use Julo Milo');
    const name = (needsName ? b.name : ((g.name || '').trim().length >= 2 ? g.name.trim() : g.email.split('@')[0])).slice(0, 40);
    // phone-only accounts get an internal placeholder email (never shown or emailed)
    const email = g.email || `${g.phone.replace(/\D/g, '')}@phone.milojulo.app`;
    const id = db.prepare("INSERT INTO users (role, name, email, password_hash, gender, languages, birth_date, supabase_id, phone) VALUES (?,?,?,'',?,?,?,?,?)")
      .run(app, name, email, b.gender, b.languages, b.birthDate, g.id, g.phone).lastInsertRowid;
    if (app === 'host') createHostProfile(id, b.refCode);
    if (app === 'user' && h.setting('signup_bonus') > 0) h.moveCoins(id, h.setting('signup_bonus'), 'bonus', 'Welcome bonus');
    const nu = fresh(id);
    if (app === 'user') h.toHosts('customer:joined', h.customerCard(nu));
    const token = await startSession(c, nu);
    return { user: h.me(nu), token, created: true };
  };
  app.post('/auth/google', limit('auth', 30, 15), R((c) => socialSignIn(c, ['google'])));
  app.post('/auth/phone', limit('auth', 30, 15), R((c) => socialSignIn(c, ['phone'])));

  // ---- Member sign-in with an emailed one-time code: email → 6-digit code → (new members) name. ----
  const OTP_MINUTES = 10;
  const OTP_RESEND_SECONDS = 30;
  const OTP_MAX_TRIES = 5;
  const emailSchema = z.string().trim().toLowerCase().email('Enter a valid email').max(120);
  const otpHash = (email, code) => sha256Hex(`${env.JWT_SECRET}:otp:${email}:${code}`);
  const memberOnly = (c) => { if (appOf(c.req.raw) !== 'user') throw bad('Email codes are only for the member app.', 403); };

  app.post('/auth/email/send', limit('email', 10, 15), R(async (c) => {
    memberOnly(c);
    const local = ['localhost', '127.0.0.1'].includes(new URL(c.req.url).hostname);
    if (!emailEnabled(env) && !local) throw bad('Email sign-in is not set up yet (set BREVO_API_KEY or RESEND_API_KEY).', 503);
    const { email } = parse(z.object({ email: emailSchema }), await body(c));
    if (h.limited(`otp-mail:${email}`, 5, 60 * 60_000)) throw bad('Too many codes sent to this email. Try again in an hour.', 429);
    const prev = db.prepare("SELECT (strftime('%s','now') - strftime('%s', sent_at)) AS ago FROM email_otps WHERE email = ?").get(email);
    if (prev && prev.ago < OTP_RESEND_SECONDS) throw bad(`Please wait ${OTP_RESEND_SECONDS - prev.ago}s before asking for a new code.`, 429);
    const u = db.prepare('SELECT role, status FROM users WHERE email = ?').get(email);
    if (u && u.role !== 'user') throw bad(`This is a ${u.role} account. Please use the ${APP_LABEL[u.role]} app.`, 403);
    if (u && u.status === 'blocked') throw bad('This account has been blocked. Contact support.', 403);
    const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
    const code = String(n).padStart(6, '0');
    db.prepare(`INSERT INTO email_otps (email, code_hash, expires_at, attempts, verified, sent_at) VALUES (?, ?, datetime('now', '+${OTP_MINUTES} minutes'), 0, 0, datetime('now'))
      ON CONFLICT(email) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, verified = 0, sent_at = excluded.sent_at`)
      .run(email, await otpHash(email, code));
    try {
      await sendEmail(env, {
        to: email,
        subject: `${code} is your Julo Milo code`,
        text: `Your Julo Milo sign-in code is ${code}\n\nIt works for ${OTP_MINUTES} minutes. If you didn't ask for it, ignore this email.`,
        html: `<p>Your Julo Milo sign-in code is</p><p style="font-size:30px;font-weight:800;letter-spacing:6px">${code}</p><p>It works for ${OTP_MINUTES} minutes. If you didn't ask for it, ignore this email.</p>`,
      });
    } catch (e) {
      console.error('OTP email failed', e?.message);
      db.prepare('DELETE FROM email_otps WHERE email = ?').run(email);
      const why = String(e?.message || '').match(/(Brevo key format|Brevo \d+|\(\d+\)|BREVO_SENDER)/)?.[1] || 'network';
      throw bad(`Could not send the code (${why}). Please try again.`, 502);
    }
    return { ok: true, resendIn: OTP_RESEND_SECONDS, newUser: !u };
  }));

  // Members can also start with just a name: the phone keeps a random device key (only its hash is stored, as an
  // internal placeholder email), so the same phone signs back into the same account. No email, no password.
  app.post('/auth/name', limit('auth', 20, 15), R(async (c) => {
    if (appOf(c.req.raw) !== 'user') throw bad('Name sign-in is only for the member app.', 403);
    const b = parse(z.object({
      name: z.string().trim().min(2, 'Name must be at least 2 characters').max(40, 'Name can be up to 40 characters'),
      deviceKey: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/, 'Please refresh the page and try again'),
    }), await body(c));
    const email = `g${(await sha256Hex(`${env.JWT_SECRET}:device:${b.deviceKey}`)).slice(0, 40)}@guest.milojulo.app`;
    const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (u) {
      if (u.status === 'blocked') throw bad(u.block_reason ? `This account has been blocked: ${u.block_reason}. Contact support.` : 'This account has been blocked. Contact support.', 403);
      const token = await startSession(c, u);
      return { user: h.me(u), token };
    }
    if (findContact(b.name)) throw bad(CONTACT_ERROR);
    const id = db.prepare("INSERT INTO users (role, name, email, password_hash, gender, languages) VALUES ('user', ?, ?, '', '', 'Hindi,English')").run(b.name, email).lastInsertRowid;
    if (h.setting('signup_bonus') > 0) h.moveCoins(id, h.setting('signup_bonus'), 'bonus', 'Welcome bonus');
    const nu = fresh(id);
    h.toHosts('customer:joined', h.customerCard(nu));
    const token = await startSession(c, nu);
    return { user: h.me(nu), token, created: true };
  }));

  app.post('/auth/email/verify', limit('auth', 30, 15), R(async (c) => {
    memberOnly(c);
    const b = parse(z.object({
      email: emailSchema,
      code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code'),
      name: z.string().trim().min(2, 'Name must be at least 2 characters').max(40, 'Name can be up to 40 characters').optional(),
      adult: z.boolean().optional(),
    }), await body(c));
    const row = db.prepare("SELECT *, expires_at > datetime('now') AS live FROM email_otps WHERE email = ?").get(b.email);
    if (!row || !row.live) throw bad('This code has expired. Tap "Resend code".');
    if (row.attempts >= OTP_MAX_TRIES) throw bad('Too many wrong tries. Tap "Resend code" for a new one.', 429);
    if (!safeEqual(await otpHash(b.email, b.code), row.code_hash)) {
      db.prepare('UPDATE email_otps SET attempts = attempts + 1 WHERE email = ?').run(b.email);
      throw bad('Wrong code. Check your email and try again.');
    }
    const u = db.prepare('SELECT * FROM users WHERE email = ?').get(b.email);
    if (u) {
      if (u.status === 'blocked') throw bad(u.block_reason ? `This account has been blocked: ${u.block_reason}. Contact support.` : 'This account has been blocked. Contact support.', 403);
      db.prepare('DELETE FROM email_otps WHERE email = ?').run(b.email);
      const token = await startSession(c, u);
      return { user: h.me(u), token };
    }
    // New member: the code is right; ask for a name (and the 18+ confirmation), then create the account.
    if (!b.name || b.adult !== true) {
      db.prepare('UPDATE email_otps SET verified = 1 WHERE email = ?').run(b.email);
      return { needsName: true };
    }
    if (findContact(b.name)) throw bad(CONTACT_ERROR);
    db.prepare('DELETE FROM email_otps WHERE email = ?').run(b.email);
    const id = db.prepare("INSERT INTO users (role, name, email, password_hash, gender, languages) VALUES ('user', ?, ?, '', '', 'Hindi,English')").run(b.name, b.email).lastInsertRowid;
    if (h.setting('signup_bonus') > 0) h.moveCoins(id, h.setting('signup_bonus'), 'bonus', 'Welcome bonus');
    const nu = fresh(id);
    h.toHosts('customer:joined', h.customerCard(nu));
    const token = await startSession(c, nu);
    return { user: h.me(nu), token, created: true };
  }));

  app.post('/auth/logout', R((c) => { endSession(c); return { ok: true }; }));

  app.post('/auth/logout-all', auth(), R((c) => {
    const u = c.get('user');
    db.prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?').run(u.id);
    h.disconnectUser(u.id);
    endSession(c);
    return { ok: true };
  }));

  app.post('/auth/forgot', limit('email', 5, 60), R(async (c) => {
    const { email } = parse(z.object({ email: z.string().trim().toLowerCase().email('Enter a valid email') }), await body(c));
    const u = db.prepare("SELECT * FROM users WHERE email = ? AND status = 'active' AND role = ?").get(email, appOf(c.req.raw));
    if (u) {
      const token = randomToken(32);
      db.prepare("INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, datetime('now', '+1 hour'))").run(await sha256Hex(token), u.id);
      const link = `${env.APP_URL || new URL(c.req.url).origin}/reset#${token}`;
      const name = u.name.replace(/[<>&"]/g, '');
      await sendEmail(env, {
        to: u.email,
        subject: 'Reset your Julo Milo password',
        text: `Hi ${u.name},\n\nUse this link to set a new password (valid for 1 hour):\n${link}\n\nIf you didn't ask for this, ignore this email.`,
        html: `<p>Hi ${name},</p><p><a href="${link}">Set a new password</a>. The link works for 1 hour.</p><p>If you didn't ask for this, ignore this email.</p>`,
      });
    }
    return { ok: true };
  }));

  app.post('/auth/reset', limit('auth', 20, 15), R(async (c) => {
    const { token, password } = parse(z.object({ token: z.string().min(10), password: z.string().min(8, 'Password must be at least 8 characters').max(100) }), await body(c));
    const hash = await sha256Hex(token);
    const row = db.prepare("SELECT * FROM password_resets WHERE token_hash = ? AND used = 0 AND expires_at > datetime('now')").get(hash);
    if (!row) throw bad('This reset link has expired. Request a new one.');
    const pw = await hashPassword(password);
    db.transaction(() => {
      db.prepare('UPDATE password_resets SET used = 1 WHERE token_hash = ?').run(hash);
      db.prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?').run(pw, row.user_id);
    })();
    h.disconnectUser(row.user_id);
    const u = fresh(row.user_id);
    if (u.role !== appOf(c.req.raw)) return { ok: true, loginElsewhere: u.role };
    await startSession(c, u);
    return { user: h.me(u) };
  }));

  app.get('/me', auth(), R((c) => h.me(c.get('user'), c.req.header('x-mj-device'))));

  app.patch('/me', auth(), R(async (c) => {
    const f = parse(z.object({
      name: z.string().trim().min(2, 'Name must be at least 2 characters').max(40, 'Name can be up to 40 characters').optional(),
      bio: z.string().max(300, 'About you can be up to 300 characters').optional(),
      gender: z.enum(['', 'female', 'male', 'other']).optional(),
      city: z.string().max(60, 'City can be up to 60 characters').optional(),
      languages: z.string().regex(LANG_RE, 'Languages: letters and commas only').optional(),
    }), await body(c));
    const u = c.get('user');
    if (u.role === 'host') {
      for (const k of ['name', 'bio', 'city']) {
        const why = f[k] && findContact(f[k]);
        if (why) { if (recordViolation(u, null, f[k], `${why} in profile`)) throw bad(BANNED_ERROR, 403); throw bad(CONTACT_ERROR); }
      }
    }
    for (const [k, v] of Object.entries(f)) db.prepare(`UPDATE users SET ${k} = ? WHERE id = ?`).run(v, u.id);
    return h.me(fresh(u.id));
  }));

  app.post('/me/password', auth(), limit('auth', 20, 15), R(async (c) => {
    const { current, password } = parse(z.object({ current: z.string().default(''), password: z.string().min(8, 'New password must be at least 8 characters').max(100) }), await body(c));
    const u = c.get('user');
    const hasPassword = String(u.password_hash || '').startsWith('pbkdf2$');
    if (hasPassword && !(await verifyPassword(current, u.password_hash))) throw bad('Current password is wrong');
    db.prepare('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?').run(await hashPassword(password), u.id);
    await startSession(c, fresh(u.id));
    return { ok: true };
  }));

  // Photos: the app resizes and re-encodes on the device (which strips EXIF/GPS); the server accepts only real
  // JPEG/PNG/WebP files up to 2 MB, stores them under random names and serves them with nosniff.
  const saveAvatar = async (c, u) => {
    const form = await c.req.parseBody().catch(() => ({}));
    const file = form.photo;
    if (!file || typeof file === 'string') throw bad('Choose a photo');
    if (file.size > MAX_UPLOAD) throw bad('Photo must be under 2 MB');
    const buf = new Uint8Array(await file.arrayBuffer());
    const type = sniffImage(buf);
    if (!type) throw bad('That file is not a supported image');
    const name = `${randomHex(16)}.${type.split('/')[1]}`;
    db.prepare('INSERT INTO uploads (name, user_id, type, data) VALUES (?,?,?,?)').run(name, u.id, type, buf.buffer);
    if (u.avatar?.startsWith('/uploads/')) db.prepare('DELETE FROM uploads WHERE name = ?').run(u.avatar.slice(9));
    db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run(`/uploads/${name}`, u.id);
    return `/uploads/${name}`;
  };
  app.post('/me/avatar', auth(), limit('upload', 20, 60), R(async (c) => {
    const u = c.get('user');
    await saveAvatar(c, u);
    return h.me(fresh(u.id));
  }));

  // ================= host photos & videos (profile gallery) =================
  const PART = 1_800_000;
  const MEDIA_LIMITS = { photo: { max: 8, bytes: 3 * 1024 * 1024 }, video: { max: 3, bytes: 30 * 1024 * 1024 } };
  const mediaOf = (hostId) => db.prepare('SELECT id, kind, name, type, created_at FROM host_media WHERE host_id = ? ORDER BY id').all(hostId)
    .map((m) => ({ id: m.id, kind: m.kind, url: `/uploads/m/${m.name}`, type: m.type }));
  app.get('/host/media', auth('host'), R((c) => mediaOf(c.get('user').id)));
  app.post('/host/media', auth('host'), limit('upload', 20, 60), R(async (c) => {
    const form = await c.req.parseBody().catch(() => ({}));
    const file = form.file;
    if (!file || typeof file === 'string') throw bad('Choose a photo or video');
    const buf = new Uint8Array(await file.arrayBuffer());
    const type = sniffImage(buf) || sniffVideo(buf);
    if (!type) throw bad('Use a JPG, PNG or WebP photo, or an MP4 / MOV / WebM video');
    const kind = type.startsWith('video/') ? 'video' : 'photo';
    const lim = MEDIA_LIMITS[kind];
    if (buf.length > lim.bytes) throw bad(kind === 'video' ? 'Video must be under 30 MB (about 1 minute)' : 'Photo must be under 3 MB');
    const id = c.get('user').id;
    const have = db.prepare('SELECT COUNT(*) n FROM host_media WHERE host_id = ? AND kind = ?').get(id, kind).n;
    if (have >= lim.max) throw bad(`You can add up to ${lim.max} ${kind}s. Delete one first.`);
    const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm' }[type];
    const name = `${randomHex(16)}.${ext}`;
    for (let i = 0, k = 0; i < buf.length; i += PART, k++) {
      db.prepare('INSERT INTO upload_parts (name, idx, data) VALUES (?,?,?)').run(name, k, buf.slice(i, i + PART).buffer);
    }
    db.prepare('INSERT INTO host_media (host_id, kind, name, type, size) VALUES (?,?,?,?,?)').run(id, kind, name, type, buf.length);
    return mediaOf(id);
  }));
  app.delete('/host/media/:id', auth('host'), R((c) => {
    const id = c.get('user').id;
    const m = db.prepare('SELECT * FROM host_media WHERE id = ? AND host_id = ?').get(Number(c.req.param('id')), id);
    if (m) { db.prepare('DELETE FROM upload_parts WHERE name = ?').run(m.name); db.prepare('DELETE FROM host_media WHERE id = ?').run(m.id); }
    return mediaOf(id);
  }));
  app.get('/hosts/:id/media', auth(), R((c) => mediaOf(Number(c.req.param('id')))));

  app.delete('/me', auth('user', 'host'), R(async (c) => {
    const { password, confirm } = parse(z.object({ password: z.string().default(''), confirm: z.string().default('') }), await body(c));
    const u = c.get('user');
    const hasPassword = String(u.password_hash || '').startsWith('pbkdf2$');
    if (hasPassword ? !(await verifyPassword(password, u.password_hash)) : confirm !== 'DELETE') throw bad(hasPassword ? 'Password is wrong' : 'Type DELETE to confirm');
    for (const lc of db.prepare('SELECT id FROM live_calls WHERE user_id = ? OR host_id = ?').all(u.id, u.id)) h.endCall(lc.id, 'disconnected');
    h.disconnectUser(u.id);
    ratingsCache = null;
    db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
    endSession(c);
    return { ok: true };
  }));

  app.get('/push/key', R(async () => ({ publicKey: (await vapidKeys(db, env)).publicKey })));
  app.post('/push/subscribe', auth(), R(async (c) => {
    const sub = parse(z.object({ endpoint: z.string().url().max(1000).refine((s) => s.startsWith('https://'), 'Bad endpoint'), keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }) }), await body(c));
    db.prepare('INSERT INTO push_subscriptions (endpoint, user_id, keys) VALUES (?,?,?) ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, keys = excluded.keys')
      .run(sub.endpoint, c.get('user').id, JSON.stringify(sub.keys));
    return { ok: true };
  }));
  app.post('/push/unsubscribe', auth(), R(async (c) => {
    db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?').run(String((await body(c)).endpoint || ''), c.get('user').id);
    return { ok: true };
  }));

  // ================= config / ice =================
  const testPaymentsAllowed = () => !bokapgEnabled(env) && !razorpayEnabled(env) && env.ALLOW_TEST_PAYMENTS === 'true';
  // BokaPG wins when its token is set; otherwise Razorpay; otherwise local test mode or off.
  // "Enter your own amount" top-up; null when the admin turned it off.
  const customAmount = () => {
    const rate = h.setting('custom_coins_per_rupee');
    if (!(rate > 0)) return null;
    const min = Math.max(1, h.setting('custom_min_inr') || 10);
    return { coinsPerRupee: rate, min, max: Math.max(min, h.setting('custom_max_inr') || 10000) };
  };
  const paymentMode = () => (bokapgEnabled(env) ? 'bokapg' : razorpayEnabled(env) ? 'razorpay' : testPaymentsAllowed() ? 'test' : 'off');
  app.get('/ice', auth(), R(async (c) => ({ iceServers: await iceServersFor(env, c.get('user').id) })));
  app.get('/config', R(async () => ({
    chatCost: h.setting('chat_cost'),
    packs: coinPacks(db),
    customAmount: customAmount(),
    callRates: { audio: levelsTable(db)[0].audio, video: levelsTable(db)[0].video }, // coins/min at level 1, set by the admin
    emailOtp: emailEnabled(env), // members sign in with an emailed code once email sending is set up
    payments: paymentMode(),
    ...(await (async () => {
      const pv = await supabaseProviders(env);
      const on = pv.google || pv.phone;
      return { supabase: on ? { url: env.SUPABASE_URL, key: env.SUPABASE_PUBLISHABLE_KEY, google: pv.google, phone: pv.phone } : null };
    })()),
    freeTrial: { enabled: h.setting('free_trial_enabled') === 1, seconds: h.setting('free_trial_seconds') },
  })));

  // ================= discover =================
  const hostBase = `u.id, u.name, u.avatar, u.bio, u.gender, u.city, u.languages, u.last_seen_at, h.online, h.busy, h.audio_rate, h.video_rate, h.accept_audio, h.accept_video, (h.kyc_status = 'verified') AS verified, h.gender_verified`;
  const hostCols = `${hostBase},
    (SELECT ROUND(AVG(stars), 1) FROM host_reviews r WHERE r.host_id = u.id) AS rating, (SELECT COUNT(*) FROM host_reviews r WHERE r.host_id = u.id) AS reviews`;
  const withPresence = (x) => ({ ...x, online: x.online ? h.hostOnline(x.id) : 0 });

  // Star averages for the host list, kept in memory: the list is opened far more often than reviews change.
  let ratingsCache = null;
  const ratings = () => (ratingsCache ||= new Map(db.prepare('SELECT host_id, ROUND(AVG(stars), 1) AS rating, COUNT(*) AS reviews FROM host_reviews GROUP BY host_id').all().map((x) => [x.host_id, x])));

  app.get('/hosts', auth('user', 'admin'), R((c) => {
    const me = c.get('user').id;
    const { lang, q } = c.req.query();
    let rows = db.prepare(`SELECT ${hostBase} FROM host_profiles h CROSS JOIN users u ON u.id = h.user_id
      WHERE u.role = 'host' AND u.status = 'active' AND h.approved = 1
      AND u.id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = ?)
      AND u.id NOT IN (SELECT blocker_id FROM blocks WHERE blocked_id = ?)
      ORDER BY u.last_seen_at DESC`).all(me, me);
    const stars = ratings();
    rows = rows.map((x) => withPresence({ ...x, rating: stars.get(x.id)?.rating ?? null, reviews: stars.get(x.id)?.reviews || 0 }));
    if (lang) rows = rows.filter((x) => x.languages.toLowerCase().includes(String(lang).toLowerCase()));
    if (q) rows = rows.filter((x) => x.name.toLowerCase().includes(String(q).toLowerCase()));
    return rows;
  }));

  app.get('/hosts/:id', auth(), R((c) => {
    const x = db.prepare(`SELECT ${hostCols} FROM users u JOIN host_profiles h ON h.user_id = u.id WHERE u.id = ? AND u.role = 'host'`).get(Number(c.req.param('id')));
    if (!x) throw bad('Host not found', 404);
    const stats = db.prepare("SELECT COUNT(*) calls, COALESCE(SUM(seconds),0) seconds FROM calls WHERE host_id = ? AND status = 'ended'").get(x.id);
    return { ...withPresence(x), ...stats };
  }));

  // ================= ratings & reviews =================
  const reviewsOf = (hostId, limit = 20) => db.prepare(`SELECT r.id, r.stars, r.body, r.created_at, COALESCE(u.name, 'Member') AS name, u.avatar
    FROM host_reviews r LEFT JOIN users u ON u.id = r.user_id WHERE r.host_id = ? ORDER BY r.id DESC LIMIT ?`).all(hostId, limit)
    .map((r) => ({ ...r, name: String(r.name).split(' ')[0] })); // first name only
  const ratingOf = (hostId) => {
    const a = db.prepare('SELECT ROUND(AVG(stars), 1) avg, COUNT(*) n FROM host_reviews WHERE host_id = ?').get(hostId);
    const dist = Object.fromEntries([5, 4, 3, 2, 1].map((s) => [s, db.prepare('SELECT COUNT(*) n FROM host_reviews WHERE host_id = ? AND stars = ?').get(hostId, s).n]));
    return { avg: a.avg || 0, count: a.n, dist };
  };
  app.get('/hosts/:id/reviews', auth(), R((c) => {
    const id = Number(c.req.param('id'));
    return { ...ratingOf(id), reviews: reviewsOf(id) };
  }));
  // a member rates a call they had (once per call, only calls that actually connected)
  app.post('/calls/:id/review', auth('user'), limit('review', 30, 60), R(async (c) => {
    const f = parse(z.object({ stars: z.number().int().min(1, 'Pick 1 to 5 stars').max(5), body: z.string().trim().max(300, 'Review can be up to 300 characters').default('') }), await body(c));
    const u = c.get('user');
    const call = db.prepare('SELECT * FROM calls WHERE id = ?').get(Number(c.req.param('id')));
    if (!call || call.user_id !== u.id) throw bad('Call not found', 404);
    if (call.status !== 'ended' || !call.seconds) throw bad('You can rate a call after you have talked');
    if (f.body && findContact(f.body)) throw bad('Reviews cannot include phone numbers or contact details');
    if (db.prepare('SELECT 1 FROM host_reviews WHERE call_id = ?').get(call.id)) throw bad('You already rated this call');
    ratingsCache = null;
    db.prepare('INSERT INTO host_reviews (call_id, host_id, user_id, stars, body) VALUES (?,?,?,?,?)').run(call.id, call.host_id, u.id, f.stars, f.body);
    addAlert(h, call.host_id, 'review', `New ${f.stars}★ rating`, f.body ? `"${f.body.slice(0, 80)}"` : `${u.name.split(' ')[0]} rated your call.`, '/host/reviews');
    return { ok: true, ...ratingOf(call.host_id) };
  }));
  app.get('/host/reviews', auth('host'), R((c) => {
    const id = c.get('user').id;
    return { ...ratingOf(id), reviews: reviewsOf(id, 100) };
  }));

  // ================= contact-sharing protection =================
  /** Log a host's attempt to share contact details; warn them and block the account once it happens too often. */
  /** Contact sharing by a host or a member: logged for admin review; after the limit in Settings the account is banned. Returns true if banned. */
  const recordViolation = (u, convId, text, reason) => {
    db.prepare('INSERT INTO contact_violations (user_id, conversation_id, body, reason) VALUES (?,?,?,?)').run(u.id, convId, String(text).slice(0, 500), reason);
    const n = db.prepare('SELECT COUNT(*) n FROM contact_violations WHERE user_id = ?').get(u.id).n;
    const max = h.setting('contact_block_after');
    if (max > 0 && n >= max) {
      db.prepare("UPDATE users SET status = 'blocked', block_reason = ? WHERE id = ?").run(`Banned: tried to share contact details${n > 1 ? ` ${n} times` : ''}`, u.id);
      if (u.role === 'host') {
        db.prepare('UPDATE host_profiles SET online = 0, admin_presence = NULL WHERE user_id = ?').run(u.id);
        h.broadcast('host:status', { id: u.id, online: 0, busy: 0 });
      }
      h.toAdmins('admin:violation', { userId: u.id });
      // let the reply reach the app before the socket closes
      setTimeout(() => h.disconnectUser(u.id), 500);
      return true;
    }
    if (u.role === 'host') {
      addAlert(h, u.id, 'warning', '⚠️ Contact sharing is not allowed',
        `Your message was not sent. Sharing phone, WhatsApp or other contact details breaks the rules.${max > 0 ? ` Warning ${n} of ${max} — your account will be banned after ${max}.` : ''}`, '/guidelines');
    }
    return false;
  };
  const BANNED_ERROR = 'Your account has been banned for sharing contact details. Contact support if you think this is a mistake.';

  // ================= customers (for hosts) =================
  const yearsOld = (d) => { const b = new Date(d); if (Number.isNaN(+b)) return null; const n = new Date(); let a = n.getFullYear() - b.getFullYear(); if (n < new Date(n.getFullYear(), b.getMonth(), b.getDate())) a--; return a > 0 && a < 120 ? a : null; };
  const memberCard = (x) => ({ id: x.id, name: x.name, avatar: x.avatar, city: x.city, languages: x.languages, created_at: x.created_at, last_seen_at: x.last_seen_at,
    gender: x.gender || null, age: x.birth_date ? yearsOld(x.birth_date) : null,
    online: h.isOnline(x.id) ? 1 : 0, isNew: Date.now() - Date.parse(String(x.created_at).replace(' ', 'T') + 'Z') < 7 * 86_400_000 });
  let memberTotal = { at: 0, n: 0 };
  app.get('/host/customers', auth('host'), R((c) => {
    const me = c.get('user').id;
    const tab = c.req.query('tab') || 'online';
    const cols = 'id, name, avatar, city, languages, gender, birth_date, created_at, last_seen_at';
    const member = "role = 'user' AND status = 'active'";
    const hidden = new Set(db.prepare('SELECT blocked_id AS id FROM blocks WHERE blocker_id = ? UNION SELECT blocker_id FROM blocks WHERE blocked_id = ?').all(me, me).map((x) => x.id));
    const cards = (rows) => rows.filter((x) => x && !hidden.has(x.id)).map(memberCard);
    // Only the members of the open tab are read: this is refreshed often, by every host.
    const online = cards(h.onlineMembers().map((id) => db.prepare(`SELECT ${cols} FROM users WHERE id = ? AND ${member}`).get(id)))
      .sort((a, b) => String(b.last_seen_at).localeCompare(String(a.last_seen_at)));
    const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
    const fresh7 = cards(db.prepare(`SELECT ${cols} FROM users WHERE id >= ? AND ${member} ORDER BY id DESC LIMIT 1000`).all(firstIdSince(db, 'users', weekAgo))).filter((x) => x.isNew);
    if (Date.now() - memberTotal.at > 60_000) memberTotal = { at: Date.now(), n: db.prepare(`SELECT COUNT(*) n FROM users WHERE ${member}`).get().n };
    const list = tab === 'online' ? online : tab === 'new' ? fresh7
      : [...online, ...cards(db.prepare(`SELECT ${cols} FROM users WHERE ${member} ORDER BY last_seen_at DESC LIMIT 1000`).all()).filter((x) => !x.online)];
    return { counts: { online: online.length, new: fresh7.length, all: Math.max(memberTotal.n - hidden.size, online.length, fresh7.length) }, customers: list.slice(0, 300) };
  }));
  app.get('/host/customers/:id', auth('host'), R((c) => {
    const me = c.get('user').id;
    const x = db.prepare("SELECT id, name, avatar, bio, city, languages, gender, birth_date, created_at, last_seen_at FROM users WHERE id = ? AND role = 'user' AND status = 'active'").get(Number(c.req.param('id')));
    if (!x || isBlocked(me, x.id)) throw bad('Member not found', 404);
    const calls = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(seconds),0) s FROM calls WHERE host_id = ? AND user_id = ? AND status = 'ended'").get(me, x.id);
    const conv = db.prepare('SELECT id FROM conversations WHERE host_id = ? AND user_id = ?').get(me, x.id);
    return { ...memberCard(x), bio: x.bio, callsWithYou: calls.n, secondsWithYou: calls.s, conversationId: conv?.id || null };
  }));

  // ================= chat =================
  const convFor = (c, id) => {
    const u = c.get('user');
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(Number(id));
    if (!conv || (conv.user_id !== u.id && conv.host_id !== u.id && u.role !== 'admin')) throw bad('Conversation not found', 404);
    return conv;
  };
  const isBlocked = (a, b) => !!db.prepare('SELECT 1 FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)').get(a, b, b, a);
  const postMessage = (conv, senderId, type, text) => {
    const id = db.prepare('INSERT INTO messages (conversation_id, sender_id, type, body) VALUES (?,?,?,?)').run(conv.id, senderId, type, text).lastInsertRowid;
    db.prepare("UPDATE conversations SET last_message_at = datetime('now') WHERE id = ?").run(conv.id);
    const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
    h.emitTo(conv.user_id, 'message:new', msg);
    h.emitTo(conv.host_id, 'message:new', msg);
    const to = senderId === conv.user_id ? conv.host_id : conv.user_id;
    if (!h.isOnline(to)) {
      const from = db.prepare('SELECT name, role FROM users WHERE id = ?').get(senderId);
      const preview = type === 'gift' ? `🎁 sent you a ${JSON.parse(text).name}` : text.slice(0, 80);
      h.pushTo(to, { title: from.name, body: preview, url: `${from.role === 'host' ? '/app' : '/host'}/chat/${conv.id}`, tag: `chat-${conv.id}` });
    }
    return msg;
  };

  app.get('/conversations', auth('user', 'host'), R((c) => {
    const u = c.get('user');
    const mine = u.role === 'host' ? 'host_id' : 'user_id';
    const other = u.role === 'host' ? 'user_id' : 'host_id';
    return db.prepare(`SELECT c.id, c.host_id, c.last_message_at, o.id other_id, o.name other_name, o.avatar other_avatar, o.role other_role,
        (SELECT body FROM messages m WHERE m.conversation_id = c.id ORDER BY id DESC LIMIT 1) last_body,
        (SELECT type FROM messages m WHERE m.conversation_id = c.id ORDER BY id DESC LIMIT 1) last_type,
        (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.sender_id != ? AND m.read_at IS NULL) unread,
        h.online, h.busy
      FROM conversations c JOIN users o ON o.id = c.${other} JOIN host_profiles h ON h.user_id = c.host_id
      WHERE c.${mine} = ? ORDER BY c.last_message_at DESC`).all(u.id, u.id)
      .map((x) => ({ ...x, online: h.hostOnline(x.host_id) }));
  }));

  app.post('/conversations', auth('user'), R(async (c) => {
    const hostId = Number((await body(c)).hostId);
    if (!db.prepare('SELECT 1 FROM users u JOIN host_profiles h ON h.user_id = u.id WHERE u.id = ? AND h.approved = 1').get(hostId)) throw bad('Host not found', 404);
    const u = c.get('user');
    db.prepare('INSERT OR IGNORE INTO conversations (user_id, host_id) VALUES (?, ?)').run(u.id, hostId);
    return db.prepare('SELECT * FROM conversations WHERE user_id = ? AND host_id = ?').get(u.id, hostId);
  }));

  app.get('/conversations/:id', auth(), R((c) => {
    const conv = convFor(c, c.req.param('id'));
    const otherId = c.get('user').id === conv.user_id ? conv.host_id : conv.user_id;
    const other = db.prepare('SELECT id, name, avatar, role, city, languages FROM users WHERE id = ?').get(otherId);
    const host = db.prepare('SELECT online, busy, audio_rate, video_rate FROM host_profiles WHERE user_id = ?').get(conv.host_id);
    return { ...conv, other, host: { ...host, online: h.hostOnline(conv.host_id) },
      chat: chatQuota(conv, c.get('user').id), otherOnline: h.isOnline(otherId) ? 1 : 0 };
  }));

  app.get('/conversations/:id/messages', auth(), R((c) => {
    const conv = convFor(c, c.req.param('id'));
    db.prepare("UPDATE messages SET read_at = datetime('now') WHERE conversation_id = ? AND sender_id != ? AND read_at IS NULL").run(conv.id, c.get('user').id);
    const before = Number(c.req.query('before')) || 1e15;
    return db.prepare('SELECT * FROM messages WHERE conversation_id = ? AND id < ? ORDER BY id DESC LIMIT 100').all(conv.id, before).reverse();
  }));

  /** Each side may send `chat_limit` text messages per chat; after that only calls are open. */
  const chatQuota = (conv, senderId) => {
    const limit = h.setting('chat_limit');
    const sent = db.prepare("SELECT COUNT(*) n FROM messages WHERE conversation_id = ? AND sender_id = ? AND type = 'text'").get(conv.id, senderId).n;
    return { limit, sent, left: limit > 0 ? Math.max(0, limit - sent) : null, maxChars: h.setting('chat_max_chars') || 0 };
  };
  app.post('/conversations/:id/messages', auth('user', 'host'), R(async (c) => {
    const conv = convFor(c, c.req.param('id'));
    const text = String((await body(c)).body || '').trim().slice(0, 2000);
    if (!text) throw bad('Message is empty');
    if (isBlocked(conv.user_id, conv.host_id)) throw bad('You can no longer message this person', 403);
    const u = c.get('user');
    const q = chatQuota(conv, u.id);
    if (q.left === 0) throw Object.assign(bad(`Chat limit reached (${q.limit} messages). Continue with an audio or video call.`, 403), { extra: { code: 'CHAT_LIMIT' } });
    if (q.maxChars > 0 && [...text].length > q.maxChars) throw Object.assign(bad(`Messages can be at most ${q.maxChars} letters. Talk on a call for more.`), { extra: { code: 'TOO_LONG' } });
    const why = findContact(text);
    if (why) {
      if (recordViolation(u, conv.id, text, why)) throw Object.assign(bad(BANNED_ERROR, 403), { extra: { code: 'BANNED' } });
      throw Object.assign(bad(CONTACT_ERROR), { extra: { code: 'CONTACT_BLOCKED' } });
    }
    // no numbers at all in chat (any script: 0-9, ०-९, ①, ¹…), so a phone number can't be sent in pieces
    if (/\p{N}/u.test(text)) throw Object.assign(bad("Numbers can't be sent in chat. Write it in words or talk on a call."), { extra: { code: 'NO_NUMBERS' } });
    if (u.role === 'user') {
      const cost = h.setting('chat_cost');
      if (cost > 0) {
        const bal = h.moveCoins(u.id, -cost, 'chat', 'Chat message', `conv:${conv.id}`);
        h.creditHost(conv.host_id, cost, 'Chat message', `conv:${conv.id}`);
        h.emitTo(u.id, 'wallet:balance', { coins: bal });
      }
    }
    return postMessage(conv, u.id, 'text', text);
  }));

  app.get('/gifts', auth(), R(() => db.prepare('SELECT * FROM gifts ORDER BY price').all()));

  app.post('/conversations/:id/gift', auth('user'), R(async (c) => {
    const conv = convFor(c, c.req.param('id'));
    const g = db.prepare('SELECT * FROM gifts WHERE id = ?').get(Number((await body(c)).giftId));
    if (!g) throw bad('Gift not found');
    const u = c.get('user');
    const bal = h.moveCoins(u.id, -g.price, 'gift', `Gift: ${g.name}`, `conv:${conv.id}`);
    h.creditHost(conv.host_id, g.price, `Gift: ${g.name}`, `conv:${conv.id}`);
    h.emitTo(u.id, 'wallet:balance', { coins: bal });
    return postMessage(conv, u.id, 'gift', JSON.stringify({ name: g.name, emoji: g.emoji, price: g.price }));
  }));

  // ================= wallet & payments =================
  const fulfil = db.transaction((orderId, paymentId) => {
    const p = db.prepare('SELECT * FROM payments WHERE order_id = ?').get(orderId);
    if (!p) return null;
    if (p.status === 'paid') return { already: true, payment: p };
    db.prepare("UPDATE payments SET status = 'paid', payment_id = ?, paid_at = datetime('now') WHERE id = ?").run(paymentId, p.id);
    if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(p.user_id)) return { payment: p };
    const coins = h.moveCoins(p.user_id, p.coins, 'purchase', `Bought ${p.coins} coins (₹${p.amount_paise / 100})`, paymentId);
    return { coins, payment: p };
  });

  // ---- BokaPG: only the authenticated status API can credit coins ----
  const settleBokapg = async (p) => {
    if (!p || p.provider !== 'bokapg' || p.status !== 'created' || !bokapgEnabled(env)) return { status: p?.status || 'missing' };
    const txnId = p.order_id.slice(3); // order_id = "bk_<BokaPG txnId>"
    const st = await bokapgStatus(env, txnId);
    if (st.state === 'paid') {
      if (st.amountPaise !== p.amount_paise) {
        console.error('BokaPG amount mismatch', p.order_id, st.amountPaise, p.amount_paise);
        return { status: 'created', reason: `BokaPG reports ₹${st.amountPaise / 100}, the order was ₹${p.amount_paise / 100}` };
      }
      const out = fulfil(p.order_id, `bokapg:${txnId}`);
      if (out?.coins !== undefined) h.emitTo(p.user_id, 'wallet:balance', { coins: out.coins });
      return { status: 'paid' };
    }
    // A "timeout" can still turn into a late payment, so the row stays open; the app just stops waiting.
    console.log('BokaPG not paid', p.order_id, st.reason);
    return { status: st.state === 'failed' ? 'failed' : 'created', reason: st.reason };
  };
  h.settlePayment = (id) => settleBokapg(db.prepare('SELECT * FROM payments WHERE id = ?').get(id));
  const pendingBokapg = (userId) => db.prepare(`SELECT * FROM payments WHERE user_id = ? AND provider = 'bokapg' AND status = 'created'
    AND created_at > datetime('now', '-1 day') ORDER BY id DESC LIMIT 3`).all(userId);

  app.get('/wallet', auth(), R(async (c) => {
    const u = c.get('user');
    // Catch payments whose webhook or return page never arrived.
    for (const p of pendingBokapg(u.id)) await settleBokapg(p);
    return {
      coins: db.prepare('SELECT coins FROM users WHERE id = ?').get(u.id).coins,
      packs: coinPacks(db), customAmount: customAmount(),
      transactions: db.prepare('SELECT * FROM transactions WHERE user_id = ? ORDER BY id DESC LIMIT 200').all(u.id),
    };
  }));

  // ---- coin offers ----
  const offerOut = (o) => ({
    id: o.id, title: o.title, subtitle: o.subtitle, description: o.description,
    features: String(o.features || '').split('\n').map((x) => x.trim()).filter(Boolean),
    coins: o.coins, originalPrice: o.original_price, price: o.price, buttonText: o.button_text || 'Buy now',
    percentOff: o.percent_off ?? (o.original_price > o.price ? Math.round((1 - o.price / o.original_price) * 100) : 0),
    startsAt: o.starts_at, endsAt: o.ends_at, image: o.image || null,
  });
  const liveOffers = () => {
    const now = new Date().toISOString();
    return db.prepare(`SELECT * FROM coin_offers WHERE enabled = 1 AND (starts_at IS NULL OR starts_at = '' OR starts_at <= ?)
      AND (ends_at IS NULL OR ends_at = '' OR ends_at > ?) ORDER BY sort, id`).all(now, now);
  };
  app.get('/offers', auth(), R(() => ({ now: new Date().toISOString(), offers: liveOffers().map(offerOut) })));

  // BharatPe tells payments apart only by their amount, so BokaPG refuses a second open payment for the same
  // rupees. When the amount is taken, ask for a few paise more (₹20.01, ₹20.02 …); the coins stay the same.
  const bokapgOrder = async (pricePaise, who) => {
    const taken = new Set(db.prepare(`SELECT amount_paise FROM payments WHERE provider = 'bokapg' AND status = 'created'
      AND created_at > datetime('now', '-12 minutes') AND amount_paise BETWEEN ? AND ?`).all(pricePaise, pricePaise + 99).map((p) => p.amount_paise));
    let amountPaise = pricePaise;
    for (let tries = 1; ; tries++) {
      try { return { ...(await createBokapgTransaction(env, { ...who, amountRupees: amountPaise / 100 })), amountPaise }; } catch (e) {
        if (!e.amountBusy || tries >= 6) throw e;
        taken.add(amountPaise);
        do amountPaise++; while (taken.has(amountPaise));
        if (amountPaise > pricePaise + 99) throw e;
      }
    }
  };

  app.post('/wallet/order', auth('user'), R(async (c) => {
    const { packId, offerId, amount } = parse(z.object({ packId: z.string().optional(), offerId: z.coerce.number().int().optional(), amount: z.coerce.number().optional() }), await body(c));
    let pack = packId ? coinPacks(db).find((p) => p.id === packId) : null;
    if (amount !== undefined && !packId && !offerId) {
      const ca = customAmount();
      if (!ca) throw bad('Custom amounts are not available');
      if (!Number.isInteger(amount) || amount < ca.min || amount > ca.max) throw bad(`Enter a whole amount from ₹${ca.min} to ₹${ca.max}`);
      const coins = Math.floor(amount * ca.coinsPerRupee);
      if (coins < 1) throw bad('Amount is too small');
      pack = { id: 'custom', coins, price: amount };
    }
    if (offerId) {
      const o = liveOffers().find((x) => x.id === offerId);
      if (!o) throw bad('This offer has ended');
      pack = { id: `offer:${o.id}`, coins: o.coins, price: o.price };
    }
    if (!pack) throw bad('Pick a coin pack');
    const u = c.get('user');
    if (bokapgEnabled(env)) {
      const origin = new URL(c.req.url).origin;
      const me = fresh(u.id);
      const { txnId, paymentLink, upiUrl, amountPaise } = await bokapgOrder(pack.price * 100, {
        name: me.name, email: me.email, mobile: me.phone, redirectUrl: `${origin}/app/wallet?bkpay=1`,
      });
      const orderId = `bk_${txnId}`;
      db.prepare("INSERT INTO payments (user_id, pack_id, coins, amount_paise, provider, order_id) VALUES (?,?,?,?, 'bokapg', ?)").run(u.id, pack.id, pack.coins, amountPaise, orderId);
      h.recheckPaymentLater(db.prepare('SELECT id FROM payments WHERE order_id = ?').get(orderId).id);
      return { mode: 'bokapg', orderId, paymentLink, upiUrl, amount: amountPaise, coins: pack.coins };
    }
    if (!razorpayEnabled(env)) {
      if (!testPaymentsAllowed()) throw bad('Payments are not set up yet', 503);
      const orderId = `test_${Date.now()}_${u.id}`;
      db.prepare("INSERT INTO payments (user_id, pack_id, coins, amount_paise, provider, order_id) VALUES (?,?,?,?, 'test', ?)").run(u.id, pack.id, pack.coins, pack.price * 100, orderId);
      return { mode: 'test', coins: fulfil(orderId, orderId).coins };
    }
    const order = await createRazorpayOrder(env, { amountPaise: pack.price * 100, receipt: `u${u.id}_${Date.now()}`, notes: { userId: String(u.id), packId: pack.id } });
    db.prepare('INSERT INTO payments (user_id, pack_id, coins, amount_paise, order_id) VALUES (?,?,?,?,?)').run(u.id, pack.id, pack.coins, pack.price * 100, order.id);
    return { mode: 'razorpay', keyId: env.RAZORPAY_KEY_ID, orderId: order.id, amount: order.amount, currency: 'INR', name: 'Julo Milo', description: `${pack.coins} coins`, prefill: { name: u.name, email: u.email } };
  }));

  app.post('/wallet/verify', auth('user'), R(async (c) => {
    const f = parse(z.object({ razorpay_order_id: z.string(), razorpay_payment_id: z.string(), razorpay_signature: z.string() }), await body(c));
    const u = c.get('user');
    if (!db.prepare('SELECT 1 FROM payments WHERE order_id = ? AND user_id = ?').get(f.razorpay_order_id, u.id)) throw bad('Order not found', 404);
    if (!(await verifyCheckoutSignature(env, f.razorpay_order_id, f.razorpay_payment_id, f.razorpay_signature))) throw bad('Payment could not be verified');
    const out = fulfil(f.razorpay_order_id, f.razorpay_payment_id);
    const coins = db.prepare('SELECT coins FROM users WHERE id = ?').get(u.id).coins;
    h.emitTo(u.id, 'wallet:balance', { coins });
    return { ok: true, coins, already: !!out?.already };
  }));

  app.post('/wallet/bokapg/check', auth('user'), R(async (c) => {
    const { orderId } = parse(z.object({ orderId: z.string().max(80) }), await body(c));
    const u = c.get('user');
    const p = db.prepare("SELECT * FROM payments WHERE order_id = ? AND user_id = ? AND provider = 'bokapg'").get(orderId, u.id);
    if (!p) throw bad('Order not found', 404);
    const { status } = await settleBokapg(p);
    return { status, coins: db.prepare('SELECT coins FROM users WHERE id = ?').get(u.id).coins };
  }));

  // BokaPG webhooks are unsigned: the body only says which payment to re-check with the status API.
  app.post('/webhooks/bokapg', async (c) => {
    const evt = await body(c);
    const txn = evt?.txn_id ?? evt?.txnId;
    if ((typeof txn === 'number' || typeof txn === 'string') && /^[A-Za-z0-9_-]{1,64}$/.test(String(txn))) {
      const p = db.prepare("SELECT * FROM payments WHERE order_id = ? AND provider = 'bokapg'").get(`bk_${txn}`);
      try { await settleBokapg(p); } catch (e) { console.error('BokaPG webhook check failed', e); }
    }
    return c.json({ ok: true });
  });

  app.post('/webhooks/razorpay', async (c) => {
    const raw = await c.req.text();
    if (!(await verifyWebhookSignature(env, raw, c.req.header('x-razorpay-signature')))) return c.json({ error: 'bad signature' }, 400);
    let evt;
    try { evt = JSON.parse(raw); } catch { return c.json({ error: 'bad json' }, 400); }
    const pay = evt.payload?.payment?.entity;
    const eventId = c.req.header('x-razorpay-event-id') || `${evt.event}:${pay?.id || evt.created_at}`;
    if (db.prepare('SELECT 1 FROM webhook_events WHERE id = ?').get(eventId)) return c.json({ ok: true, duplicate: true });
    db.prepare('INSERT INTO webhook_events (id, type) VALUES (?, ?)').run(eventId, String(evt.event));
    if ((evt.event === 'payment.captured' || evt.event === 'order.paid') && pay?.order_id) {
      const out = fulfil(pay.order_id, pay.id);
      if (out?.coins !== undefined) h.emitTo(out.payment.user_id, 'wallet:balance', { coins: out.coins });
    } else if (evt.event === 'payment.failed' && pay?.order_id) {
      db.prepare("UPDATE payments SET status = 'failed', payment_id = ? WHERE order_id = ? AND status = 'created'").run(pay.id, pay.order_id);
    }
    return c.json({ ok: true });
  });

  // ================= calls history =================
  app.get('/calls', auth('user', 'host'), R((c) => {
    const u = c.get('user');
    const col = u.role === 'host' ? 'host_id' : 'user_id';
    const other = u.role === 'host' ? 'user_id' : 'host_id';
    const earned = u.role === 'host'
      ? ", (SELECT COALESCE(SUM(t.amount),0) FROM transactions t WHERE t.user_id = c.host_id AND t.kind = 'earning' AND t.ref = 'call:' || c.id) AS earned" : '';
    return db.prepare(`SELECT c.*${earned}, COALESCE(o.name, 'Deleted account') other_name, o.avatar other_avatar FROM calls c LEFT JOIN users o ON o.id = c.${other}
      WHERE c.${col} = ? ORDER BY c.id DESC LIMIT 200`).all(u.id);
  }));

  // ================= host =================
  // Levels & call-rate tiers
  const programme = (id) => {
    ensureLevel(h, id);
    const prof = db.prepare('SELECT level, level_override, total_earned, earnings, rate_custom, video_rate, audio_rate, accept_audio, accept_video FROM host_profiles WHERE user_id = ?').get(id);
    const table = levelsTable(db);
    const cur = tierOf(table, prof.level);
    const next = table.find((t) => t.level === prof.level + 1) || null;
    return { levels: table, level: prof.level, overridden: !!prof.level_override, customRate: !!prof.rate_custom,
      totalEarned: prof.total_earned, next, coinToInr: h.setting('coin_to_inr'),
      earningsInr: +((prof.earnings || 0) * (h.setting('coin_to_inr') || 0.5)).toFixed(2), minWithdrawInr: h.setting('min_withdraw_inr') || 2000,
      earnAudio: cur.audio_earn, earnVideo: cur.video_earn, // ₹ per minute the host earns
      videoRate: prof.video_rate, audioRate: prof.audio_rate, // coins per minute the member pays
      acceptAudio: !!prof.accept_audio, acceptVideo: !!prof.accept_video, now: Date.now() };
  };
  app.get('/host/program', auth('host'), R((c) => programme(c.get('user').id)));
  // Rates now follow the level automatically; hosts no longer pick them.
  app.put('/host/rate', auth('host'), R(() => { throw bad('Call rates now go up automatically with your level', 410); }));
  app.put('/host/call-types', auth('host'), R(async (c) => {
    const { audio, video } = parse(z.object({ audio: z.boolean(), video: z.boolean() }), await body(c));
    if (!audio && !video) throw bad('Keep at least one call type on');
    db.prepare('UPDATE host_profiles SET accept_audio = ?, accept_video = ? WHERE user_id = ?').run(audio ? 1 : 0, video ? 1 : 0, c.get('user').id);
    h.broadcast('host:status', { id: c.get('user').id, acceptAudio: audio ? 1 : 0, acceptVideo: video ? 1 : 0 });
    return programme(c.get('user').id);
  }));

  // Weekly leaderboard (top 10 earners this week)
  const leaderboard = (meId) => {
    const wk = weekOf();
    const sql = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
    const rows = db.prepare(`SELECT u.id, u.name, u.avatar, SUM(t.amount) AS earned FROM transactions t CROSS JOIN users u ON u.id = t.user_id
      WHERE t.id >= ? AND t.kind = 'earning' AND u.role = 'host' AND t.created_at >= ? AND t.created_at < ? GROUP BY u.id ORDER BY earned DESC LIMIT 50`).all(firstIdSince(db, 'transactions', sql(wk.startMs)), sql(wk.startMs), sql(wk.endMs));
    const mine = rows.findIndex((r) => r.id === meId);
    return { top: rows.slice(0, 10).map((r, i) => ({ rank: i + 1, ...r, me: r.id === meId })), myRank: mine >= 0 ? mine + 1 : null,
      myEarned: mine >= 0 ? rows[mine].earned : 0, weekEndsAt: wk.endMs };
  };
  app.get('/host/leaderboard', auth('host'), R((c) => leaderboard(c.get('user').id)));

  app.get('/host/offers', auth('host'), R(() => db.prepare('SELECT id, title, body, tone FROM offers WHERE active = 1 ORDER BY sort, id').all()));
  app.get('/host/help-videos', auth('host'), R((c) => {
    const lang = c.req.query('lang');
    const all = db.prepare('SELECT id, title, youtube_id, language FROM help_videos ORDER BY sort, id').all();
    return { languages: [...new Set(all.map((v) => v.language))], videos: lang ? all.filter((v) => v.language === lang) : all };
  }));

  // Alerts feed
  app.get('/host/alerts', auth('host'), R((c) => {
    const id = c.get('user').id;
    return { alerts: db.prepare('SELECT * FROM alerts WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(id),
      unread: db.prepare('SELECT COUNT(*) n FROM alerts WHERE user_id = ? AND read_at IS NULL').get(id).n };
  }));
  app.post('/host/alerts/read', auth('host'), R((c) => {
    db.prepare("UPDATE alerts SET read_at = datetime('now') WHERE user_id = ? AND read_at IS NULL").run(c.get('user').id);
    return { ok: true };
  }));

  // Invite hosts & earn
  app.get('/host/invite', auth('host'), R((c) => {
    const id = c.get('user').id;
    const code = inviteCodeFor(h, id);
    const invited = db.prepare('SELECT COUNT(*) n FROM host_profiles WHERE referrer_id = ?').get(id).n;
    const earned = db.prepare("SELECT COALESCE(SUM(amount),0) v FROM transactions WHERE user_id = ? AND kind = 'earning' AND note = 'Referral bonus'").get(id).v;
    return { code, link: `${new URL(c.req.url).origin}/login?mode=signup&ref=${code}`, pct: h.setting('referral_pct'), invited, earned };
  }));

  /** Minimum withdrawal in coins: the rupee minimum (₹2,000 by default) at today's coin value. */
  const minWithdrawCoins = () => {
    const inr = h.setting('min_withdraw_inr');
    return inr > 0 ? Math.ceil(inr / (h.setting('coin_to_inr') || 0.5)) : (h.setting('min_withdraw') || 100);
  };
  /** When a withdrawal is due (requested + SLA hours) and whether it's late. */
  const withDue = (p) => {
    const at = Date.parse(String(p.created_at).replace(' ', 'T') + 'Z');
    const dueMs = at + (h.setting('payout_sla_hours') || 18) * 3_600_000;
    return { ...p, due_at: new Date(dueMs).toISOString(), overdue: p.status === 'pending' && Date.now() > dueMs, inr: +(p.amount * h.setting('coin_to_inr')).toFixed(2) };
  };
  app.get('/host/stats', auth('host'), R((c) => {
    const id = c.get('user').id;
    const calls = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(seconds),0) s FROM calls WHERE host_id = ? AND status = 'ended' AND date(created_at) = date('now')").get(id);
    const all = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(seconds),0) s FROM calls WHERE host_id = ? AND status = 'ended'").get(id);
    const d = dayOf(); const wk = weekOf();
    const sqlT = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
    return {
      todayBreakdown: earningsBetween(db, id, d.startMs, d.endMs),
      weekBreakdown: earningsBetween(db, id, wk.startMs, wk.endMs),
      onlineSecondsToday: onlineSecondsToday(h, id),
      missedToday: db.prepare("SELECT COUNT(*) n FROM calls WHERE host_id = ? AND status IN ('missed','declined') AND created_at >= ?").get(id, sqlT(d.startMs)).n,
      minWithdraw: minWithdrawCoins(), minWithdrawInr: h.setting('min_withdraw_inr'), payoutSlaHours: h.setting('payout_sla_hours') || 18,
      profile: safeHost(db.prepare('SELECT * FROM host_profiles WHERE user_id = ?').get(id)),
      totalCalls: all.n, totalSeconds: all.s,
      missedCalls: db.prepare("SELECT COUNT(*) n FROM calls WHERE host_id = ? AND status IN ('missed','declined')").get(id).n,
      today: db.prepare("SELECT COALESCE(SUM(amount),0) v FROM transactions WHERE user_id = ? AND kind = 'earning' AND date(created_at) = date('now')").get(id).v,
      callsToday: calls.n, secondsToday: calls.s,
      payouts: db.prepare('SELECT * FROM payouts WHERE host_id = ? ORDER BY id DESC').all(id).map(withDue),
      earnings: db.prepare("SELECT * FROM transactions WHERE user_id = ? AND kind IN ('earning','payout','payout_reversed') ORDER BY id DESC LIMIT 100").all(id),
      coinToInr: h.setting('coin_to_inr'),
    };
  }));

  // Where payouts go: UPI or a bank account. The full account number is only ever shown to admins.
  const payoutSchema = z.discriminatedUnion('method', [
    z.object({ method: z.literal('upi'), upi_id: z.string().trim().regex(/^[\w.-]{2,}@[a-zA-Z]{2,}$/, 'Enter a valid UPI ID (like name@bank)').max(100) }),
    z.object({
      method: z.literal('bank'),
      bank_holder: z.string().trim().min(2, 'Enter the account holder name').max(60, 'Name is too long'),
      bank_account: z.string().trim().regex(/^\d{9,18}$/, 'Account number should be 9–18 digits'),
      bank_ifsc: z.string().trim().toUpperCase().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'Enter a valid IFSC code (like SBIN0001234)'),
    }),
  ]);
  const destinationOf = (hp) => (hp.payout_method === 'upi'
    ? { method: 'upi', upi_id: hp.upi_id, label: `UPI ${hp.upi_id}` }
    : hp.payout_method === 'bank'
      ? { method: 'bank', holder: hp.bank_holder, account: hp.bank_account, ifsc: hp.bank_ifsc, label: `Bank ••••${String(hp.bank_account).slice(-4)} (${hp.bank_ifsc})` }
      : null);

  app.put('/host/payout-details', auth('host'), R(async (c) => {
    const f = parse(payoutSchema, await body(c));
    const id = c.get('user').id;
    if (f.method === 'upi') db.prepare("UPDATE host_profiles SET payout_method = 'upi', upi_id = ?, bank_holder = NULL, bank_account = NULL, bank_ifsc = NULL WHERE user_id = ?").run(f.upi_id, id);
    else db.prepare("UPDATE host_profiles SET payout_method = 'bank', upi_id = NULL, bank_holder = ?, bank_account = ?, bank_ifsc = ? WHERE user_id = ?").run(f.bank_holder, f.bank_account, f.bank_ifsc, id);
    return safeHost(db.prepare('SELECT * FROM host_profiles WHERE user_id = ?').get(id));
  }));

  app.post('/host/payouts', auth('host'), R(async (c) => {
    const b = await body(c);
    const amount = Math.floor(Number(b.amount));
    const id = c.get('user').id;
    const hp = db.prepare('SELECT * FROM host_profiles WHERE user_id = ?').get(id);
    const minW = minWithdrawCoins();
    const minInr = h.setting('min_withdraw_inr');
    if (!amount || amount < minW) throw bad(minInr > 0 ? `Minimum withdrawal is ₹${minInr.toLocaleString('en-IN')} (${minW} coins)` : `Minimum withdrawal is ${minW} coins`);
    const dest = destinationOf(hp);
    if (!dest) throw bad('Add your bank or UPI details in Profile → Bank details first');
    if (amount > hp.earnings) throw bad('Amount is more than your balance');
    db.transaction(() => {
      db.prepare('UPDATE host_profiles SET earnings = earnings - ? WHERE user_id = ?').run(amount, id);
      db.prepare('INSERT INTO payouts (host_id, amount, upi, destination) VALUES (?,?,?,?)').run(id, amount, dest.label, JSON.stringify(dest));
      db.prepare('INSERT INTO transactions (user_id, kind, amount, balance_after, note) VALUES (?,?,?,?,?)').run(id, 'payout', -amount, hp.earnings - amount, `Withdrawal to ${dest.label}`);
    })();
    addAlert(h, id, 'payout', 'Withdrawal requested', `₹${(amount * h.setting('coin_to_inr')).toLocaleString('en-IN')} will be paid within ${h.setting('payout_sla_hours') || 18} hours.`, '/host/wallet');
    return { ok: true };
  }));

  // Host verification: a photo of a government ID and a selfie. Stored privately; only admins can view them.
  app.get('/host/verification', auth('host'), R((c) => {
    const hp = db.prepare('SELECT kyc_status, kyc_id_type, kyc_note FROM host_profiles WHERE user_id = ?').get(c.get('user').id);
    return { status: hp.kyc_status, idType: hp.kyc_id_type, note: hp.kyc_note };
  }));
  app.post('/host/verification', auth('host'), limit('upload', 20, 60), R(async (c) => {
    const u = c.get('user');
    const hp = db.prepare('SELECT kyc_status FROM host_profiles WHERE user_id = ?').get(u.id);
    if (hp.kyc_status === 'verified') throw bad('You are already verified');
    const form = await c.req.parseBody().catch(() => ({}));
    const idType = String(form.idType || '');
    if (!['aadhaar', 'pan', 'voter', 'passport', 'driving'].includes(idType)) throw bad('Choose your ID type');
    const files = {};
    for (const kind of ['id', 'selfie']) {
      const f = form[kind];
      if (!f || typeof f === 'string') throw bad(kind === 'id' ? 'Add a photo of your ID' : 'Add a selfie');
      if (f.size > 3 * 1024 * 1024) throw bad('Each photo must be under 3 MB');
      const buf = new Uint8Array(await f.arrayBuffer());
      const type = sniffImage(buf);
      if (!type) throw bad('Photos must be JPG, PNG or WebP');
      files[kind] = { type, buf };
    }
    db.transaction(() => {
      for (const [kind, f] of Object.entries(files)) {
        db.prepare('INSERT INTO kyc_docs (host_id, kind, type, data) VALUES (?,?,?,?) ON CONFLICT(host_id, kind) DO UPDATE SET type = excluded.type, data = excluded.data, created_at = datetime(\'now\')')
          .run(u.id, kind, f.type, f.buf.buffer);
      }
      db.prepare("UPDATE host_profiles SET kyc_status = 'pending', kyc_id_type = ?, kyc_note = NULL WHERE user_id = ?").run(idType, u.id);
    })();
    h.toAdmins('admin:verification', { id: u.id, name: u.name });
    return { status: 'pending', idType };
  }));

  // ================= safety =================
  app.post('/reports', auth('user', 'host'), R(async (c) => {
    const b = await body(c);
    const targetId = Number(b.targetId);
    const reason = String(b.reason || '').trim().slice(0, 500);
    if (!targetId || !reason) throw bad('Pick a reason');
    if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(targetId)) throw bad('User not found', 404);
    db.prepare('INSERT INTO reports (reporter_id, target_id, reason) VALUES (?,?,?)').run(c.get('user').id, targetId, reason);
    return { ok: true };
  }));
  app.post('/blocks', auth('user', 'host'), R(async (c) => {
    const targetId = Number((await body(c)).targetId);
    const me = c.get('user').id;
    if (!targetId || targetId === me || !db.prepare('SELECT 1 FROM users WHERE id = ?').get(targetId)) throw bad('Invalid user');
    db.prepare('INSERT OR IGNORE INTO blocks (blocker_id, blocked_id) VALUES (?, ?)').run(me, targetId);
    return { ok: true };
  }));

  // ================= admin =================
  const A = new Hono();
  A.use('*', auth('admin'));
  const one = (q, ...a) => db.prepare(q).get(...a);

  // The menu badge asks for this one number, so it doesn't need all the totals.
  A.get('/pending', R(() => ({ verifications: one("SELECT COUNT(*) n FROM host_profiles hp JOIN users u ON u.id = hp.user_id WHERE hp.kyc_status = 'pending'").n })));

  /** Totals for the dashboard. "Today" starts at the first row of the day rather than reading each table from the beginning. */
  const today = (table, what, extra = '') => one(`SELECT ${what} v FROM ${table} WHERE id >= ? AND date(created_at) = date('now') ${extra}`, firstIdSince(db, table, `${new Date().toISOString().slice(0, 10)} 00:00:00`)).v;
  let totalsCache = { at: 0, v: null };
  const totals = () => ({
    users: one("SELECT COUNT(*) n FROM users WHERE role='user'").n,
    hosts: one("SELECT COUNT(*) n FROM users WHERE role='host'").n,
    callsToday: today('calls', 'COUNT(*)'),
    minutesToday: Math.round(today('calls', 'COALESCE(SUM(seconds),0)') / 60),
    coinsSpentToday: -today('transactions', 'COALESCE(SUM(amount),0)', "AND amount < 0 AND kind IN ('call','chat','gift')"),
    coinsSoldTotal: one("SELECT COALESCE(SUM(amount),0) v FROM transactions WHERE kind = 'purchase'").v,
    revenueToday: one("SELECT COALESCE(SUM(amount_paise),0) v FROM payments WHERE status='paid' AND provider IN ('razorpay','bokapg') AND date(paid_at)=date('now')").v / 100,
    revenueTotal: one("SELECT COALESCE(SUM(amount_paise),0) v FROM payments WHERE status='paid' AND provider IN ('razorpay','bokapg')").v / 100,
    openReports: one("SELECT COUNT(*) n FROM reports WHERE status = 'open'").n,
    pendingPayouts: one("SELECT COUNT(*) n FROM payouts WHERE status = 'pending'").n,
    messagesToday: today('messages', 'COUNT(*)'),
  });
  // ?poll=1: the dashboard refreshing itself. Totals may then be up to 2 minutes old; who is online and live calls are always current.
  A.get('/stats', R((c) => {
    if (!c.req.query('poll') || Date.now() - totalsCache.at > 120_000) totalsCache = { at: Date.now(), v: totals() };
    return { ...totalsCache.v, ...liveStats() };
  }));
  const liveStats = () => ({
    pendingHosts: one('SELECT COUNT(*) n FROM host_profiles WHERE approved = 0').n,
    pendingVerifications: one("SELECT COUNT(*) n FROM host_profiles hp JOIN users u ON u.id = hp.user_id WHERE hp.kyc_status = 'pending'").n,
    onlineHosts: db.prepare('SELECT user_id FROM host_profiles WHERE online = 1').all().filter((x) => h.hostOnline(x.user_id)).length,
    liveCalls: h.liveCalls().length,
    recentCalls: db.prepare(`SELECT c.*, COALESCE(u.name,'Deleted user') user_name, COALESCE(h.name,'Deleted host') host_name FROM calls c
      LEFT JOIN users u ON u.id=c.user_id LEFT JOIN users h ON h.id=c.host_id ORDER BY c.id DESC LIMIT 8`).all(),
    live: h.liveCalls().map((x) => ({ id: x.id, userName: x.user_name, hostName: x.host_name, type: x.type, status: x.status, charged: x.charged })),
  });

  A.get('/users', R((c) => {
    const q = `%${c.req.query('q') || ''}%`;
    return db.prepare("SELECT * FROM users WHERE role = 'user' AND (name LIKE ? OR email LIKE ?) ORDER BY id DESC LIMIT 500").all(q, q).map(publicUser);
  }));
  A.patch('/users/:id', R(async (c) => {
    const u = fresh(Number(c.req.param('id')));
    if (!u || u.role === 'admin') throw bad('User not found', 404);
    const { status, reason } = await body(c);
    if (['active', 'blocked'].includes(status)) {
      db.prepare('UPDATE users SET status = ?, block_reason = ? WHERE id = ?').run(status, status === 'blocked' ? String(reason || '').slice(0, 200) || null : null, u.id);
      if (status === 'blocked') h.disconnectUser(u.id);
    }
    return publicUser(fresh(u.id));
  }));
  // Permanently delete a member or host account (chats, reviews and photos go with it; call and payment records stay, anonymised).
  A.delete('/users/:id', R(async (c) => {
    const u = fresh(Number(c.req.param('id')));
    if (!u || u.role === 'admin') throw bad('User not found', 404);
    if (u.role === 'host' && db.prepare("SELECT 1 FROM payouts WHERE host_id = ? AND status = 'pending'").get(u.id)) {
      throw bad(`${u.name} has a withdrawal waiting. Pay or reject it in Payouts before deleting.`);
    }
    for (const lc of db.prepare('SELECT id FROM live_calls WHERE user_id = ? OR host_id = ?').all(u.id, u.id)) h.endCall(lc.id, 'disconnected');
    h.disconnectUser(u.id);
    if (u.role === 'host') h.broadcast('host:status', { id: u.id, online: 0, busy: 0 });
    ratingsCache = null;
    db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
    return { ok: true };
  }));
  A.post('/users/:id/credit', R(async (c) => {
    const b = await body(c);
    const amount = Math.trunc(Number(b.amount));
    if (!amount || Math.abs(amount) > 1_000_000) throw bad('Enter an amount');
    const id = Number(c.req.param('id'));
    const coins = h.moveCoins(id, amount, amount > 0 ? 'admin_credit' : 'admin_debit', String(b.note || 'Adjusted by admin').slice(0, 200));
    h.emitTo(id, 'wallet:balance', { coins });
    return { coins };
  }));

  A.get('/hosts', R(() => db.prepare(`SELECT u.id, u.name, u.email, u.avatar, u.gender, u.city, u.languages, u.status, u.created_at,
      h.approved, h.online, h.busy, h.audio_rate, h.video_rate, h.earnings, h.total_earned, h.kyc_status, h.kyc_id_type, h.kyc_note, h.level, h.rate_level, h.level_override,
      h.rate_custom, h.gender_verified, h.admin_presence, u.block_reason,
      (SELECT COUNT(*) FROM contact_violations v WHERE v.user_id = u.id) violations,
      (SELECT ROUND(AVG(stars), 1) FROM host_reviews r WHERE r.host_id = u.id) rating, (SELECT COUNT(*) FROM host_reviews r WHERE r.host_id = u.id) reviews,
      (SELECT COUNT(*) FROM calls c WHERE c.host_id = u.id AND c.status='ended') calls,
      (SELECT COALESCE(SUM(seconds),0) FROM calls c WHERE c.host_id = u.id) seconds
    FROM users u JOIN host_profiles h ON h.user_id = u.id ORDER BY h.approved ASC, (h.kyc_status = 'pending') DESC, u.id DESC`).all().map(withPresence)));

  // Verification queue: hosts who sent an ID + selfie (pending first), and past decisions
  A.get('/verifications', R((c) => {
    const status = c.req.query('status') || 'pending';
    const where = status === 'all' ? "hp.kyc_status != 'none'" : 'hp.kyc_status = ?';
    const args = status === 'all' ? [] : [status];
    const rows = db.prepare(`SELECT u.id, u.name, u.email, u.phone, u.avatar, u.gender, u.city, u.status, u.created_at, u.birth_date,
        hp.approved, hp.kyc_status, hp.kyc_id_type, hp.kyc_note, hp.gender_verified,
        (SELECT MAX(created_at) FROM kyc_docs d WHERE d.host_id = u.id) AS submitted_at,
        (SELECT COUNT(*) FROM kyc_docs d WHERE d.host_id = u.id) AS docs
      FROM users u JOIN host_profiles hp ON hp.user_id = u.id WHERE ${where}
      ORDER BY submitted_at ${status === 'pending' ? 'ASC' : 'DESC'}, u.id DESC LIMIT 300`).all(...args);
    const counts = Object.fromEntries(db.prepare("SELECT kyc_status s, COUNT(*) n FROM host_profiles GROUP BY kyc_status").all().map((r) => [r.s, r.n]));
    return { counts: { pending: counts.pending || 0, verified: counts.verified || 0, rejected: counts.rejected || 0 }, hosts: rows };
  }));

  A.get('/hosts/:id/verification/:kind', async (c) => {
    const row = db.prepare('SELECT type, data FROM kyc_docs WHERE host_id = ? AND kind = ?').get(Number(c.req.param('id')), c.req.param('kind'));
    if (!row) return c.json({ error: 'Not found' }, 404);
    return new Response(row.data, { headers: { 'content-type': row.type, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' } });
  });

  A.post('/hosts', R(async (c) => {
    const f = parse(z.object({
      name: z.string().trim().min(2, 'Enter a name').max(40),
      email: z.string().trim().toLowerCase().email('Enter a valid email'),
      password: z.string().min(8, 'Password must be at least 8 characters').max(100, 'Password can be up to 100 characters'),
      gender: z.enum(['female', 'male', 'other']).default('female'),
      languages: z.string().regex(LANG_RE).default('Hindi,English'),
      city: z.string().max(60).default(''),
      bio: z.string().max(300).default(''),
    }), await body(c));
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(f.email)) throw bad('Email already used');
    const id = db.prepare("INSERT INTO users (role, name, email, password_hash, gender, languages, city, bio) VALUES ('host',?,?,?,?,?,?,?)")
      .run(f.name, f.email, await hashPassword(f.password), f.gender, f.languages, f.city, f.bio).lastInsertRowid;
    db.prepare('INSERT INTO host_profiles (user_id, approved, audio_rate, video_rate) VALUES (?,1,?,?)').run(id, h.setting('default_audio_rate'), h.setting('default_video_rate'));
    return { id };
  }));

  // Admin changes a host's profile photo
  A.post('/hosts/:id/avatar', R(async (c) => {
    await c.req.parseBody().catch(() => ({})); // read the upload before any refusal, so the reply isn't lost
    const u = db.prepare("SELECT id, avatar FROM users WHERE id = ? AND role = 'host'").get(Number(c.req.param('id')));
    if (!u) throw bad('Host not found', 404);
    const avatar = await saveAvatar(c, u);
    addAlert(h, u.id, 'profile', 'Profile photo updated', 'Our team changed your profile photo.', '/host/me');
    return { avatar };
  }));

  // Online / offline set by an admin, for one host or for all of them. 'auto' = the host decides.
  const presenceBody = z.object({ mode: z.enum(['online', 'offline', 'auto']) });
  A.post('/hosts/presence', R(async (c) => {
    const { mode } = parse(presenceBody, await body(c));
    const out = { updated: 0, waiting: 0, skipped: 0 };
    for (const { id } of db.prepare("SELECT u.id FROM users u JOIN host_profiles hp ON hp.user_id = u.id WHERE u.status = 'active'").all()) {
      const res = h.setAdminPresence(id, mode);
      if (res.error) out.skipped += 1; else { out.updated += 1; if (res.waiting) out.waiting += 1; }
    }
    return out;
  }));
  A.post('/hosts/:id/presence', R(async (c) => {
    const { mode } = parse(presenceBody, await body(c));
    const id = Number(c.req.param('id'));
    if (!db.prepare('SELECT 1 FROM host_profiles WHERE user_id = ?').get(id)) throw bad('Host not found', 404);
    const res = h.setAdminPresence(id, mode);
    if (res.error) throw bad(res.error);
    return res;
  }));

  // One call price for every host: written to every level, and hand-set prices are cleared.
  A.post('/hosts/rates', R(async (c) => {
    const price = z.number().int().min(1, 'Enter a price of at least 1 coin').max(100000);
    const f = parse(z.object({ audio_rate: price, video_rate: price }), await body(c));
    const table = levelsTable(db).map((t) => ({ ...t, audio: f.audio_rate, video: f.video_rate }));
    checkLevelPrices(table);
    db.prepare('UPDATE host_profiles SET rate_custom = 0').run();
    saveLevels(table);
    return { hosts: db.prepare('SELECT COUNT(*) n FROM host_profiles').get().n };
  }));

  A.patch('/hosts/:id', R(async (c) => {
    const id = Number(c.req.param('id'));
    if (!db.prepare('SELECT 1 FROM host_profiles WHERE user_id = ?').get(id)) throw bad('Host not found', 404);
    const { approved, audio_rate, video_rate, status, verification, note, level, gender, reason, custom_rate } = await body(c);
    if (level !== undefined) {
      // admin sets (or clears) a level override; it applies straight away
      const lv = level === null || level === '' ? null : Math.max(1, Math.min(levelsTable(db).length, Number(level) | 0));
      db.prepare('UPDATE host_profiles SET level_override = ?, level = COALESCE(?, 1) WHERE user_id = ?').run(lv, lv, id);
      if (lv) applyRate(h, id, lv);
      else ensureLevel(h, id);
    }
    if (custom_rate === false) { db.prepare('UPDATE host_profiles SET rate_custom = 0 WHERE user_id = ?').run(id); ensureLevel(h, id); }
    if (['verified', 'rejected'].includes(verification)) {
      if (verification === 'verified' && !['female', 'male', 'other'].includes(gender) && h.setting('require_host_verification') === 1) throw bad('Confirm the host\'s gender to verify them');
      if (verification === 'verified') {
        // no photos, no verification: both must be on file for the admin to have checked them
        const kinds = db.prepare('SELECT kind FROM kyc_docs WHERE host_id = ?').all(id).map((d) => d.kind);
        if (!kinds.includes('id') || !kinds.includes('selfie')) throw bad('This host has not sent an ID photo and a selfie yet, so they cannot be verified');
      }
      if (verification === 'verified' && gender) {
        db.prepare('UPDATE users SET gender = ? WHERE id = ?').run(gender, id);
        db.prepare('UPDATE host_profiles SET gender_verified = 1 WHERE user_id = ?').run(id);
      }
      db.prepare('UPDATE host_profiles SET kyc_status = ?, kyc_note = ? WHERE user_id = ?').run(verification, verification === 'rejected' ? String(note || 'Please upload clearer photos').slice(0, 200) : null, id);
      if (verification === 'rejected') {
        db.prepare('UPDATE host_profiles SET gender_verified = 0, online = 0, admin_presence = NULL WHERE user_id = ?').run(id);
        h.broadcast('host:status', { id, online: 0, busy: 0 });
      }
      // once a decision is made the ID photos aren't needed any more (keep only the result)
      if (verification === 'verified') db.prepare('DELETE FROM kyc_docs WHERE host_id = ?').run(id);
      addAlert(h, id, 'verification', verification === 'verified' ? 'You are verified ✓' : 'Verification not approved',
        verification === 'verified' ? 'Members now see a verified badge on your profile.' : String(note || 'Please upload clearer photos'), '/host/verification');
    }
    if (approved !== undefined) {
      const was = db.prepare('SELECT approved FROM host_profiles WHERE user_id = ?').get(id).approved;
      db.prepare('UPDATE host_profiles SET approved = ? WHERE user_id = ?').run(approved ? 1 : 0, id);
      if (approved && !was) addAlert(h, id, 'approval', 'Your profile is approved 🎉', 'You can go online and start taking calls.', '/host');
    }
    // hand-set prices stay until the admin switches the host back to level prices (custom_rate: false)
    if (audio_rate !== undefined) db.prepare('UPDATE host_profiles SET audio_rate = ?, rate_custom = 1 WHERE user_id = ?').run(Math.min(100000, Math.max(0, Number(audio_rate) | 0)), id);
    if (video_rate !== undefined) db.prepare('UPDATE host_profiles SET video_rate = ?, rate_custom = 1 WHERE user_id = ?').run(Math.min(100000, Math.max(0, Number(video_rate) | 0)), id);
    if (['active', 'blocked'].includes(status)) {
      db.prepare('UPDATE users SET status = ?, block_reason = ? WHERE id = ?').run(status, status === 'blocked' ? String(reason || '').slice(0, 200) || null : null, id);
      if (status === 'blocked') {
        db.prepare('UPDATE host_profiles SET online = 0, admin_presence = NULL WHERE user_id = ?').run(id);
        h.broadcast('host:status', { id, online: 0, busy: 0 });
        h.disconnectUser(id);
      }
    }
    h.emitTo(id, 'host:profile', safeHost(db.prepare('SELECT * FROM host_profiles WHERE user_id = ?').get(id)));
    return { ok: true };
  }));

  A.get('/calls', R(() => db.prepare(`SELECT c.*, COALESCE(u.name,'Deleted user') user_name, COALESCE(h.name,'Deleted host') host_name FROM calls c
    LEFT JOIN users u ON u.id=c.user_id LEFT JOIN users h ON h.id=c.host_id ORDER BY c.id DESC LIMIT 500`).all()));
  A.get('/transactions', R(() => db.prepare('SELECT t.*, u.name, u.role FROM transactions t JOIN users u ON u.id = t.user_id ORDER BY t.id DESC LIMIT 500').all()));
  // Ask BokaPG again about one payment: adds the coins if it was paid, otherwise says why not.
  A.post('/payments/:id/recheck', R(async (c) => {
    const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(Number(c.req.param('id')));
    if (!p) throw bad('Payment not found', 404);
    if (p.provider !== 'bokapg') throw bad('Only BokaPG payments can be checked again');
    return settleBokapg(p);
  }));
  A.get('/payments', R(() => db.prepare(`SELECT p.*, COALESCE(u.name, 'Deleted user') name, u.email FROM payments p LEFT JOIN users u ON u.id = p.user_id ORDER BY p.id DESC LIMIT 500`).all()));

  A.get('/reports', R(() => db.prepare(`SELECT r.*, a.name reporter_name, a.role reporter_role, b.name target_name, b.role target_role, b.status target_status
    FROM reports r JOIN users a ON a.id = r.reporter_id JOIN users b ON b.id = r.target_id ORDER BY (r.status='open') DESC, r.id DESC`).all()));
  A.patch('/reports/:id', R(async (c) => {
    const { status } = await body(c);
    if (!['open', 'resolved', 'dismissed'].includes(status)) throw bad('Bad status');
    db.prepare('UPDATE reports SET status = ? WHERE id = ?').run(status, Number(c.req.param('id')));
    return { ok: true };
  }));

  A.get('/payouts', R(() => db.prepare(`SELECT p.*, u.name host_name, u.email host_email FROM payouts p JOIN users u ON u.id = p.host_id
    ORDER BY (p.status='pending') DESC, p.id DESC`).all().map((p) => {
      let destination = null;
      try { destination = p.destination ? JSON.parse(p.destination) : null; } catch { /* old rows */ }
      return { ...withDue(p), destination };
    })));
  A.patch('/payouts/:id', R(async (c) => {
    const p = db.prepare('SELECT * FROM payouts WHERE id = ?').get(Number(c.req.param('id')));
    if (!p || p.status !== 'pending') throw bad('Payout is not pending');
    const { status } = await body(c);
    if (!['paid', 'rejected'].includes(status)) throw bad('Bad status');
    db.transaction(() => {
      db.prepare('UPDATE payouts SET status = ? WHERE id = ?').run(status, p.id);
      if (status === 'rejected') {
        db.prepare('UPDATE host_profiles SET earnings = earnings + ? WHERE user_id = ?').run(p.amount, p.host_id);
        const bal = db.prepare('SELECT earnings FROM host_profiles WHERE user_id = ?').get(p.host_id).earnings;
        db.prepare('INSERT INTO transactions (user_id, kind, amount, balance_after, note) VALUES (?,?,?,?,?)').run(p.host_id, 'payout_reversed', p.amount, bal, 'Payout rejected — coins returned');
      }
    })();
    addAlert(h, p.host_id, 'payout', status === 'paid' ? 'Withdrawal paid 💸' : 'Withdrawal rejected',
      status === 'paid' ? `${p.amount} coins were sent to ${p.upi}.` : `${p.amount} coins were returned to your wallet.`, '/host/wallet');
    return { ok: true };
  }));

  const allSettings = () => Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map((s) => [s.key, Number(s.value)]));
  A.get('/settings', R(allSettings));

  /** A minute must bring in at least what the host is paid for it. */
  function checkLevelPrices(table) {
    const perCoin = h.setting('coin_to_inr') || 0.5;
    const loss = table.find((t) => t.audio * perCoin < t.audio_earn || t.video * perCoin < t.video_earn);
    if (loss) throw bad(`Level ${loss.level}: the member price is worth less than what the host earns (₹${loss.audio_earn}/min audio, ₹${loss.video_earn}/min video). Raise the coin price or lower the earning in Settings.`);
  }
  function saveLevels(table) {
    saveLevelsTable(db, table);
    for (const hp of db.prepare('SELECT user_id, level_override FROM host_profiles').all()) {
      if (hp.level_override > table.length) db.prepare('UPDATE host_profiles SET level_override = ? WHERE user_id = ?').run(table.length, hp.user_id);
      db.prepare('UPDATE host_profiles SET level = MIN(level, ?) WHERE user_id = ?').run(table.length, hp.user_id);
      ensureLevel(h, hp.user_id);
      applyRate(h, hp.user_id, db.prepare('SELECT level FROM host_profiles WHERE user_id = ?').get(hp.user_id).level);
    }
  }
  A.get('/levels', R(() => levelsTable(db)));
  A.put('/levels', R(async (c) => {
    const money = z.number().min(0).max(100000);
    const table = parse(z.array(z.object({
      level: z.number().int().min(1).max(20), target: z.number().int().min(0),
      audio_earn: money, video_earn: money, // ₹/min the host earns
      audio: z.number().int().min(0).max(100000), video: z.number().int().min(0).max(100000), // coins/min the member pays
    })).min(1).max(20), await body(c));
    table.sort((x, y) => x.level - y.level);
    if (table[0].level !== 1 || table[0].target !== 0) throw bad('Level 1 must start at 0');
    if (table.some((t, i) => t.level !== i + 1)) throw bad('Levels must be numbered 1, 2, 3… without gaps');
    if (table.some((t, i) => i && t.target <= table[i - 1].target)) throw bad('Each level needs a higher target than the one before');
    checkLevelPrices(table);
    saveLevels(table);
    return table;
  }));

  // contact-sharing attempts by hosts
  A.get('/violations', R(() => db.prepare(`SELECT v.*, u.name, u.email, u.role, u.status AS user_status, u.block_reason,
      (SELECT COUNT(*) FROM contact_violations x WHERE x.user_id = v.user_id) total
    FROM contact_violations v JOIN users u ON u.id = v.user_id ORDER BY (v.status = 'open') DESC, v.id DESC LIMIT 500`).all()));
  A.patch('/violations/:id', R(async (c) => {
    const { status } = await body(c);
    if (!['open', 'reviewed'].includes(status)) throw bad('Bad status');
    db.prepare('UPDATE contact_violations SET status = ? WHERE id = ?').run(status, Number(c.req.param('id')));
    return { ok: true };
  }));
  A.get('/reviews', R(() => db.prepare(`SELECT r.*, COALESCE(u.name, 'Deleted user') user_name, hu.name host_name FROM host_reviews r
    LEFT JOIN users u ON u.id = r.user_id JOIN users hu ON hu.id = r.host_id ORDER BY r.id DESC LIMIT 500`).all()));
  A.delete('/reviews/:id', R((c) => { ratingsCache = null; db.prepare('DELETE FROM host_reviews WHERE id = ?').run(Number(c.req.param('id'))); return { ok: true }; }));

  A.post('/hosts/:id/bonus', R(async (c) => {
    const id = Number(c.req.param('id'));
    const { amount, note } = parse(z.object({ amount: z.number().int().min(1).max(1000000), note: z.string().trim().max(80).default('Bonus') }), await body(c));
    if (!db.prepare('SELECT 1 FROM host_profiles WHERE user_id = ?').get(id)) throw bad('Host not found', 404);
    db.prepare('UPDATE host_profiles SET earnings = earnings + ?, total_earned = total_earned + ? WHERE user_id = ?').run(amount, amount, id);
    const bal = db.prepare('SELECT earnings FROM host_profiles WHERE user_id = ?').get(id).earnings;
    db.prepare("INSERT INTO transactions (user_id, kind, amount, balance_after, note, ref) VALUES (?, 'earning', ?, ?, ?, 'bonus')").run(id, amount, bal, note || 'Bonus');
    addAlert(h, id, 'bonus', `Bonus: +${amount} coins 🎁`, note || 'Bonus', '/host/wallet');
    ensureLevel(h, id); // a bonus counts towards the next level
    h.emitTo(id, 'host:profile', safeHost(db.prepare('SELECT * FROM host_profiles WHERE user_id = ?').get(id)));
    return { ok: true, earnings: bal };
  }));

  A.get('/leaderboard', R(() => leaderboard(0)));

  A.get('/offers', R(() => db.prepare('SELECT * FROM offers ORDER BY sort, id').all()));
  A.post('/offers', R(async (c) => {
    const f = parse(z.object({ title: z.string().trim().min(2).max(60), body: z.string().trim().min(2).max(300), tone: z.enum(['pink', 'gold', 'blue', 'green']).default('pink') }), await body(c));
    return { id: db.prepare('INSERT INTO offers (title, body, tone, sort) VALUES (?,?,?, (SELECT COALESCE(MAX(sort),0)+1 FROM offers))').run(f.title, f.body, f.tone).lastInsertRowid };
  }));
  A.patch('/offers/:id', R(async (c) => {
    const f = parse(z.object({ title: z.string().trim().min(2).max(60).optional(), body: z.string().trim().min(2).max(300).optional(), active: z.boolean().optional() }), await body(c));
    for (const [k, v] of Object.entries(f)) db.prepare(`UPDATE offers SET ${k} = ? WHERE id = ?`).run(typeof v === 'boolean' ? (v ? 1 : 0) : v, Number(c.req.param('id')));
    return { ok: true };
  }));
  A.delete('/offers/:id', R((c) => { db.prepare('DELETE FROM offers WHERE id = ?').run(Number(c.req.param('id'))); return { ok: true }; }));
  // coin offers (member app offer page)
  const isoOrNull = z.union([z.string().trim().max(40), z.null()]).optional()
    .transform((v) => (v ? (Number.isNaN(Date.parse(v)) ? undefined : new Date(v).toISOString()) : v === undefined ? undefined : null));
  const coinOfferSchema = z.object({
    title: z.string().trim().min(2).max(60), subtitle: z.string().trim().max(80).default(''), description: z.string().trim().max(300).default(''),
    features: z.string().max(600).default(''), coins: z.coerce.number().int().min(1).max(1_000_000),
    original_price: z.coerce.number().int().min(1).max(1_000_000), price: z.coerce.number().int().min(1).max(1_000_000),
    percent_off: z.union([z.coerce.number().int().min(0).max(100), z.null()]).optional(), button_text: z.string().trim().max(30).default('Buy now'),
    starts_at: isoOrNull, ends_at: isoOrNull, enabled: z.boolean().default(true), sort: z.coerce.number().int().default(0),
  });
  const offerRow = (f) => ({ ...f, enabled: f.enabled === undefined ? undefined : (f.enabled ? 1 : 0) });
  // coin packs (Wallet / Add coins)
  A.get('/coin-packs', R(() => coinPacks(db)));
  A.put('/coin-packs', R(async (c) => {
    const list = parse(z.array(z.object({
      id: z.string().trim().max(20).optional(), coins: z.coerce.number().int().min(1).max(1_000_000),
      price: z.coerce.number().int().min(1).max(1_000_000), tag: z.string().trim().max(20).optional(),
    })).min(1).max(12), await body(c));
    const used = new Set();
    const packs = list.map((p) => {
      let id = p.id && /^[a-z0-9_-]+$/i.test(p.id) && !used.has(p.id) ? p.id : `k${p.coins}_${p.price}`;
      while (used.has(id)) id += 'x';
      used.add(id);
      return { id, coins: p.coins, price: p.price, ...(p.tag ? { tag: p.tag } : {}) };
    });
    db.prepare("INSERT INTO meta (key, value) VALUES ('coin_packs', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(packs));
    return packs;
  }));
  A.get('/coin-offers', R(() => db.prepare('SELECT * FROM coin_offers ORDER BY sort, id').all()));
  A.post('/coin-offers', R(async (c) => {
    const f = offerRow(parse(coinOfferSchema, await body(c)));
    if (f.price > f.original_price) throw bad('The offer price should not be more than the original price');
    const cols = Object.keys(f).filter((k) => f[k] !== undefined);
    const id = db.prepare(`INSERT INTO coin_offers (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((k) => f[k])).lastInsertRowid;
    return db.prepare('SELECT * FROM coin_offers WHERE id = ?').get(id);
  }));
  A.patch('/coin-offers/:id', R(async (c) => {
    const id = Number(c.req.param('id'));
    const cur = db.prepare('SELECT * FROM coin_offers WHERE id = ?').get(id);
    if (!cur) throw bad('Offer not found', 404);
    const f = offerRow(parse(coinOfferSchema.partial(), await body(c)));
    const next = { ...cur, ...Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined)) };
    if (next.price > next.original_price) throw bad('The offer price should not be more than the original price');
    for (const [k, v] of Object.entries(f)) if (v !== undefined) db.prepare(`UPDATE coin_offers SET ${k} = ? WHERE id = ?`).run(v, id);
    return db.prepare('SELECT * FROM coin_offers WHERE id = ?').get(id);
  }));
  A.post('/coin-offers/:id/image', R(async (c) => {
    const id = Number(c.req.param('id'));
    const cur = db.prepare('SELECT * FROM coin_offers WHERE id = ?').get(id);
    if (!cur) throw bad('Offer not found', 404);
    const form = await c.req.parseBody().catch(() => ({}));
    const file = form.photo;
    if (!file || typeof file === 'string') throw bad('Choose an image');
    if (file.size > MAX_UPLOAD) throw bad('Image must be under 2 MB');
    const buf = new Uint8Array(await file.arrayBuffer());
    const type = sniffImage(buf);
    if (!type) throw bad('Use a JPG, PNG or WebP image');
    const name = `${randomHex(16)}.${type.split('/')[1]}`;
    db.prepare('INSERT INTO uploads (name, user_id, type, data) VALUES (?,?,?,?)').run(name, c.get('user').id, type, buf.buffer);
    if (cur.image?.startsWith('/uploads/')) db.prepare('DELETE FROM uploads WHERE name = ?').run(cur.image.slice(9));
    db.prepare('UPDATE coin_offers SET image = ? WHERE id = ?').run(`/uploads/${name}`, id);
    return db.prepare('SELECT * FROM coin_offers WHERE id = ?').get(id);
  }));
  A.delete('/coin-offers/:id/image', R((c) => {
    const id = Number(c.req.param('id'));
    const cur = db.prepare('SELECT * FROM coin_offers WHERE id = ?').get(id);
    if (cur?.image?.startsWith('/uploads/')) db.prepare('DELETE FROM uploads WHERE name = ?').run(cur.image.slice(9));
    db.prepare('UPDATE coin_offers SET image = NULL WHERE id = ?').run(id);
    return db.prepare('SELECT * FROM coin_offers WHERE id = ?').get(id);
  }));
  A.delete('/coin-offers/:id', R((c) => { db.prepare('DELETE FROM coin_offers WHERE id = ?').run(Number(c.req.param('id'))); return { ok: true }; }));

  const youtubeId = (url) => {
    const m = String(url).match(/(?:youtu\.be\/|v=|shorts\/|embed\/)([\w-]{11})/) || String(url).match(/^([\w-]{11})$/);
    return m ? m[1] : null;
  };
  A.get('/help-videos', R(() => db.prepare('SELECT * FROM help_videos ORDER BY sort, id').all()));
  A.post('/help-videos', R(async (c) => {
    const f = parse(z.object({ title: z.string().trim().min(2).max(80), url: z.string().trim().min(5).max(200), language: z.string().trim().min(2).max(30) }), await body(c));
    const vid = youtubeId(f.url);
    if (!vid) throw bad('Paste a YouTube link (youtube.com/watch?v=… or youtu.be/…)');
    return { id: db.prepare('INSERT INTO help_videos (title, youtube_id, language, sort) VALUES (?,?,?, (SELECT COALESCE(MAX(sort),0)+1 FROM help_videos))').run(f.title, vid, f.language).lastInsertRowid };
  }));
  A.delete('/help-videos/:id', R((c) => { db.prepare('DELETE FROM help_videos WHERE id = ?').run(Number(c.req.param('id'))); return { ok: true }; }));
  A.patch('/settings', R(async (c) => {
    for (const [k, v] of Object.entries(await body(c))) {
      const n = Number(v);
      const ok = Number.isFinite(n) && n >= 0 && !(k === 'host_share_pct' && n > 100)
        && !(k === 'free_trial_enabled' && n > 1) && !(k === 'free_trial_seconds' && n > 600);
      if (ok) db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(String(k === 'coin_to_inr' || k === 'custom_coins_per_rupee' ? n : Math.round(n)), k);
    }
    return allSettings();
  }));

  // local development only: load demo accounts
  A.post('/seed-demo', R(async () => {
    if (env.ALLOW_DEMO_SEED !== 'true') throw bad('Not available', 404);
    return seedDemo(h);
  }));

  app.route('/admin', A);
  app.notFound((c) => c.json({ error: 'Not found' }, 404));
  return app;
}

function sniffVideo(b) {
  if (b.length > 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    return String.fromCharCode(b[8], b[9], b[10], b[11]) === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
  return null;
}
function sniffImage(b) {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return null;
}

/** Fictional demo accounts for local testing. Passwords come from the DEMO_PASSWORD var. */
export async function seedDemo(h) {
  const db = h.db;
  const pw = await hashPassword(h.env.DEMO_PASSWORD || 'demo-password');
  const add = (role, name, email, x = {}) => {
    const found = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (found) return found.id;
    const id = db.prepare('INSERT INTO users (role, name, email, password_hash, gender, city, languages, bio) VALUES (?,?,?,?,?,?,?,?)')
      .run(role, name, email, pw, x.gender || '', x.city || '', x.languages || 'Hindi,English', x.bio || '').lastInsertRowid;
    if (role === 'host') {
      const ok = x.approved ?? 1;
      db.prepare("INSERT INTO host_profiles (user_id, approved, audio_rate, video_rate, kyc_status, gender_verified) VALUES (?,?,?,?,?,?)").run(id, ok, x.audio ?? 10, x.video ?? 30, ok ? 'verified' : 'none', ok ? 1 : 0);
    }
    return id;
  };
  add('host', 'Priya', 'priya@milojulo.app', { gender: 'female', city: 'Mumbai', languages: 'Hindi,English,Marathi', bio: "Chai lover ☕ Let's talk movies & music", audio: 8, video: 25 });
  add('host', 'Ananya', 'ananya@milojulo.app', { gender: 'female', city: 'Bengaluru', languages: 'Kannada,English,Hindi', bio: 'Bookworm and late-night talker 📚' });
  add('host', 'Riya', 'riya@milojulo.app', { gender: 'female', city: 'Delhi', languages: 'Hindi,Punjabi,English', bio: 'Your friendly listener. Bas baat karo 😊', audio: 12, video: 35 });
  add('host', 'Kavya', 'kavya@milojulo.app', { gender: 'female', city: 'Chennai', languages: 'Tamil,English', bio: 'Dancer, foodie, good vibes only ✨' });
  add('host', 'Meera', 'meera@milojulo.app', { gender: 'female', city: 'Kolkata', languages: 'Bengali,Hindi,English', bio: 'New here, waiting for approval', approved: 0 });
  const u = add('user', 'Rahul', 'rahul@milojulo.app', { gender: 'male', city: 'Pune' });
  if (!db.prepare('SELECT 1 FROM transactions WHERE user_id = ?').get(u)) h.moveCoins(u, 500, 'bonus', 'Demo coins');
  return { ok: true };
}

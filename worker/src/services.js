// Third-party services through their official public APIs, with the owner's own keys.
import { hmac, hmacHex, safeEqual, b64u } from './crypto.js';

// ---------- Razorpay (https://razorpay.com/docs/api/) ----------
export const razorpayEnabled = (env) => Boolean(env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);

export async function createRazorpayOrder(env, { amountPaise, receipt, notes }) {
  const base = env.RAZORPAY_API_BASE || 'https://api.razorpay.com';
  const res = await fetch(`${base}/v1/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Basic ' + btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`) },
    body: JSON.stringify({ amount: amountPaise, currency: 'INR', receipt, notes }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data?.error?.description || 'Could not start payment'), { status: 502 });
  return data;
}
export const verifyCheckoutSignature = async (env, orderId, paymentId, signature) =>
  safeEqual(await hmacHex(env.RAZORPAY_KEY_SECRET, `${orderId}|${paymentId}`), signature);
export const verifyWebhookSignature = async (env, raw, signature) =>
  Boolean(env.RAZORPAY_WEBHOOK_SECRET && signature) && safeEqual(await hmacHex(env.RAZORPAY_WEBHOOK_SECRET, raw), signature);

// ---------- BokaPG (UPI QR collection service; docs in its dashboard → APIs Documentation) ----------
// Not a licensed gateway: no sandbox, unsigned webhooks, no UTR. A payment counts only when the
// authenticated status API says "completed" for the transaction we created, at the exact amount.
export const bokapgEnabled = (env) => Boolean(env.BOKAPG_API_TOKEN);
const bokapgBase = (env) => (env.BOKAPG_API_BASE || 'https://payfromupi.com/api').replace(/\/+$/, '');
// BokaPG serves its pay pages from changing domains, so any https link from its authenticated API is
// accepted unless BOKAPG_CHECKOUT_HOSTS pins a list. Coins are still credited only by the status API.
const bokapgHosts = (env) => String(env.BOKAPG_CHECKOUT_HOSTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

async function bokapgPost(env, path, payload) {
  const res = await fetch(`${bokapgBase(env)}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${env.BOKAPG_API_TOKEN}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

/** Creates a BokaPG transaction. Returns { txnId, paymentLink }. */
export async function createBokapgTransaction(env, { amountRupees, name, email, mobile, redirectUrl }) {
  // BokaPG rejects a transaction without user_email and user_mobile. Members who signed up by phone
  // have no email and email sign-ups have no phone, so fall back to neutral placeholders.
  const digits = String(mobile || '').replace(/\D/g, '').slice(-10);
  const payload = {
    type: env.BOKAPG_TRANSACTION_TYPE || 'any',
    user_name: name || 'Customer',
    user_email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email || '') ? email : (env.BOKAPG_FALLBACK_EMAIL || 'customer@example.com'),
    user_mobile: /^[6-9]\d{9}$/.test(digits) ? digits : (env.BOKAPG_FALLBACK_MOBILE || '9999999999'),
    amount: amountRupees,
    redirect_url: redirectUrl,
  };
  let r;
  try { r = await bokapgPost(env, '/transactions/create', payload); } catch { r = { ok: false, data: null }; }
  const link = r.data?.data?.paymentLink;
  const txn = r.data?.data?.txnId;
  const txnId = typeof txn === 'number' || (typeof txn === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(txn)) ? String(txn) : null;
  if (!r.ok || r.data?.success !== true || typeof link !== 'string' || !txnId) {
    const said = String(r.data?.message || 'no message');
    console.error('BokaPG create failed', said);
    throw Object.assign(new Error('Could not start payment. Please try again.'), { status: 502, amountBusy: /already exists for this amount/i.test(said) });
  }
  let url;
  try { url = new URL(link); } catch { url = null; }
  const pinned = bokapgHosts(env);
  if (!url || url.protocol !== 'https:' || (pinned.length && !pinned.includes(url.hostname.toLowerCase()))) {
    console.error('BokaPG returned a payment link on an unexpected host', url?.hostname);
    throw Object.assign(new Error('Could not start payment. Please try again.'), { status: 502 });
  }
  return { txnId, paymentLink: url.toString(), upiUrl: bokapgUpiUrl(r.data?.data, amountRupees) };
}

// BokaPG also returns a upi://pay link (queryUrl) for the same payment, so members can open PhonePe,
// Paytm, Google Pay etc. directly. Used only if it is a plain UPI link for exactly this amount.
function bokapgUpiUrl(d, amountRupees) {
  const raw = d?.queryUrl || d?.qyeryUrl;
  if (typeof raw !== 'string' || !raw.startsWith('upi://pay?') || raw.length > 600) return null;
  const q = new URLSearchParams(raw.slice('upi://pay?'.length));
  if (!/^[\w.-]{2,}@[\w.-]{2,}$/.test(q.get('pa') || '') || Number(q.get('am')) !== Number(amountRupees)) return null;
  // Keep BokaPG's own encoding (some UPI apps reject an escaped @ in pa); only spaces need escaping.
  const url = raw.replace(/ /g, '%20');
  return q.has('cu') ? url : `${url}&cu=INR`;
}

/**
 * Asks BokaPG for a transaction's status.
 * Returns { state: 'paid' | 'failed' | 'pending', amountPaise?, reason? }. Never throws.
 */
export async function bokapgStatus(env, txnId) {
  let r;
  try { r = await bokapgPost(env, '/check-payment-status', { txn_id: txnId }); } catch { return { state: 'pending', reason: 'request failed' }; }
  const t = r.data?.data?.transaction;
  if (!r.ok || r.data?.success !== true || !t || typeof t !== 'object') {
    const said = typeof r.data === 'string' ? r.data : r.data?.message;
    return { state: 'pending', reason: `BokaPG answered ${r.status}${said ? `: ${String(said).slice(0, 120)}` : ''}` };
  }
  const echoed = t.txn_id ?? t.txnId;
  if (echoed !== undefined && echoed !== null && String(echoed) !== String(txnId)) return { state: 'pending', reason: 'transaction mismatch' };
  const status = String(t.status || '').toLowerCase();
  if (status === 'timeout' || status === 'error') return { state: 'failed', reason: status };
  if (status !== 'completed') return { state: 'pending', reason: status || 'unknown' };
  const amount = Number(String(t.amount ?? '').replace(/,/g, ''));
  if (!Number.isFinite(amount) || amount <= 0) return { state: 'pending', reason: 'bad amount' };
  return { state: 'paid', amountPaise: Math.round(amount * 100) };
}

// ---------- Email: Brevo (https://developers.brevo.com/reference/sendtransacemail) or Resend (https://resend.com/docs/api-reference/emails/send-email) ----------
// Brevo can send from a single verified address (e.g. a Gmail), so no own domain is needed; Resend needs a verified domain.
export const emailEnabled = (env) => Boolean(env.BREVO_API_KEY || env.RESEND_API_KEY);

function parseFrom(from) {
  const m = String(from || '').match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  return m ? { name: m[1].replace(/^"|"$/g, '') || 'Julo Milo', email: m[2].trim() } : { name: 'Julo Milo', email: String(from || '').trim() };
}

export async function sendEmail(env, { to, subject, html, text }) {
  if (env.BREVO_API_KEY) {
    const brevoKey = String(env.BREVO_API_KEY).match(/xkeysib-[A-Za-z0-9-]+/)?.[0];
    if (!brevoKey) throw new Error('Email failed: Brevo key format (BREVO_API_KEY must contain the xkeysib-... key)');
    const sender = parseFrom(env.BREVO_SENDER || env.EMAIL_FROM);
    if (!sender.email.includes('@') || /@example\.(com|org|net)$/i.test(sender.email)) throw new Error('Email failed: set BREVO_SENDER to a sender verified in Brevo');
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': brevoKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ sender, to: [{ email: to }], subject, htmlContent: html, textContent: text }),
    });
    if (!res.ok) throw new Error(`Email failed (Brevo ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)})`);
    return res.json().catch(() => ({}));
  }
  if (!env.RESEND_API_KEY) {
    console.log(`[email:dev] to=${to} subject="${subject}"\n${text}`);
    return { dev: true };
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: env.EMAIL_FROM || 'Julo Milo <no-reply@example.com>', to, subject, html, text }),
  });
  if (!res.ok) throw new Error(`Email failed (${res.status})`);
  return res.json();
}

// ---------- ICE / TURN ----------
// 1) Cloudflare Realtime TURN (TURN_KEY_ID + TURN_KEY_API_TOKEN), or
// 2) your own coturn with use-auth-secret (TURN_URL + TURN_SECRET).
const STUN = { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] };

export async function iceServersFor(env, userId) {
  if (env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN) {
    const base = `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials`;
    const opts = { method: 'POST', headers: { authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ ttl: 12 * 3600 }) };
    try {
      let res = await fetch(`${base}/generate-ice-servers`, opts);
      if (res.status === 404) res = await fetch(`${base}/generate`, opts);
      if (res.ok) {
        const data = await res.json();
        const list = Array.isArray(data.iceServers) ? data.iceServers : [data.iceServers];
        return [STUN, ...list.filter(Boolean)];
      }
      console.error('TURN credentials failed', res.status);
    } catch (e) { console.error('TURN credentials failed', e); }
  }
  if (env.TURN_URL && env.TURN_SECRET) {
    const username = `${Math.floor(Date.now() / 1000) + 12 * 3600}:${userId}`;
    const credential = btoa(String.fromCharCode(...new Uint8Array(await hmac(env.TURN_SECRET, username, 'SHA-1'))));
    return [STUN, { urls: env.TURN_URL.split(',').map((s) => s.trim()), username, credential }];
  }
  return [STUN];
}

export { b64u };

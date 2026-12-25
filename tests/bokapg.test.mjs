// BokaPG coin purchases against the Worker in `wrangler dev`, with a mock BokaPG API.
// Run: npm run test:bokapg
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const PORT = 8797, base = `http://localhost:${PORT}`;
const TOKEN = '258|test_token';

// --- mock BokaPG API ---
let seq = 202412100000000;
const txns = new Map(); // txnId -> { amount, status, redirect_url }
const calls = [];
let oneAtATime = false; // BharatPe: one open payment per amount
const mock = http.createServer((req, res) => {
  let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => {
    const send = (code, o) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(o));
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { success: false, message: 'Unauthenticated.', data: null });
    const j = JSON.parse(b || '{}');
    calls.push({ url: req.url, body: j });
    if (req.url === '/api/transactions/create') {
      if (oneAtATime && [...txns.values()].some((t) => t.status === 'ongoing' && Number(t.amount) === Number(j.amount))) return send(200, { success: false, message: 'Gateway Response: A transaction already exists for this amount. Please use a different amount.', data: null });
      const id = ++seq;
      txns.set(String(id), { amount: j.amount, status: 'ongoing', redirect_url: j.redirect_url });
      return send(200, { success: true, message: 'Transaction created successfull.', data: { paymentLink: `https://bokapg.com/pay/${id}`, queryUrl: `upi://pay?pa=shop@paytm&pn=Shop Name&am=${j.amount}&tn=${id}&tr=${id}`, txnId: id } });
    }
    if (req.url === '/api/check-payment-status') {
      const t = txns.get(String(j.txn_id));
      if (!t) return send(404, 'Transaction not found.');
      return send(200, { success: true, message: 'Transaction get successfully!', data: { transaction: {
        id: 1, user_name: 'x', amount: Number(t.amount).toFixed(2), redirect_url: t.redirect_url, upi_id: 'shop@okaxis', tax: '3.00', status: t.status,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      } } });
    }
    return send(404, {});
  });
}).listen(4557);

const vars = {
  JWT_SECRET: 'test-secret-0123456789abcdef0123456789abcdef', ADMIN_EMAILS: 'boss@test.io', DISABLE_RATE_LIMIT: 'true', TRUST_APP_HEADER: 'true',
  BOKAPG_API_TOKEN: TOKEN, BOKAPG_API_BASE: 'http://localhost:4557/api',
  PAYMENT_RECHECK_MS: '1500',
  // Razorpay keys are also set: BokaPG must still be the one used.
  RAZORPAY_KEY_ID: 'rzp_test_dummy', RAZORPAY_KEY_SECRET: 'secret_dummy',
};
const srv = spawn('npx', ['wrangler', 'dev', '--port', String(PORT), '--persist-to', mkdtempSync(path.join(tmpdir(), 'mj-bk-')), '--log-level', 'log',
  ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`])], { cwd: 'worker', stdio: ['ignore', 'pipe', 'pipe'] });
let out = ''; srv.stdout.on('data', (d) => { out += d; }); srv.stderr.on('data', (d) => { out += d; });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 60 && !(await fetch(base + '/api/health').then((r) => r.ok).catch(() => false)); i++) await sleep(500);

const req = async (p, { method = 'GET', body, token } = {}) => {
  const r = await fetch(base + '/api' + p, { method, headers: { 'content-type': 'application/json', 'x-mj-app': 'user', ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const signup = async () => (await req('/auth/register', { method: 'POST', body: { name: 'Buyer', email: `b${Date.now()}${Math.random()}@x.io`, password: 'secret123', birthDate: '1995-05-05', acceptTerms: true } })).body;
const coinsOf = async (t) => (await req('/wallet', { token: t })).body.coins;
const ok = (m) => console.log('✓', m);

try {
  assert.equal((await req('/config')).body.payments, 'bokapg'); ok('config reports BokaPG when its token is set (even with Razorpay keys)');

  const U = await signup();
  const start = await coinsOf(U.token);
  const pack = (await req('/config')).body.packs[0];

  const order = (await req('/wallet/order', { method: 'POST', body: { packId: pack.id }, token: U.token })).body;
  assert.equal(order.mode, 'bokapg');
  assert.match(order.paymentLink, /^https:\/\/bokapg\.com\/pay\/\d+$/);
  assert.match(order.orderId, /^bk_\d+$/);
  const created = calls.find((c) => c.url === '/api/transactions/create');
  assert.equal(created.body.amount, pack.price);
  assert.equal(created.body.redirect_url, `${base}/app/wallet?bkpay=1`);
  assert.equal(order.upiUrl, `upi://pay?pa=shop@paytm&pn=Shop%20Name&am=${pack.price}&tn=${order.orderId.slice(3)}&tr=${order.orderId.slice(3)}&cu=INR`, 'order carries the UPI app link');
  ok('order creates a BokaPG transaction for the pack price with a return link to the wallet');

  const txnId = order.orderId.slice(3);
  let chk = (await req('/wallet/bokapg/check', { method: 'POST', body: { orderId: order.orderId }, token: U.token })).body;
  assert.equal(chk.status, 'created'); assert.equal(chk.coins, start); ok('ongoing payment adds nothing');

  // Forged webhook claiming success is ignored while BokaPG still says ongoing.
  await req('/webhooks/bokapg', { method: 'POST', body: { txn_id: Number(txnId), status: 'completed', amount: pack.price } });
  assert.equal(await coinsOf(U.token), start); ok('unsigned webhook cannot credit coins on its own');

  // Someone else cannot check this order.
  const U2 = await signup();
  assert.equal((await req('/wallet/bokapg/check', { method: 'POST', body: { orderId: order.orderId }, token: U2.token })).status, 404); ok("can't check someone else's order");

  // Wrong amount reported -> still not paid.
  txns.get(txnId).status = 'completed'; const realAmount = txns.get(txnId).amount; txns.get(txnId).amount = 1;
  chk = (await req('/wallet/bokapg/check', { method: 'POST', body: { orderId: order.orderId }, token: U.token })).body;
  assert.equal(chk.status, 'created'); assert.equal(chk.coins, start); ok('amount mismatch is never credited');

  // Completed at the right amount -> credited exactly once (check + webhook + wallet reconcile).
  txns.get(txnId).amount = realAmount;
  chk = (await req('/wallet/bokapg/check', { method: 'POST', body: { orderId: order.orderId }, token: U.token })).body;
  assert.equal(chk.status, 'paid'); assert.equal(chk.coins, start + pack.coins);
  await req('/webhooks/bokapg', { method: 'POST', body: { txn_id: txnId } });
  assert.equal(await coinsOf(U.token), start + pack.coins); ok('completed payment credits the pack exactly once');

  // Webhook alone (user closed the browser) credits after BokaPG confirms.
  const o2 = (await req('/wallet/order', { method: 'POST', body: { packId: pack.id }, token: U2.token })).body;
  const u2Start = await coinsOf(U2.token);
  txns.get(o2.orderId.slice(3)).status = 'completed';
  await req('/webhooks/bokapg', { method: 'POST', body: { txn_id: o2.orderId.slice(3) } });
  assert.equal(await coinsOf(U2.token), u2Start + pack.coins); ok('webhook triggers the status check and credits when confirmed');

  // No webhook, no return: opening the wallet catches up.
  const o3 = (await req('/wallet/order', { method: 'POST', body: { packId: pack.id }, token: U2.token })).body;
  txns.get(o3.orderId.slice(3)).status = 'completed';
  assert.equal(await coinsOf(U2.token), u2Start + 2 * pack.coins); ok('opening the wallet settles a confirmed payment');

  // Timed-out payment reports failed and adds nothing.
  const o4 = (await req('/wallet/order', { method: 'POST', body: { packId: pack.id }, token: U.token })).body;
  txns.get(o4.orderId.slice(3)).status = 'timeout';
  chk = (await req('/wallet/bokapg/check', { method: 'POST', body: { orderId: o4.orderId }, token: U.token })).body;
  assert.equal(chk.status, 'failed'); assert.equal(chk.coins, start + pack.coins); ok('timed-out payment is reported as failed');

  // Own amount: coins follow the admin rate; out-of-range amounts are refused.
  const cfg = (await req('/config')).body;
  assert.ok(cfg.customAmount?.coinsPerRupee > 0, 'config offers a custom amount');
  const bad = await req('/wallet/order', { method: 'POST', body: { amount: cfg.customAmount.min - 1 }, token: U2.token });
  assert.equal(bad.status, 400);
  const o5 = (await req('/wallet/order', { method: 'POST', body: { amount: 150 }, token: U2.token })).body;
  assert.equal(o5.mode, 'bokapg'); assert.equal(o5.coins, Math.floor(150 * cfg.customAmount.coinsPerRupee));
  const lastCreate = calls.filter((c) => c.url === '/api/transactions/create').at(-1);
  assert.equal(lastCreate.body.amount, 150);
  assert.ok(lastCreate.body.user_email && lastCreate.body.user_mobile, 'email and mobile always sent');
  txns.get(o5.orderId.slice(3)).status = 'completed';
  assert.equal(await coinsOf(U2.token), u2Start + 2 * pack.coins + o5.coins); ok('own-amount top-up credits coins at the admin rate');

  // Missed webhook and the member never comes back: the server finds the payment by itself.
  const U3 = await signup();
  const u3Start = (await req('/me', { token: U3.token })).body.coins;
  const o6 = (await req('/wallet/order', { method: 'POST', body: { packId: pack.id }, token: U3.token })).body;
  await sleep(2500);
  assert.equal((await req('/me', { token: U3.token })).body.coins, u3Start);
  txns.get(o6.orderId.slice(3)).status = 'completed';
  let got = u3Start; for (let i = 0; i < 20 && got === u3Start; i++) { await sleep(500); got = (await req('/me', { token: U3.token })).body.coins; }
  assert.equal(got, u3Start + pack.coins); await sleep(3500);
  assert.equal((await req('/me', { token: U3.token })).body.coins, u3Start + pack.coins); ok('a paid order nobody came back for is credited by the server, once');

  // Admin asks again and sees why a payment is still open.
  const adm = async (p, o = {}) => { const r = await fetch(base + '/api' + p, { method: o.method || 'GET', headers: { 'content-type': 'application/json', 'x-mj-app': 'admin', ...(o.token && { authorization: `Bearer ${o.token}` }) }, body: o.body && JSON.stringify(o.body) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  const boss = (await adm('/auth/register', { method: 'POST', body: { name: 'Boss', email: 'boss@test.io', password: 'secret123', birthDate: '1990-01-01', acceptTerms: true } })).body;
  const o7 = (await req('/wallet/order', { method: 'POST', body: { packId: pack.id }, token: U3.token })).body;
  const row = (await adm('/admin/payments', { token: boss.token })).body.find((x) => x.order_id === o7.orderId);
  txns.get(o7.orderId.slice(3)).status = 'completed'; const amt = txns.get(o7.orderId.slice(3)).amount; txns.get(o7.orderId.slice(3)).amount = amt + 1;
  let rc = (await adm(`/admin/payments/${row.id}/recheck`, { method: 'POST', token: boss.token })).body;
  assert.equal(rc.status, 'created'); assert.match(rc.reason, /the order was/);
  txns.get(o7.orderId.slice(3)).amount = amt;
  rc = (await adm(`/admin/payments/${row.id}/recheck`, { method: 'POST', token: boss.token })).body;
  assert.equal(rc.status, 'paid'); assert.equal((await req('/me', { token: U3.token })).body.coins, u3Start + 2 * pack.coins);
  assert.equal((await req(`/admin/payments/${row.id}/recheck`, { method: 'POST', token: U3.token })).status >= 401, true); ok('admin can re-check a payment and sees the reason when it is not paid');

  // BharatPe: the same pack bought by several members at once gets amounts a paisa apart, and the right member is credited.
  for (const t of txns.values()) if (t.status === 'ongoing') t.status = 'timeout';
  oneAtATime = true;
  const crowd = await Promise.all([1, 2, 3, 4].map(signup));
  const orders = await Promise.all(crowd.map((m) => req('/wallet/order', { method: 'POST', body: { packId: pack.id }, token: m.token })));
  assert.deepEqual(orders.map((o) => o.status), [200, 200, 200, 200]);
  assert.deepEqual(orders.map((o) => o.body.amount).sort(), [0, 1, 2, 3].map((x) => pack.price * 100 + x));
  assert.ok(orders.every((o) => o.body.coins === pack.coins && o.body.upiUrl?.includes(`am=${o.body.amount / 100}&`)));
  const before = await Promise.all(crowd.map((m) => coinsOf(m.token)));
  const paid = orders.findIndex((o) => o.body.amount === pack.price * 100 + 2);
  txns.get(orders[paid].body.orderId.slice(3)).status = 'completed';
  const after = await Promise.all(crowd.map((m) => coinsOf(m.token)));
  assert.deepEqual(after.map((x, i) => x - before[i]), crowd.map((_, i) => (i === paid ? pack.coins : 0))); ok('members buying the same pack together all get an order, and only the one who paid gets coins');

  console.log('\nALL PASSED');
} catch (e) {
  console.error('FAILED:', e); console.error(out.slice(-3000)); process.exitCode = 1;
} finally { srv.kill(); mock.close(); setTimeout(() => process.exit(), 300); }

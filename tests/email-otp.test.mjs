// Run: npm run test:otp — member sign-in with an emailed code (no Resend key locally: the code is logged).
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const PORT = 8798, base = `http://localhost:${PORT}`;
const vars = { JWT_SECRET: 'test-secret-0123456789abcdef0123456789abcdef', ADMIN_EMAILS: 'boss@test.io', DISABLE_RATE_LIMIT: 'true', TRUST_APP_HEADER: 'true' };
const srv = spawn('npx', ['wrangler', 'dev', '--port', String(PORT), '--persist-to', mkdtempSync(path.join(tmpdir(), 'mj-otp-')), '--log-level', 'log',
  ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`])], { cwd: 'worker', stdio: ['ignore', 'pipe', 'pipe'] });
let out = ''; srv.stdout.on('data', (d) => { out += d; }); srv.stderr.on('data', (d) => { out += d; });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 60 && !(await fetch(base + '/api/health').then((r) => r.ok).catch(() => false)); i++) await sleep(500);

const req = async (p, body, app = 'user') => {
  const r = await fetch(base + '/api' + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-mj-app': app }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const lastCode = async (email) => {
  for (let i = 0; i < 20; i++) {
    const m = [...out.matchAll(new RegExp(`to=${email.replace(/[.+]/g, '\\$&')} subject="(\\d{6}) is your Julo Milo code"`, 'g'))].at(-1);
    if (m) return m[1];
    await sleep(200);
  }
  throw new Error('no code logged');
};
const ok = (m) => console.log('✓', m);

try {
  const cfg = await fetch(base + '/api/config').then((r) => r.json());
  assert.equal(cfg.emailOtp, false); ok('login page keeps the old form until RESEND_API_KEY is set');
  const email = `new${Date.now()}@x.io`;
  let r = await req('/auth/email/send', { email });
  assert.equal(r.status, 200); assert.equal(r.body.newUser, true);
  const code = await lastCode(email);
  ok('a 6-digit code is emailed');

  r = await req('/auth/email/send', { email });
  assert.equal(r.status, 429); ok('resend waits 30 seconds');

  r = await req('/auth/email/verify', { email, code: code === '000000' ? '111111' : '000000' });
  assert.equal(r.status, 400); ok('wrong code is refused');

  r = await req('/auth/email/verify', { email, code });
  assert.equal(r.body.needsName, true); ok('new member is asked only for a name');

  r = await req('/auth/email/verify', { email, code, name: 'Asha', adult: false });
  assert.equal(r.body.needsName, true); ok('18+ confirmation is required');

  r = await req('/auth/email/verify', { email, code, name: 'Asha', adult: true });
  assert.equal(r.status, 200); assert.equal(r.body.user.name, 'Asha'); assert.ok(r.body.token); assert.equal(r.body.created, true);
  ok('account is created with just the name');

  r = await req('/auth/email/verify', { email, code });
  assert.equal(r.status, 400); ok('a code works only once');

  await sleep(31_000);
  r = await req('/auth/email/send', { email });
  assert.equal(r.body.newUser, false);
  r = await req('/auth/email/verify', { email, code: await lastCode(email) });
  assert.equal(r.status, 200); assert.equal(r.body.user.name, 'Asha'); ok('returning member logs in with the code alone');

  r = await req('/auth/email/send', { email: 'host@x.io' }, 'host');
  assert.equal(r.status, 403); ok('email codes are only for the member app');

  // name-only sign-in: the phone's device key brings back the same account
  const dk = 'k'.repeat(20) + Date.now().toString(36).padEnd(20, 'x');
  r = await req('/auth/name', { name: 'Ravi', deviceKey: dk });
  assert.equal(r.status, 200); assert.equal(r.body.created, true); assert.equal(r.body.user.name, 'Ravi'); assert.equal(r.body.user.coins, 0);
  ok('a new member signs up with just a name, with 0 coins');
  const firstId = r.body.user.id;
  r = await req('/auth/name', { name: 'Someone', deviceKey: dk });
  assert.equal(r.status, 200); assert.equal(r.body.user.id, firstId); assert.equal(r.body.user.name, 'Ravi'); ok('the same phone signs back into the same account');
  r = await req('/auth/name', { name: 'Ravi', deviceKey: 'y'.repeat(40) });
  assert.notEqual(r.body.user.id, firstId); ok('another phone gets its own account');
  assert.equal((await req('/auth/name', { name: 'R', deviceKey: dk })).status, 400); ok('name must be at least 2 letters');
  assert.equal((await req('/auth/name', { name: 'Ravi', deviceKey: 'short' })).status, 400); ok('a bad device key is refused');
  assert.equal((await req('/auth/name', { name: 'Ravi', deviceKey: dk }, 'host')).status, 403); ok('name sign-in is only for the member app');

  console.log('\nALL PASSED');
} catch (e) {
  console.error('FAILED:', e); console.error(out.slice(-3000)); process.exitCode = 1;
} finally { srv.kill(); setTimeout(() => process.exit(), 300); }

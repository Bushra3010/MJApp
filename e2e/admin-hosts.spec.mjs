// Admin manages hosts (photo, online / offline, call rates); a member short of coins can't answer a host's call.
import { test, expect, APP, apiSignup, apiLogin, adminApi, approvedHost, personPage, ADMIN } from './fixtures.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const SHOTS = process.env.SHOTS;
const shot = (page, name) => (SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png` }) : null);

test('admin host controls, home call buttons and the insufficient balance popup', async ({ browser, playwright, request }) => {
  const admin = await adminApi(playwright);
  const before = await (await admin.get('/api/admin/settings')).json();
  const levels = await (await admin.get('/api/admin/levels')).json();
  await admin.patch('/api/admin/settings', { data: { ...before, require_host_verification: 0 } });
  const host = await approvedHost(request, admin, 'Asha Test');
  const member = await apiSignup(request, 'user', { name: 'Ravi Test' });
  try {
    const h = await personPage(browser, { ...test.info().project.use, baseURL: APP.host });
    await apiLogin(h.context, 'host', host);
    await h.page.goto(APP.host + '/host');
    const a = await personPage(browser, { baseURL: APP.admin, viewport: { width: 1440, height: 900 } });
    await apiLogin(a.context, 'admin', ADMIN);
    await a.page.goto(APP.admin + '/admin/hosts');
    const row = a.page.locator('tr', { hasText: host.email });

    // photo
    const chooser = a.page.waitForEvent('filechooser');
    await row.getByRole('button', { name: "Change Asha Test's photo" }).click();
    await (await chooser).setFiles({ name: 'p.png', mimeType: 'image/png', buffer: PNG });
    await expect(row.locator('.avatar img')).toBeVisible();

    // online / offline
    const sw = row.getByRole('switch');
    await sw.click();
    await expect(sw).toHaveAttribute('aria-checked', 'true');
    await expect(row.getByText('online', { exact: true })).toBeVisible();
    await expect(h.page.getByText('You are online')).toBeVisible();
    await expect(a.page.getByText('Review ID')).toHaveCount(0);

    // one rate for everyone, seen by the member on Home
    await a.page.getByRole('button', { name: 'Call rates for all' }).click();
    await a.page.getByLabel('Audio call (coins per minute)').fill('10');
    await a.page.getByLabel('Video call (coins per minute)').fill('20');
    await shot(a.page, 'admin-rates');
    await a.page.getByRole('button', { name: 'Save rate' }).click();
    await expect(row.getByText('20 · 10')).toBeVisible();
    await shot(a.page, 'admin-hosts');

    const m = await personPage(browser, { ...test.info().project.use, baseURL: APP.user });
    await apiLogin(m.context, 'user', member);
    await m.page.goto(APP.user + '/app');
    await expect(m.page.getByRole('link', { name: 'Audio call, 10 coins a minute' })).toBeVisible();
    await expect(m.page.getByRole('link', { name: 'Video call, 20 coins a minute' })).toBeVisible();
    await expect(m.page.getByText('Random')).toHaveCount(0);
    await m.page.waitForTimeout(800);
    await shot(m.page, 'member-home');

    // the host calls; the member has no coins
    await h.page.goto(`${APP.host}/host/customer/${member.user.id}`);
    await h.page.getByRole('button', { name: /audio/i }).first().click();
    await expect(m.page.getByText(/Incoming audio call/)).toBeVisible();
    await shot(m.page, 'member-incoming');
    await m.page.getByRole('button', { name: 'Accept' }).click();
    await expect(m.page.getByRole('heading', { name: 'Insufficient balance' })).toBeVisible();
    await expect(m.page.getByText(/need at least 10 coins/)).toBeVisible();
    await shot(m.page, 'member-insufficient');
    await expect(h.page.getByText("They don't have enough coins to answer")).toBeVisible();

    // everyone offline
    a.page.on('dialog', (d) => d.accept());
    await a.page.getByRole('button', { name: 'All offline' }).click();
    await expect(row.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
    await expect(h.page.getByText('You are offline').or(h.page.getByText("They don't"))).toBeVisible();
  } finally {
    await admin.post('/api/admin/hosts/presence', { data: { mode: 'auto' } });
    await admin.put('/api/admin/levels', { data: levels });
    await admin.patch('/api/admin/settings', { data: before });
    await admin.delete(`/api/admin/users/${host.user.id}`);
    await admin.delete(`/api/admin/users/${member.user.id}`);
  }
});

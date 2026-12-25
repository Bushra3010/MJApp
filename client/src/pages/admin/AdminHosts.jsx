import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { useToast } from '../../lib/toast.jsx';
import Avatar from '../../components/Avatar.jsx';
import Coins from '../../components/Coins.jsx';
import Sheet from '../../components/Sheet.jsx';
import { useAuth } from '../../lib/auth.jsx';
import { preparePhoto } from '../../lib/image.js';

export default function AdminHosts() {
  const toast = useToast();
  const [rows, setRows] = useState(null);
  const [adding, setAdding] = useState(false);
  const [rates, setRates] = useState(null); // 'all' or a host: whose call price is being changed
  const [busy, setBusy] = useState(false);
  const { socket } = useAuth();
  const [levels, setLevels] = useState([]);
  useEffect(() => { api('/admin/levels').then(setLevels).catch(() => {}); }, []);
  const bonus = async (h) => {
    const v = prompt(`Bonus coins for ${h.name}`, '100');
    if (!v) return;
    const note = prompt('Note shown to the host', 'Daily bonus') || 'Bonus';
    try { await api(`/admin/hosts/${h.id}/bonus`, { method: 'POST', body: { amount: Number(v), note } }); toast(`+${v} bonus sent to ${h.name}`, 'success'); load(); }
    catch (e) { toast(e.message, 'error'); }
  };
  const remove = async (u) => {
    const typed = prompt(`Permanently delete ${u.name}${u.email ? ` (${u.email})` : ''}?\n\nTheir account, chats, photos and reviews are removed and cannot be restored. Call and payment records stay, anonymised.\n\nType DELETE to confirm.`);
    if (typed === null) return;
    if (typed.trim().toUpperCase() !== 'DELETE') { toast('Not deleted — type DELETE to confirm', 'error'); return; }
    try { await api(`/admin/users/${u.id}`, { method: 'DELETE' }); toast(`${u.name} deleted`, 'success'); load(); } catch (e) { toast(e.message, 'error'); }
  };
  const KYC = { none: ['—', 'chip-grey'], pending: ['Review', 'chip-amber'], verified: ['Verified', 'chip-green'], rejected: ['Rejected', 'chip-red'] };
  const [f, setF] = useState({ name: '', email: '', password: '', city: '', languages: 'Hindi,English', gender: 'female' });
  const load = () => api('/admin/hosts').then(setRows);
  useEffect(() => { load(); }, []);
  useEffect(() => {
    const on = (x) => setRows((rs) => rs?.map((h) => (h.id === x.id && x.online !== undefined ? { ...h, online: x.online, busy: x.busy } : h)));
    socket?.on('host:status', on);
    return () => socket?.off('host:status', on);
  }, [socket]);

  // ---- online / offline ----
  const setPresence = async (h, mode) => {
    try {
      const x = await api(`/admin/hosts/${h.id}/presence`, { method: 'POST', body: { mode } });
      toast(mode === 'auto' ? `${h.name} decides again` : mode === 'offline' ? `${h.name} is offline` : x.waiting ? `Saved. ${h.name} shows online as soon as they open the app` : `${h.name} is online`, x.waiting ? 'info' : 'success');
      load();
    } catch (e) { toast(e.message, 'error'); }
  };
  const setAll = async (mode) => {
    const q = { online: 'Set ALL hosts online?', offline: 'Set ALL hosts offline? They cannot go online again until you change this.', auto: 'Let every host decide for themselves again?' }[mode];
    if (!confirm(q)) return;
    setBusy(true);
    try {
      const x = await api('/admin/hosts/presence', { method: 'POST', body: { mode } });
      toast([`${x.updated} hosts updated`, x.waiting && `${x.waiting} show online when they open the app`, x.skipped && `${x.skipped} skipped (not approved or not verified)`].filter(Boolean).join(' · '), 'success');
      load();
    } catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };

  // ---- profile photo ----
  const fileRef = useRef(null);
  const photoFor = useRef(null);
  const pickPhoto = (h) => { photoFor.current = h; fileRef.current.click(); };
  const onPhoto = async (e) => {
    const file = e.target.files?.[0]; e.target.value = '';
    const h = photoFor.current;
    if (!file || !h) return;
    try {
      const blob = await preparePhoto(file);
      const fd = new FormData(); fd.append('photo', blob, blob.type === 'image/webp' ? 'photo.webp' : 'photo.jpg');
      await api(`/admin/hosts/${h.id}/avatar`, { method: 'POST', form: fd });
      toast(`${h.name}'s photo changed`, 'success'); load();
    } catch (err) { toast(err.message, 'error'); }
  };

  const patch = async (h, body, msg) => {
    try { await api(`/admin/hosts/${h.id}`, { method: 'PATCH', body }); if (msg) toast(msg, 'success'); load(); } catch (e) { toast(e.message, 'error'); }
  };
  const create = async (e) => {
    e.preventDefault();
    try { await api('/admin/hosts', { method: 'POST', body: f }); toast('Host created and approved', 'success'); setAdding(false); load(); }
    catch (err) { toast(err.message, 'error'); }
  };
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });

  return (
    <>
      <div className="admin-top"><h1>Hosts</h1><div className="spacer" /><button className="btn btn-primary btn-sm" onClick={() => setAdding(true)}>+ Add host</button></div>
      <input ref={fileRef} type="file" accept="image/*" hidden onChange={onPhoto} aria-label="Host photo file" />
      <div className="card host-tools">
        <b>All hosts</b>
        <button className="btn btn-green btn-sm" disabled={busy} onClick={() => setAll('online')}>All online</button>
        <button className="btn btn-outline btn-sm" disabled={busy} onClick={() => setAll('offline')}>All offline</button>
        <button className="btn btn-outline btn-sm" disabled={busy} onClick={() => setAll('auto')}>Hosts decide</button>
        <div className="spacer" />
        <button className="btn btn-primary btn-sm" onClick={() => setRates('all')}>Call rates for all</button>
      </div>
      {!rows ? <div className="spinner" /> : (
        <div className="card table-wrap" tabIndex={0} role="region" aria-label="Table"><table className="t">
          <thead><tr><th>Host</th><th>Status</th><th>Online</th><th>Verification</th><th>Level</th><th>Member price (video · audio)</th><th>Rating</th><th>Calls</th><th>Minutes</th><th>Balance</th><th /></tr></thead>
          <tbody>{rows.map((h) => (
            <tr key={h.id}>
              <td><div className="row"><button className="photo-btn" onClick={() => pickPhoto(h)} title="Change photo" aria-label={`Change ${h.name}'s photo`}><Avatar src={h.avatar} name={h.name} size={40} online={!!h.online} busy={!!h.busy} /><span>Edit</span></button><div><b>{h.name}</b><div className="faint">{h.email}</div></div></div></td>
              <td>{!h.approved ? <span className="chip chip-amber">pending</span> : h.status === 'blocked' ? <span className="chip chip-red" title={h.block_reason || ''}>blocked</span>
                : h.busy ? <span className="chip chip-amber">on call</span> : h.online ? <span className="chip chip-green">online</span> : <span className="chip chip-grey">offline</span>}</td>
              <td><Presence h={h} onChange={(mode) => setPresence(h, mode)} /></td>
              <td>{h.kyc_status === 'pending'
                ? <Link className="chip chip-amber" to="/admin/verification">Waiting: open Verification</Link>
                : <span className={`chip ${(KYC[h.kyc_status] || KYC.none)[1]}`} title={h.kyc_note || ''}>{(KYC[h.kyc_status] || KYC.none)[0]}{h.gender_verified ? ` · ${h.gender}` : ''}</span>}
                {h.violations > 0 && <div><span className="chip chip-red" title="Tried to share contact details">⚠ {h.violations} contact</span></div>}</td>
              <td>
                <select className="rate-input" style={{ width: 92 }} aria-label="Level" value={h.level_override ?? ''} onChange={(e) => patch(h, { level: e.target.value === '' ? null : Number(e.target.value) }, e.target.value === '' ? 'Level set automatically' : `Level set to ${e.target.value}`)}>
                  <option value="">Auto ★{h.level}</option>
                  {(levels.length ? levels : [{ level: 1 }, { level: 2 }, { level: 3 }]).map((t) => <option key={t.level} value={t.level}>★ {t.level}</option>)}
                </select>
              </td>
              <td style={{ whiteSpace: 'nowrap' }}>
                {h.video_rate} · {h.audio_rate}
                {h.rate_custom ? <> <span className="chip chip-amber">custom</span> <button className="link" style={{ fontSize: 12 }} onClick={() => patch(h, { custom_rate: false }, 'Back to level prices')}>reset</button></>
                  : null}
                {' '}<button className="link" style={{ fontSize: 12 }} onClick={() => setRates(h)} aria-label={`Change ${h.name}'s call rate`}>edit</button>
              </td>
              <td>{h.reviews > 0 ? <>★ {h.rating} <span className="faint">({h.reviews})</span></> : <span className="faint">—</span>}</td>
              <td>{h.calls}</td>
              <td>{Math.round(h.seconds / 60)}</td>
              <td><Coins value={h.earnings} /></td>
              <td><div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                {!h.approved ? <button className="btn btn-green btn-sm" onClick={() => patch(h, { approved: true }, `${h.name} approved`)}>Approve</button>
                  : <button className="btn btn-outline btn-sm" onClick={() => patch(h, { approved: false })}>Unapprove</button>}
                <button className="btn btn-sm btn-outline" onClick={() => bonus(h)}>Bonus</button>
                {h.status === 'active' ? <button className="btn btn-outline btn-sm" onClick={() => { const reason = prompt(`Block ${h.name}? Reason (shown to the host when they sign in)`, 'Fake identity or wrong profile information'); if (reason !== null) patch(h, { status: 'blocked', reason }, `${h.name} blocked`); }}>Block</button>
                  : <button className="btn btn-outline btn-sm" onClick={() => patch(h, { status: 'active' })}>Unblock</button>}
                <button className="btn btn-danger btn-sm" onClick={() => remove(h)}>Delete</button>
              </div></td>
            </tr>))}
            {rows.length === 0 && <tr><td colSpan={11} className="faint">No hosts yet</td></tr>}
          </tbody></table></div>
      )}
      {rates && <RatesSheet host={rates === 'all' ? null : rates} levels={levels} onClose={() => setRates(null)} onSaved={() => { setRates(null); load(); }} />}
      {adding && (
        <Sheet title="Add a host" onClose={() => setAdding(false)}>
          <form onSubmit={create}>
            <div className="field"><label>Name</label><input className="input" value={f.name} onChange={set('name')} required /></div>
            <div className="field"><label>Email</label><input className="input" type="email" value={f.email} onChange={set('email')} required /></div>
            <div className="field"><label>Temporary password</label><input className="input" type="text" value={f.password} onChange={set('password')} required minLength={6} /></div>
            <div className="field"><label>City</label><input className="input" value={f.city} onChange={set('city')} /></div>
            <div className="field"><label>Languages</label><input className="input" value={f.languages} onChange={set('languages')} /></div>
            <div className="field"><label>Gender</label><select className="input" value={f.gender} onChange={set('gender')}><option value="female">Female</option><option value="male">Male</option><option value="other">Other</option></select></div>
            <button className="btn btn-primary btn-block">Create host</button>
          </form>
        </Sheet>
      )}
    </>
  );
}

/** On / off as members see it. Once an admin has chosen, the host's own button no longer turns it back on. */
function Presence({ h, onChange }) {
  const on = h.admin_presence === 'online' || (h.admin_presence !== 'offline' && !!h.online);
  return (
    <div className="presence">
      <button className={`a-switch ${on ? 'on' : ''}`} role="switch" aria-checked={on} aria-label={`${h.name} online`} onClick={() => onChange(on ? 'offline' : 'online')} />
      {h.admin_presence
        ? <span className="faint">{h.admin_presence === 'online' && !h.online ? 'waiting for app' : 'set by you'} · <button className="link" onClick={() => onChange('auto')}>undo</button></span>
        : <span className="faint">host decides</span>}
    </div>
  );
}

/** What members pay per minute: for one host, or the same price for everyone. */
function RatesSheet({ host, levels, onClose, onSaved }) {
  const toast = useToast();
  const [audio, setAudio] = useState(String(host ? host.audio_rate : levels[0]?.audio ?? ''));
  const [video, setVideo] = useState(String(host ? host.video_rate : levels[0]?.video ?? ''));
  const [saving, setSaving] = useState(false);
  const save = async (e) => {
    e.preventDefault();
    const body = { audio_rate: Number(audio), video_rate: Number(video) };
    setSaving(true);
    try {
      if (host) await api(`/admin/hosts/${host.id}`, { method: 'PATCH', body });
      else await api('/admin/hosts/rates', { method: 'POST', body });
      toast(host ? `${host.name}'s call rate saved` : 'Call rate saved for all hosts', 'success');
      onSaved();
    } catch (err) { toast(err.message, 'error'); setSaving(false); }
  };
  return (
    <Sheet title={host ? `Call rate: ${host.name}` : 'Call rate for all hosts'} onClose={onClose}>
      <form onSubmit={save}>
        <div className="field"><label htmlFor="r-audio">Audio call (coins per minute)</label><input id="r-audio" className="input" type="number" min={1} step={1} required value={audio} onChange={(e) => setAudio(e.target.value)} /></div>
        <div className="field"><label htmlFor="r-video">Video call (coins per minute)</label><input id="r-video" className="input" type="number" min={1} step={1} required value={video} onChange={(e) => setVideo(e.target.value)} /></div>
        <p className="faint" style={{ marginBottom: 12 }}>{host ? 'Only this host. A call already running keeps its old price.' : 'Every host gets this price at every level, and prices set for single hosts are replaced. '}{!host && <>Different prices per level and what hosts earn are in <Link to="/admin/settings">Settings</Link>.</>}</p>
        <button className="btn btn-primary btn-block" disabled={saving}>Save rate</button>
      </form>
    </Sheet>
  );
}

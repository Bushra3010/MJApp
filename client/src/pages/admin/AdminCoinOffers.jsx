// Coin offers (the member app's limited-offer page) and coin packs (Wallet / Add coins). Changes show in the app right away.
import { useEffect, useState } from 'react';
import { api } from '../../lib/api.js';
import { preparePhoto } from '../../lib/image.js';
import { useToast } from '../../lib/toast.jsx';

const EMPTY = { title: 'Limited Offer', subtitle: 'Today only', description: '', features: '', coins: 500, original_price: 200, price: 100, percent_off: '', button_text: 'Buy now', starts_at: '', ends_at: '', enabled: true, sort: 0 };

// <input type="datetime-local"> works in local time; the server stores ISO (UTC)
const toLocal = (iso) => { if (!iso) return ''; const d = new Date(iso); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };
const toIso = (local) => (local ? new Date(local).toISOString() : null);
const rs = (n) => `₹${Number(n).toLocaleString('en-IN')}`;

function status(o) {
  const now = Date.now();
  if (!o.enabled) return ['Off', 'chip'];
  if (o.starts_at && Date.parse(o.starts_at) > now) return ['Scheduled', 'chip chip-amber'];
  if (o.ends_at && Date.parse(o.ends_at) <= now) return ['Ended', 'chip chip-red'];
  return ['Live', 'chip chip-green'];
}

function OfferForm({ initial, onSave, onCancel, saving }) {
  const [f, setF] = useState({ ...EMPTY, ...initial, starts_at: toLocal(initial?.starts_at), ends_at: toLocal(initial?.ends_at), percent_off: initial?.percent_off ?? '', enabled: initial ? !!initial.enabled : true });
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const auto = Number(f.original_price) > Number(f.price) ? Math.round((1 - Number(f.price) / Number(f.original_price)) * 100) : 0;
  const submit = (e) => {
    e.preventDefault();
    onSave({ ...f, coins: Number(f.coins), original_price: Number(f.original_price), price: Number(f.price), sort: Number(f.sort) || 0,
      percent_off: f.percent_off === '' ? null : Number(f.percent_off), starts_at: toIso(f.starts_at), ends_at: toIso(f.ends_at) });
  };
  const field = (k, label, props = {}) => (
    <label className="field" style={{ margin: 0 }}><span className="faint">{label}</span><input className="input" value={f[k]} onChange={set(k)} {...props} /></label>
  );
  return (
    <form className="card co-form" onSubmit={submit}>
      <div className="co-grid">
        {field('title', 'Offer title', { required: true, maxLength: 60 })}
        {field('subtitle', 'Badge text (e.g. Today only)', { maxLength: 80 })}
        {field('coins', 'Coins', { type: 'number', min: 1, required: true })}
        {field('original_price', 'Original price (₹)', { type: 'number', min: 1, required: true })}
        {field('price', 'Offer price (₹)', { type: 'number', min: 1, required: true })}
        {field('percent_off', `Offer % (empty = ${auto}%)`, { type: 'number', min: 0, max: 100 })}
        {field('starts_at', 'Starts (empty = now)', { type: 'datetime-local' })}
        {field('ends_at', 'Ends (countdown; empty = no end)', { type: 'datetime-local' })}
        {field('button_text', 'Button text', { maxLength: 30 })}
        {field('sort', 'Order (lower shows first)', { type: 'number' })}
      </div>
      <label className="field" style={{ margin: '10px 0 0' }}><span className="faint">Description</span>
        <textarea className="input" rows={2} maxLength={300} value={f.description} onChange={set('description')} /></label>
      <label className="field" style={{ margin: '10px 0 0' }}><span className="faint">Features (one per line, shown with a tick)</span>
        <textarea className="input" rows={3} maxLength={600} value={f.features} onChange={set('features')} placeholder={'Unlock video calls\nTalk to verified hosts'} /></label>
      <div className="row" style={{ gap: 10, marginTop: 12, flexWrap: 'wrap' }}>
        <label className="check" style={{ margin: 0 }}><input type="checkbox" checked={f.enabled} onChange={set('enabled')} /><span>Offer is on</span></label>
        <div className="spacer" />
        {onCancel && <button type="button" className="btn btn-outline btn-sm" onClick={onCancel}>Cancel</button>}
        <button className="btn btn-primary btn-sm" disabled={saving}>{saving ? 'Saving…' : 'Save offer'}</button>
      </div>
    </form>
  );
}

function Packs() {
  const toast = useToast();
  const [packs, setPacks] = useState(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => { api('/admin/coin-packs').then(setPacks); }, []);
  if (!packs) return <div className="spinner" />;
  const upd = (i, k, v) => setPacks(packs.map((p, j) => (j === i ? { ...p, [k]: v } : p)));
  const save = async () => {
    setSaving(true);
    try { setPacks(await api('/admin/coin-packs', { method: 'PUT', body: packs.map((p) => ({ ...p, coins: Number(p.coins), price: Number(p.price), tag: p.tag || undefined })) })); toast('Coin packs saved', 'success'); }
    catch (e) { toast(e.message, 'error'); } finally { setSaving(false); }
  };
  return (
    <div className="card">
      <div className="co-packs" role="group" aria-label="Coin packs">
        <div className="co-ph"><span>Coins</span><span>Price (₹)</span><span>Label (optional)</span><span /></div>
        {packs.map((p, i) => (
          <div key={i} className="co-pr">
            <input className="input" type="number" min={1} value={p.coins} onChange={(e) => upd(i, 'coins', e.target.value)} aria-label={`Pack ${i + 1} coins`} />
            <input className="input" type="number" min={1} value={p.price} onChange={(e) => upd(i, 'price', e.target.value)} aria-label={`Pack ${i + 1} price`} />
            <input className="input" value={p.tag || ''} maxLength={20} placeholder="Popular" onChange={(e) => upd(i, 'tag', e.target.value)} aria-label={`Pack ${i + 1} label`} />
            <button className="btn btn-outline btn-sm" disabled={packs.length < 2} onClick={() => setPacks(packs.filter((_, j) => j !== i))} aria-label={`Remove pack ${i + 1}`}>✕</button>
          </div>))}
      </div>
      <div className="row" style={{ gap: 8, marginTop: 10 }}>
        <button className="btn btn-outline btn-sm" onClick={() => setPacks([...packs, { coins: 1000, price: 299 }])} disabled={packs.length >= 12}>Add pack</button>
        <div className="spacer" />
        <button className="btn btn-primary btn-sm" onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save packs'}</button>
      </div>
    </div>
  );
}

export default function AdminCoinOffers() {
  const toast = useToast();
  const [list, setList] = useState(null);
  const [editing, setEditing] = useState(null); // offer id, 'new' or null
  const [saving, setSaving] = useState(false);
  const load = () => api('/admin/coin-offers').then(setList);
  useEffect(() => { load(); }, []);

  const save = async (body) => {
    setSaving(true);
    try {
      await api(editing === 'new' ? '/admin/coin-offers' : `/admin/coin-offers/${editing}`, { method: editing === 'new' ? 'POST' : 'PATCH', body });
      toast('Offer saved, it shows in the app now', 'success'); setEditing(null); load();
    } catch (e) { toast(e.message, 'error'); } finally { setSaving(false); }
  };
  const act = async (fn, msg) => { try { await fn(); toast(msg, 'success'); load(); } catch (e) { toast(e.message, 'error'); } };
  const upload = (o) => (e) => {
    const file = e.target.files?.[0]; e.target.value = '';
    if (!file) return;
    act(async () => { const b = await preparePhoto(file); const fd = new FormData(); fd.append('photo', b, b.type === 'image/webp' ? 'p.webp' : 'p.jpg'); await api(`/admin/coin-offers/${o.id}/image`, { method: 'POST', form: fd }); }, 'Image added');
  };

  return (
    <>
      <h1>Coin offers</h1>
      <p className="faint" style={{ marginBottom: 12 }}>Limited-time deals shown on the offer page in the member app (with a countdown, background music and a Buy button). Live offers also appear in the recharge pop-up and the offer card on Discover and Match.</p>
      {editing === 'new' ? <OfferForm onSave={save} onCancel={() => setEditing(null)} saving={saving} />
        : <button className="btn btn-primary btn-sm" style={{ width: 'auto', marginBottom: 12 }} onClick={() => setEditing('new')}>+ New offer</button>}
      {!list ? <div className="spinner" /> : list.length === 0 ? <p className="faint">No offers yet.</p> : list.map((o) => {
        const [label, cls] = status(o);
        return editing === o.id ? <OfferForm key={o.id} initial={o} onSave={save} onCancel={() => setEditing(null)} saving={saving} /> : (
          <div key={o.id} className="card co-row">
            {o.image ? <img src={o.image} alt="" className="co-thumb" /> : <div className="co-thumb co-noimg">🎁</div>}
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}><b>{o.title}</b><span className={cls}>{label}</span></div>
              <div>{o.coins.toLocaleString('en-IN')} coins for <b>{rs(o.price)}</b> <s className="faint">{rs(o.original_price)}</s>{' '}
                · {o.percent_off ?? Math.round((1 - o.price / o.original_price) * 100)}% off</div>
              <div className="faint">{o.starts_at ? `From ${new Date(o.starts_at).toLocaleString('en-IN')}` : 'From now'} · {o.ends_at ? `ends ${new Date(o.ends_at).toLocaleString('en-IN')}` : 'no end date'}</div>
            </div>
            <div className="row co-actions">
              <button className="btn btn-outline btn-sm" onClick={() => setEditing(o.id)}>Edit</button>
              <button className="btn btn-outline btn-sm" onClick={() => act(() => api(`/admin/coin-offers/${o.id}`, { method: 'PATCH', body: { enabled: !o.enabled } }), o.enabled ? 'Offer turned off' : 'Offer turned on')}>{o.enabled ? 'Turn off' : 'Turn on'}</button>
              <label className="btn btn-outline btn-sm" style={{ cursor: 'pointer' }}>{o.image ? 'Change image' : 'Add image'}<input type="file" accept="image/*" hidden onChange={upload(o)} /></label>
              {o.image && <button className="btn btn-outline btn-sm" onClick={() => act(() => api(`/admin/coin-offers/${o.id}/image`, { method: 'DELETE' }), 'Image removed')}>Remove image</button>}
              <button className="btn btn-outline btn-sm" onClick={() => confirm(`Delete "${o.title}"?`) && act(() => api(`/admin/coin-offers/${o.id}`, { method: 'DELETE' }), 'Offer deleted')}>Delete</button>
            </div>
          </div>
        );
      })}
      <h2 className="admin-h2">Coin packs (Wallet → Add coins)</h2>
      <Packs />
    </>
  );
}

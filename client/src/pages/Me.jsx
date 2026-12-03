import { useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.jsx';
import { useToast } from '../lib/toast.jsx';
import { initials, warmFor } from '../components/Avatar.jsx';
import Icon from '../components/Icon.jsx';
import Coins from '../components/Coins.jsx';
import { CAN_BUY_COINS } from '../lib/platform.js';
import { preparePhoto } from '../lib/image.js';
import Gallery from '../components/Gallery.jsx';

export default function Me() {
  const { user, setUser, logout } = useAuth();
  const nav = useNavigate();
  const fileRef = useRef(null);
  const [uploading, setUploading] = useState(false);
  const toast = useToast();
  const [f, setF] = useState({ name: user.name, bio: user.bio || '', city: user.city || '', languages: user.languages || '' });
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState(false);
  const save = async (e) => {
    e.preventDefault(); setSaving(true);
    try { setUser(await api('/me', { method: 'PATCH', body: f })); toast('Profile saved', 'success'); setEditing(false); }
    catch (err) { toast(err.message, 'error'); } finally { setSaving(false); }
  };
  const [galleryKey, setGalleryKey] = useState(0);
  const onPhoto = async (e) => {
    const file = e.target.files?.[0]; e.target.value = '';
    if (!file) return;
    setUploading(true);
    // hosts can pick a video here too; it goes into their photos & videos
    if (user.role === 'host' && file.type.startsWith('video/')) {
      try {
        if (file.size > 30 * 1024 * 1024) throw new Error('Video must be under 30 MB (about 1 minute)');
        const fd = new FormData(); fd.append('file', file, file.name || 'video.mp4');
        await api('/host/media', { method: 'POST', form: fd });
        setGalleryKey((k) => k + 1); toast('Video added to your profile', 'success');
      } catch (err) { toast(err.message, 'error'); } finally { setUploading(false); }
      return;
    }
    try {
      const blob = await preparePhoto(file);
      const fd = new FormData(); fd.append('photo', blob, blob.type === 'image/webp' ? 'photo.webp' : 'photo.jpg');
      setUser(await api('/me/avatar', { method: 'POST', form: fd })); toast('Photo updated', 'success'); }
    catch (err) { toast(err.message, 'error'); } finally { setUploading(false); }
  };
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const base = user.role === 'host' ? '/host' : '/app';
  const langs = (user.languages || '').split(',').map((l) => l.trim()).filter(Boolean);
  return (
    <>
      <header className="p-head">
        <Link className="circle-btn" to={`${base}/settings`} aria-label="Settings"><Icon name="gear" size={18} /></Link>
        <div style={{ minWidth: 0 }}>
          <h1>{user.name}{user.role === 'host' && user.host?.kyc_status === 'verified' && <span className="verified" title="Verified"><Icon name="verified" size={20} /></span>}</h1>
          <small>{user.city || 'Add your city'}</small>
        </div>
        <button className="circle-btn" onClick={() => setEditing((v) => !v)} aria-label="Edit profile" aria-expanded={editing}><Icon name="edit" size={17} /></button>
      </header>
      <div className="p-photo">
        {user.avatar ? <img src={user.avatar} alt="" /> : <div className="ini" style={{ background: warmFor(user.name) }}>{initials(user.name)}</div>}
        <button type="button" className="cam press" onClick={() => fileRef.current?.click()} aria-label="Change photo">{uploading ? '…' : <Icon name="camera" size={20} />}</button>
        <input ref={fileRef} type="file" accept={user.role === 'host' ? 'image/*,video/mp4,video/quicktime,video/webm' : 'image/*'} hidden onChange={onPhoto} />
      </div>
      <div className="p-body">
        {user.role === 'user' && <>
          <Link to="/app/wallet" className="me-wallet press">
            <span className="row" style={{ fontWeight: 800 }}><Icon name="wallet" size={18} />My Wallet</span>
            <span className="row"><Coins value={user.coins} className="big" /><span className="spacer" />{CAN_BUY_COINS && <span className="chip">Recharge</span>}<Icon name="chevron" size={18} /></span>
          </Link>
          <div className="me-grid">
            {[
              ['/contact', 'shield', 'Live support', 'green'],
              ['/app/wallet?f=topup', 'plus', 'Top-up record', 'amber'],
              ['/app/wallet?f=spend', 'coin', 'Spending history', 'violet'],
              ['/app/calls', 'history', 'Call history', 'pink'],
              ['/app/match', 'heart', 'Match', 'pink'],
              ['/app/settings', 'gear', 'Settings', 'green'],
            ].map(([to, ic, label, tone]) => (
              <Link key={label} to={to} className="me-tile press"><span className={`ic ${tone}`}><Icon name={ic} size={22} /></span>{label}</Link>
            ))}
          </div>
        </>}
        {editing ? (
          <form onSubmit={save} className="rise">
            <div className="field"><label htmlFor="n">Name</label><input id="n" className="input" value={f.name} onChange={set('name')} /></div>
            <div className="field"><label htmlFor="c">City</label><input id="c" className="input" value={f.city} onChange={set('city')} /></div>
            <div className="field"><label htmlFor="l">Languages (comma separated)</label><input id="l" className="input" value={f.languages} onChange={set('languages')} /></div>
            <div className="field"><label htmlFor="b">About you</label><textarea id="b" rows={3} className="input" value={f.bio} onChange={set('bio')} maxLength={300} placeholder="Hi there! I love coffee, travel and late-night talks…" /></div>
            <div className="row"><button type="button" className="btn btn-outline" onClick={() => setEditing(false)}>Cancel</button><button className="btn btn-primary" style={{ flex: 1 }} disabled={saving}>{saving ? 'Saving…' : 'Save profile'}</button></div>
          </form>
        ) : (<>
          <div className="p-label">About</div>
          <p className="p-text">{user.bio || <span className="muted">Tell people a little about yourself — tap the pencil to add a bio.</span>}</p>
          {langs.length > 0 && <><div className="p-label">Languages</div><div className="pills">{langs.map((l) => <span key={l} className="pill2">🗣️ {l}</span>)}</div></>}
        </>)}
        {user.role === 'host' && <Gallery key={galleryKey} hostId={user.id} editable />}
        <div className="p-label">Account</div>
        <div className="p-menu">
          {user.role === 'host' ? (<>
            <button type="button" onClick={() => setEditing(true)} className="menu-row"><span className="ic violet"><Icon name="edit" size={20} /></span><span className="t">Edit profile<small>Name, city, about you</small></span><Icon name="chevron" size={18} className="chev" /></button>
            <button type="button" onClick={() => fileRef.current?.click()} className="menu-row"><span className="ic amber"><Icon name="camera" size={20} /></span><span className="t">Upload photo or video<small>A clear photo or short video gets more calls</small></span><Icon name="chevron" size={18} className="chev" /></button>
            <Link to="/host/wallet" className="menu-row"><span className="ic green"><Icon name="wallet" size={20} /></span><span className="t">Wallet<small>Balance, withdraw, transactions</small></span><Coins value={user.host?.earnings ?? 0} /><Icon name="chevron" size={18} className="chev" /></Link>
            <Link to="/host/rate" className="menu-row"><span className="ic amber"><Icon name="coin" size={20} /></span><span className="t">My level & rate<small>Level ★ {user.host?.level ?? 1} · rates rise with your level</small></span><Icon name="chevron" size={18} className="chev" /></Link>
            <Link to="/host/reviews" className="menu-row"><span className="ic amber"><Icon name="star" size={20} /></span><span className="t">My ratings<small>Stars and reviews from members</small></span><Icon name="chevron" size={18} className="chev" /></Link>
            <Link to="/host/calls" className="menu-row"><span className="ic violet"><Icon name="history" size={20} /></span><span className="t">Call history<small>Received and missed calls</small></span><Icon name="chevron" size={18} className="chev" /></Link>
            <Link to="/host/invite" className="menu-row"><span className="ic violet"><Icon name="share" size={20} /></span><span className="t">Invite hosts & earn<small>Earn a share of what they make</small></span><Icon name="chevron" size={18} className="chev" /></Link>
            <Link to="/host/bank" className="menu-row"><span className="ic green"><Icon name="cash" size={20} /></span><span className="t">Bank details<small>{user.host?.payout_method === 'upi' ? `UPI · ${user.host.upi_id}` : user.host?.payout_method === 'bank' ? `Bank ••••${user.host.bank_account_last4}` : 'Add where you get paid'}</small></span><Icon name="chevron" size={18} className="chev" /></Link>
            <Link to="/host/verification" className="menu-row"><span className="ic violet"><Icon name="verified" size={20} /></span><span className="t">Verification<small>{{ none: 'Not verified', pending: 'Under review', verified: 'Verified ✓', rejected: 'Not approved — try again' }[user.host?.kyc_status || 'none']}</small></span><Icon name="chevron" size={18} className="chev" /></Link>
            <Link to="/host/language" className="menu-row"><span className="ic amber"><Icon name="chat" size={20} /></span><span className="t">Language<small>{langs.join(', ') || 'Add languages you speak'}</small></span><Icon name="chevron" size={18} className="chev" /></Link>
            <Link to="/contact" className="menu-row"><span className="ic green"><Icon name="shield" size={20} /></span><span className="t">Help & support<small>Contact us, policies</small></span><Icon name="chevron" size={18} className="chev" /></Link>
          </>) : null}
          <Link to={`${base}/settings`} className="menu-row"><span className="ic green"><Icon name="gear" size={20} /></span><span className="t">Settings & account<small>Notifications, password, privacy</small></span><Icon name="chevron" size={18} className="chev" /></Link>
          {user.role === 'host' && <button type="button" onClick={() => logout().then(() => nav('/'))} className="menu-row"><span className="ic red"><Icon name="logout" size={20} /></span><span className="t danger-text">Log out</span></button>}
        </div>
        <p className="faint" style={{ textAlign: 'center', display: 'flex', gap: 6, justifyContent: 'center', alignItems: 'center' }}><Icon name="shield" size={14} />Your email is never shown to others</p>
      </div>
    </>
  );
}

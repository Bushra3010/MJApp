// Member sign-in with just a name. This phone keeps a random device key, so it signs back into the same account.
import { useState } from 'react';
import { api } from '../lib/api.js';

const KEY = 'jm.device_key';

function deviceKey() {
  try {
    let k = localStorage.getItem(KEY);
    if (!k || !/^[A-Za-z0-9_-]{32,128}$/.test(k)) {
      const b = crypto.getRandomValues(new Uint8Array(32));
      k = btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      localStorage.setItem(KEY, k);
    }
    return k;
  } catch { return null; }
}

export default function NameLogin({ onDone, onEmail }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const go = async (e) => {
    e.preventDefault();
    const k = deviceKey();
    if (!k) { setError('Please allow this site to save data (turn off private mode) and try again.'); return; }
    setError(''); setBusy(true);
    try {
      const r = await api('/auth/name', { method: 'POST', body: { name: name.trim(), deviceKey: k } });
      onDone(r.user);
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  };

  return (
    <form onSubmit={go}>
      <h2 className="otp-title">What&apos;s your name?</h2>
      <p className="otp-sub">This is how others will see you.</p>
      <div className="field">
        <label htmlFor="name-login">Name</label>
        <input id="name-login" className="input" value={name} maxLength={40} autoFocus autoComplete="given-name" onChange={(e) => setName(e.target.value)} />
      </div>
      {error && <p className="error-text">{error}</p>}
      <button className="btn btn-primary btn-block" disabled={busy || name.trim().length < 2}>{busy ? 'Please wait…' : 'Continue'}</button>
      <p className="faint" style={{ marginTop: 10, textAlign: 'center' }}>By continuing you confirm you are 18 or older.</p>
      {onEmail && <p className="otp-links" style={{ justifyContent: 'center' }}><button type="button" className="link" onClick={onEmail}>Log in with email instead</button></p>}
    </form>
  );
}

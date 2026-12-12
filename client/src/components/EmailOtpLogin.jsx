// Member sign-in: email → 6-digit code from email → (new members only) name. No passwords, no long forms.
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api.js';

export default function EmailOtpLogin({ onDone }) {
  const [step, setStep] = useState('email'); // email | code | name
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [adult, setAdult] = useState(false);
  const [wait, setWait] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const codeRef = useRef(null);

  useEffect(() => {
    if (wait <= 0) return undefined;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);
  useEffect(() => { if (step === 'code') codeRef.current?.focus(); }, [step]);

  const run = async (fn) => {
    setError(''); setBusy(true);
    try { await fn(); } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  const send = () => run(async () => {
    const r = await api('/auth/email/send', { method: 'POST', body: { email } });
    setCode(''); setStep('code'); setWait(r.resendIn || 30);
  });
  const verify = (extra = {}) => run(async () => {
    const r = await api('/auth/email/verify', { method: 'POST', body: { email, code, ...extra } });
    if (r.needsName) { setStep('name'); return; }
    onDone(r.user);
  });

  if (step === 'email') return (
    <form onSubmit={(e) => { e.preventDefault(); send(); }}>
      <h2 className="otp-title">Login / Sign up</h2>
      <p className="otp-sub">Enter your email. We&apos;ll send you a 6-digit code.</p>
      <div className="field">
        <label htmlFor="otp-email">Email</label>
        <input id="otp-email" type="email" className="input" placeholder="you@example.com" value={email} required autoFocus
          autoComplete="email" inputMode="email" onChange={(e) => setEmail(e.target.value.trim())} />
      </div>
      {error && <p className="error-text">{error}</p>}
      <button className="btn btn-primary btn-block" disabled={busy || !email}>{busy ? 'Sending…' : 'Send code'}</button>
      <p className="faint" style={{ marginTop: 12, textAlign: 'center' }}>By continuing you agree to our <Link className="link" to="/terms">Terms</Link> &amp; <Link className="link" to="/privacy">Privacy Policy</Link>.</p>
    </form>
  );

  if (step === 'code') return (
    <form onSubmit={(e) => { e.preventDefault(); verify(); }}>
      <h2 className="otp-title">Enter the code</h2>
      <p className="otp-sub">We sent a 6-digit code to <b>{email}</b>. Check spam too.</p>
      <div className="field">
        <label htmlFor="otp-code">Code</label>
        <input id="otp-code" ref={codeRef} className="input otp" inputMode="numeric" autoComplete="one-time-code" placeholder="••••••"
          value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} />
      </div>
      {error && <p className="error-text">{error}</p>}
      <button className="btn btn-primary btn-block" disabled={busy || code.length !== 6}>{busy ? 'Checking…' : 'Verify'}</button>
      <div className="otp-links">
        <button type="button" className="link" onClick={() => { setStep('email'); setError(''); }}>Change email</button>
        {wait > 0 ? <span className="faint">Resend code in {wait}s</span>
          : <button type="button" className="link" disabled={busy} onClick={send}>Resend code</button>}
      </div>
    </form>
  );

  return (
    <form onSubmit={(e) => { e.preventDefault(); verify({ name: name.trim(), adult }); }}>
      <h2 className="otp-title">What&apos;s your name?</h2>
      <p className="otp-sub">This is how others will see you.</p>
      <div className="field">
        <label htmlFor="otp-name">Name</label>
        <input id="otp-name" className="input" value={name} maxLength={40} autoFocus autoComplete="given-name" onChange={(e) => setName(e.target.value)} />
      </div>
      <label className="otp-check"><input type="checkbox" checked={adult} onChange={(e) => setAdult(e.target.checked)} /> I am 18 or older</label>
      {error && <p className="error-text">{error}</p>}
      <button className="btn btn-primary btn-block" disabled={busy || name.trim().length < 2 || !adult}>{busy ? 'Please wait…' : 'Continue'}</button>
    </form>
  );
}

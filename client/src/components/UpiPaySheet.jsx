import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import Sheet from './Sheet.jsx';

// Pay a BokaPG order straight from a UPI app. checkout() in lib/razorpay.js opens this with the
// order's upi://pay link; we keep asking our server (which asks BokaPG) until the payment settles.
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const APPS = [
  { id: 'gpay', name: 'Google Pay', mark: 'G Pay', bg: '#fff', fg: '#5f6368', link: (q) => (isIOS() ? `gpay://upi/pay?${q}` : `tez://upi/pay?${q}`) },
  { id: 'phonepe', name: 'PhonePe', mark: 'पे', bg: '#5f259f', fg: '#fff', link: (q) => `phonepe://pay?${q}` },
  { id: 'paytm', name: 'Paytm', mark: 'paytm', bg: '#fff', fg: '#00baf2', link: (q) => `paytmmp://pay?${q}` },
  { id: 'cred', name: 'CRED', mark: 'CRED', bg: '#1b1b1b', fg: '#f5c542', link: (q) => `credpay://upi/pay?${q}` },
];
const QR_SECONDS = 5 * 60;
const mmss = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;

export default function UpiPaySheet() {
  const [cur, setCur] = useState(null); // { order, resolve, reject }
  const [waiting, setWaiting] = useState(false);
  const [left, setLeft] = useState(QR_SECONDS);
  const curRef = useRef(null);
  curRef.current = cur;

  useEffect(() => {
    const open = (e) => { setWaiting(false); setLeft(QR_SECONDS); setCur(e.detail); };
    window.addEventListener('mj:upi-pay', open);
    return () => window.removeEventListener('mj:upi-pay', open);
  }, []);

  // Poll while the sheet is open (the member pays in another app and comes back).
  useEffect(() => {
    if (!cur) return undefined;
    let stop = false;
    const tick = async () => {
      if (stop) return;
      try {
        const r = await api('/wallet/bokapg/check', { method: 'POST', body: { orderId: cur.order.orderId } });
        if (stop) return;
        if (r.status === 'paid') { try { localStorage.removeItem('mj_bokapg_pending'); } catch { /* ignore */ } setCur(null); cur.resolve(r.coins); return; }
        if (r.status === 'failed') { setCur(null); cur.reject(new Error('Payment failed or expired. If money was debited, contact support with your UPI reference.')); return; }
      } catch { /* try again */ }
      setTimeout(tick, 3000);
    };
    const t = setTimeout(tick, 3000);
    return () => { stop = true; clearTimeout(t); };
  }, [cur]);

  useEffect(() => {
    if (!cur) return undefined;
    const t = setInterval(() => setLeft((x) => Math.max(0, x - 1)), 1000);
    return () => clearInterval(t);
  }, [cur]);

  if (!cur) return null;
  const { order } = cur;
  const q = order.upiUrl.slice('upi://pay?'.length);
  const close = () => { setCur(null); cur.resolve(null); };
  const pay = (a) => { setWaiting(true); window.location.href = a.link(q); };

  return (
    <Sheet title="" onClose={close}>
      <div className="upi-head">
        <h3>Pay ₹{order.amount / 100} with UPI</h3>
        <p>Pay with any UPI app on your phone, or with the QR code.</p>
        <p className="upi-timer">{left > 0 ? <>QR expires in <b>{mmss(left)}</b></> : <b>Time is up. Cancel and try again.</b>}</p>
        <p className="faint">{order.coins.toLocaleString('en-IN')} coins</p>
      </div>
      <div className="upi-grid">
        {APPS.map((a) => (
          <button key={a.id} type="button" className="upi-app press" onClick={() => pay(a)} disabled={left === 0}>
            <span className="upi-mark" style={{ background: a.bg, color: a.fg }}>{a.mark}</span>
            <span>{a.name}</span>
          </button>
        ))}
      </div>
      <button type="button" className="upi-app upi-other press" disabled={left === 0}
        onClick={() => pay({ link: (x) => `upi://pay?${x}` })}>
        <span className="upi-mark upi-rupee">₹</span>
        <span className="upi-name">Other UPI app<small>WhatsApp, BHIM, your bank&apos;s app and more</small></span>
      </button>
      {waiting && <div className="test-banner" style={{ marginTop: 12 }}>Waiting for payment… come back here after paying. Coins are added automatically.</div>}
      <div className="upi-or"><span>or pay by QR code</span></div>
      <a className={`btn btn-outline upi-qr ${left === 0 ? 'disabled' : ''}`} href={order.paymentLink}>▦ Show QR code</a>
      <button type="button" className="btn btn-outline btn-block" style={{ marginTop: 16 }} onClick={close}>Cancel</button>
      <p className="faint" style={{ marginTop: 10, textAlign: 'center' }}>Pay exactly ₹{order.amount / 100}. Do not change the amount.</p>
    </Sheet>
  );
}

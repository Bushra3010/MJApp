import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import Sheet from './Sheet.jsx';

// Pay a BokaPG order straight from a UPI app. checkout() in lib/razorpay.js opens this with the
// order's upi://pay link; we keep asking our server (which asks BokaPG) until the payment settles.
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const APPS = [
  { id: 'phonepe', name: 'PhonePe', color: '#5f259f', link: (q) => `phonepe://pay?${q}` },
  { id: 'paytm', name: 'Paytm', color: '#00baf2', link: (q) => `paytmmp://pay?${q}` },
  { id: 'gpay', name: 'Google Pay', color: '#1a73e8', link: (q) => (isIOS() ? `gpay://upi/pay?${q}` : `tez://upi/pay?${q}`) },
  { id: 'other', name: 'Other UPI app', hint: 'WhatsApp, BHIM, bank apps', color: '#f41470', link: (q) => `upi://pay?${q}` },
];

export default function UpiPaySheet() {
  const [cur, setCur] = useState(null); // { order, resolve, reject }
  const [waiting, setWaiting] = useState(false);
  const curRef = useRef(null);
  curRef.current = cur;

  useEffect(() => {
    const open = (e) => { setWaiting(false); setCur(e.detail); };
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

  if (!cur) return null;
  const { order } = cur;
  const q = order.upiUrl.slice('upi://pay?'.length);
  const close = () => { setCur(null); cur.resolve(null); };
  const pay = (a) => { setWaiting(true); window.location.href = a.link(q); };

  return (
    <Sheet title={`Pay ₹${order.amount / 100}`} onClose={close}>
      <p className="faint" style={{ marginTop: -8, marginBottom: 14 }}>
        {order.coins.toLocaleString('en-IN')} coins · choose your UPI app
      </p>
      <div className="upi-apps">
        {APPS.map((a) => (
          <button key={a.id} type="button" className="upi-app press" onClick={() => pay(a)}>
            <span className="upi-dot" style={{ background: a.color }}>{a.name[0]}</span>
            <span className="upi-name">{a.name}{a.hint && <small>{a.hint}</small>}</span>
            <span aria-hidden="true">›</span>
          </button>
        ))}
      </div>
      {waiting && <div className="test-banner" style={{ marginTop: 12 }}>Waiting for payment… come back here after paying. Coins are added automatically.</div>}
      <a className="btn btn-outline btn-block" style={{ marginTop: 12 }} href={order.paymentLink}>Show QR code instead</a>
      <p className="faint" style={{ marginTop: 10, textAlign: 'center' }}>Pay exactly ₹{order.amount / 100}. Do not change the amount.</p>
    </Sheet>
  );
}

import { useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import Sheet from './Sheet.jsx';

// Pay a BokaPG order straight in Paytm or Google Pay (with the merchant's real name), or on BokaPG's QR page.
// checkout() in lib/razorpay.js opens this; we keep asking our server (which asks BokaPG) until it settles.
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const APPS = [
  { id: 'paytm', name: 'Paytm', mark: 'paytm', bg: '#fff', fg: '#00baf2', link: (q) => `paytmmp://cash_wallet?${q}&featuretype=money_transfer` },
  {
    id: 'gpay', name: 'Google Pay', mark: 'G Pay', bg: '#fff', fg: '#5f6368',
    link: (q) => (isIOS() ? `gpay://upi/pay?${q}` : `intent://pay?${q}#Intent;scheme=upi;package=com.google.android.apps.nbu.paisa.user;end`),
  },
];

export default function UpiPaySheet() {
  const [cur, setCur] = useState(null); // { order, resolve, reject }
  const [waiting, setWaiting] = useState(false);

  useEffect(() => {
    const open = (e) => { setWaiting(false); setCur(e.detail); };
    window.addEventListener('mj:upi-pay', open);
    return () => window.removeEventListener('mj:upi-pay', open);
  }, []);

  // Poll while the sheet is open (the member pays in the UPI app and comes back).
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
    <Sheet title="" onClose={close}>
      <div className="upi-head">
        <h3>Pay ₹{order.amount / 100}</h3>
        <p>{order.coins.toLocaleString('en-IN')} coins · choose an app</p>
      </div>
      <div className="upi-grid">
        {APPS.map((a) => (
          <button key={a.id} type="button" className="upi-app press" onClick={() => pay(a)}>
            <span className="upi-mark" style={{ background: a.bg, color: a.fg }}>{a.mark}</span>
            <span>{a.name}</span>
          </button>
        ))}
      </div>
      {waiting && <div className="test-banner" style={{ marginTop: 12 }}>Waiting for payment… come back here after paying. Coins are added automatically.</div>}
      <div className="upi-or"><span>or</span></div>
      <a className="btn btn-outline btn-block" href={order.paymentLink}>▦ Pay by QR / other UPI app</a>
      <button type="button" className="btn btn-ghost btn-block" style={{ marginTop: 10 }} onClick={close}>Cancel</button>
      <p className="faint" style={{ marginTop: 8, textAlign: 'center' }}>Pay exactly ₹{order.amount / 100}. Do not change the amount.</p>
    </Sheet>
  );
}

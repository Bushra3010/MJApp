import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { api } from '../lib/api.js';
import Sheet from './Sheet.jsx';

// Pay a BokaPG order by UPI QR. checkout() in lib/razorpay.js opens this with the order's upi://pay link.
// UPI apps refuse "pay by link" for this kind of merchant ("please scan the merchant's QR code"), so the
// member saves the QR and scans it from the gallery in their UPI app. We keep asking our server
// (which asks BokaPG) until the payment settles.
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const APPS = [
  { id: 'gpay', name: 'Google Pay', mark: 'G Pay', bg: '#fff', fg: '#5f6368', open: () => (isIOS() ? 'gpay://' : 'tez://upi/') },
  { id: 'phonepe', name: 'PhonePe', mark: 'पे', bg: '#5f259f', fg: '#fff', open: () => 'phonepe://' },
  { id: 'paytm', name: 'Paytm', mark: 'paytm', bg: '#fff', fg: '#00baf2', open: () => 'paytmmp://' },
  { id: 'cred', name: 'CRED', mark: 'CRED', bg: '#1b1b1b', fg: '#f5c542', open: () => 'credpay://' },
];
const QR_SECONDS = 5 * 60;
const mmss = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;

export default function UpiPaySheet() {
  const [cur, setCur] = useState(null); // { order, resolve, reject }
  const [left, setLeft] = useState(QR_SECONDS);
  const [qr, setQr] = useState(null);
  const [saved, setSaved] = useState(false);
  const curRef = useRef(null);
  curRef.current = cur;

  useEffect(() => {
    const open = (e) => { setLeft(QR_SECONDS); setQr(null); setSaved(false); setCur(e.detail); };
    window.addEventListener('mj:upi-pay', open);
    return () => window.removeEventListener('mj:upi-pay', open);
  }, []);

  useEffect(() => {
    if (!cur) return;
    QRCode.toDataURL(cur.order.upiUrl, { width: 640, margin: 2, errorCorrectionLevel: 'M' }).then(setQr).catch(() => setQr(null));
  }, [cur]);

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
  const rupees = order.amount / 100;
  const close = () => { setCur(null); cur.resolve(null); };
  const fileName = `pay-${rupees}-julo-milo.png`;

  // Save the QR to the phone's photos: the share sheet ("Save Image") where supported, else a download.
  const saveQr = async () => {
    if (!qr) return;
    try {
      const blob = await (await fetch(qr)).blob();
      const file = new File([blob], fileName, { type: 'image/png' });
      if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file] }); setSaved(true); return; }
    } catch (e) { if (e?.name === 'AbortError') return; }
    const a = document.createElement('a');
    a.href = qr; a.download = fileName; document.body.appendChild(a); a.click(); a.remove();
    setSaved(true);
  };

  return (
    <Sheet title="" onClose={close}>
      <div className="upi-head">
        <h3>Pay ₹{rupees} with UPI</h3>
        <p>Scan this QR with any UPI app.</p>
        <p className="upi-timer">{left > 0 ? <>QR expires in <b>{mmss(left)}</b></> : <b>Time is up. Cancel and try again.</b>}</p>
      </div>
      <div className={`upi-qrbox ${left === 0 ? 'expired' : ''}`}>
        {qr ? <img src={qr} alt={`UPI QR code to pay ₹${rupees}`} /> : <div className="spinner" />}
        <div className="upi-amt">₹{rupees} · {order.coins.toLocaleString('en-IN')} coins</div>
      </div>
      <button type="button" className="btn btn-primary btn-block" style={{ marginTop: 12 }} onClick={saveQr} disabled={!qr || left === 0}>
        {saved ? '✓ QR saved · save again' : '⬇ Save QR to photos'}
      </button>
      <ol className="upi-steps">
        <li><b>Save QR</b> (button above), or scan it from another phone.</li>
        <li>Open your UPI app → <b>Scan</b> → choose the QR from your <b>gallery</b>.</li>
        <li>Pay exactly <b>₹{rupees}</b> and come back here. Coins are added automatically.</li>
      </ol>
      <div className="upi-or"><span>open your UPI app</span></div>
      <div className="upi-grid">
        {APPS.map((a) => (
          <a key={a.id} className="upi-app press" href={a.open()}>
            <span className="upi-mark" style={{ background: a.bg, color: a.fg }}>{a.mark}</span>
            <span>{a.name}</span>
          </a>
        ))}
      </div>
      <div className="test-banner" style={{ marginTop: 12 }}>Waiting for your payment… keep this page open or come back after paying.</div>
      <button type="button" className="btn btn-outline btn-block" style={{ marginTop: 12 }} onClick={close}>Cancel</button>
    </Sheet>
  );
}

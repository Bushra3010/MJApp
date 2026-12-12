import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { api } from '../lib/api.js';
import Sheet from './Sheet.jsx';

// Pay a BokaPG order straight in Paytm or Google Pay (with the merchant's real name), or on BokaPG's QR page.
// checkout() in lib/razorpay.js opens this; we keep asking our server (which asks BokaPG) until it settles.
// Paytm accepts the payment link. Google Pay (like PhonePe) refuses links to this kind of QR-only merchant, but a
// shared QR image is a QR scan, which it accepts — the same trick BokaPG's own GPay button uses.
const APPS = [
  { id: 'paytm', name: 'Paytm', mark: 'paytm', bg: '#fff', fg: '#00baf2', link: (q) => `paytmmp://cash_wallet?${q}&featuretype=money_transfer` },
  { id: 'gpay', name: 'Google Pay', mark: 'G Pay', bg: '#fff', fg: '#5f6368', shareQr: true },
];

async function qrFile(upiUrl, name) {
  const dataUrl = await QRCode.toDataURL(upiUrl, { width: 720, margin: 3, errorCorrectionLevel: 'M' });
  const blob = await (await fetch(dataUrl)).blob();
  return { dataUrl, file: new File([blob], name, { type: 'image/png' }) };
}

export default function UpiPaySheet() {
  const [cur, setCur] = useState(null); // { order, resolve, reject }
  const [waiting, setWaiting] = useState(false);
  const [qr, setQr] = useState(null); // data URL shown when sharing is not possible

  useEffect(() => {
    const open = (e) => { setWaiting(false); setQr(null); setCur(e.detail); };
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
  const shareQr = async () => {
    setWaiting(true);
    const { dataUrl, file } = await qrFile(order.upiUrl.replace(/&cu=INR$/, ''), `julomilo-pay-${order.amount / 100}.png`);
    try {
      if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: `Pay ₹${order.amount / 100}` }); return; }
    } catch (e) { if (e?.name === 'AbortError') return; }
    setQr(dataUrl); // no file sharing here: show it so it can be saved and scanned from the gallery
  };
  const pay = (a) => { if (a.shareQr) { shareQr(); return; } setWaiting(true); window.location.href = a.link(q); };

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
      <p className="faint" style={{ marginTop: 8, textAlign: 'center' }}>Google Pay: tap it, then choose <b>Google Pay</b> in the share list.</p>
      {qr && (
        <div className="upi-qrbox">
          <img src={qr} alt="UPI QR code" />
          <a className="btn btn-outline" href={qr} download={`julomilo-pay-${order.amount / 100}.png`}>Save QR</a>
          <p className="faint">Save it, open Google Pay → Scan QR → pick it from your gallery.</p>
        </div>
      )}
      {waiting && <div className="test-banner" style={{ marginTop: 12 }}>Waiting for payment… come back here after paying. Coins are added automatically.</div>}
      <div className="upi-or"><span>or</span></div>
      <a className="btn btn-outline btn-block" href={order.paymentLink}>▦ Pay by QR / other UPI app</a>
      <button type="button" className="btn btn-ghost btn-block" style={{ marginTop: 10 }} onClick={close}>Cancel</button>
      <p className="faint" style={{ marginTop: 8, textAlign: 'center' }}>Pay exactly ₹{order.amount / 100}. Do not change the amount.</p>
    </Sheet>
  );
}

// Limited-time coin offer page. Everything on it (title, prices, coins, features, timer) comes from the admin panel.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router-dom';
import { api } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.jsx';
import { useToast } from '../../lib/toast.jsx';
import { buyOffer } from '../../lib/razorpay.js';
import { createPromoMusic } from '../../lib/promoMusic.js';
import Icon from '../../components/Icon.jsx';
import { CAN_BUY_COINS } from '../../lib/platform.js';

const MUSIC_KEY = 'mj.offerMusic';
const musicPref = () => { try { return localStorage.getItem(MUSIC_KEY) !== 'off'; } catch { return true; } };
const pad = (n) => String(n).padStart(2, '0');
const rs = (n) => `₹${Number(n).toLocaleString('en-IN')}`;

function Countdown({ endsAt, skew }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const left = Math.max(0, Date.parse(endsAt) - (now + skew));
  const d = Math.floor(left / 86_400_000);
  const h = Math.floor(left / 3_600_000) % 24; const m = Math.floor(left / 60_000) % 60; const s = Math.floor(left / 1000) % 60;
  const parts = [...(d > 0 ? [[d, d === 1 ? 'Day' : 'Days']] : []), [h, 'Hours'], [m, 'Min'], [s, 'Sec']];
  return (
    <div className="of-timer" role="timer" aria-label={`Offer ends in ${d ? `${d} days ` : ''}${h} hours ${m} minutes ${s} seconds`}>
      {parts.map(([v, l], i) => (
        <div key={l} className="of-tcell">{i > 0 && <span className="of-colon" aria-hidden="true">:</span>}<div className="of-tbox"><b>{pad(v)}</b><span>{l}</span></div></div>
      ))}
    </div>
  );
}

export default function Offer() {
  const { id } = useParams();
  const nav = useNavigate();
  const toast = useToast();
  const { setUser } = useAuth();
  const [data, setData] = useState(null);
  const [buying, setBuying] = useState(false);
  const [musicOn, setMusicOn] = useState(musicPref());
  const [playing, setPlaying] = useState(false);
  const music = useRef(null);

  useEffect(() => { api('/offers').then(setData).catch(() => setData({ offers: [], now: new Date().toISOString() })); }, []);
  const skew = useMemo(() => (data ? Date.parse(data.now) - Date.now() : 0), [data]);
  const offers = data?.offers || [];
  const offer = offers.find((o) => String(o.id) === id) || offers[0];

  // background music: starts by itself when the browser allows it, otherwise on the first tap
  useEffect(() => {
    music.current = createPromoMusic();
    const tryStart = () => { if (musicPref()) music.current.start().then(setPlaying).catch(() => {}); };
    tryStart();
    window.addEventListener('pointerdown', tryStart, { once: true });
    return () => { window.removeEventListener('pointerdown', tryStart); music.current.stop(); };
  }, []);
  const toggleMusic = async () => {
    const on = !musicOn; setMusicOn(on);
    try { localStorage.setItem(MUSIC_KEY, on ? 'on' : 'off'); } catch { /* private mode */ }
    if (on) setPlaying(await music.current.start()); else { music.current.stop(); music.current = createPromoMusic(); setPlaying(false); }
  };

  const buy = async () => {
    if (!offer) return;
    setBuying(true);
    try {
      const coins = await buyOffer(offer.id);
      if (coins === null) return;
      setUser((u) => ({ ...u, coins }));
      toast(`+${offer.coins} coins added`, 'success');
      nav('/app');
    } catch (e) { toast(e.message, 'error'); } finally { setBuying(false); }
  };

  if (!CAN_BUY_COINS) return <Navigate to="/app" replace />; // no purchases in the Play Store build
  return (
    <div className="offer-page">
      <div className="of-glow" aria-hidden="true" />
      <div className="of-sparkles" aria-hidden="true">{Array.from({ length: 14 }, (_, i) => <i key={i} style={{ '--i': i }} />)}</div>
      <header className="of-top">
        <button className="of-round press" onClick={() => nav(-1)} aria-label="Close"><Icon name="x" size={20} strokeWidth="2.6" /></button>
        <button className="of-round press" onClick={toggleMusic} aria-label={musicOn ? 'Turn music off' : 'Turn music on'} aria-pressed={musicOn}>
          <span aria-hidden="true">{musicOn && playing ? '🔊' : '🔇'}</span>
        </button>
      </header>

      {!data ? <div className="spinner" /> : !offer ? (
        <div className="of-empty"><div className="big">🎁</div><b>No offers right now</b><p>Check back soon for new deals.</p>
          <button className="btn btn-primary" onClick={() => nav('/app/wallet')}>See coin packs</button></div>
      ) : (
        <main className="of-body">
          {offer.image && <img className="of-banner" src={offer.image} alt="" />}
          <div className="of-badge"><span>⏰</span>{offer.subtitle || 'Limited time'}</div>
          <h1 className="of-title">{offer.title}</h1>
          {offer.description && <p className="of-desc">{offer.description}</p>}
          {offer.endsAt && <><div className="of-ends">Offer ends in</div><Countdown endsAt={offer.endsAt} skew={skew} /></>}
          {offer.features.length > 0 && (
            <ul className="of-features">{offer.features.map((f) => <li key={f}><span className="of-check"><Icon name="check" size={14} strokeWidth="3.2" /></span>{f}</li>)}</ul>
          )}
          <div className="of-price">
            <div className="of-coins" aria-hidden="true"><i /><i /><i /></div>
            <div className="of-price-txt">
              <b><span className="of-coin-n">{offer.coins.toLocaleString('en-IN')}</span> coins <span className="of-now">{rs(offer.price)}</span></b>
              {offer.originalPrice > offer.price && <s>{rs(offer.originalPrice)}</s>}
            </div>
            {offer.percentOff > 0 && <span className="of-ribbon">{offer.percentOff}% OFF</span>}
          </div>
          <button className="btn of-buy press" onClick={buy} disabled={buying}>{buying ? 'Opening payment…' : `${offer.buttonText} · ${rs(offer.price)}`}</button>
          <p className="of-fine">Coins are added to your wallet instantly after payment.</p>
          {offers.length > 1 && (
            <div className="of-more">
              <span className="faint">More offers</span>
              <div className="of-chips">{offers.map((o) => (
                <button key={o.id} className={`chip ${o.id === offer.id ? 'on' : ''}`} onClick={() => nav(`/app/offer/${o.id}`, { replace: true })}>{o.coins} coins · {rs(o.price)}</button>
              ))}</div>
            </div>
          )}
        </main>
      )}
    </div>
  );
}

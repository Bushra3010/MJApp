// BokaPG checkout return: the user comes back to /app/wallet?bkpay=1 and we ask our server (which asks BokaPG) until it is settled.
import { useEffect } from 'react';
import { api } from './api.js';

const KEY = 'mj_bokapg_pending';
const MAX_AGE_MS = 30 * 60 * 1000;

export function rememberBokapg(order) {
  try { localStorage.setItem(KEY, JSON.stringify({ orderId: order.orderId, coins: order.coins, at: Date.now() })); } catch { /* private mode */ }
}

function pending() {
  try {
    const p = JSON.parse(localStorage.getItem(KEY) || 'null');
    return p && typeof p.orderId === 'string' && Date.now() - p.at < MAX_AGE_MS ? p : null;
  } catch { return null; }
}
const forget = () => { try { localStorage.removeItem(KEY); } catch { /* ignore */ } };

/**
 * Checks the last BokaPG payment after returning from its page.
 * onPaid(coins, added) · onFailed() · onWaiting() (still unconfirmed after ~3 minutes).
 */
export function useBokapgReturn({ onPaid, onFailed, onWaiting, onChecking }) {
  useEffect(() => {
    const p = pending();
    if (!p) return undefined;
    onChecking?.();
    let stop = false;
    let tries = 0;
    const tick = async () => {
      if (stop) return;
      tries += 1;
      try {
        const r = await api('/wallet/bokapg/check', { method: 'POST', body: { orderId: p.orderId } });
        if (stop) return;
        if (r.status === 'paid') { forget(); onPaid?.(r.coins, p.coins); return; }
        if (r.status === 'failed') { forget(); onFailed?.(); return; }
      } catch (e) {
        if (e?.status === 404) { forget(); return; }
      }
      if (stop) return;
      if (tries >= 45) { forget(); onWaiting?.(); return; }
      setTimeout(tick, 4000);
    };
    tick();
    return () => { stop = true; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
}

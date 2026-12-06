// The deal to advertise in reminders and cards: the first live admin offer, else the "Popular" coin pack.
import { useEffect, useState } from 'react';
import { api } from './api.js';

let cache = null; let at = 0; let pending = null;
async function load() {
  if (cache && Date.now() - at < 120_000) return cache;
  pending ||= Promise.all([api('/offers').catch(() => ({ offers: [] })), api('/config').catch(() => ({ packs: [] }))])
    .then(([o, cfg]) => {
      const packs = cfg.packs || [];
      cache = { offer: o.offers?.[0] || null, pack: packs.find((p) => p.tag === 'Popular') || packs[0] || null };
      at = Date.now(); return cache;
    }).finally(() => { pending = null; });
  return pending;
}

/** { offer, pack } — either may be null. */
export function useDeal() {
  const [deal, setDeal] = useState(cache);
  useEffect(() => { let live = true; load().then((d) => live && setDeal(d)); return () => { live = false; }; }, []);
  return deal;
}

/** Headline and sub-line for a deal. */
export function dealText(deal) {
  const rs = (n) => `₹${Number(n).toLocaleString('en-IN')}`;
  if (deal?.offer) {
    const o = deal.offer;
    return { title: `${o.title}: ${o.coins.toLocaleString('en-IN')} coins for ${rs(o.price)}`, sub: o.percentOff > 0 ? `${o.percentOff}% off · ${o.subtitle || 'limited time'}` : (o.subtitle || 'Limited time offer') };
  }
  if (deal?.pack) return { title: `Recharge offer: ${deal.pack.coins.toLocaleString('en-IN')} coins for ${rs(deal.pack.price)}`, sub: 'Most popular pack · coins added instantly' };
  return { title: 'Recharge offer', sub: 'Coins added instantly' };
}

// Always-visible recharge offer on Discover and Match; opens the recharge sheet.
import { useAuth } from '../lib/auth.jsx';
import { useNavigate } from 'react-router-dom';
import { useRecharge } from '../lib/recharge.jsx';
import { useDeal, dealText } from '../lib/deals.js';
import Coins from './Coins.jsx';
import Icon from './Icon.jsx';
import { CAN_BUY_COINS } from '../lib/platform.js';

export default function OfferCard({ style }) {
  const { user } = useAuth();
  const { openRecharge } = useRecharge();
  const low = (user?.coins ?? 0) < 30;
  const nav = useNavigate();
  const deal = useDeal();
  const t = dealText(deal);
  if (!CAN_BUY_COINS) return null; // hidden in the Play Store build
  return (
    <button className="offer-card press" style={style} onClick={() => (deal?.offer ? nav(`/app/offer/${deal.offer.id}`) : openRecharge({ reason: low ? 'Your coins are running low. Recharge to keep calling.' : 'Pick a pack: coins are added instantly.' }))}>
      <span className="oc-ic" aria-hidden="true">🎁</span>
      <span className="oc-txt">
        <b>{low && !deal?.offer ? 'Low balance, recharge now' : t.title}</b>
        <span>{low && !deal?.offer ? <>You have <Coins value={user?.coins ?? 0} /> · a video call needs 30/min</> : t.sub}</span>
      </span>
      <span className="oc-go">{deal?.offer ? 'Grab it' : 'Recharge'}<Icon name="chevron" size={16} /></span>
    </button>
  );
}

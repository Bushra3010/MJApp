import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { api } from './api.js';
import { useAuth } from './auth.jsx';
import { useCall } from './call.jsx';
import { useToast } from './toast.jsx';
import { buyPack, buyAmount } from './razorpay.js';
import { CAN_BUY_COINS } from './platform.js';
import Sheet from '../components/Sheet.jsx';
import CustomAmount from '../components/CustomAmount.jsx';
import PackList from '../components/PackList.jsx';
import Avatar from '../components/Avatar.jsx';
import Coins from '../components/Coins.jsx';

const Ctx = createContext({ openRecharge: () => {}, rechargeOpen: false });

/**
 * "Not enough coins" bottom sheet. Opens with the host the user was trying to reach;
 * after a successful top-up the call is placed again automatically.
 */
export function RechargeProvider({ children }) {
  const { user, setUser } = useAuth();
  const { startCall, lowBalance, clearLowBalance } = useCall();
  const toast = useToast();
  const [state, setState] = useState(null); // { host, type, reason }
  const [cfg, setCfg] = useState(null);
  const [buying, setBuying] = useState(null);

  useEffect(() => { if (state && !cfg) api('/config').then(setCfg).catch(() => setCfg({ packs: [] })); }, [state, cfg]);

  const openRecharge = useCallback((s = {}) => setState(s), []);
  const close = () => setState(null);
  // a host called and the member could not answer for lack of coins
  useEffect(() => {
    if (!lowBalance) return;
    const { host, type, rate } = lowBalance;
    setState({ host, type, title: 'Insufficient balance', reason: `Your balance is insufficient to answer ${host.name}'s ${type} call. You need at least ${rate} coins.` });
    clearLowBalance();
  }, [lowBalance]); // eslint-disable-line react-hooks/exhaustive-deps

  const buy = async (p) => {
    setBuying(p.id);
    try {
      const coins = await (p.id === 'custom' ? buyAmount(p.amount) : buyPack(p.id));
      if (coins === null) return;
      setUser((u) => ({ ...u, coins }));
      toast(`+${p.coins} coins added`, 'success');
      const again = state;
      close();
      if (again?.host) setTimeout(() => startCall(again.host, again.type || 'video'), 300);
    } catch (e) { toast(e.message, 'error'); } finally { setBuying(null); }
  };

  return (
    <Ctx.Provider value={{ openRecharge, rechargeOpen: !!state }}>
      {children}
      {state && (
        <Sheet title="" onClose={close}>
          <div className="recharge-head">
            {state.host && <Avatar src={state.host.avatar} name={state.host.name} size={64} />}
            <h3 id="recharge-title">{state.title || (state.host ? `Connect with ${state.host.name}` : 'Add coins')}</h3>
            <p>{state.reason || 'Not enough coins. Recharge to continue.'}</p>
            <span className="faint">Your balance: <Coins value={user?.coins} /></span>
          </div>
          {!CAN_BUY_COINS ? <p className="faint" style={{ textAlign: 'center' }}>{"Coins can't be bought in this app yet."}</p> : <>
            {cfg?.payments === 'test' && <div className="test-banner">Test mode: packs are credited instantly without payment.</div>}
            {cfg?.payments === 'off' && <div className="test-banner">Buying coins is temporarily unavailable.</div>}
            {!cfg ? <div className="spinner" /> : <>
              <PackList packs={cfg.packs} onBuy={buy} buying={buying} disabled={cfg.payments === 'off'} />
              <CustomAmount cfg={cfg.customAmount} onBuy={buy} buying={buying} disabled={cfg.payments === 'off'} />
            </>}
          </>}
        </Sheet>
      )}
    </Ctx.Provider>
  );
}

export const useRecharge = () => useContext(Ctx);

/** startCall that opens the recharge sheet when the balance is too low. */
export function useStartCall() {
  const { startCall } = useCall();
  const { openRecharge } = useRecharge();
  return useCallback(async (host, type = 'video') => {
    const r = await startCall(host, type);
    if (r?.code === 'LOW_BALANCE') openRecharge({ host, type, reason: r.error });
    return r;
  }, [startCall, openRecharge]);
}

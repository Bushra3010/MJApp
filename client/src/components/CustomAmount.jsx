import { useState } from 'react';

// "Enter your own amount": the member types rupees and sees how many coins they get.
export default function CustomAmount({ cfg, onBuy, buying, disabled }) {
  const [v, setV] = useState('');
  if (!cfg) return null;
  const amount = Number(v);
  const valid = Number.isInteger(amount) && amount >= cfg.min && amount <= cfg.max;
  const coins = valid ? Math.floor(amount * cfg.coinsPerRupee) : 0;
  const submit = (e) => { e.preventDefault(); if (valid) onBuy({ id: 'custom', amount, coins, price: amount }); };
  return (
    <form className="custom-amount" onSubmit={submit}>
      <div className="field" style={{ marginBottom: 8 }}>
        <label htmlFor="custom-amt">Or enter your own amount (₹{cfg.min} – ₹{cfg.max.toLocaleString('en-IN')})</label>
        <div className="row" style={{ gap: 8 }}>
          <input id="custom-amt" className="input" inputMode="numeric" placeholder="₹ Amount" value={v} style={{ flex: 1 }}
            onChange={(e) => setV(e.target.value.replace(/\D/g, '').slice(0, 6))} disabled={!!buying || disabled} />
          <button type="submit" className="btn btn-primary" disabled={!valid || !!buying || disabled}>
            {buying === 'custom' ? 'Opening…' : 'Pay'}
          </button>
        </div>
      </div>
      <div className="faint" style={{ fontSize: 13 }}>
        {valid ? `You get ${coins.toLocaleString('en-IN')} coins` : `₹1 = ${cfg.coinsPerRupee} coins`}
      </div>
    </form>
  );
}

// Detects the Google Play (Trusted Web Activity) build of the app.
// The Android wrapper opens the site at /?src=twa; the first page load remembers that for the session.
// Coins can be bought everywhere, the Play build included (owner's choice).

const KEY = 'jm.twa';

function detect() {
  try {
    if (new URLSearchParams(window.location.search).get('src') === 'twa') { localStorage.setItem(KEY, '1'); return true; }
    if (document.referrer.startsWith('android-app://')) { localStorage.setItem(KEY, '1'); return true; }
    return localStorage.getItem(KEY) === '1';
  } catch { return false; }
}

export const IS_PLAY_APP = typeof window !== 'undefined' && detect();

/** Recharge shows everywhere, the Play build included. */
export const CAN_BUY_COINS = true;

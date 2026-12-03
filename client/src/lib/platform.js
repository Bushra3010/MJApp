// Detects the Google Play (Trusted Web Activity) build of the app.
// The Android wrapper opens the site at /?src=twa; the first page load remembers that for the session.
// Inside the Play build, coins can't be bought (Google Play requires Play Billing for digital goods),
// so purchase screens are hidden there and the web app keeps working as before.

const KEY = 'jm.twa';

function detect() {
  try {
    if (new URLSearchParams(window.location.search).get('src') === 'twa') { localStorage.setItem(KEY, '1'); return true; }
    if (document.referrer.startsWith('android-app://')) { localStorage.setItem(KEY, '1'); return true; }
    return localStorage.getItem(KEY) === '1';
  } catch { return false; }
}

export const IS_PLAY_APP = typeof window !== 'undefined' && detect();

/** False in the Play Store build: purchase UI is hidden there. */
export const CAN_BUY_COINS = !IS_PLAY_APP;

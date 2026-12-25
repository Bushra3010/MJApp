/** Runs `fn` every `ms` while the app is on screen. Hidden tabs stay quiet and catch up when they are opened again. Returns a stop function. */
export function poll(fn, ms) {
  let last = Date.now();
  const run = () => { last = Date.now(); fn(); };
  const t = setInterval(() => { if (!document.hidden) run(); }, ms);
  const back = () => { if (!document.hidden && Date.now() - last >= ms) run(); };
  document.addEventListener('visibilitychange', back);
  return () => { clearInterval(t); document.removeEventListener('visibilitychange', back); };
}

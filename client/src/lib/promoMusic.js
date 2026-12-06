// Upbeat background loop for the offer page, made with WebAudio (no audio files to download or license).
// 120 BPM four-on-the-floor: kick, off-beat hats, a bouncing bass line and a bright arpeggio over I–V–vi–IV.

const BPM = 120;
const STEP = 60 / BPM / 4; // 16th note
const CHORDS = [ // root (MIDI) and chord tones for each bar
  [45, [57, 61, 64]], // A
  [40, [56, 59, 64]], // E
  [42, [57, 61, 66]], // F#m
  [38, [57, 62, 66]], // D
];
const hz = (m) => 440 * 2 ** ((m - 69) / 12);

export function createPromoMusic() {
  let ctx = null; let master = null; let timer = null; let step = 0; let next = 0;

  const kick = (t) => {
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.frequency.setValueAtTime(150, t); o.frequency.exponentialRampToValueAtTime(45, t + 0.12);
    g.gain.setValueAtTime(0.9, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.2);
    o.connect(g).connect(master); o.start(t); o.stop(t + 0.22);
  };
  let noise = null;
  const hat = (t, v = 0.12) => {
    if (!noise) {
      noise = ctx.createBuffer(1, ctx.sampleRate * 0.05, ctx.sampleRate);
      const d = noise.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    }
    const s = ctx.createBufferSource(); s.buffer = noise;
    const f = ctx.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = 7000;
    const g = ctx.createGain(); g.gain.setValueAtTime(v, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.05);
    s.connect(f).connect(g).connect(master); s.start(t);
  };
  const tone = (t, freq, len, type, vol, cutoff) => {
    const o = ctx.createOscillator(); o.type = type; o.frequency.value = freq;
    const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = cutoff;
    const g = ctx.createGain(); g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + len);
    o.connect(f).connect(g).connect(master); o.start(t); o.stop(t + len + 0.02);
  };

  const schedule = () => {
    while (next < ctx.currentTime + 0.12) {
      const s = step % 16; const bar = Math.floor(step / 16) % CHORDS.length;
      const [root, notes] = CHORDS[bar];
      if (s % 4 === 0) kick(next);
      if (s % 4 === 2) hat(next, 0.16); else if (s % 2 === 1) hat(next, 0.05);
      if (s % 2 === 0) tone(next, hz(root + (s % 8 === 4 ? 12 : 0)), STEP * 1.8, 'sawtooth', 0.14, 700);
      tone(next, hz(notes[s % 3] + (s >= 8 ? 12 : 0)), STEP * 0.9, 'square', 0.045, 3200);
      next += STEP; step += 1;
    }
  };

  return {
    /** Must be called from a tap/click the first time (browsers block sound until the user interacts). */
    async start() {
      if (!ctx) {
        ctx = new (window.AudioContext || window.webkitAudioContext)();
        master = ctx.createGain(); master.gain.value = 0.35; master.connect(ctx.destination);
      }
      if (ctx.state === 'suspended') await ctx.resume();
      if (timer) return ctx.state === 'running';
      next = ctx.currentTime + 0.05;
      timer = setInterval(schedule, 25);
      return ctx.state === 'running';
    },
    stop() { clearInterval(timer); timer = null; ctx?.close().catch(() => {}); ctx = null; noise = null; },
  };
}

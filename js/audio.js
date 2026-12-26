// Command audio. Three voices, in order of latency (best first):
//  1. "recorded": your own clips, decoded into AudioBuffers (~5–20 ms to start)
//  2. "tones": synthesized beeps (one short = Start/Down, two = Press, long = Rack)
//  3. "speech": speechSynthesis (easy, but iOS can lag 100–400 ms and varies)
// iOS rules handled here: everything is unlocked from a tap, the audio session is
// "ambient" (plays over your music) or "playback" (pauses your music but ignores the
// silent switch), and a near-silent keep-alive
// stops Bluetooth headphones from sleeping and clipping the first word.

const DB = 'plc-audio', STORE = 'clips';
const idb = () => new Promise((res, rej) => {
  const r = indexedDB.open(DB, 1);
  r.onupgradeneeded = () => r.result.createObjectStore(STORE);
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
const idbDo = async (mode, fn) => {
  const db = await idb();
  return new Promise((res, rej) => {
    const tx = db.transaction(STORE, mode); const r = fn(tx.objectStore(STORE));
    tx.oncomplete = () => res(r?.result); tx.onerror = () => rej(tx.error);
  });
};

export class Voice {
  constructor() { this.mode = 'speech'; this.music = 'mix'; this.buffers = {}; this.ctx = null; this.keep = null; }

  // 'mix': commands play over other apps' music (iOS "ambient"; the silent switch mutes it).
  // 'pause': this app takes over audio and other music stops (iOS "playback").
  setMusic(music) {
    this.music = music;
    if (navigator.audioSession) { try { navigator.audioSession.type = music === 'mix' ? 'ambient' : 'playback'; } catch {} }
  }

  // Must be called from a user gesture (tap).
  async unlock() {
    this.setMusic(this.music);
    this.ctx ??= new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
    await this.ctx.resume();
    if (!this.keep) {
      // Inaudible keep-alive so Bluetooth stays awake between commands.
      const o = this.ctx.createOscillator(), g = this.ctx.createGain();
      o.frequency.value = 30; g.gain.value = 0.0008;
      o.connect(g).connect(this.ctx.destination); o.start(); this.keep = o;
    }
    if ('speechSynthesis' in window) {
      const u = new SpeechSynthesisUtterance(' '); u.volume = 0; speechSynthesis.speak(u);
    }
    await this.loadClips();
  }

  get outputLatencyMs() {
    if (!this.ctx) return 0;
    return Math.round(((this.ctx.outputLatency || 0) + (this.ctx.baseLatency || 0)) * 1000);
  }

  async loadClips() {
    for (const cmd of ['Start', 'Press', 'Rack', 'Down']) {
      const blob = await idbDo('readonly', (s) => s.get(cmd)).catch(() => null);
      if (blob) this.buffers[cmd] = await this.ctx.decodeAudioData(await blob.arrayBuffer());
    }
  }

  hasClip(cmd) { return !!this.buffers[cmd]; }

  say(cmd) {
    if (this.mode === 'recorded' && this.buffers[cmd]) return this.playBuffer(this.buffers[cmd]);
    if (this.mode === 'tones' || (this.mode === 'recorded' && !this.buffers[cmd])) return this.tone(cmd);
    const u = new SpeechSynthesisUtterance(cmd);
    u.rate = 1.3; u.pitch = 0.9; u.volume = 1;
    speechSynthesis.cancel(); speechSynthesis.speak(u);
  }

  playBuffer(buf) {
    const src = this.ctx.createBufferSource(); src.buffer = buf;
    src.connect(this.ctx.destination); src.start();
  }

  tone(cmd) {
    const pattern = { Start: [[0, 0.15]], Down: [[0, 0.15]], Press: [[0, 0.1], [0.16, 0.1]], Rack: [[0, 0.5]] }[cmd];
    const now = this.ctx.currentTime;
    for (const [at, len] of pattern) {
      const o = this.ctx.createOscillator(), g = this.ctx.createGain();
      o.frequency.value = cmd === 'Rack' ? 660 : 880;
      g.gain.setValueAtTime(0.0001, now + at);
      g.gain.exponentialRampToValueAtTime(0.8, now + at + 0.005);
      g.gain.setValueAtTime(0.8, now + at + len - 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + at + len);
      o.connect(g).connect(this.ctx.destination); o.start(now + at); o.stop(now + at + len + 0.01);
    }
  }

  // Record a clip for one command from the mic. Resolves when stopped.
  async record(cmd, ms = 1200) {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const rec = new MediaRecorder(stream); const chunks = [];
    rec.ondataavailable = (e) => chunks.push(e.data);
    const done = new Promise((r) => (rec.onstop = r));
    rec.start(); setTimeout(() => rec.stop(), ms); await done;
    stream.getTracks().forEach((t) => t.stop());
    const blob = new Blob(chunks, { type: rec.mimeType });
    const buf = trimSilence(this.ctx, await this.ctx.decodeAudioData(await blob.arrayBuffer()));
    this.buffers[cmd] = buf;
    await idbDo('readwrite', (s) => s.put(encodeWav(buf), cmd));
  }
}

// Cut leading silence so the clip starts on the word, which is where the latency goes.
function trimSilence(ctx, buf, thresh = 0.03) {
  const d = buf.getChannelData(0); let i = 0;
  while (i < d.length && Math.abs(d[i]) < thresh) i++;
  i = Math.max(0, i - Math.round(buf.sampleRate * 0.01));
  const out = ctx.createBuffer(1, d.length - i, buf.sampleRate);
  out.copyToChannel(d.subarray(i), 0);
  return out;
}

function encodeWav(buf) {
  const d = buf.getChannelData(0), sr = buf.sampleRate, n = d.length;
  const v = new DataView(new ArrayBuffer(44 + n * 2));
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, d[i])) * 0x7fff, true);
  return new Blob([v], { type: 'audio/wav' });
}

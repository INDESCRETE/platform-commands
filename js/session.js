// Test sessions: record the camera (video only, no mic, so iOS keeps headphone audio
// in playback mode) plus a JSON trace of settings, events and per-frame joint positions.
// The trace alone is enough to replay the detection offline: `node tools/replay.mjs trace.json`.
// Sessions are kept in IndexedDB so they survive a reload, and exported via the share sheet
// (Save Video / AirDrop / Files) or a plain download.

const DB = 'plc-sessions', STORE = 'sessions';
const open = () => new Promise((res, rej) => {
  const r = indexedDB.open(DB, 1);
  r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' });
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
async function tx(mode, fn) {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(STORE, mode); const r = fn(t.objectStore(STORE));
    t.oncomplete = () => res(r?.result); t.onerror = () => rej(t.error);
  });
}
export const listSessions = () => tx('readonly', (s) => s.getAll());
export const deleteSession = (id) => tx('readwrite', (s) => s.delete(id));
const putSession = (rec) => tx('readwrite', (s) => s.put(rec));

const MIMES = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'];
const pickMime = () => (window.MediaRecorder ? MIMES.find((m) => MediaRecorder.isTypeSupported(m)) : null);
const r1 = (v) => Math.round(v * 10) / 10;

export class Session {
  // stream: camera MediaStream, or null to record only the trace (video-file mode).
  constructor({ stream, meta }) {
    this.id = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    this.t0 = performance.now();
    this.trace = { ...meta, id: this.id, startedAt: new Date().toISOString(), events: [], frames: [] };
    this.chunks = [];
    const mime = stream && pickMime();
    if (mime) {
      this.rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 2_500_000 });
      this.rec.ondataavailable = (e) => e.data.size && this.chunks.push(e.data);
      this.rec.start(1000); // 1 s chunks, so a crash loses at most a second
      this.trace.videoMime = mime;
    } else if (stream) this.event('note', { text: 'This browser cannot record video; saving the trace only.' });
  }
  rel(t) { return Math.round(t - this.t0); }
  // Wall-clock-relative ms; for video-file mode `t` is the file position instead.
  event(type, data, t = performance.now()) { this.trace.events.push({ t: this.rel(t), type, ...data }); }
  frame(t, f) {
    const p = f.pts;
    this.trace.frames.push({
      t: this.rel(t), ft: Math.round(f.frameT), ok: f.ok ? 1 : 0, st: f.state,
      ...(p && { p: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, [r1(v.x), r1(v.y)]])) }),
    });
  }
  async stop() {
    this.trace.endedAt = new Date().toISOString();
    this.trace.durationMs = this.rel(performance.now());
    let video = null;
    if (this.rec) {
      await new Promise((r) => { this.rec.onstop = r; this.rec.stop(); });
      video = new Blob(this.chunks, { type: this.trace.videoMime.split(';')[0] });
    }
    const json = new Blob([JSON.stringify(this.trace)], { type: 'application/json' });
    const rec = { id: this.id, lift: this.trace.lift, startedAt: this.trace.startedAt, durationMs: this.trace.durationMs, video, json };
    try { await putSession(rec); } catch (e) { rec.saveError = e.message; }
    return rec;
  }
}

export function sessionFiles(rec) {
  const base = `plc-${rec.lift}-${rec.id}`;
  const files = [new File([rec.json], `${base}.json`, { type: 'application/json' })];
  if (rec.video) files.unshift(new File([rec.video], `${base}.${rec.video.type.includes('mp4') ? 'mp4' : 'webm'}`, { type: rec.video.type }));
  return files;
}

// Share sheet if the phone supports sharing files; otherwise download each file.
// which: 'all' | 'video' | 'data'
export async function exportSession(rec, which = 'all') {
  let files = sessionFiles(rec);
  if (which === 'video') files = files.filter((f) => !f.name.endsWith('.json'));
  if (which === 'data') files = files.filter((f) => f.name.endsWith('.json'));
  if (navigator.canShare?.({ files })) {
    try { await navigator.share({ files, title: `Platform Commands test ${rec.id}` }); return 'shared'; }
    catch (e) { if (e.name === 'AbortError') return 'cancelled'; }
  }
  for (const f of files) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(f); a.download = f.name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  return 'downloaded';
}

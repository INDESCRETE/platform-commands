// Automatic session recording. Every time the camera runs, the app records the video
// (no mic, so iOS audio keeps mixing with your music) plus a JSON trace of settings,
// events and per-frame joint positions. The trace alone is enough to replay the
// detection offline: `node tools/replay.mjs trace.json`.
//
// Video is written to IndexedDB in 1-second chunks as it records, so long sessions
// don't pile up in memory and a crash loses at most a second. Old sessions are pruned
// automatically. Export goes through the share sheet (Save Video / AirDrop / Files).

const DB = 'plc-sessions', STORE = 'sessions', CHUNKS = 'chunks';
export const KEEP_SESSIONS = 15;     // newest N kept; older ones are deleted automatically
const MAX_STORAGE_FRACTION = 0.7;    // also prune oldest if storage use passes this share of quota

const open = () => new Promise((res, rej) => {
  const r = indexedDB.open(DB, 2);
  r.onupgradeneeded = () => {
    const db = r.result;
    if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
    if (!db.objectStoreNames.contains(CHUNKS)) db.createObjectStore(CHUNKS, { keyPath: ['id', 'i'] });
  };
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
async function tx(stores, mode, fn) {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(stores, mode); const r = fn(t);
    t.oncomplete = () => res(r?.result); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
  });
}
const range = (id) => IDBKeyRange.bound([id, 0], [id, Infinity]);
export const listSessions = () => tx(STORE, 'readonly', (t) => t.objectStore(STORE).getAll());
export const deleteSession = (id) => tx([STORE, CHUNKS], 'readwrite', (t) => {
  t.objectStore(STORE).delete(id); t.objectStore(CHUNKS).delete(range(id));
});
const putSession = (rec) => tx(STORE, 'readwrite', (t) => t.objectStore(STORE).put(rec));
const putChunk = (id, i, blob) => tx(CHUNKS, 'readwrite', (t) => t.objectStore(CHUNKS).put({ id, i, blob }));
async function videoBlob(rec) {
  if (rec.video) return rec.video; // sessions saved by v0.4 kept the whole video in the record
  if (!rec.videoMime) return null;
  const chunks = await tx(CHUNKS, 'readonly', (t) => t.objectStore(CHUNKS).getAll(range(rec.id)));
  return chunks.length ? new Blob(chunks.map((c) => c.blob), { type: rec.videoMime.split(';')[0] }) : null;
}

export async function pruneSessions() {
  const list = (await listSessions()).sort((a, b) => b.id.localeCompare(a.id));
  for (const rec of list.slice(KEEP_SESSIONS)) await deleteSession(rec.id);
  const est = await navigator.storage?.estimate?.();
  if (!est?.quota) return;
  const rest = list.slice(0, KEEP_SESSIONS);
  let { usage } = est;
  while (usage > est.quota * MAX_STORAGE_FRACTION && rest.length > 1) {
    const old = rest.pop(); usage -= old.videoBytes || old.video?.size || 0; await deleteSession(old.id);
  }
}

const MIMES = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'];
const pickMime = () => (window.MediaRecorder ? MIMES.find((m) => MediaRecorder.isTypeSupported(m)) : null);
const r1 = (v) => Math.round(v * 10) / 10;

export class Session {
  // stream: camera MediaStream, or null to record only the trace (video-file mode).
  constructor({ stream, meta }) {
    this.id = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    this.t0 = performance.now();
    this.trace = { ...meta, id: this.id, startedAt: new Date().toISOString(), events: [], frames: [] };
    this.n = 0; this.bytes = 0; this.writes = Promise.resolve();
    const mime = stream && pickMime();
    if (mime) {
      this.rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 1_500_000 });
      this.rec.ondataavailable = (e) => {
        if (!e.data.size) return;
        const i = this.n++; this.bytes += e.data.size;
        this.writes = this.writes.then(() => putChunk(this.id, i, e.data)).catch((err) => { this.saveError = err.message; });
      };
      this.rec.start(1000);
      this.trace.videoMime = mime;
    } else if (stream) this.event('note', { text: 'This browser cannot record video; saving the trace only.' });
  }
  rel(t) { return Math.round(t - this.t0); }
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
    if (this.rec && this.rec.state !== 'inactive') await new Promise((r) => { this.rec.onstop = r; this.rec.stop(); });
    await this.writes;
    const rec = {
      id: this.id, lift: this.trace.lift, startedAt: this.trace.startedAt, durationMs: this.trace.durationMs,
      videoMime: this.trace.videoMime, videoBytes: this.bytes,
      json: new Blob([JSON.stringify(this.trace)], { type: 'application/json' }),
    };
    try { await putSession(rec); await pruneSessions(); } catch (e) { rec.saveError = e.message; }
    if (this.saveError) rec.saveError = this.saveError;
    return rec;
  }
}

export async function sessionFiles(rec, which = 'all') {
  const base = `plc-${rec.lift}-${rec.id}`;
  const files = [];
  if (which !== 'data') {
    const v = await videoBlob(rec);
    if (v) files.push(new File([v], `${base}.${v.type.includes('mp4') ? 'mp4' : 'webm'}`, { type: v.type }));
  }
  if (which !== 'video') files.push(new File([rec.json], `${base}.json`, { type: 'application/json' }));
  return files;
}

// Share sheet if supported, otherwise download. Pass files already built with sessionFiles():
// iOS only opens the share sheet straight after a tap, so build them before the tap if you can.
export async function shareFiles(files, title) {
  if (navigator.canShare?.({ files })) {
    try { await navigator.share({ files, title }); return 'shared'; }
    catch (e) {
      if (e.name === 'AbortError') return 'cancelled';
      if (e.name === 'NotAllowedError') return 'retry';
    }
  }
  for (const f of files) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(f); a.download = f.name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  return 'downloaded';
}

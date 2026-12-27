import { LIFTS, DEFAULTS, pickSide, pickPerson } from './lifts.js';
import { createPose, Smoother } from './pose.js';
import { Voice } from './audio.js';
import { Session, listSessions, deleteSession, sessionFiles, shareFiles, KEEP_SESSIONS } from './session.js';

const VERSION = '0.6.0';
const $ = (s) => document.querySelector(s);
const video = $('#video'), canvas = $('#overlay'), ctx = canvas.getContext('2d');

const TIPS = {
  squat: 'Camera: side view, hip height, 3–4 m away, whole body in frame including feet.',
  bench: 'Camera: about 45° from your feet side, bench height, so shoulder, elbow and wrist are all visible.',
  deadlift: 'Camera: side view, hip height, 3–4 m away, whole body and plates in frame.',
};

// ---------- settings (persisted) ----------
const store = JSON.parse(localStorage.getItem('plc-settings') || '{}');
const S = {
  lift: store.lift || 'squat',
  model: store.model || 'lite',
  facing: store.facing || 'environment',
  voiceMode: store.voiceMode || 'speech',
  music: store.music || 'mix',
  tune: { ...DEFAULTS, ...(store.tune || {}) },
};
const save = () => localStorage.setItem('plc-settings', JSON.stringify(S));

const fmt = (k, v) => (k.endsWith('Ms') ? `${v} ms` : k.endsWith('Deg') ? `${v}°` : `${Math.round(v * 1000) / 10}%`);
function bindSettings() {
  document.querySelectorAll('input[type=range][data-key]').forEach((el) => {
    const k = el.dataset.key, out = document.querySelector(`output[data-for=${k}]`);
    el.value = S.tune[k]; out.textContent = fmt(k, S.tune[k]);
    el.oninput = () => { S.tune[k] = Number(el.value); out.textContent = fmt(k, S.tune[k]); save(); newMachine(false); };
    el.onchange = () => session?.event('setting', { key: k, value: S.tune[k] });
  });
  $('#randomize').checked = !!S.tune.randomize;
  $('#randomize').onchange = (e) => { S.tune.randomize = e.target.checked; save(); newMachine(false); session?.event('setting', { key: 'randomize', value: S.tune.randomize }); };
  for (const id of ['model', 'facing', 'voiceMode', 'music']) {
    $(`#${id}`).value = S[id];
    $(`#${id}`).onchange = async (e) => {
      S[id] = e.target.value; save(); session?.event('setting', { key: id, value: S[id] });
      if (id === 'voiceMode') voice.mode = S.voiceMode;
      if (id === 'music') voice.setMusic(S.music);
      if (running && id === 'facing') { if (session) await stopRecording(); await startCamera(); startRecording(); }
      if (running && id === 'model') { pose?.close(); pose = null; status('Loading model…'); pose = await createPose(S.model); }
    };
  }
  $('#restore').onclick = () => { S.tune = { ...DEFAULTS }; save(); bindSettings(); newMachine(false); };
}

// ---------- state ----------
const voice = new Voice(); voice.mode = S.voiceMode; voice.music = S.music;
const smoother = new Smoother(0.5);
let machine, pose, running = false, wakeLock = null, session = null, fileName = null;
let lastFrameT = 0, fpsEMA = 0, inferEMA = 0, lostSince = null;
// Who we're following: torso centre (normalized) of the lifter, and when we last saw them.
let lock = null, lockSeenT = 0, picking = false, others = [];
const LOCK_LOSE_MS = 2000; // after this long without the locked person, pick again from scratch
const clearLock = () => { lock = null; smoother.prev = null; };

function newMachine(clearLog = true) {
  if (clearLog) clearLock();
  machine = new LIFTS[S.lift](S.tune);
  if (clearLog) $('#log').innerHTML = '';
  $('#tip').textContent = TIPS[S.lift];
  if (running) status(machine.label());
}

function status(t) { $('#status').textContent = t; }
function log(text, cls = '') {
  session?.event('log', { text });
  const li = document.createElement('li');
  li.className = cls;
  li.textContent = `${new Date().toLocaleTimeString([], { hour12: false })}  ${text}`;
  $('#log').prepend(li);
}
function flash(cmd) {
  const f = $('#flash'); f.textContent = cmd.toUpperCase();
  f.classList.add('show'); requestAnimationFrame(() => requestAnimationFrame(() => f.classList.remove('show')));
}

// ---------- lift picker ----------
document.querySelectorAll('#lift button').forEach((b) => {
  b.classList.toggle('on', b.dataset.lift === S.lift);
  b.onclick = () => {
    S.lift = b.dataset.lift; save(); session?.event('lift', { lift: S.lift });
    document.querySelectorAll('#lift button').forEach((x) => x.classList.toggle('on', x === b));
    newMachine();
  };
});

// ---------- camera / wake lock ----------
async function startCamera() {
  video.srcObject?.getTracks().forEach((t) => t.stop());
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: S.facing, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
  });
  video.srcObject = stream;
  await video.play();
  $('.stage').classList.toggle('mirror', S.facing === 'user');
}

async function keepAwake() {
  try {
    if ('wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
      return true;
    }
  } catch {}
  log('Screen wake lock unavailable. Set Auto-Lock to Never (iOS Settings → Display) or keep tapping the screen.');
  return false;
}
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && running) {
    await keepAwake();
    await voice.ctx?.resume();
  }
});

// ---------- main loop ----------
function draw(lm, sideInfo) {
  canvas.width = video.videoWidth; canvas.height = video.videoHeight;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  // Other people (spotters, passers-by) as faint dots, so you can see they're being ignored.
  ctx.fillStyle = 'rgba(255,255,255,.35)';
  for (const o of others) for (const i of [11, 12, 23, 24]) {
    ctx.beginPath(); ctx.arc(o[i].x * canvas.width, o[i].y * canvas.height, 6, 0, 7); ctx.fill();
  }
  if (!lm || !sideInfo) return;
  const p = sideInfo.pts;
  const chain = S.lift === 'bench' ? ['shoulder', 'elbow', 'wrist'] : ['shoulder', 'hip', 'knee', 'ankle'];
  ctx.lineWidth = Math.max(4, canvas.width / 200); ctx.lineCap = 'round';
  ctx.strokeStyle = sideInfo.ok ? '#43a047' : '#e53935';
  ctx.beginPath(); chain.forEach((k, i) => (i ? ctx.lineTo(p[k].x, p[k].y) : ctx.moveTo(p[k].x, p[k].y))); ctx.stroke();
  if (S.lift !== 'bench') {
    ctx.beginPath(); ctx.moveTo(p.shoulder.x, p.shoulder.y); ctx.lineTo(p.elbow.x, p.elbow.y); ctx.lineTo(p.wrist.x, p.wrist.y); ctx.stroke();
  }
  ctx.fillStyle = '#fff';
  for (const k of chain) { ctx.beginPath(); ctx.arc(p[k].x, p[k].y, ctx.lineWidth, 0, 7); ctx.fill(); }
}

let source = 'camera', loopOn = false;
const clock = (sec) => `${Math.floor(sec / 60)}:${(sec % 60).toFixed(2).padStart(5, '0')}`;

// `t` drives the state machine: camera capture time, or position in the video file.
// Using the file's own clock keeps delays correct even when playback is slowed down.
function onFrame(now, meta) {
  loopOn = false;
  if (!running) return;
  const t = source === 'file' ? (meta?.mediaTime ?? video.currentTime) * 1000 : (meta?.captureTime || now);
  if (pose && video.readyState >= 2) {
    try { analyse(now, t); } catch (err) { return poseFailed(err); }
  }
  schedule();
}

// If the pose library throws (some phones' GPUs can't run multi-person detection),
// fall back to 1 person, then to the CPU, instead of freezing on a black screen.
let recovering = false;
async function poseFailed(err) {
  console.error(err);
  if (recovering) return;
  recovering = true;
  const n = pose?.numPoses ?? 1;
  log(`Pose detection error: ${err.message}. Retrying with ${n > 1 ? 'single-person' : 'CPU'} mode.`);
  try {
    pose?.close();
    pose = null;
    status('Reloading pose model…');
    pose = await createPose(S.model, 1, n > 1 ? undefined : 'CPU');
    status(machine.label());
    recovering = false;
    schedule();
  } catch (e2) {
    status(`Pose detection failed: ${e2.message}`); log(`Pose detection failed: ${e2.message}`);
  }
}

function analyse(now, t) {
  {
    const t0 = performance.now();
    const all = pose.detect(video, now);
    inferEMA = inferEMA * 0.9 + (performance.now() - t0) * 0.1;
    if (lock && t - lockSeenT > LOCK_LOSE_MS) clearLock();
    const pick = pickPerson(all, S.lift, lock, lockSeenT === Infinity ? 0.3 : 0.2);
    if (pick.index >= 0) { lock = { x: pick.box.cx, y: pick.box.cy }; lockSeenT = t; }
    others = all.filter((_, i) => i !== pick.index);
    const lm = smoother.push(pick.index >= 0 ? all[pick.index] : null);
    const side = lm ? pickSide(lm, video.videoWidth, video.videoHeight, S.lift) : null;
    draw(lm, side);

    const evs = machine.update({ t, pts: side?.pts, ok: !!side?.ok });
    session?.frame(performance.now(), { frameT: t, ok: !!side?.ok, state: machine.state, pts: side?.pts });
    const at = source === 'file' ? `@ ${clock(t / 1000)}  ` : '';
    for (const e of evs) {
      if (e.type === 'say') { voice.say(e.cmd); flash(e.cmd); log(`${at}${e.cmd}`, 'cmd'); session?.event('say', { cmd: e.cmd, ft: Math.round(t) }); }
      if (e.type === 'status') { status(e.text); session?.event('state', { state: machine.state, ft: Math.round(t) }); }
      if (e.type === 'note') log(`${at}${e.text}`);
    }
    if (side?.ok) { if (lostSince != null) status(machine.label()); lostSince = null; }
    else if (lostSince == null) lostSince = t;
    else if (t - lostSince > 700) status("Can't see the lifter clearly. Check framing and light.");

    if (lastFrameT && now > lastFrameT) fpsEMA = fpsEMA * 0.9 + (1000 / (now - lastFrameT)) * 0.1;
    lastFrameT = now;
    $('#meta').textContent = `${fpsEMA.toFixed(0)} fps · inference ${inferEMA.toFixed(0)} ms · ${pose.delegate} · ${side?.side ?? '–'} side · state: ${machine.state}`;
  }
}
// requestVideoFrameCallback gives the real frame time and skips duplicate frames.
function schedule() {
  if (loopOn) return;
  loopOn = true;
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(onFrame);
  else requestAnimationFrame((now) => onFrame(now));
}

// ---------- buttons ----------
async function prepare() {
  await voice.unlock();                       // must happen inside a tap (iOS)
  document.querySelectorAll('[data-rec]').forEach((b) => b.classList.toggle('has', voice.hasClip(b.dataset.rec)));
  if (!pose) {
    status('Loading pose model (first time needs internet)…');
    const timeout = new Promise((_, no) => setTimeout(() => no(new Error('pose model took over 45 s to load. Check your connection and try again.')), 45000));
    pose = await Promise.race([createPose(S.model), timeout]);
  }
  const ms = voice.outputLatencyMs; $('#measured').textContent = ms ? `This device reports ~${ms} ms output latency.` : '';
}
function stop() {
  if (session) stopRecording();
  running = false; wakeLock?.release(); wakeLock = null;
  video.srcObject?.getTracks().forEach((t) => t.stop());
  video.srcObject = null;
  if (source === 'file') video.pause();
  $('#go').textContent = 'Start camera';
}
function restartAnalysis() { smoother.prev = null; lastFrameT = 0; newMachine(false); log('— analysis restarted —'); }

// Show any unexpected error instead of failing silently.
const showErr = (msg) => { status(`Error: ${msg}`); log(`Error: ${msg}`); };
window.addEventListener('error', (e) => showErr(e.message));
window.addEventListener('unhandledrejection', (e) => showErr(e.reason?.message ?? String(e.reason)));
$('#version').textContent = `v${VERSION}`;

$('#go').onclick = async () => {
  if (running && source === 'camera') { stop(); status('Stopped.'); return; }
  try {
    $('#go').disabled = true;
    if (running) stop();
    await prepare();
    source = 'camera'; video.removeAttribute('src'); video.controls = false;
    status('Starting camera…'); await startCamera();
    await keepAwake();
    running = true; newMachine(); $('#go').textContent = 'Stop camera';
    startRecording();
    schedule();
  } catch (err) {
    status(`Couldn't start: ${err.message}`); console.error(err);
  } finally { $('#go').disabled = false; }
};

// ---------- recorded footage ----------
$('#file').onchange = async (e) => {
  const f = e.target.files[0]; if (!f) return;
  try {
    if (running) stop();
    await prepare();
    source = 'file';
    if (video.src) URL.revokeObjectURL(video.src);
    video.src = URL.createObjectURL(f);
    video.controls = true; video.muted = true; video.loop = false;
    video.playbackRate = Number($('#rate').value);
    $('.stage').classList.remove('mirror');
    await new Promise((r, no) => {
      if (video.readyState >= 1) return r();
      video.onloadedmetadata = r;
      video.onerror = () => no(new Error("this phone can't play that file"));
    });
    running = true; newMachine(); fileName = f.name;
    log(`Loaded ${f.name}`);
    startRecording();
    try { await video.play(); } catch { status('Video loaded. Press play on the video to start.'); }
    schedule();
  } catch (err) { status(`Couldn't load video: ${err.message}`); console.error(err); }
  e.target.value = '';
};
$('#rate').onchange = (e) => { video.playbackRate = Number(e.target.value); };
video.addEventListener('seeked', () => { if (source === 'file' && running) restartAnalysis(); });
video.addEventListener('play', () => { if (source === 'file' && running) schedule(); });
video.addEventListener('loadedmetadata', () => {
  $('.stage').style.aspectRatio = `${video.videoWidth} / ${video.videoHeight}`;
});
$('#reset').onclick = () => { session?.event('reset', {}); newMachine(); };

// ---------- test recordings ----------
function sessionMeta() {
  return {
    app: 'platform-commands', version: VERSION, userAgent: navigator.userAgent,
    source, file: source === 'file' ? fileName : null, lift: S.lift, settings: JSON.parse(JSON.stringify(S)),
    video: { w: video.videoWidth, h: video.videoHeight }, pose: { delegate: pose?.delegate, people: pose?.numPoses, model: S.model },
  };
}
// Recording is automatic: it starts with the camera (or a loaded video) and saves when it stops.
function startRecording() {
  if (session || !running) return;
  try {
    session = new Session({ stream: source === 'camera' ? video.srcObject : null, meta: sessionMeta() });
    $('.stage').classList.toggle('recording', source === 'camera');
  } catch (e) { log(`Recording unavailable: ${e.message}`); session = null; }
}
async function stopRecording() {
  const s = session; session = null;
  $('.stage').classList.remove('recording');
  const rec = await s.stop();
  if (rec.saveError) { log(`Couldn't save this session (storage full?): ${rec.saveError}`); memSessions.push(rec); }
  else log(`Session saved (${Math.round(rec.durationMs / 1000)} s). Find it under “Saved sessions”.`);
  await renderSessions();
}
// Backgrounding the app stops the camera on iOS, so save what we have and start fresh on return.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && session) stopRecording();
  if (document.visibilityState === 'visible' && running && source === 'camera') setTimeout(startRecording, 500);
});

const memSessions = [];
const mb = (rec) => { const b = rec.videoBytes ?? rec.video?.size; return b ? `${(b / 1e6).toFixed(1)} MB` : 'data only'; };
async function renderSessions() {
  let list = [];
  try { list = await listSessions(); } catch {}
  list = [...list, ...memSessions].sort((x, y) => y.id.localeCompare(x.id));
  const ul = $('#sessionList'); ul.innerHTML = '';
  if (!list.length) ul.innerHTML = '<li class="hint">Nothing yet. Every time you start the camera, the session is saved here.</li>';
  for (const rec of list) {
    const hasVideo = !!(rec.videoBytes || rec.video);
    const li = document.createElement('li');
    li.innerHTML = `<div><b>${rec.lift}</b> · ${new Date(rec.startedAt).toLocaleString()} · ${Math.round(rec.durationMs / 1000)} s · ${mb(rec)}</div>
      <div class="row"><button data-x="all">Share all</button>${hasVideo ? '<button data-x="video">Video</button>' : ''}<button data-x="data">Data</button><button data-x="del">Delete</button></div>`;
    const ready = {}; // iOS only opens the share sheet right after a tap; if building files took too long, the next tap shares instantly
    li.querySelectorAll('button').forEach((b) => (b.onclick = async () => {
      const x = b.dataset.x;
      if (x === 'del') {
        if (!confirm('Delete this session?')) return;
        await deleteSession(rec.id).catch(() => {});
        const i = memSessions.indexOf(rec); if (i >= 0) memSessions.splice(i, 1);
        return renderSessions();
      }
      const label = b.textContent;
      b.textContent = '…';
      const files = ready[x] ?? await sessionFiles(rec, x);
      const r = await shareFiles(files, `Platform Commands ${rec.id}`);
      if (r === 'retry') { ready[x] = files; b.textContent = 'Tap again'; return; }
      delete ready[x]; b.textContent = label;
      if (r === 'downloaded') log('Downloaded. Check your Downloads or Files app.');
    }));
    ul.appendChild(li);
  }
}
renderSessions();

// ---------- pick the lifter by tapping ----------
// Arms a one-shot tap on the video, so it doesn't fight the video player's own controls.
$('#pickLifter').onclick = () => {
  picking = !picking;
  $('.stage').classList.toggle('picking', picking);
  $('#pickLifter').classList.toggle('on', picking);
  if (picking) status('Tap the lifter on the video.');
};
canvas.addEventListener('pointerdown', (e) => {
  if (!picking) return;
  const r = canvas.getBoundingClientRect();
  // Map the tap into video coordinates (object-fit: contain may letterbox; the front camera is mirrored).
  const vw = video.videoWidth || 1, vh = video.videoHeight || 1;
  const sc = Math.min(r.width / vw, r.height / vh);
  let x = (e.clientX - r.left - (r.width - vw * sc) / 2) / (vw * sc);
  const y = (e.clientY - r.top - (r.height - vh * sc) / 2) / (vh * sc);
  if ($('.stage').classList.contains('mirror')) x = 1 - x;
  lock = { x, y }; lockSeenT = Infinity; // honoured until we see them, then normal follow rules apply
  smoother.prev = null; machine.reset();
  picking = false; $('.stage').classList.remove('picking'); $('#pickLifter').classList.remove('on');
  status(machine.label()); log('Following the person you tapped.');
});
$('#testVoice').onclick = async () => {
  await voice.unlock();
  const cmds = S.lift === 'bench' ? ['Start', 'Press', 'Rack'] : S.lift === 'squat' ? ['Start', 'Rack'] : ['Down'];
  cmds.forEach((c, i) => setTimeout(() => { voice.say(c); flash(c); }, i * 1200));
};
document.querySelectorAll('[data-rec]').forEach((b) => {
  const cmd = b.dataset.rec;
  b.onclick = async () => {
    await voice.unlock();
    b.classList.add('rec-on'); b.textContent = 'Speak…';
    try { await voice.record(cmd); voice.say(cmd); } catch (e) { log(`Recording failed: ${e.message}`); }
    b.classList.remove('rec-on'); b.textContent = cmd; b.classList.toggle('has', voice.hasClip(cmd));
  };
});

bindSettings();
newMachine();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');

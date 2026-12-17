import { LIFTS, DEFAULTS, pickSide } from './lifts.js';
import { createPose, Smoother } from './pose.js';
import { Voice } from './audio.js';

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
  tune: { ...DEFAULTS, ...(store.tune || {}) },
};
const save = () => localStorage.setItem('plc-settings', JSON.stringify(S));

const fmt = (k, v) => (k.endsWith('Ms') ? `${v} ms` : k.endsWith('Deg') ? `${v}°` : `${Math.round(v * 1000) / 10}%`);
function bindSettings() {
  document.querySelectorAll('input[type=range][data-key]').forEach((el) => {
    const k = el.dataset.key, out = document.querySelector(`output[data-for=${k}]`);
    el.value = S.tune[k]; out.textContent = fmt(k, S.tune[k]);
    el.oninput = () => { S.tune[k] = Number(el.value); out.textContent = fmt(k, S.tune[k]); save(); newMachine(false); };
  });
  $('#randomize').checked = !!S.tune.randomize;
  $('#randomize').onchange = (e) => { S.tune.randomize = e.target.checked; save(); newMachine(false); };
  for (const id of ['model', 'facing', 'voiceMode']) {
    $(`#${id}`).value = S[id];
    $(`#${id}`).onchange = async (e) => {
      S[id] = e.target.value; save();
      if (id === 'voiceMode') voice.mode = S.voiceMode;
      if (running && id === 'facing') await startCamera();
      if (running && id === 'model') { pose?.close(); pose = null; status('Loading model…'); pose = await createPose(S.model); }
    };
  }
  $('#restore').onclick = () => { S.tune = { ...DEFAULTS }; save(); bindSettings(); newMachine(false); };
}

// ---------- state ----------
const voice = new Voice(); voice.mode = S.voiceMode;
const smoother = new Smoother(0.5);
let machine, pose, running = false, wakeLock = null;
let lastFrameT = 0, fpsEMA = 0, inferEMA = 0, lostSince = null;

function newMachine(clearLog = true) {
  machine = new LIFTS[S.lift](S.tune);
  if (clearLog) $('#log').innerHTML = '';
  $('#tip').textContent = TIPS[S.lift];
  if (running) status(machine.label());
}

function status(t) { $('#status').textContent = t; }
function log(text, cls = '') {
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
    S.lift = b.dataset.lift; save();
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

function onFrame(now) {
  if (!running) return;
  if (pose && video.readyState >= 2) {
    const t0 = performance.now();
    const raw = pose.detect(video, now);
    inferEMA = inferEMA * 0.9 + (performance.now() - t0) * 0.1;
    const lm = smoother.push(raw);
    const side = lm ? pickSide(lm, video.videoWidth, video.videoHeight, S.lift) : null;
    draw(lm, side);

    // Use the frame's time, so delays are measured from what the camera saw.
    const evs = machine.update({ t: now, pts: side?.pts, ok: !!side?.ok });
    for (const e of evs) {
      if (e.type === 'say') { voice.say(e.cmd); flash(e.cmd); log(e.cmd, 'cmd'); }
      if (e.type === 'status') status(e.text);
      if (e.type === 'note') log(e.text);
    }
    if (side?.ok) { if (lostSince != null) status(machine.label()); lostSince = null; }
    else if (lostSince == null) lostSince = now;
    else if (now - lostSince > 700) status("Can't see you clearly. Check framing and light.");

    if (lastFrameT) fpsEMA = fpsEMA * 0.9 + (1000 / (now - lastFrameT)) * 0.1;
    lastFrameT = now;
    $('#meta').textContent = `${fpsEMA.toFixed(0)} fps · inference ${inferEMA.toFixed(0)} ms · ${pose.delegate} · ${side?.side ?? '–'} side · state: ${machine.state}`;
  }
  schedule();
}
// requestVideoFrameCallback gives the real capture time and skips duplicate frames.
function schedule() {
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback((now, meta) => onFrame(meta.captureTime || now));
  else requestAnimationFrame(onFrame);
}

// ---------- buttons ----------
$('#go').onclick = async () => {
  if (running) {
    running = false; wakeLock?.release(); wakeLock = null;
    video.srcObject?.getTracks().forEach((t) => t.stop());
    $('#go').textContent = 'Go'; status('Stopped.');
    return;
  }
  try {
    $('#go').disabled = true;
    await voice.unlock();                       // must happen inside this tap (iOS)
    document.querySelectorAll('[data-rec]').forEach((b) => b.classList.toggle('has', voice.hasClip(b.dataset.rec)));
    status('Starting camera…'); await startCamera();
    await keepAwake();
    if (!pose) { status('Loading pose model (first time needs internet)…'); pose = await createPose(S.model); }
    running = true; newMachine(); $('#go').textContent = 'Stop';
    const ms = voice.outputLatencyMs; $('#measured').textContent = ms ? `This device reports ~${ms} ms output latency.` : '';
    schedule();
  } catch (err) {
    status(`Couldn't start: ${err.message}`); console.error(err);
  } finally { $('#go').disabled = false; }
};
$('#reset').onclick = () => newMachine();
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

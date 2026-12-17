// Lift state machines. Pure logic: no DOM, no camera, no audio.
// Input each frame: { t (ms), pts: {shoulder, elbow, wrist, hip, knee, ankle} in pixels (y down), ok: bool }
// Output: array of events: {type:'say', cmd} | {type:'status', text} | {type:'note', text}

export const DEFAULTS = {
  confirmMs: 300,         // how long you must be still before a command can be scheduled
  stillThresh: 0.035,     // max movement (fraction of body scale) that still counts as "still"
  pauseThresh: 0.03,      // bench: movement allowed during the chest pause
  pauseConfirmMs: 150,    // bench: how long the bar must be still on the chest
  audioLatencyMs: 120,    // fire this much early to offset speaker/Bluetooth lag
  startDelayMs: 700,      // squat/bench: after you settle, wait this long, then "Start"
  pressDelayMs: 400,      // bench: after the bar stops on the chest, wait this long, then "Press"
  rackDelayMs: 500,       // squat/bench: after lockout, wait this long, then "Rack"
  downDelayMs: 500,       // deadlift: after lockout, wait this long, then "Down"
  lockKneeDeg: 160,
  lockHipDeg: 160,
  lockElbowDeg: 150,
  dlSetMs: 500,           // deadlift: how long you must hold your start position (hinged, hands at the bar) before a pull counts
  rearmMs: 4000,          // after an attempt finishes, re-arm for the next set after this long
  randomize: false,       // vary delays ±30% so you can't anticipate the call
};

export const deg = (a, b, c) => {
  const v1x = a.x - b.x, v1y = a.y - b.y, v2x = c.x - b.x, v2y = c.y - b.y;
  const d = Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y);
  if (!d) return 180;
  return (Math.acos(Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / d))) * 180) / Math.PI;
};
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// Tracks how long a set of points has been continuously still.
export class Stillness {
  constructor(keepMs = 3000) { this.h = []; this.keepMs = keepMs; }
  push(t, pts) {
    this.h.push({ t, pts });
    while (this.h.length && t - this.h[0].t > this.keepMs) this.h.shift();
  }
  // Earliest time from which every sample up to now stays within `tol` (px) range on x and y.
  stillSince(tol) {
    const h = this.h;
    if (!h.length) return null;
    const n = h[0].pts.length;
    const mn = Array.from({ length: n }, () => ({ x: Infinity, y: Infinity }));
    const mx = Array.from({ length: n }, () => ({ x: -Infinity, y: -Infinity }));
    let since = h[h.length - 1].t;
    for (let i = h.length - 1; i >= 0; i--) {
      for (let k = 0; k < n; k++) {
        const p = h[i].pts[k];
        mn[k].x = Math.min(mn[k].x, p.x); mn[k].y = Math.min(mn[k].y, p.y);
        mx[k].x = Math.max(mx[k].x, p.x); mx[k].y = Math.max(mx[k].y, p.y);
        if (mx[k].x - mn[k].x > tol || mx[k].y - mn[k].y > tol) { this.broke = true; return since; }
      }
      since = h[i].t;
    }
    this.broke = false;
    return since;
  }
  clear() { this.h = []; }
}

class Base {
  constructor(settings = {}) {
    this.s = { ...DEFAULTS, ...settings };
    this.still = new Stillness();
    this.scale = null;
    this.reset();
  }
  reset() {
    this.state = 'setup';
    this.moved = false;
    this.pending = null;
    this.doneAt = null;
    this.still.clear();
    this.flags = {};
  }
  updateScale(v) { this.scale = this.scale == null ? v : this.scale * 0.9 + v * 0.1; }
  // Schedule a command for `at` ms; fire when now >= at - audio latency.
  // `since` = when you became still; `key` = which delay setting applies.
  schedule(cmd, since, key, next) {
    if (this.pending) return;
    const j = this.s.randomize ? 1 + (Math.random() - 0.5) * 0.6 : 1;
    this.pending = { cmd, at: since + this.s[key] * j, next };
  }
  cancel() { this.pending = null; }
  tickPending(t, out) {
    if (this.pending && t >= this.pending.at - this.s.audioLatencyMs) {
      out.push({ type: 'say', cmd: this.pending.cmd });
      const nx = this.pending.next;
      this.pending = null;
      this.enter(nx, t, out);
    }
  }
  enter(state, t, out) {
    this.state = state;
    if (state === 'done') this.doneAt = t;
    out.push({ type: 'status', text: this.label() });
  }
  stillFor(t, tolFrac) {
    const since = this.still.stillSince(tolFrac * this.scale);
    if (since == null) return { since: t, dur: 0, moving: false };
    // "moving" = motion seen in the last moment (not just a short history).
    return { since, dur: t - since, moving: this.still.broke && t - since < 100 };
  }
  update(f) {
    const out = [];
    if (!f.ok) { this.cancel(); this.still.clear(); out.push({ type: 'lost' }); return out; }
    this.step(f, out);
    this.tickPending(f.t, out);
    if (this.state === 'done' && f.t - this.doneAt > this.s.rearmMs) {
      this.reset();
      out.push({ type: 'status', text: this.label() });
    }
    return out;
  }
}

export class Squat extends Base {
  label() {
    return {
      setup: 'Walk out and settle. Waiting for stillness.',
      waitDescent: 'Squat when ready.',
      down: 'Descending…', up: 'Driving up…', done: 'Racked. Re-arming soon.',
    }[this.state];
  }
  step({ t, pts: p }, out) {
    const torso = dist(p.shoulder, p.hip);
    this.updateScale(torso);
    this.still.push(t, [p.shoulder, p.hip]);
    const knee = deg(p.hip, p.knee, p.ankle), hip = deg(p.shoulder, p.hip, p.knee);
    const standing = knee >= this.s.lockKneeDeg && hip >= this.s.lockHipDeg;
    const st = this.stillFor(t, this.s.stillThresh);
    if (st.moving) this.moved = true;

    switch (this.state) {
      case 'setup':
        if (this.moved && standing && st.dur >= this.s.confirmMs) {
          this.standY = p.hip.y;
          this.schedule('Start', st.since, 'startDelayMs', 'waitDescent');
        } else if (this.pending) this.cancel();
        break;
      case 'waitDescent':
        if (p.hip.y - this.standY > 0.15 * this.scale) { this.bottom = p.hip.y; this.enter('down', t, out); }
        break;
      case 'down':
        this.bottom = Math.max(this.bottom, p.hip.y);
        if (p.hip.y >= p.knee.y) this.flags.depth = true;
        if (p.hip.y < this.bottom - 0.08 * this.scale) {
          out.push({ type: 'note', text: this.flags.depth ? 'Hip crease looked below knee (rough estimate).' : 'Depth looked high (rough estimate — camera angle matters).' });
          this.enter('up', t, out);
        }
        break;
      case 'up':
        if (standing && st.dur >= this.s.confirmMs) this.schedule('Rack', st.since, 'rackDelayMs', 'done');
        else if (this.pending) this.cancel();
        break;
    }
  }
}

export class Bench extends Base {
  label() {
    return {
      setup: 'Unrack and lock out. Waiting for stillness.',
      waitDescent: 'Lower the bar when ready.',
      descending: 'Lowering… waiting for the pause.',
      pressing: 'Pressing…', done: 'Racked. Re-arming soon.',
    }[this.state];
  }
  step({ t, pts: p }, out) {
    const arm = dist(p.shoulder, p.elbow) + dist(p.elbow, p.wrist);
    this.updateScale(arm);
    this.still.push(t, [p.wrist]);
    const elbow = deg(p.shoulder, p.elbow, p.wrist);
    const locked = elbow >= this.s.lockElbowDeg && p.wrist.y < p.shoulder.y;
    const st = this.stillFor(t, this.s.stillThresh);
    if (st.moving) this.moved = true;

    switch (this.state) {
      case 'setup':
        if (this.moved && locked && st.dur >= this.s.confirmMs) {
          this.lockY = p.wrist.y;
          this.schedule('Start', st.since, 'startDelayMs', 'waitDescent');
        } else if (this.pending) this.cancel();
        break;
      case 'waitDescent':
        if (p.wrist.y - this.lockY > 0.2 * this.scale) { this.bottom = p.wrist.y; this.enter('descending', t, out); }
        break;
      case 'descending': {
        this.bottom = Math.max(this.bottom, p.wrist.y);
        const deep = p.wrist.y - this.lockY > 0.35 * this.scale;
        const pause = this.stillFor(t, this.s.pauseThresh);
        if (p.wrist.y < this.bottom - 0.08 * this.scale) {
          // Bar is going back up before the command was given.
          this.cancel();
          out.push({ type: 'note', text: 'Pressed before the "Press" command.' });
          this.enter('pressing', t, out);
        } else if (deep && pause.dur >= this.s.pauseConfirmMs) {
          this.schedule('Press', pause.since, 'pressDelayMs', 'pressing');
        } else if (this.pending && pause.dur < this.s.pauseConfirmMs) this.cancel();
        break;
      }
      case 'pressing':
        if (locked && st.dur >= this.s.confirmMs) this.schedule('Rack', st.since, 'rackDelayMs', 'done');
        else if (this.pending) this.cancel();
        break;
    }
  }
}

export class Deadlift extends Base {
  label() {
    return {
      setup: 'Set up on the bar.', set: 'Set. Pull when ready.',
      pulling: 'Pulling…', done: 'Down. Re-arming soon.',
    }[this.state];
  }
  step({ t, pts: p }, out) {
    const torso = dist(p.shoulder, p.hip);
    this.updateScale(torso);
    this.still.push(t, [p.shoulder, p.hip]);
    const knee = deg(p.hip, p.knee, p.ankle), hip = deg(p.shoulder, p.hip, p.knee);
    const st = this.stillFor(t, this.s.stillThresh);
    // Start position: hips hinged AND hands down at the bar (wrists level with or below the knees).
    // Bending over to fix a belt, chalk up or grab something keeps the hands high or doesn't hold still.
    const hinged = hip < 120 && p.wrist.y > p.knee.y - 0.15 * this.scale;

    switch (this.state) {
      case 'setup':
        // A pull only counts after you hold the start position for dlSetMs.
        if (hinged && st.dur >= this.s.dlSetMs) {
          this.setY = p.shoulder.y;
          this.enter('set', t, out);
        }
        break;
      case 'set':
        if (hinged) this.setY = Math.max(this.setY, p.shoulder.y);
        if (this.setY - p.shoulder.y > 0.25 * this.scale) {
          this.pullT = t;
          this.enter('pulling', t, out);
        }
        break;
      case 'pulling': {
        const locked = knee >= this.s.lockKneeDeg && hip >= this.s.lockHipDeg + 5;
        if (locked && st.dur >= this.s.confirmMs) this.schedule('Down', st.since, 'downDelayMs', 'done');
        else if (this.pending) this.cancel();
        // Bar went back to the floor before lockout: a missed pull, not a completed one.
        if (!this.pending && hinged && p.shoulder.y > this.setY - 0.1 * this.scale && t - this.pullT > 500) {
          out.push({ type: 'note', text: 'Bar went back down before lockout.' });
          this.enter('setup', t, out);
        }
        break;
      }
    }
  }
}

export const LIFTS = { squat: Squat, bench: Bench, deadlift: Deadlift };

// MediaPipe Pose landmark indices (left, right).
const IDX = { shoulder: [11, 12], elbow: [13, 14], wrist: [15, 16], hip: [23, 24], knee: [25, 26], ankle: [27, 28] };

// Pick the side of the body facing the camera and convert to pixels.
export function pickSide(lm, w, h, lift, minVis = 0.5) {
  const keys = lift === 'bench' ? ['shoulder', 'elbow', 'wrist'] : ['shoulder', 'hip', 'knee', 'ankle'];
  const vis = (s) => keys.reduce((a, k) => a + (lm[IDX[k][s]].visibility ?? 1), 0) / keys.length;
  const side = vis(0) >= vis(1) ? 0 : 1;
  const pts = {};
  for (const k in IDX) { const l = lm[IDX[k][side]]; pts[k] = { x: l.x * w, y: l.y * h }; }
  return { pts, ok: vis(side) >= minVis, side: side ? 'right' : 'left' };
}

// ---------- choosing which person is the lifter ----------
// Landmarks are normalized (0..1). Returns a summary used for picking and following one person.
export function personBox(lm, minVis = 0.5) {
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0, n = 0;
  for (const p of lm) {
    if ((p.visibility ?? 1) < minVis) continue;
    x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); n++;
  }
  if (n < 4) return null;
  const mid = (a, b) => ({ x: (lm[a].x + lm[b].x) / 2, y: (lm[a].y + lm[b].y) / 2 });
  const sh = mid(11, 12), hp = mid(23, 24);
  const dx = Math.abs(sh.x - hp.x), dy = Math.abs(sh.y - hp.y);
  return {
    cx: (sh.x + hp.x) / 2, cy: (sh.y + hp.y) / 2,   // torso centre: steadier than the box when arms move
    area: (x1 - x0) * (y1 - y0),
    lying: dx + dy ? dx / (dx + dy) : 0,            // 1 = torso horizontal, 0 = upright
  };
}

// Pick the lifter among several detected people.
// `lock` = {x, y} torso centre we are following (from the last frame or a tap), or null.
// With a lock: the nearest person within `radius`, else -1 (keep waiting rather than jump to someone else).
// Without: the biggest, most central person; on bench, strongly prefer someone lying down over a standing spotter.
export function pickPerson(poses, lift, lock = null, radius = 0.2) {
  const boxes = poses.map((lm) => personBox(lm));
  let best = -1, bestScore = -Infinity;
  boxes.forEach((b, i) => {
    if (!b) return;
    let score;
    if (lock) {
      const d = Math.hypot(b.cx - lock.x, b.cy - lock.y);
      if (d > radius) return;
      score = -d;
    } else {
      score = b.area * (1.2 - Math.abs(b.cx - 0.5));
      if (lift === 'bench') score *= 0.2 + 2 * b.lying;
    }
    if (score > bestScore) { bestScore = score; best = i; }
  });
  return { index: best, box: best >= 0 ? boxes[best] : null };
}

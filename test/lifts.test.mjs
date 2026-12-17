// Run: node --test test/
// Feeds synthetic skeletons at 30 fps through each state machine and checks command timing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Squat, Bench, Deadlift, DEFAULTS } from '../js/lifts.js';

const FPS = 30, DT = 1000 / FPS;
const jitter = (seed) => () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 2; // ±1 px

function run(machine, phases) {
  const rnd = jitter(7);
  const said = [], notes = [];
  let t = 0;
  for (const [ms, poseAt] of phases) {
    for (let e = 0; e < ms; e += DT, t += DT) {
      const pts = poseAt(e / ms);
      for (const k in pts) pts[k] = { x: pts[k].x + rnd(), y: pts[k].y + rnd() };
      for (const ev of machine.update({ t, pts, ok: true })) {
        if (ev.type === 'say') said.push({ cmd: ev.cmd, t });
        if (ev.type === 'note') notes.push(ev.text);
      }
    }
  }
  return { said, notes };
}

// Side-view squatter. d=0 standing, d=1 below parallel. dx shifts the whole body (walkout).
const squatPose = (d, dx = 0) => ({
  ankle: { x: dx, y: 900 },
  knee: { x: dx + 90 * d, y: 700 + 15 * d },
  hip: { x: dx - 170 * d, y: 500 + 225 * d },
  shoulder: { x: dx - 170 * d + 120 * d, y: 300 + 225 * d + 60 * d },
  elbow: { x: dx, y: 400 }, wrist: { x: dx, y: 300 },
});
const hold = (f) => () => f;

test('squat: Start after walkout+settle, Rack after lockout', () => {
  const m = new Squat();
  const { said, notes } = run(m, [
    [800, (u) => squatPose(0, 200 * u)],        // walkout
    [1500, hold(squatPose(0, 200))],            // settle
    [900, (u) => squatPose(u, 200)],            // descend
    [900, (u) => squatPose(1 - u, 200)],        // ascend
    [1500, hold(squatPose(0, 200))],            // lockout
  ]);
  assert.deepEqual(said.map((s) => s.cmd), ['Start', 'Rack']);
  // Start fires ~ startDelay - audio latency after settling at t=800.
  const expect = 800 + DEFAULTS.startDelayMs - DEFAULTS.audioLatencyMs;
  assert.ok(Math.abs(said[0].t - expect) < 2 * DT, `Start at ${said[0].t}, expected ~${expect}`);
  assert.match(notes[0], /below knee/);
});

test('squat: no Start without walkout (standing still in the rack)', () => {
  const m = new Squat();
  const { said } = run(m, [[3000, hold(squatPose(0))]]);
  assert.deepEqual(said, []);
});

test('squat: fidgeting cancels a pending Start', () => {
  const m = new Squat({ startDelayMs: 1200 });
  const { said } = run(m, [
    [600, (u) => squatPose(0, 200 * u)],
    [500, hold(squatPose(0, 200))],             // still 500ms: scheduled but not fired
    [300, (u) => squatPose(0, 200 + 60 * u)],   // shuffle feet
    [100, hold(squatPose(0, 260))],
  ]);
  assert.deepEqual(said, []);
});

// Bench at 45°: shoulder fixed, d=0 locked out, d=1 bar on chest.
const benchPose = (d, lift = 0) => ({
  shoulder: { x: 500, y: 600 },
  elbow: { x: 500 + 160 * d, y: 450 + 230 * d },
  wrist: { x: 500 + 40 * d, y: 300 + 300 * d - lift },
  hip: { x: 800, y: 620 }, knee: { x: 950, y: 600 }, ankle: { x: 1000, y: 800 },
});

test('bench: Start, Press after chest pause, Rack', () => {
  const m = new Bench();
  const { said } = run(m, [
    [600, (u) => benchPose(0, 80 * (1 - u))],   // handoff
    [1500, hold(benchPose(0))],
    [1000, (u) => benchPose(u)],
    [900, hold(benchPose(1))],                  // pause on chest
    [800, (u) => benchPose(1 - u)],
    [1500, hold(benchPose(0))],
  ]);
  assert.deepEqual(said.map((s) => s.cmd), ['Start', 'Press', 'Rack']);
  const press = said[1].t, chest = 600 + 1500 + 1000;
  const expect = chest + DEFAULTS.pressDelayMs - DEFAULTS.audioLatencyMs;
  assert.ok(Math.abs(press - expect) < 3 * DT, `Press at ${press}, expected ~${expect}`);
});

test('bench: touch-and-go gets flagged, no Press', () => {
  const m = new Bench();
  const { said, notes } = run(m, [
    [600, (u) => benchPose(0, 80 * (1 - u))],
    [1500, hold(benchPose(0))],
    [1000, (u) => benchPose(u)],
    [800, (u) => benchPose(1 - u)],
    [1500, hold(benchPose(0))],
  ]);
  assert.deepEqual(said.map((s) => s.cmd), ['Start', 'Rack']);
  assert.match(notes[0], /before the "Press"/);
});

// Deadlift side view: d=1 set position at the floor, d=0 locked out.
const dlPose = (d) => ({
  ankle: { x: 0, y: 900 },
  knee: { x: 60 * d, y: 700 + 20 * d },
  hip: { x: -150 * d, y: 500 + 160 * d },
  shoulder: { x: -150 * d + 200 * d, y: 300 + 160 * d + 120 * d },
  elbow: { x: 0, y: 450 }, wrist: { x: 0, y: 600 },
});

test('deadlift: Down after lockout, not while setting up', () => {
  const m = new Deadlift();
  const { said } = run(m, [
    [1500, hold(dlPose(1))],
    [1200, (u) => dlPose(1 - u)],
    [1500, hold(dlPose(0))],
  ]);
  assert.deepEqual(said.map((s) => s.cmd), ['Down']);
  const expect = 2700 + DEFAULTS.downDelayMs - DEFAULTS.audioLatencyMs;
  assert.ok(Math.abs(said[0].t - expect) < 3 * DT, `Down at ${said[0].t}, expected ~${expect}`);
});

test('losing the lifter cancels a pending command', () => {
  const m = new Squat({ startDelayMs: 1500 });
  run(m, [[600, (u) => squatPose(0, 200 * u)], [600, hold(squatPose(0, 200))]]);
  assert.ok(m.pending);
  m.update({ t: 99999, ok: false });
  assert.equal(m.pending, null);
});

#!/usr/bin/env node
// Re-run the lift detection on a saved test's data file, optionally with changed settings.
// Usage: node tools/replay.mjs plc-squat-....json [key=value ...]
//   e.g. node tools/replay.mjs test.json startDelayMs=900 stillThresh=0.05
// Prints the commands the app called during the test next to what the replay calls.
import { readFileSync } from 'node:fs';
import { LIFTS } from '../js/lifts.js';

const [file, ...overrides] = process.argv.slice(2);
if (!file) { console.error('usage: replay.mjs <trace.json> [key=value ...]'); process.exit(2); }
const tr = JSON.parse(readFileSync(file, 'utf8'));
const tune = { ...tr.settings.tune };
for (const o of overrides) { const [k, v] = o.split('='); tune[k] = v === 'true' ? true : v === 'false' ? false : Number(v); }
const lift = tr.events.findLast?.((e) => e.type === 'lift')?.lift ?? tr.lift;
const m = new LIFTS[lift](tune);
const sec = (ms) => (ms / 1000).toFixed(2).padStart(7);

console.log(`${tr.id}  ${lift}  ${tr.frames.length} frames  ${tr.source}${tr.file ? ' ' + tr.file : ''}  v${tr.version}`);
console.log('\nRecorded during the test:');
for (const e of tr.events) if (['say', 'reset', 'lift', 'setting'].includes(e.type))
  console.log(`  ${sec(e.t)}s  ${e.type === 'say' ? e.cmd : `${e.type} ${e.key ?? e.lift ?? ''}${e.value !== undefined ? '=' + e.value : ''}`}`);

console.log(`\nReplay${overrides.length ? ' with ' + overrides.join(' ') : ''}:`);
let prev = '';
for (const f of tr.frames) {
  const pts = f.p && Object.fromEntries(Object.entries(f.p).map(([k, [x, y]]) => [k, { x, y }]));
  for (const ev of m.update({ t: f.ft, pts, ok: !!f.ok && !!pts })) {
    if (ev.type === 'say') console.log(`  ${sec(f.t)}s  ${ev.cmd}`);
    if (ev.type === 'note') console.log(`  ${sec(f.t)}s  (${ev.text})`);
  }
  if (m.state !== prev) { console.log(`  ${sec(f.t)}s    state → ${m.state}`); prev = m.state; }
}

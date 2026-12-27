# Platform Commands

A free, open-source web app that calls powerlifting meet commands into your headphones while you train alone. Your phone's camera watches you, a pose model running **on the phone** tracks your joints, and the app says:

| Lift | Commands |
|---|---|
| Squat | **Start** (after walkout, when you're still and locked out) → **Rack** (after lockout) |
| Bench | **Start** (arms locked, still) → **Press** (bar paused on chest) → **Rack** (after lockout) |
| Deadlift | **Down** (hips and knees locked, still) |

> **Practice tool, not a referee.** Pose estimates can be wrong. Use safeties or spotters. Never rely on this app to keep you safe under a bar.

## Is the AI free and local?

Yes. It uses [MediaPipe Pose Landmarker](https://ai.google.dev/edge/mediapipe/solutions/vision/pose_landmarker) (Apache-2.0), which runs inside the browser with WebAssembly and the phone's GPU. No video leaves the phone, there's no server, no account, and no API cost. After the first load, the service worker caches the app, the library and the model (~6 MB), so it works in a gym with no signal.

## Run it

Camera access needs HTTPS (or `localhost`).

```bash
npm run serve          # http://localhost:8080 on your computer
npm test               # state-machine tests (Node 20+)
npm run vendor         # optional: self-host the MediaPipe library instead of using the CDN
```

To use it on your phone, host the folder on any static HTTPS host (GitHub Pages works, free). Open it in Safari or Chrome, then **Add to Home Screen** so it runs full-screen.

## Test with recorded footage

Tap **Test with a video** and pick an old lifting clip. The app runs the same detection on it, plays the commands out loud, and logs the video time of each call (for example `@ 0:04.32  Start`) so you can compare against the real calls in the footage. Seeking restarts the analysis. If the fps readout drops below about 15, use 0.5× playback; timing stays right because it follows the video's own clock, not the wall clock. Squat and deadlift clips work best filmed from the side, bench from about 45°.

## Saved sessions (automatic)

Every time the camera runs, the app saves the session on the phone automatically; there's nothing to press. A red **● REC** badge shows while it's recording. Each session has:

- the camera video (MP4 on iPhone, no microphone audio, about 11 MB per minute), and
- a data file (`.json`) with the app version, every setting, each setting you changed mid-session, every command and state change, and the joint positions for every frame.

Find them under **Saved sessions**. The newest 15 are kept and older ones are deleted automatically to save space. **Share all** opens the share sheet (AirDrop, Files, Messages); **Video** alone offers Save Video to Photos. A loaded test video saves the data file only.

The data file alone is enough to replay the detection on a computer with different settings:

```bash
node tools/replay.mjs plc-squat-2026-12-22T18-30-00.json startDelayMs=900 stillThresh=0.05
```

## Setup at the gym

1. Pick the lift at the top.
2. Place the phone:
   - **Squat / deadlift:** side view, about hip height, 3–4 m away, whole body including feet in frame.
   - **Bench:** about 45° from your feet side, at bench height, so shoulder, elbow and wrist are visible.
3. Connect headphones, tap **Start camera** (this unlocks audio and the camera), then **Test voice**.
4. Lift. The green line on screen means it can see you; red means it can't.

The app re-arms itself a few seconds after each attempt.

## How it decides

Each lift is a small state machine (`js/lifts.js`) fed with smoothed joint positions:

- **Stillness:** the app tracks how long your shoulder and hip (or the wrist, for bench) have stayed inside a small box, sized relative to your torso or arm length so distance from the camera doesn't matter.
- **Lockout:** knee and hip angles (squat/deadlift) or elbow angle (bench) above a threshold.
- **Squat walkout:** "Start" needs you to have moved first, so standing still in the rack won't trigger it.
- **Bench pause:** "Press" needs the bar well below lockout *and* the wrists still for a short window. If the bar goes up before "Press", the log says so.
- **Deadlift:** "Down" only comes after the app saw you hold your start position (hips hinged, hands down at the bar) for the "Deadlift setup hold" time, and then rise to lockout. Bending over to fix a belt or chalk up doesn't count as a pull. If the bar goes back to the floor before lockout, it re-arms for the next pull.
- **Who is the lifter:** the app looks for up to 3 people and follows one. It starts with the biggest, most central person (on bench, someone lying down beats a standing spotter), then sticks with them. If it's following the wrong person, tap **Pick lifter** and then tap the lifter. Other people show as faint dots.

If you move before a pending command fires, it's cancelled.

## Latency

- **Delays are measured from when you actually became still**, using the camera frame's timestamp, not from when the phone finished processing. So a slow phone doesn't make the commands late; it only limits how short a delay can be.
- **Headphone lag compensation** fires commands early by a set amount. Wired is about 0–30 ms; Bluetooth/AirPods about 120–250 ms.
- **Voice options**, fastest first: your own recorded clips (Settings → Record clips), beeps, then built-in speech (can lag 100–400 ms on iOS).
- A near-silent tone keeps Bluetooth headphones awake so the first syllable isn't clipped.

## iOS notes

- Audio has to be unlocked by a tap, which is why there are **Start camera** and **Test with a video** buttons.
- The app asks iOS to treat audio as "playback", so the silent switch doesn't mute it (Safari 17+).
- It requests a **Screen Wake Lock** and asks again when you come back to the app. Home Screen apps need iOS 18.4 or later for this. If the screen still sleeps, set Settings → Display & Brightness → Auto-Lock → Never while training.
- Camera only works while the app is on screen.

## Files

```
index.html, styles.css     UI
js/app.js                  camera, loop, UI wiring, wake lock
js/pose.js                 MediaPipe loader + smoothing
js/lifts.js                state machines (pure, tested)
js/audio.js                speech / beeps / recorded clips, iOS audio unlock
sw.js, manifest.webmanifest   offline PWA
test/lifts.test.mjs        synthetic-skeleton tests
```

## License

MIT for this app. MediaPipe is Apache-2.0.

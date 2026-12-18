// On-device pose estimation with MediaPipe Pose Landmarker (Apache-2.0).
// Runs entirely in the browser (WebAssembly + WebGL). No frames leave the phone.
// The library and model are fetched once and then cached by the service worker for offline use.
const VER = '1.4.0';
const CDN = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VER}`;
const MODELS = {
  lite: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task',
  full: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/latest/pose_landmarker_full.task',
};

// Self-hosting: run `npm run vendor` to copy the library into ./vendor and the app uses it instead of the CDN.
const LOCAL = new URL('../vendor/tasks-vision', import.meta.url).href;
async function base() {
  try { if ((await fetch(`${LOCAL}/vision_bundle.mjs`, { method: 'HEAD' })).ok) return LOCAL; } catch {}
  return CDN;
}

export async function createPose(model = 'lite', numPoses = 3, only) {
  const root = await base();
  const { FilesetResolver, PoseLandmarker } = await import(`${root}/vision_bundle.mjs`);
  const fileset = await FilesetResolver.forVisionTasks(`${root}/wasm`);
  const make = (delegate) => PoseLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: MODELS[model], delegate },
    runningMode: 'VIDEO', numPoses, // several people so we can follow the lifter, not a spotter
    minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5, minTrackingConfidence: 0.5,
  });
  let lm, delegate = 'GPU';
  if (only === 'CPU') { delegate = 'CPU'; lm = await make('CPU'); }
  else try { lm = await make('GPU'); } catch { delegate = 'CPU'; lm = await make('CPU'); }
  let last = -1;
  return {
    delegate, numPoses,
    // Returns every detected person's landmarks (possibly empty).
    detect(video, t) {
      const ts = Math.max(Math.round(t), last + 1); last = ts; // timestamps must increase
      return lm.detectForVideo(video, ts).landmarks ?? [];
    },
    close: () => lm.close(),
  };
}

// Exponential smoothing on landmarks to calm jitter without much lag.
export class Smoother {
  constructor(alpha = 0.5) { this.a = alpha; this.prev = null; }
  push(lm) {
    if (!lm) { this.prev = null; return null; }
    if (!this.prev) return (this.prev = lm.map((p) => ({ ...p })));
    const a = this.a;
    this.prev = lm.map((p, i) => {
      const q = this.prev[i];
      return { x: q.x + a * (p.x - q.x), y: q.y + a * (p.y - q.y), z: p.z, visibility: p.visibility };
    });
    return this.prev;
  }
}

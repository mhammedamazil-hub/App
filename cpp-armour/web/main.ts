// cpp-armour web shell: camera -> MediaPipe (Tasks Vision WASM, Google's
// C++ core) -> C++ tracker/OpenCV module (Emscripten) -> the proven
// three.js ArmourRig from the main app. If the C++ module fails to load, a
// compact JS fallback smoother keeps the 3D alive.
//
// Startup is staged and fault-tolerant (the first version of this shell hung
// forever on "Starting camera…" whenever any single await stalled): the
// camera preview starts immediately, every heavy step runs under a timeout
// with GPU->CPU (and local->CDN) fallbacks, and progress is shown on the
// loader overlay step by step.
//
// Frame convention (matches the shipped TS tracker): landmarks are RAW
// camera-normalised (unmirrored); person's left = large image-x = rig +X;
// display is mirrored (bg canvas drawn flipped, GL canvas CSS scaleX(-1)).
import * as THREE from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { ArmourRig } from "../../ar-armour/src/rendering/armourRig";
import type { ArmourMeta } from "../../ar-armour/src/tracking/skeleton";
import {
  FilesetResolver,
  HandLandmarker,
  ImageSegmenter,
  PoseLandmarker,
} from "@mediapipe/tasks-vision";

const POSE_URL =
  "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task";
const HAND_URL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/latest/hand_landmarker.task";
const SEG_URL =
  "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/1/selfie_segmenter.tflite";
const WASM_CDN = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/wasm";

const FALLBACK_JOINTS = [
  "hips", "spine", "chest", "neck", "head", "headTop",
  "shoulder_L", "elbow_L", "wrist_L", "knuckle_L",
  "shoulder_R", "elbow_R", "wrist_R", "knuckle_R",
  "hip_L", "knee_L", "ankle_L", "toe_L",
  "hip_R", "knee_R", "ankle_R", "toe_R",
];

// ------------------------------------------------------------------ UI refs
const $ = (id: string) => document.getElementById(id)!;
const el = {
  loader: $("loader"), loadStep: $("loadStep"), loadFill: $("loadFill"),
  errPanel: $("errPanel"), errTitle: $("errTitle"), errMsg: $("errMsg"),
  toast: $("toast"), faceBox: $("faceBox"),
  trkState: $("trkState"), trkBarFill: $("trkBarFill"), trkEngine: $("trkEngine"),
  trkHead: $("trkHead"), trkDepth: $("trkDepth"), trkHands: $("trkHands"),
  trkFingers: $("trkFingers"), trkFace: $("trkFace"),
  suitName: $("suitName"), suitSub: $("suitSub"),
  fpsBig: $("fpsBig"), perfEngine: $("perfEngine"), perfFace: $("perfFace"),
  perfCam: $("perfCam"), perfRes: $("perfRes"),
  ringWrap: $("ringWrap"), ringFg: $("ringFg") as unknown as SVGCircleElement,
  hint: $("hintPill"),
  assembleBtn: $("assembleBtn") as HTMLButtonElement,
  eraseBtn: $("eraseBtn") as HTMLButtonElement,
  flipBtn: $("flipBtn") as HTMLButtonElement,
};

function fail(title: string, msg: string) {
  el.errTitle.textContent = title;
  el.errMsg.textContent = msg;
  el.errPanel.classList.remove("hidden");
  console.error(title, msg);
}
$("retryBtn").onclick = () => location.reload();
$("dismissBtn").onclick = () => el.errPanel.classList.add("hidden");

let toastTimer = 0;
function warn(msg: string) {
  el.toast.textContent = msg;
  el.toast.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.toast.classList.add("hidden"), 4500);
  console.warn(msg);
}

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
// Embind vectors differ across versions (size()/get() vs length/[]); read either way.
const vals = (v: any): number[] => {
  const out: number[] = [];
  const n = typeof v?.size === "function" ? v.size() : v?.length ?? 0;
  for (let i = 0; i < n; i++) out.push(typeof v.get === "function" ? v.get(i) : v[i]);
  return out;
};
const safeAngle = (a: THREE.Vector3, b: THREE.Vector3) =>
  a.lengthSq() < 1e-12 || b.lengthSq() < 1e-12 ? 0 : a.angleTo(b);

// ------------------------------------------------------------ async helpers
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, rej) =>
      setTimeout(() => rej(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms),
    ),
  ]);
}

async function waitVideoReady(video: HTMLVideoElement, ms = 6000) {
  const t0 = performance.now();
  while (video.readyState < 2 || !video.videoWidth) {
    if (performance.now() - t0 > ms) return;
    await new Promise((r) => setTimeout(r, 80));
  }
}

// Loader step list (camera -> model -> ai -> cpp).
const STEPS = ["camera", "model", "ai", "cpp"];
function setStep(key: string, text: string) {
  el.loadStep.textContent = text;
  const idx = STEPS.indexOf(key);
  el.loadFill.style.width = `${Math.round(((idx + 1) / STEPS.length) * 100)}%`;
  for (const k of STEPS) {
    const li = document.querySelector(`#stepList li[data-step="${k}"]`);
    if (!li) continue;
    const i = STEPS.indexOf(k);
    li.classList.toggle("done", i < idx);
    li.classList.toggle("active", i === idx);
  }
}
function doneStep(key: string) {
  document.querySelector(`#stepList li[data-step="${key}"]`)?.classList.add("done");
  document.querySelector(`#stepList li[data-step="${key}"]`)?.classList.remove("active");
}

// ------------------------------------------------------------------ C++ bridge
type CppApi = any;
let cpp: CppApi | null = null;
let cppPose: any = null;
let cppCv: any = null;
let cppHands: Record<"L" | "R", any> = { L: null, R: null };
let jointNames: string[] = [...FALLBACK_JOINTS];

async function loadCpp(meta: ArmourMeta, vw: number, vh: number) {
  const factory = (globalThis as any).CppArmour;
  if (typeof factory !== "function") throw new Error("CppArmour factory missing (wasm script not loaded)");
  cpp = await factory();
  try {
    const names = vals(cpp.jointNames());
    if (names.length) jointNames = names as unknown as string[];
  } catch { /* keep fallback list */ }
  const restFlat: number[] = [];
  for (const n of jointNames) {
    const j = (meta.joints as any)[n] as [number, number, number] | undefined;
    restFlat.push(j?.[0] ?? 0, j?.[1] ?? 0, j?.[2] ?? 0);
  }
  cppPose = cpp.createPoseTracker(restFlat, vw, vh, 1.047);
  cppHands = { L: new cpp.HandTracker(), R: new cpp.HandTracker() };
  cppCv = new cpp.CvPipeline();
  cppCv.init("/haarcascade_frontalface_default.xml");
  return cpp.version ? String(cpp.version()) : "cpp-armour";
}

// ------------------------------------------------------- JS fallback (no wasm)
class FallbackTracker {
  depth = 2.5;
  private smooth = new Map<string, THREE.Vector3>();
  private fist = { L: 0, R: 0 };
  private curls: Record<"L" | "R", number[]> = { L: [0, 0, 0, 0, 0], R: [0, 0, 0, 0, 0] };

  private lift(p: { x: number; y: number; z?: number }, wz: number, vw: number, vh: number, focal: number) {
    const d = Math.max(0.25, this.depth + wz);
    return new THREE.Vector3((p.x - 0.5) * (vw / focal) * d, (0.5 - p.y) * (vh / focal) * d, -wz);
  }

  pose(norm: any[], world: any[] | undefined, vw: number, vh: number, dt: number) {
    const focal = vh / 2 / Math.tan(1.047 / 2);
    const shL = norm[11], shR = norm[12];
    const spanPx = Math.hypot((shL.x - shR.x) * vw, (shL.y - shR.y) * vh);
    if (spanPx > 20) {
      const measured = clamp((focal * 0.42) / spanPx, 0.7, 6);
      this.depth += (measured - this.depth) * (1 - Math.exp(-dt * 2));
    }
    const W = (i: number) => world?.[i]?.z ?? 0;
    const raw: Record<string, THREE.Vector3> = {};
    const named: Record<string, number> = {
      shoulder_L: 11, elbow_L: 13, wrist_L: 15, shoulder_R: 12, elbow_R: 14, wrist_R: 16,
      hip_L: 25, knee_L: 27, ankle_L: 29, hip_R: 26, knee_R: 28, ankle_R: 30,
    };
    for (const [name, i] of Object.entries(named)) raw[name] = this.lift(norm[i], W(i), vw, vh, focal);
    const earMid = this.lift(norm[7], W(7), vw, vh, focal).add(this.lift(norm[8], W(8), vw, vh, focal)).multiplyScalar(0.5);
    raw.hips = raw.hip_L.clone().add(raw.hip_R).multiplyScalar(0.5);
    const shMid = raw.shoulder_L.clone().add(raw.shoulder_R).multiplyScalar(0.5);
    raw.spine = raw.hips.clone().lerp(shMid, 0.35);
    raw.chest = raw.hips.clone().lerp(shMid, 0.7);
    raw.neck = raw.hips.clone().lerp(shMid, 0.95);
    raw.head = earMid;
    raw.headTop = earMid.clone(); raw.headTop.y += 0.13;
    raw.knuckle_L = raw.wrist_L.clone(); raw.knuckle_R = raw.wrist_R.clone();
    for (const s of ["L", "R"] as const) {
      raw[`toe_${s}`] = raw[`ankle_${s}`].clone(); raw[`toe_${s}`].z += 0.15; raw[`toe_${s}`].y -= 0.02;
    }
    const out: Record<string, THREE.Vector3> = {};
    for (const name of jointNames) {
      const target = raw[name] ?? new THREE.Vector3();
      const prev = this.smooth.get(name);
      const s = prev ? prev.lerp(target, 0.55) : target.clone();
      this.smooth.set(name, s.clone());
      out[name] = s;
    }
    const ground = Math.min(out.ankle_L.y, out.ankle_R.y);
    for (const v of Object.values(out)) v.y += 0.02 - ground;
    const dist = (a: string, b: string) => out[a].distanceTo(out[b]);
    return {
      joints: out,
      lengths: {
        shoulderW: dist("shoulder_L", "shoulder_R"), hipW: dist("hip_L", "hip_R"),
        torso: dist("hips", "neck"), upperArm: dist("shoulder_L", "elbow_L"),
        foreArm: dist("elbow_L", "wrist_L"), thigh: dist("hip_L", "knee_L"), shin: dist("knee_L", "ankle_L"),
      },
      bodyScale: clamp(dist("shoulder_L", "shoulder_R") / 0.42, 0.5, 1.8),
      depth: this.depth,
      headQ: new THREE.Quaternion(),
      headYawDeg: 0, headPitchDeg: 0, headRollDeg: 0,
      headSpanM: 0.155, headSpanValid: false, valid: true, confidence: 0.8,
    };
  }

  hand(side: "L" | "R", lm: any[] | undefined, dt: number) {
    if (!lm || lm.length < 21) {
      return { valid: false, fingerCurl: this.curls[side], fingerExtended: [true, true, true, true, true], curl: this.fist[side] };
    }
    const P = (i: number) => new THREE.Vector3(lm[i].x, lm[i].y, lm[i].z ?? 0).sub(new THREE.Vector3(lm[0].x, lm[0].y, lm[0].z ?? 0));
    const chains = [[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12], [13, 14, 15, 16], [17, 18, 19, 20]];
    const w = P(0);
    let bend = 0;
    const curls = [...this.curls[side]];
    const ext: boolean[] = [];
    chains.forEach(([mc, pip, dip, tip], fi) => {
      const b1 = safeAngle(P(mc).sub(w), P(pip).sub(P(mc)));
      const b2 = safeAngle(P(pip).sub(P(mc)), P(dip).sub(P(pip)));
      const b3 = safeAngle(P(dip).sub(P(pip)), P(tip).sub(P(dip)));
      const fb = (b1 + b2 + b3) / 3;
      const raw = clamp((fb - 0.5) / 1.8, 0, 1);
      const blend = clamp(0.35 + dt * 2, 0.35, 0.9);
      curls[fi] += (raw - curls[fi]) * blend;
      const ratio = P(tip).sub(w).length() / Math.max(1e-4, P(mc).sub(w).length());
      ext[fi] = fi === 0 ? ratio > 1.12 : ratio > 1.5;
      if (fi > 0) bend += b1 + b2 + b3;
    });
    this.curls[side] = curls;
    this.fist[side] += (clamp((bend / 4 - 0.5) / 2.6, 0, 1) - this.fist[side]) * 0.4;
    return { valid: true, fingerCurl: curls, fingerExtended: ext, curl: this.fist[side] };
  }
}

// ------------------------------------------------------------------ main
async function main() {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.autoplay = true;
  video.style.display = "none";
  document.body.appendChild(video);

  const bg = $("bg") as HTMLCanvasElement;
  const bgx = bg.getContext("2d")!;

  let vw = 1280, vh = 720;
  let facingMode: "user" | "environment" = "user";
  let stream: MediaStream | null = null;
  let meta: ArmourMeta | null = null;

  const drawBgCover = () => {
    const dpr = Math.min(devicePixelRatio || 1, 1.5);
    const W = Math.max(2, Math.round(innerWidth * dpr));
    const H = Math.max(2, Math.round(innerHeight * dpr));
    if (bg.width !== W || bg.height !== H) { bg.width = W; bg.height = H; }
    if (video.readyState >= 2 && video.videoWidth > 0) {
      const s = Math.max(W / video.videoWidth, H / video.videoHeight);
      const dw = video.videoWidth * s, dh = video.videoHeight * s;
      bgx.clearRect(0, 0, W, H);
      bgx.save();
      bgx.translate(W, 0);
      bgx.scale(-1, 1);
      bgx.drawImage(video, (W - dw) / 2, (H - dh) / 2, dw, dh);
      bgx.restore();
    }
  };

  async function openCamera(rebuildCpp: boolean) {
    stream?.getTracks().forEach((t) => t.stop());
    stream = await withTimeout(
      navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode },
        audio: false,
      }),
      20000, "Camera access",
    );
    video.srcObject = stream;
    await video.play().catch(() => undefined);
    await waitVideoReady(video);
    const nw = video.videoWidth || vw, nh = video.videoHeight || vh;
    if (rebuildCpp && cppOk && meta && (nw !== vw || nh !== vh)) {
      try { await withTimeout(loadCpp(meta, nw, nh), 20000, "C++ engine"); }
      catch (e) { console.warn("C++ tracker rebuild failed:", e); }
    }
    vw = nw; vh = nh;
  }

  // 1) Camera first, with an instant live preview behind the loader.
  setStep("camera", "Requesting camera access…");
  await openCamera(false);
  doneStep("camera");

  let trackingReady = false;
  const preview = () => {
    if (trackingReady) return;
    drawBgCover();
    requestAnimationFrame(preview);
  };
  requestAnimationFrame(preview);

  // 2) Parallel loads: armour metadata/GLB, vision runtime, AI models, C++.
  setStep("model", "Loading armour model…");
  const metaP = withTimeout(
    fetch("./armour/armour_meta.json").then((r) => {
      if (!r.ok) throw new Error(`armour_meta.json HTTP ${r.status}`);
      return r.json();
    }) as Promise<ArmourMeta>,
    30000, "Armour metadata",
  );
  const visionP = (async () => {
    try {
      return await withTimeout(FilesetResolver.forVisionTasks("./mediapipe/wasm"), 40000, "Vision runtime");
    } catch (e) {
      warn("Local vision runtime failed — trying CDN…");
      return withTimeout(FilesetResolver.forVisionTasks(WASM_CDN), 40000, "Vision runtime (CDN)");
    }
  })();
  visionP.catch(() => { /* awaited below */ });

  type Vision = Awaited<typeof visionP>;
  const mkPose = (v: Vision, d: "GPU" | "CPU") =>
    PoseLandmarker.createFromOptions(v, {
      baseOptions: { modelAssetPath: POSE_URL, delegate: d },
      runningMode: "VIDEO", numPoses: 1,
      minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5, minTrackingConfidence: 0.5,
    });
  const mkHands = (v: Vision, d: "GPU" | "CPU") =>
    HandLandmarker.createFromOptions(v, {
      baseOptions: { modelAssetPath: HAND_URL, delegate: d },
      runningMode: "VIDEO", numHands: 2,
      minHandDetectionConfidence: 0.5, minHandPresenceConfidence: 0.5, minTrackingConfidence: 0.5,
    });
  const mkSeg = (v: Vision, d: "GPU" | "CPU") =>
    ImageSegmenter.createFromOptions(v, {
      baseOptions: { modelAssetPath: SEG_URL, delegate: d },
      runningMode: "VIDEO", outputConfidenceMasks: true, outputCategoryMask: false,
    });
  async function createLandmarker<T>(
    mk: (d: "GPU" | "CPU") => Promise<T>, label: string, gpuMs = 15000, cpuMs = 45000,
  ): Promise<T> {
    try {
      return await withTimeout(mk("GPU"), gpuMs, `${label} (GPU)`);
    } catch (e) {
      console.warn(`${label} GPU failed/timed out, trying CPU:`, e);
      return withTimeout(mk("CPU"), cpuMs, `${label} (CPU)`);
    }
  }
  const poseP = visionP.then((v) => createLandmarker((d) => mkPose(v, d), "Pose tracker"));
  poseP.catch(() => { /* awaited below */ });
  const handsP = visionP
    .then((v) => createLandmarker((d) => mkHands(v, d), "Hand tracker", 12000, 30000))
    .catch((e) => { console.warn("Hand tracker unavailable:", e); return null; });
  const segP = visionP.then(async (v) => {
    try { return await withTimeout(mkSeg(v, "GPU"), 10000, "Segmenter (GPU)"); }
    catch { /* fall through */ }
    try { return await withTimeout(mkSeg(v, "CPU"), 20000, "Segmenter (CPU)"); }
    catch { return null; }
  });
  segP.catch(() => { /* awaited below */ });

  meta = await metaP;
  const cppP = loadCpp(meta, vw, vh);
  cppP.catch(() => { /* awaited below */ });

  // Three scene (transparent over the 2D video/erase canvas).
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.domElement.id = "gl";
  document.body.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 60);
  camera.position.set(0, 1.05, 3.3);
  camera.lookAt(0, 0.95, 0);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.add(new THREE.HemisphereLight(0xffffff, 0x2a3140, 0.9));
  const key = new THREE.DirectionalLight(0xffffff, 2.4);
  key.position.set(2.5, 3.5, 3);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0xbfd8ff, 1.4);
  rim.position.set(-2.5, 2, -3);
  scene.add(rim);

  const resize = () => {
    const w = innerWidth, h = innerHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  addEventListener("resize", resize);
  resize();

  const rig = new ArmourRig();
  rig.bulk = 1.12;
  await withTimeout(rig.load("./armour/mark85_parts.glb", meta), 60000, "Armour model");
  rig.setAssembledMerged(false);
  scene.add(rig.group);
  doneStep("model");

  // 3) AI trackers (started in parallel above).
  setStep("ai", "Loading pose tracker…");
  const pose: PoseLandmarker = await poseP;
  setStep("ai", "Loading hand tracker…");
  const handsMp: HandLandmarker | null = await handsP;
  if (!handsMp) warn("Hand tracker unavailable — suit toggle by button still works.");
  setStep("ai", "Loading segmenter (optional)…");
  const segmenter: ImageSegmenter | null = await segP;
  doneStep("ai");

  // 4) C++ engine (started right after metadata arrived).
  setStep("cpp", "Starting C++ engine (OpenCV)…");
  let cppOk = false;
  let cppVersion = "";
  try {
    cppVersion = await withTimeout(cppP, 25000, "C++ engine");
    cppOk = true;
  } catch (e) {
    console.warn("C++ module unavailable, JS fallback:", e);
    warn("C++ engine could not load — JS fallback tracker active.");
  }
  doneStep("cpp");
  const fallback = new FallbackTracker();
  el.suitSub.textContent = cppOk ? `C++ WASM ENGINE · ${cppVersion}` : "JS FALLBACK ENGINE";

  // 2D OpenCV frame + erase-mask scratch canvases.
  const cvOff = document.createElement("canvas");
  const cvx = cvOff.getContext("2d", { willReadFrequently: true })!;
  const maskCanvas = document.createElement("canvas");
  const maskx = maskCanvas.getContext("2d")!;
  let haveMask = false;

  let assembled = false;
  let eraseOn = false;
  let fistSince = 0;
  let fistLockUntil = 0;
  let lastTs = 0;
  let frameNo = 0;
  let fpsAcc = 0, fpsN = 0, fpsShown = 0, hudAt = 0;
  let segTs = 0;
  let frameErrAt = 0;
  const RING_C = 2 * Math.PI * 40;
  el.ringFg.style.strokeDasharray = String(RING_C);
  el.ringFg.style.strokeDashoffset = String(RING_C);

  // Latest HUD state, filled by the tracking branch each frame.
  const hudState = {
    confidence: 0, yaw: 0, pitch: 0, roll: 0, depth: 0, face: false,
    L: { valid: false, curl: 0, ext: [true, true, true, true, true] as boolean[] },
    R: { valid: false, curl: 0, ext: [true, true, true, true, true] as boolean[] },
  };

  const setAssembled = (v: boolean) => {
    assembled = v;
    rig.setAssembledMerged(v);
    el.assembleBtn.classList.toggle("on", v);
    el.assembleBtn.textContent = v ? "⬇ REMOVE ARMOUR" : "⬆ SUIT UP";
    el.suitName.textContent = v ? "ARMOURED" : "UNARMOURED";
    el.suitName.classList.toggle("armoured", v);
  };
  el.suitName.textContent = "UNARMOURED";
  el.assembleBtn.onclick = () => setAssembled(!assembled);
  el.eraseBtn.onclick = () => {
    eraseOn = !eraseOn;
    el.eraseBtn.classList.toggle("on", eraseOn);
    if (eraseOn && !segmenter) warn("Erase needs the segmenter model (load failed) — tracking continues.");
  };
  let flipping = false;
  el.flipBtn.onclick = async () => {
    if (flipping) return;
    flipping = true;
    const prev = facingMode;
    facingMode = facingMode === "user" ? "environment" : "user";
    el.flipBtn.textContent = "🔄 SWITCHING…";
    try {
      await openCamera(true);
      warn("Camera switched.");
    } catch (e) {
      facingMode = prev;
      warn(`Camera switch failed: ${(e as any)?.message ?? e}`);
    }
    el.flipBtn.textContent = "🔄 FLIP CAMERA";
    flipping = false;
  };
  $("helpBtn").onclick = () => $("helpPanel").classList.toggle("hidden");
  $("helpClose").onclick = () => $("helpPanel").classList.add("hidden");

  const liftPoint = (p: { x: number; y: number }, depth: number, wz = 0) => {
    const focalPx = (vh / 2) / Math.tan(1.047 / 2); // recomputed: vw/vh change on camera flip
    const d = Math.max(0.25, depth + wz);
    return new THREE.Vector3((p.x - 0.5) * (vw / focalPx) * d, (0.5 - p.y) * (vh / focalPx) * d, -wz);
  };

  function updateHud(dt: number, tracking: boolean) {
    fpsAcc += dt; fpsN++;
    const now = performance.now();
    if (now - hudAt <= 300) return;
    fpsShown = fpsN > 0 ? Math.round(fpsN / Math.max(fpsAcc, 1e-3)) : 0;
    fpsAcc = 0; fpsN = 0; hudAt = now;

    el.fpsBig.innerHTML = `${fpsShown}<small>FPS</small>`;
    el.trkState.textContent = tracking ? "LOCKED" : "SEARCHING";
    el.trkState.classList.toggle("locked", tracking);
    el.trkBarFill.style.width = `${Math.round(clamp(hudState.confidence, 0, 1) * 100)}%`;
    const eng = cppOk ? "C++ WASM" : "JS FALLBACK";
    el.trkEngine.textContent = eng;
    el.perfEngine.textContent = eng;
    el.trkHead.textContent = tracking
      ? `${Math.round(hudState.yaw)}° / ${Math.round(hudState.pitch)}° / ${Math.round(hudState.roll)}°`
      : "—";
    el.trkDepth.textContent = tracking ? `${hudState.depth.toFixed(2)} m` : "—";
    const dot = (on: boolean, fist: boolean) =>
      `<span class="dot ${on ? (fist ? "warn" : "on") : ""}"></span>`;
    el.trkHands.innerHTML =
      `${dot(hudState.L.valid, hudState.L.curl > 0.78)}<span class="hlabel">L${hudState.L.valid && hudState.L.curl > 0.78 ? " ✊" : ""}</span>` +
      `${dot(hudState.R.valid, hudState.R.curl > 0.78)}<span class="hlabel">R${hudState.R.valid && hudState.R.curl > 0.78 ? " ✊" : ""}</span>`;
    const fd = (flags: boolean[], on: boolean) =>
      `<span class="fgroup">${flags.map((f) => `<span class="fdot ${on && f ? "on" : ""}"></span>`).join("")}</span>`;
    el.trkFingers.innerHTML = fd(hudState.L.ext, hudState.L.valid) + fd(hudState.R.ext, hudState.R.valid);
    el.trkFace.textContent = hudState.face ? "FOUND" : "—";
    el.perfFace.textContent = hudState.face ? "FOUND" : "—";
    el.perfCam.textContent = `${vw}×${vh}`;
    el.perfRes.textContent = `${renderer.domElement.width}×${renderer.domElement.height}`;
    el.hint.textContent = tracking
      ? assembled
        ? "HOLD ✊ FIST TO DETACH · ERASE ME = DIGITAL DOUBLE"
        : "RAISE ONE HAND + ✊ CLOSE FIST TO SUMMON — OR TAP SUIT UP"
      : "STEP BACK — FULL BODY IN VIEW (≈2–3 m)";
  }

  function loop() {
    requestAnimationFrame(loop);
    const now = performance.now();
    const dt = clamp((now - lastTs) / 1000 || 1 / 60, 0.001, 0.25);
    lastTs = now;
    frameNo++;
    try {
      frame(now, dt);
    } catch (e) {
      console.error(e);
      if (now - frameErrAt > 5000) {
        frameErrAt = now;
        warn(`Runtime hiccup: ${(e as any)?.message ?? e}`);
      }
      updateHud(dt, false);
    }
  }

  function frame(now: number, dt: number) {
    // --- background canvas: mirrored video (cover), optionally person-erased ---
    drawBgCover();
    if (eraseOn && haveMask) {
      bgx.save();
      bgx.globalCompositeOperation = "destination-in";
      bgx.drawImage(maskCanvas, 0, 0, bg.width, bg.height);
      bgx.globalCompositeOperation = "source-over";
      bgx.restore();
    }

    const ts = Math.max(now, (loop as any)._lastDetectTs ? (loop as any)._lastDetectTs + 1 : now);
    (loop as any)._lastDetectTs = ts;

    // --- MediaPipe pose + hands ---
    let poseLm: any[] | undefined, poseWorld: any[] | undefined;
    try {
      const r = pose.detectForVideo(video, ts);
      poseLm = (r as any).landmarks?.[0] ?? (r as any).poseLandmarks?.[0];
      poseWorld = (r as any).worldLandmarks?.[0] ?? (r as any).poseWorldLandmarks?.[0];
    } catch { /* keep last pose */ }
    let handLms: Record<"L" | "R", any[] | undefined> = { L: undefined, R: undefined };
    let handWorlds: Record<"L" | "R", any[] | undefined> = { L: undefined, R: undefined };
    if (handsMp) {
      try {
        const hr = handsMp.detectForVideo(video, ts);
        (hr.landmarks ?? []).forEach((lm: any, i: number) => {
          const name = hr.handedness?.[i]?.[0]?.categoryName as string | undefined;
          const side = name === "Left" ? "L" : name === "Right" ? "R" : undefined;
          if (side) {
            handLms[side] = lm;
            handWorlds[side] = hr.worldLandmarks?.[i];
          }
        });
      } catch { /* no hands this frame */ }
    }

    // --- segmenter (erase mode, every 2nd frame) ---
    if (eraseOn && segmenter && frameNo % 2 === 0) {
      try {
        segTs = Math.max(segTs + 1, ts);
        const sres = segmenter.segmentForVideo(video, segTs);
        const m: any = sres.confidenceMasks?.[0];
        if (m && m.width > 0) {
          const step = m.width >= 480 ? 4 : m.width >= 240 ? 2 : 1;
          const ow = Math.floor(m.width / step), oh = Math.floor(m.height / step);
          maskCanvas.width = ow; maskCanvas.height = oh;
          const src = m.getAsFloat32Array();
          if (src && src.length >= m.width * m.height) {
            const img = maskx.createImageData(ow, oh);
            for (let y = 0; y < oh; y++)
              for (let x = 0; x < ow; x++) {
                const o = (y * ow + x) * 4;
                img.data[o + 3] = Math.round(clamp(src[(y * step) * m.width + x * step] ?? 0, 0, 1) * 255);
              }
            maskx.putImageData(img, 0, 0);
            haveMask = true;
          }
        }
      } catch { /* keep previous mask */ }
    }

    if (!poseLm) {
      hudState.confidence = 0;
      hudState.L.valid = hudState.R.valid = false;
      renderer.render(scene, camera);
      updateHud(dt, false);
      return;
    }

    // --- tracking: C++ module preferred, JS fallback otherwise ---
    const normFlat: number[] = [];
    const visFlat: number[] = [];
    for (const p of poseLm) { normFlat.push(p.x, p.y, p.z ?? 0); visFlat.push(p.visibility ?? 1); }
    const worldFlat: number[] = [];
    if (poseWorld) for (const p of poseWorld) worldFlat.push(p.x, p.y, p.z ?? 0);

    const handFrame = (side: "L" | "R") => {
      const lm = handLms[side];
      if (!lm) return fallback.hand(side, undefined, dt);
      if (cppOk && cppHands[side]) {
        const flat: number[] = [];
        for (const p of lm) flat.push(p.x, p.y, p.z ?? 0);
        const f = cppHands[side].update(flat, dt);
        const out = {
          valid: f.valid,
          fingerCurl: vals(f.fingerCurl()),
          fingerExtended: vals(f.fingerExtended()).map((v: number) => v === 1),
          curl: f.curl,
        };
        f.delete?.();
        return out;
      }
      return fallback.hand(side, lm, dt);
    };
    const hfL = handFrame("L");
    const hfR = handFrame("R");
    hudState.L = { valid: hfL.valid, curl: hfL.curl, ext: hfL.fingerExtended };
    hudState.R = { valid: hfR.valid, curl: hfR.curl, ext: hfR.fingerExtended };

    let joints: Record<string, THREE.Vector3>;
    let lengths: any, bodyScale: number, depth: number;
    let headQ = new THREE.Quaternion();
    let headSpanM = 0.155, headSpanValid = false;
    if (cppOk && cppPose) {
      const f = cppPose.update(normFlat, visFlat, worldFlat, dt);
      joints = {};
      const arr = vals(f.joints);
      const lens = vals(f.lengths);
      jointNames.forEach((n, i) => { joints[n] = new THREE.Vector3(arr[i * 3], arr[i * 3 + 1], arr[i * 3 + 2]); });
      lengths = {
        shoulderW: lens[0], hipW: lens[1], torso: lens[2],
        upperArm: lens[3], foreArm: lens[4], thigh: lens[5], shin: lens[6],
      };
      bodyScale = f.bodyScale;
      depth = f.depth;
      const q = vals(f.headQuat());
      headQ = new THREE.Quaternion(q[0], q[1], q[2], q[3]);
      headSpanM = f.headSpanM;
      headSpanValid = f.headSpanValid;
      hudState.confidence = typeof f.confidence === "number" ? f.confidence : 0;
      hudState.yaw = f.headYawDeg ?? 0;
      hudState.pitch = f.headPitchDeg ?? 0;
      hudState.roll = f.headRollDeg ?? 0;
      f.delete?.();
    } else {
      const r = fallback.pose(poseLm, poseWorld, vw, vh, dt);
      joints = r.joints; lengths = r.lengths; bodyScale = r.bodyScale;
      depth = r.depth; headQ = r.headQ; headSpanM = r.headSpanM; headSpanValid = r.headSpanValid;
      hudState.confidence = visFlat.reduce((a, b) => a + b, 0) / Math.max(1, visFlat.length);
      hudState.yaw = r.headYawDeg; hudState.pitch = r.headPitchDeg; hudState.roll = r.headRollDeg;
    }
    hudState.depth = depth;

    // Knuckles + palm frames from hand landmarks (rig space lift).
    const palm = (side: "L" | "R", hf: any) => {
      const lm = handLms[side];
      const wz = (i: number) => handWorlds[side]?.[i]?.z ?? 0;
      let n = new THREE.Vector3(0, 0, 1);
      let y = new THREE.Vector3(0, 1, 0);
      let sizeM = 0.09;
      if (lm) {
        const wrist = liftPoint(lm[0], depth, wz(0));
        const m9 = liftPoint(lm[9], depth, wz(9));
        const m5 = liftPoint(lm[5], depth, wz(5));
        const m17 = liftPoint(lm[17], depth, wz(17));
        joints[`knuckle_${side}`] = m9;
        y = m9.clone().sub(wrist).normalize();
        const x = m5.clone().sub(m17);
        sizeM = x.length();
        n = new THREE.Vector3().crossVectors(x.normalize(), y).normalize();
        if (n.lengthSq() < 0.1) n = new THREE.Vector3(0, 0, 1);
      }
      return {
        valid: hf.valid, fingerCurl: hf.fingerCurl, fingerExtended: hf.fingerExtended,
        curl: hf.curl, pointing: false, pinchRatio: 1, n, y, sizeM,
      };
    };

    // --- OpenCV face detect (C++) every 3rd frame: overlay + head assist ---
    if (cppOk && cppCv && frameNo % 3 === 0) {
      const tw = 640;
      const th = Math.max(2, Math.round((tw * vh) / vw));
      if (cvOff.width !== tw) { cvOff.width = tw; cvOff.height = th; }
      cvx.drawImage(video, 0, 0, tw, th);
      const img = cvx.getImageData(0, 0, tw, th);
      const fb = cppCv.processFrame(new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength), tw, th);
      hudState.face = !!fb.found;
      if (fb.found) {
        el.faceBox.style.display = "block";
        el.faceBox.style.left = `${(1 - fb.x - fb.w) * 100}%`;
        el.faceBox.style.top = `${fb.y * 100}%`;
        el.faceBox.style.width = `${fb.w * 100}%`;
        el.faceBox.style.height = `${fb.h * 100}%`;
        const earVis = Math.min(poseLm[7].visibility ?? 1, poseLm[8].visibility ?? 1);
        if (earVis < 0.35) {
          // fb coords are raw-camera normalised, same space liftPoint expects.
          const c = liftPoint({ x: fb.cx, y: fb.cy }, depth);
          joints.head.lerp(new THREE.Vector3(c.x, joints.head.y, joints.head.z), 0.5);
        }
      } else {
        el.faceBox.style.display = "none";
      }
    }

    const fakeTracker: any = {
      joints, lengths, bodyScale, headQ, headSpanM, headSpanValid,
      hands: { L: palm("L", hfL), R: palm("R", hfR) },
      valid: true,
    };

    // Fist-hold assemble toggle (+ progress ring).
    const fist = (hfL.valid && hfL.curl > 0.78) || (hfR.valid && hfR.curl > 0.78);
    if (fist && now > fistLockUntil) {
      if (!fistSince) fistSince = now;
      const prog = clamp((now - fistSince) / 600, 0, 1);
      el.ringWrap.classList.remove("hidden");
      el.ringFg.style.strokeDashoffset = String(RING_C * (1 - prog));
      if (now - fistSince > 600) {
        setAssembled(!assembled);
        fistSince = 0;
        fistLockUntil = now + 1500;
        el.ringWrap.classList.add("hidden");
      }
    } else {
      fistSince = 0;
      el.ringWrap.classList.add("hidden");
    }

    rig.update(fakeTracker, dt);
    rig.updateFingerArticulation(fakeTracker, assembled);
    renderer.render(scene, camera);
    updateHud(dt, true);
  }

  // Go live: loader fades, tracking loop takes over from the preview.
  trackingReady = true;
  el.loadFill.style.width = "100%";
  el.loader.classList.add("gone");
  setTimeout(() => { el.loader.style.display = "none"; }, 700);
  loop();
}

main().catch((e) => {
  const name = (e as any)?.name as string | undefined;
  const msg = name === "NotAllowedError" || name === "PermissionDeniedError"
    ? "Camera permission was denied. Tap the camera icon in the browser address bar, allow access, then RETRY."
    : `${e?.message ?? e} — if this is a network timeout, check your connection and RETRY.`;
  fail(name === "NotAllowedError" ? "CAMERA PERMISSION NEEDED" : "STARTUP FAILED", msg);
});

// cpp-armour web shell: camera -> MediaPipe (Tasks Vision WASM, Google's
// C++ core) -> C++ tracker/OpenCV module (Emscripten) -> the proven
// three.js ArmourRig from the main app. If the C++ module fails to load, a
// compact JS fallback smoother keeps the 3D alive.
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

const FALLBACK_JOINTS = [
  "hips", "spine", "chest", "neck", "head", "headTop",
  "shoulder_L", "elbow_L", "wrist_L", "knuckle_L",
  "shoulder_R", "elbow_R", "wrist_R", "knuckle_R",
  "hip_L", "knee_L", "ankle_L", "toe_L",
  "hip_R", "knee_R", "ankle_R", "toe_R",
];

const $ = (id: string) => document.getElementById(id)!;
const hud = $("hud");
const errBox = $("err");
const faceBoxEl = $("faceBox");
function fail(msg: string) {
  errBox.style.display = "block";
  errBox.textContent = msg;
  console.error(msg);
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
  video.playsInline = true;
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" },
    audio: false,
  });
  video.srcObject = stream;
  await video.play();
  const vw = video.videoWidth || 1280;
  const vh = video.videoHeight || 720;

  const meta = (await (await fetch("./armour/armour_meta.json")).json()) as ArmourMeta;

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

  const rig = new ArmourRig();
  rig.bulk = 1.12;
  await rig.load("./armour/mark85_parts.glb", meta);
  rig.setAssembledMerged(false);
  scene.add(rig.group);

  const resize = () => {
    const w = innerWidth, h = innerHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  addEventListener("resize", resize);
  resize();

  // MediaPipe tasks.
  const vision = await FilesetResolver.forVisionTasks("./mediapipe/wasm");
  const mkPose = (delegate: "GPU" | "CPU") =>
    PoseLandmarker.createFromOptions(vision, {
      baseOptions: { modelAssetPath: POSE_URL, delegate },
      runningMode: "VIDEO", numPoses: 1,
      minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5, minTrackingConfidence: 0.5,
    });
  let pose: PoseLandmarker;
  try { pose = await mkPose("GPU"); } catch { pose = await mkPose("CPU"); }
  const mkHands = (delegate: "GPU" | "CPU") =>
    HandLandmarker.createFromOptions(vision, {
      baseOptions: { modelAssetPath: HAND_URL, delegate },
      runningMode: "VIDEO", numHands: 2,
      minHandDetectionConfidence: 0.5, minHandPresenceConfidence: 0.5, minTrackingConfidence: 0.5,
    });
  let handsMp: HandLandmarker;
  try { handsMp = await mkHands("GPU"); } catch { handsMp = await mkHands("CPU"); }
  let segmenter: ImageSegmenter | null = null;
  try {
    segmenter = await ImageSegmenter.createFromOptions(vision, {
      baseOptions: { modelAssetPath: SEG_URL, delegate: "GPU" },
      runningMode: "VIDEO", outputConfidenceMasks: true, outputCategoryMask: false,
    });
  } catch { segmenter = null; }

  // C++ module (optional but preferred).
  let cppOk = false;
  let cppVersion = "";
  try {
    cppVersion = await loadCpp(meta, vw, vh);
    cppOk = true;
  } catch (e) {
    console.warn("C++ module unavailable, JS fallback:", e);
  }
  const fallback = new FallbackTracker();

  // 2D background/erase canvas.
  const bg = $("bg") as HTMLCanvasElement;
  const bgx = bg.getContext("2d")!;
  const cvOff = document.createElement("canvas"); // 640px frame for OpenCV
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

  const assembleBtn = $("assembleBtn") as HTMLButtonElement;
  const eraseBtn = $("eraseBtn") as HTMLButtonElement;
  const setAssembled = (v: boolean) => {
    assembled = v;
    rig.setAssembledMerged(v);
    assembleBtn.classList.toggle("on", v);
    assembleBtn.textContent = v ? "✊ Detach" : "✊ Suit up";
  };
  assembleBtn.onclick = () => setAssembled(!assembled);
  eraseBtn.onclick = () => {
    eraseOn = !eraseOn;
    eraseBtn.classList.toggle("on", eraseOn);
    if (!segmenter) fail("Erase needs the segmenter model (load failed) — tracking continues.");
  };

  const focalPx = (vh / 2) / Math.tan(1.047 / 2);
  const liftPoint = (p: { x: number; y: number }, depth: number, wz = 0) => {
    const d = Math.max(0.25, depth + wz);
    return new THREE.Vector3((p.x - 0.5) * (vw / focalPx) * d, (0.5 - p.y) * (vh / focalPx) * d, -wz);
  };

  function loop() {
    requestAnimationFrame(loop);
    const now = performance.now();
    const dt = clamp((now - lastTs) / 1000 || 1 / 60, 0.001, 0.25);
    lastTs = now;
    frameNo++;

    // --- background canvas: mirrored video, optionally person-erased ---
    if (bg.width !== Math.min(960, vw)) {
      bg.width = Math.min(960, vw);
      bg.height = Math.round((bg.width * vh) / vw);
    }
    bgx.save();
    bgx.clearRect(0, 0, bg.width, bg.height);
    bgx.translate(bg.width, 0);
    bgx.scale(-1, 1);
    bgx.drawImage(video, 0, 0, bg.width, bg.height);
    if (eraseOn && haveMask) {
      bgx.globalCompositeOperation = "destination-in";
      bgx.drawImage(maskCanvas, 0, 0, bg.width, bg.height);
      bgx.globalCompositeOperation = "source-over";
    }
    bgx.restore();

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
      renderer.render(scene, camera);
      updateHud(dt, false, false);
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
      f.delete?.();
    } else {
      const r = fallback.pose(poseLm, poseWorld, vw, vh, dt);
      joints = r.joints; lengths = r.lengths; bodyScale = r.bodyScale;
      depth = r.depth; headQ = r.headQ; headSpanM = r.headSpanM; headSpanValid = r.headSpanValid;
    }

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
    let faceFound = false;
    if (cppOk && cppCv && frameNo % 3 === 0) {
      const tw = 640;
      const th = Math.max(2, Math.round((tw * vh) / vw));
      if (cvOff.width !== tw) { cvOff.width = tw; cvOff.height = th; }
      cvx.drawImage(video, 0, 0, tw, th);
      const img = cvx.getImageData(0, 0, tw, th);
      const fb = cppCv.processFrame(new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength), tw, th);
      faceFound = fb.found;
      if (fb.found) {
        faceBoxEl.style.display = "block";
        faceBoxEl.style.left = `${(1 - fb.x - fb.w) * 100}%`;
        faceBoxEl.style.top = `${fb.y * 100}%`;
        faceBoxEl.style.width = `${fb.w * 100}%`;
        faceBoxEl.style.height = `${fb.h * 100}%`;
        const earVis = Math.min(poseLm[7].visibility ?? 1, poseLm[8].visibility ?? 1);
        if (earVis < 0.35) {
          // fb coords are raw-camera normalised, same space liftPoint expects.
          const c = liftPoint({ x: fb.cx, y: fb.cy }, depth);
          joints.head.lerp(new THREE.Vector3(c.x, joints.head.y, joints.head.z), 0.5);
        }
      } else {
        faceBoxEl.style.display = "none";
      }
    }

    const fakeTracker: any = {
      joints, lengths, bodyScale, headQ, headSpanM, headSpanValid,
      hands: { L: palm("L", hfL), R: palm("R", hfR) },
      valid: true,
    };

    // Fist-hold assemble toggle.
    const fist = (hfL.valid && hfL.curl > 0.78) || (hfR.valid && hfR.curl > 0.78);
    if (fist && now > fistLockUntil) {
      if (!fistSince) fistSince = now;
      if (now - fistSince > 600) {
        setAssembled(!assembled);
        fistSince = 0;
        fistLockUntil = now + 1500;
      }
    } else {
      fistSince = 0;
    }

    rig.update(fakeTracker, dt);
    rig.updateFingerArticulation(fakeTracker, assembled);
    renderer.render(scene, camera);
    updateHud(dt, true, faceFound);
  }

  function updateHud(dt: number, tracking: boolean, face: boolean) {
    fpsAcc += dt; fpsN++;
    const now = performance.now();
    if (now - hudAt > 300) {
      fpsShown = fpsN > 0 ? Math.round(fpsN / Math.max(fpsAcc, 1e-3)) : 0;
      fpsAcc = 0; fpsN = 0; hudAt = now;
      hud.innerHTML =
        `<b>IRON MAN AR — C++ edition</b><br>` +
        `Engine: ${cppOk ? `<b>C++ WASM</b> (${cppVersion})` : `<b>JS fallback</b> (wasm missing)`}<br>` +
        `Tracking: ${tracking ? "locked" : "searching…"} · OpenCV face: ${face ? "found" : "—"}<br>` +
        `FPS ${fpsShown} · ${assembled ? "SUIT ON" : "suit off"} · ✊ hold fist to suit up`;
    }
  }

  loop();
}

main().catch((e) => {
  fail(`Failed to start: ${e?.message ?? e}. Needs camera permission + HTTPS (or localhost).`);
});

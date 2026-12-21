// Node smoke test for the built WASM module (runs in CI after the wasm build).
// Usage: node cpp-armour/tests/smoke.mjs <wasm-out-dir>
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const dir = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), "../wasm-out"));
const factory = require(path.join(dir, "cpp-armour.js"));

// Embind vectors expose size()/get(), not .length/indexing - normalise first.
const vals = (v) => {
  const out = [];
  const n = typeof v?.size === "function" ? v.size() : v?.length ?? 0;
  for (let i = 0; i < n; i++) out.push(typeof v.get === "function" ? v.get(i) : v[i]);
  return out;
};

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`);
  ok ? pass++ : fail++;
};

// scriptDirectory is empty under Node/modularize, so point the loader at the
// module dir explicitly (browser builds resolve siblings automatically).
const mod = await factory({ locateFile: (f, sd) => path.join(dir, path.basename(f)) });
check("module instantiates", !!mod);
check("version string", /^cpp-armour/.test(mod.version()), mod.version());
const names = vals(mod.jointNames());
check("joint names exposed", names.length === 22 && names[4] === "head", names.join(","));

// Minimal rest skeleton in jointNames() order.
const rest = new Array(22 * 3).fill(0);
const set = (name, x, y, z) => {
  const i = names.indexOf(name);
  rest[i * 3] = x; rest[i * 3 + 1] = y; rest[i * 3 + 2] = z;
};
set("hips", 0, 1.02, 0); set("neck", 0, 1.52, 0); set("head", 0, 1.66, 0); set("headTop", 0, 1.79, 0);
set("shoulder_L", 0.21, 1.47, 0); set("shoulder_R", -0.21, 1.47, 0);
set("hip_L", 0.1, 1.02, 0); set("hip_R", -0.1, 1.02, 0);
set("elbow_L", 0.28, 1.19, 0); set("wrist_L", 0.31, 0.93, 0);
set("elbow_R", -0.28, 1.19, 0); set("wrist_R", -0.31, 0.93, 0);
set("knee_L", 0.12, 0.55, 0); set("knee_R", -0.12, 0.55, 0);
set("ankle_L", 0.13, 0.08, 0); set("ankle_R", -0.13, 0.08, 0);

const tracker = mod.createPoseTracker(rest, 1280, 720, 1.047);
const norm = new Array(33 * 3).fill(0.5);
const vis = new Array(33).fill(1);
const setLm = (i, x, y) => { norm[i * 3] = x; norm[i * 3 + 1] = y; norm[i * 3 + 2] = 0; };
// Face points authored in metric lift space, projected through the same
// per-point depth the tracker uses (d = depth + worldZ) so lift() recovers
// them exactly and a frontal head reads ~0 pitch/yaw.
const FOCAL = (720 * 0.5) / Math.tan(1.047 / 2), DEPTH = 1.2773, YC = 0.38;
const facePt = (i, dx, dy, wz) => {
  const d = DEPTH + wz;
  setLm(i, 0.5 + (dx * FOCAL) / (1280 * d), 0.5 - ((YC + dy) * FOCAL) / (720 * d));
};
facePt(2, 0.032, 0, -0.03); facePt(5, -0.032, 0, -0.03);   // eyes
facePt(7, 0.042, 0, 0); facePt(8, -0.042, 0, 0);           // ears
facePt(0, 0, -0.016, -0.048);                              // nose
setLm(11, 0.58, 0.35); setLm(12, 0.42, 0.35);
setLm(13, 0.62, 0.52); setLm(14, 0.38, 0.52);
setLm(15, 0.64, 0.68); setLm(16, 0.36, 0.68);
setLm(17, 0.67, 0.74); setLm(19, 0.63, 0.75); setLm(18, 0.33, 0.74); setLm(20, 0.37, 0.75);
setLm(25, 0.56, 0.62); setLm(26, 0.44, 0.62);
setLm(27, 0.43, 0.8); setLm(28, 0.57, 0.8);
setLm(29, 0.43, 0.97); setLm(30, 0.57, 0.97); setLm(31, 0.43, 0.97); setLm(32, 0.57, 0.97);

// World landmarks: lift() takes depth from world z; eyes/nose sit in front
// of the ears (as in real MediaPipe data) so the head axis is well-defined.
const world = norm.slice();
world[2 * 3] = 0.032; world[2 * 3 + 2] = -0.03;
world[5 * 3] = -0.032; world[5 * 3 + 2] = -0.03;
world[7 * 3] = 0.042; world[7 * 3 + 2] = 0;
world[8 * 3] = -0.042; world[8 * 3 + 2] = 0;
world[0 * 3] = 0; world[0 * 3 + 1] = -0.016; world[0 * 3 + 2] = -0.048;

let frame = null;
for (let i = 0; i < 30; i++) frame = tracker.update(norm, vis, world, 1 / 60);
const joints = vals(frame.joints);
check("pose tracker returns joints", joints.length === 22 * 3, `${joints.length}`);
check("joints finite", joints.every(Number.isFinite));
check("frame valid + depth sane", frame.valid && frame.depth > 0.6 && frame.depth < 6, `depth=${frame.depth.toFixed(2)}`);
check("head angles near zero frontal", Math.abs(frame.headPitchDeg) < 15 && Math.abs(frame.headYawDeg) < 15,
  `pitch=${frame.headPitchDeg.toFixed(1)} yaw=${frame.headYawDeg.toFixed(1)}`);
const lens = vals(frame.lengths);
check("lengths sane", lens.length === 7 && lens[0] > 0.2 && lens[0] < 0.8,
  `shoulderW=${lens[0]?.toFixed(3)}`);

const hands = new mod.HandTracker();
const hand = new Array(21 * 3).fill(0);
for (let i = 0; i < 21; i++) { hand[i * 3] = 0.4; hand[i * 3 + 1] = 0.3; }
// straight index finger along +y (image coords are fine for angle math)
hand[5 * 3] = 0.43; hand[5 * 3 + 1] = 0.38;
hand[6 * 3] = 0.43; hand[6 * 3 + 1] = 0.43;
hand[7 * 3] = 0.43; hand[7 * 3 + 1] = 0.47;
hand[8 * 3] = 0.43; hand[8 * 3 + 1] = 0.50;
let hf = null;
for (let i = 0; i < 20; i++) hf = hands.update(hand, 1 / 60);
check("hand tracker runs", hf.valid && vals(hf.fingerCurl()).length === 5, `curl=${hf.curl.toFixed(3)}`);

const cv = new mod.CvPipeline();
cv.init("/haarcascade_frontalface_default.xml");
const blank = new Uint8Array(64 * 64 * 4);
const fb = cv.processFrame(blank, 64, 64);
check("cv pipeline blank frame safe", fb.found === false);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

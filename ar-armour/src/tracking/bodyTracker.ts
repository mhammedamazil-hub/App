import * as THREE from "three";
import type { HandDetection, HandSearchRegion, PoseFrame } from "@/vision/landmarker";
import { OneEuro, OneEuro3 } from "./oneEuro";
import { HEAD_HEIGHT_PER_EAR_SPAN, SIDES, type ArmourMeta, type Side } from "./skeleton";

/**
 * Converts MediaPipe pose + hand landmarks into a temporally smoothed 3D body in
 * CAMERA SPACE (metres; camera at origin looking down -Z, +Y up, +X = image right
 * of the unmirrored camera frame). Every joint lies exactly on the camera ray of its
 * image landmark, so the armour projects onto the person in the video.
 */

export const JOINTS = [
  "head",
  "neck",
  "chest",
  "spine",
  "hips",
  "shoulder_L",
  "shoulder_R",
  "elbow_L",
  "elbow_R",
  "wrist_L",
  "wrist_R",
  "knuckle_L",
  "knuckle_R",
  "hip_L",
  "hip_R",
  "knee_L",
  "knee_R",
  "ankle_L",
  "ankle_R",
  "toe_L",
  "toe_R",
] as const;
export type Joint = (typeof JOINTS)[number];

export type Facing = "FRONT" | "LEFT" | "RIGHT" | "BACK";

// MediaPipe pose indices
const LM: Record<string, number> = {
  shoulder_L: 11,
  shoulder_R: 12,
  elbow_L: 13,
  elbow_R: 14,
  wrist_L: 15,
  wrist_R: 16,
  pinky_L: 17,
  pinky_R: 18,
  index_L: 19,
  index_R: 20,
  hip_L: 23,
  hip_R: 24,
  knee_L: 25,
  knee_R: 26,
  ankle_L: 27,
  ankle_R: 28,
  toe_L: 31,
  toe_R: 32,
};

const MIRROR: number[] = (() => {
  const m = Array.from({ length: 33 }, (_, i) => i);
  const pairs = [
    [1, 4],
    [2, 5],
    [3, 6],
    [7, 8],
    [9, 10],
    [11, 12],
    [13, 14],
    [15, 16],
    [17, 18],
    [19, 20],
    [21, 22],
    [23, 24],
    [25, 26],
    [27, 28],
    [29, 30],
    [31, 32],
  ];
  for (const [a, b] of pairs) {
    m[a] = b;
    m[b] = a;
  }
  return m;
})();

// segments used for metric depth estimation
const SEGMENTS: [number, number][] = [
  [11, 12],
  [23, 24],
  [11, 23],
  [12, 24],
  [11, 13],
  [13, 15],
  [12, 14],
  [14, 16],
  [23, 25],
  [25, 27],
  [24, 26],
  [26, 28],
];

// limb joints with kinematic fallback: [joint, parent]
const CHAINS: [Joint, Joint][] = [
  ["elbow_L", "shoulder_L"],
  ["wrist_L", "elbow_L"],
  ["elbow_R", "shoulder_R"],
  ["wrist_R", "elbow_R"],
  ["knee_L", "hip_L"],
  ["ankle_L", "knee_L"],
  ["toe_L", "ankle_L"],
  ["knee_R", "hip_R"],
  ["ankle_R", "knee_R"],
  ["toe_R", "ankle_R"],
];

const FINGERS: [number, number, number, number][] = [
  [5, 6, 7, 8],
  [9, 10, 11, 12],
  [13, 14, 15, 16],
  [17, 18, 19, 20],
];

export interface HandState {
  valid: boolean;
  lastSeen: number;
  /** wrist -> middle-finger MCP (unit, camera space) */
  y: THREE.Vector3;
  /** palm normal (unit, pointing out of the palm) */
  n: THREE.Vector3;
  knuckleOffset: THREE.Vector3;
  palmOffset: THREE.Vector3;
  /** 0 = open .. 1 = fully curled (whole-hand average) */
  curl: number;
  /** per-finger curl 0..1: [thumb, index, middle, ring, pinky] */
  fingerCurl: number[];
  /** per-finger extended flags [thumb..pinky] from tip-reach ratios */
  fingerExtended: boolean[];
  /** index extended while middle/ring/pinky are folded */
  pointing: boolean;
  fist: boolean;
  open: boolean;
  /** thumb tip → index tip pinch, normalised by palm size */
  pinch: boolean;
  pinchRatio: number;
  /** unambiguous closed fist (thumb tucked), used to veto a false pinch */
  fistHard: boolean;
  sizeM: number;
  /** wrist → middle MCP in video pixels (distant-hand diagnostic) */
  pixelSize: number;
  score: number;
  source: "full" | "roi" | "none";
  /** metric camera-space depth of the palm, derived from the world landmarks */
  depthM: number;
  /** 0..1 combined confidence (detector score x apparent size) */
  conf: number;
  /** consecutive inference passes without this hand */
  misses: number;
  /** smoothed image-space velocity (px/s) used to predict the next search window */
  readonly vel: { x: number; y: number };
  img: Float32Array;
  /** internal hysteresis for palm-normal flips */
  normalFlipSince: number;
}

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const makeJointMap = () => Object.fromEntries(JOINTS.map((j) => [j, new THREE.Vector3()])) as Record<Joint, THREE.Vector3>;

/**
 * Robust metric-depth estimate from several per-segment camera-depth guesses.
 *
 * Each body segment gives depth_i = focal_len * world_len_i / image_len_i.
 * A plain sum-ratio (Σworld / Σimage) lets one occluded or mis-detected
 * segment — its image length collapses while its world length stays sane —
 * drag the whole suit metres closer or further. The median throws such
 * outliers away entirely: with a dozen segments at least half are honest on
 * any frame where the pose model is working at all. Returns null when there
 * is nothing to estimate from (the caller then keeps the previous depth).
 * Exported for unit testing (tests/mark85.test.ts).
 */
export function robustMedianDepth(estimates: number[]): number | null {
  const clean = estimates.filter((d) => Number.isFinite(d) && d > 0);
  if (clean.length === 0) return null;
  clean.sort((a, b) => a - b);
  const mid = clean.length >> 1;
  return clean.length % 2 === 1 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2;
}

// Head orientation is built from the ear midpoint and the EYE midpoint. Both lie
// on the Frankfurt horizontal plane, so a level head yields a level frame with no
// empirical pitch fudge. (Using the nose tip instead pitched the helmet ~15° down
// permanently, because the nose tip sits below that plane.)
const HEAD_PITCH_LIMIT = 0.95; // ~54°, enough for look-up / look-down
const HEAD_YAW_LIMIT = 1.35;
const HEAD_ROLL_LIMIT = 0.7;


export class BodyTracker {
  videoW = 640;
  videoH = 480;
  focal = 500;
  fovYDeg = 50;
  holdMs = 1200;
  minVis = 0.35;

  valid = false;
  tracking = false;
  everSeen = false;
  confidence = 0;
  lostMs = 0;
  depth = 2.5;
  bodyScale = 1;
  yawDeg = 0;
  /** head orientation relative to the torso (degrees) */
  headYawDeg = 0;
  headPitchDeg = 0;
  headRollDeg = 0;
  /** approximate gaze direction in camera space (head forward, not eye gaze) */
  readonly gaze = new THREE.Vector3(0, 0, 1);
  /** metric ear-to-ear span from the world landmarks (for helmet fitting) */
  headSpanM = 0.155;
  headSpanValid = false;
  facing: Facing = "FRONT";
  swapped = false;
  backFacing = false;
  faceScore = 1;
  activity = "IDLE";
  speed = 0;

  /** filtered at inference rate */
  readonly target = makeJointMap();
  /** smoothed per render frame (what the armour uses) */
  readonly joints = makeJointMap();
  /** per-joint velocity of the filtered targets (m/s); drives render-time prediction in step() */
  readonly vel = makeJointMap();
  private lastTgt = makeJointMap();
  private pv = new THREE.Vector3();
  private pp = new THREE.Vector3();
  /** limb visibility hysteresis latch — stops show/hide flicker hovering at the threshold */
  private limbShown: Partial<Record<Joint, boolean>> = {};
  readonly vis = Object.fromEntries(JOINTS.map((j) => [j, 0])) as Record<Joint, number>;
  /** L/R-corrected landmarks (image + world) */
  readonly img = new Float32Array(33 * 4);
  readonly world = new Float32Array(33 * 4);
  readonly headQ = new THREE.Quaternion();
  headFromFace = false;
  readonly hands: Record<Side, HandState>;
  readonly lengths = { shoulderW: 0.36, torso: 0.5, hipW: 0.25, upperArm: 0.29, foreArm: 0.26, thigh: 0.43, shin: 0.41 };

  private raw = makeJointMap();
  private filters = Object.fromEntries(JOINTS.map((j) => [j, new OneEuro3(1.6, 1.2, 1.0)])) as Record<Joint, OneEuro3>;
  private depthFilter = new OneEuro(0.5, 0.08, 1.0);
  private local: Partial<Record<Joint, THREE.Vector3>> = {};
  private hiddenMs = Object.fromEntries(JOINTS.map((j) => [j, 0])) as Record<Joint, number>;
  private handFilters: Record<Side, { y: OneEuro3; n: OneEuro3; curl: OneEuro; depth: OneEuro }>;
  private prevHandPx: Record<Side, { x: number; y: number; t: number }> = {
    L: { x: 0, y: 0, t: -1e9 },
    R: { x: 0, y: 0, t: -1e9 },
  };
  private wristCorrection: Record<Side, THREE.Vector3> = { L: new THREE.Vector3(), R: new THREE.Vector3() };
  private restHandLength = 0.0606;
  private regionPool: HandSearchRegion[] = [
    { side: "L", x: 0, y: 0, radius: 64 },
    { side: "R", x: 0, y: 0, radius: 64 },
  ];
  private regionState: Record<Side, { x: number; y: number; radius: number; ready: boolean; last: number }> = {
    L: { x: 0, y: 0, radius: 64, ready: false, last: -1e9 },
    R: { x: 0, y: 0, radius: 64, ready: false, last: -1e9 },
  };
  /** hand metric depth available and trusted (from the world landmarks) */
  handDepthValid: Record<Side, boolean> = { L: false, R: false };
  readonly searchRegions: HandSearchRegion[] = [];
  private headTarget = new THREE.Quaternion();
  private resetPending = true;
  private snapRender = true;
  private lastPoseT = 0;
  private backTimer = 0;
  private mirrorTimer = 0;
  private anatTimer = 0;
  private frontTimer = 0;
  private prevHips = new THREE.Vector3();
  private hipsVel = new THREE.Vector3();
  private prevAnkles = [new THREE.Vector3(), new THREE.Vector3()];
  private ankleSpeed = 0;
  private baselineY = NaN;
  private jumpUntil = 0;
  private prevYaw = 0;
  private yawRate = 0;

  // rest-model data
  private tSpine: number;
  private tChest: number;
  private tNeck: number;
  private restShoulderW: number;
  private restTorso: number;
  private headUp: THREE.Vector3;
  private restLocal: Partial<Record<Joint, THREE.Vector3>> = {};

  // scratch
  private t1 = new THREE.Vector3();
  private t2 = new THREE.Vector3();
  private t3 = new THREE.Vector3();
  private t4 = new THREE.Vector3();
  private vx = new THREE.Vector3();
  private vy = new THREE.Vector3();
  private vz = new THREE.Vector3();
  private m = new THREE.Matrix4();
  private qT = new THREE.Quaternion();
  private qTi = new THREE.Quaternion();
  private q2 = new THREE.Quaternion();
  private e = new THREE.Euler();
  private hA = new THREE.Vector3();
  private hB = new THREE.Vector3();
  private hC = new THREE.Vector3();
  private hD = new THREE.Vector3();
  private hE = new THREE.Vector3();
  private hF = new THREE.Vector3();

  constructor(meta: ArmourMeta) {
    const J = (k: string) => new THREE.Vector3(...meta.joints[k]);
    const hips = J("hips");
    const sMid = J("shoulder_L").add(J("shoulder_R")).multiplyScalar(0.5);
    const span = sMid.y - hips.y;
    this.tSpine = (J("spine").y - hips.y) / span;
    this.tChest = (J("chest").y - hips.y) / span;
    this.tNeck = (J("neck").y - hips.y) / span;
    this.restShoulderW = J("shoulder_L").distanceTo(J("shoulder_R"));
    this.restTorso = sMid.distanceTo(hips);
    this.restHandLength = J("wrist_R").distanceTo(J("knuckle_R"));
    this.headUp = J("head").sub(J("neck"));
    for (const [j, p] of CHAINS) this.restLocal[j] = J(j).sub(J(p));

    const mkHand = (): HandState => ({
      valid: false,
      lastSeen: -1e9,
      y: new THREE.Vector3(0, -1, 0),
      n: new THREE.Vector3(0, 0, 1),
      knuckleOffset: new THREE.Vector3(0, -0.09, 0),
      palmOffset: new THREE.Vector3(0, -0.05, 0),
      curl: 0,
      fingerCurl: [0, 0, 0, 0, 0],
      fingerExtended: [true, true, true, true, true],
      pointing: false,
      fist: false,
      open: false,
      pinch: false,
      pinchRatio: 1,
      fistHard: false,
      sizeM: 0.085,
      pixelSize: 0,
      score: 0,
      source: "none",
      depthM: 2.5,
      conf: 0,
      misses: 0,
      vel: { x: 0, y: 0 },
      img: new Float32Array(21 * 3),
      normalFlipSince: -1,
    });
    this.hands = { L: mkHand(), R: mkHand() };
    this.handFilters = {
      L: { y: new OneEuro3(2, 0.8), n: new OneEuro3(2, 0.8), curl: new OneEuro(2.5, 1), depth: new OneEuro(0.9, 0.35) },
      R: { y: new OneEuro3(2, 0.8), n: new OneEuro3(2, 0.8), curl: new OneEuro(2.5, 1), depth: new OneEuro(0.9, 0.35) },
    };
  }

  setCamera(w: number, h: number, fovLongDeg: number) {
    this.videoW = w;
    this.videoH = h;
    this.focal = Math.max(w, h) / 2 / Math.tan((fovLongDeg * Math.PI) / 360);
    this.fovYDeg = (2 * Math.atan(h / 2 / this.focal) * 180) / Math.PI;
  }

  unproject(u: number, v: number, d: number, out: THREE.Vector3) {
    return out.set(((u - 0.5) * this.videoW * d) / this.focal, (-(v - 0.5) * this.videoH * d) / this.focal, -d);
  }

  /** camera-space point -> normalised image coords of the unmirrored frame */
  project(p: THREE.Vector3, out: { x: number; y: number }) {
    const d = Math.max(1e-3, -p.z);
    out.x = (p.x * this.focal) / (d * this.videoW) + 0.5;
    out.y = (-p.y * this.focal) / (d * this.videoH) + 0.5;
    return out;
  }

  markNoPose() {
    this.tracking = false;
  }

  updatePose(f: PoseFrame, now: number) {
    if (!f.found) {
      this.tracking = false;
      return;
    }
    const dt = this.lastPoseT ? clamp((now - this.lastPoseT) / 1000, 0.001, 0.25) : 1 / 15;
    this.lastPoseT = now;
    if (!this.valid || this.lostMs > this.holdMs) this.resetPending = true;

    const W = f.world;
    const I = f.img;

    // ---- front / back disambiguation (single camera cannot see hidden side) ----
    this.faceScore = (I[3] + I[2 * 4 + 3] + I[5 * 4 + 3] + I[9 * 4 + 3] + I[10 * 4 + 3]) / 5;
    const sx = W[44] - W[48];
    const sy = -(W[45] - W[49]);
    const sz = -(W[46] - W[50]);
    const ux = (W[44] + W[48] - W[92] - W[96]) / 2;
    const uy = -(W[45] + W[49] - W[93] - W[97]) / 2;
    const uz = -(W[46] + W[50] - W[94] - W[98]) / 2;
    const nx = sy * uz - sz * uy;
    const ny = sz * ux - sx * uz;
    let nz = sx * uy - sy * ux;
    const nLen = Math.hypot(nx, ny, nz) || 1;
    const nnx = nx / nLen;
    const nny = ny / nLen;
    nz /= nLen;
    // Nose-vs-shoulder-plane geometry: with anatomical labels the nose lies on
    // the +normal side of the shoulder plane whether the person faces the
    // camera or away; image-side labelling mirrors the normal and puts the
    // nose on the negative side. Face visibility alone proved unreliable from
    // behind (occluded face points keep high visibility), which previously
    // left the tracker stuck on FRONT with the reactor facing the camera.
    const shoulderW = Math.hypot(sx, sy, sz) || 1;
    const noseSide =
      (nnx * (W[0] - (W[44] + W[48]) / 2) -
        nny * (W[1] - (W[45] + W[49]) / 2) -
        nz * (W[2] - (W[46] + W[50]) / 2)) /
      shoulderW;
    if (noseSide < -0.05) {
      this.mirrorTimer += dt;
      this.anatTimer = 0;
    } else if (noseSide > 0.05) {
      this.anatTimer += dt;
      this.mirrorTimer = 0;
    } else {
      this.mirrorTimer = 0;
      this.anatTimer = 0;
    }
    if (this.mirrorTimer > 0.18) this.swapped = true;
    else if (this.anatTimer > 0.18) this.swapped = false;
    // Facing from the corrected torso normal; visibility breaks ties only.
    const cnx = this.swapped ? -nnx : nnx;
    const cnz = this.swapped ? -nz : nz;
    const yawEst = (Math.atan2(cnx, cnz) * 180) / Math.PI;
    const ayEst = Math.abs(yawEst);
    if (ayEst > 135 || (this.faceScore < 0.22 && ayEst > 100)) {
      this.backTimer += dt;
      this.frontTimer = 0;
    } else if (ayEst < 70 && this.faceScore > 0.35) {
      this.frontTimer += dt;
      this.backTimer = 0;
    } else {
      this.backTimer = 0;
      this.frontTimer = 0;
    }
    if (this.backTimer > 0.22) this.backFacing = true;
    else if (this.frontTimer > 0.15) this.backFacing = false;
    for (let i = 0; i < 33; i++) {
      const s = (this.swapped ? MIRROR[i] : i) * 4;
      const o = i * 4;
      for (let k = 0; k < 4; k++) {
        this.img[o + k] = I[s + k];
        this.world[o + k] = W[s + k];
      }
    }
    const Id = this.img;
    const Wd = this.world;

    // ---- metric depth from projected world-segment lengths ----
    // Per segment: depth_i = focal * worldLen_i / imageLen_i (XY components
    // only — a segment pointing at the camera has a short image length but a
    // full world length, which is exactly the foreshortening the ratio sees).
    // Combined with the median (see robustMedianDepth) so one bad segment
    // cannot pull the whole suit. Falls back to the legacy sum-ratio when
    // fewer than three segments are trustworthy.
    if (this.resetPending) this.depthFilter.reset();
    let sumW = 0;
    let sumI = 0;
    const estimates: number[] = [];
    for (const [a, b] of SEGMENTS) {
      if (Id[a * 4 + 3] < 0.6 || Id[b * 4 + 3] < 0.6) continue;
      const wLen = Math.hypot(Wd[a * 4] - Wd[b * 4], Wd[a * 4 + 1] - Wd[b * 4 + 1]);
      const iLen = Math.hypot((Id[a * 4] - Id[b * 4]) * this.videoW, (Id[a * 4 + 1] - Id[b * 4 + 1]) * this.videoH);
      if (wLen < 0.02 || iLen < 2) continue;
      sumW += wLen;
      sumI += iLen;
      estimates.push(clamp((this.focal * wLen) / iLen, 0.4, 8));
    }
    const median = estimates.length >= 3 ? robustMedianDepth(estimates) : null;
    const sumRatio = sumI > 20 && sumW > 0.05 ? clamp((this.focal * sumW) / sumI, 0.4, 8) : null;
    const measuredDepth = median ?? sumRatio;
    if (measuredDepth !== null) {
      const measured = measuredDepth;
      // Depth drives WHERE the whole suit sits, so it must converge quickly when
      // the person walks toward/away from the camera, yet stay smooth when they
      // stand still. Gate the convergence rate on how far off the estimate is:
      // a large disagreement means real motion, not noise.
      const err = Math.abs(measured - this.depth);
      const rate = err > 0.12 ? 14 : err > 0.04 ? 7 : 2.2;
      const prevDepth = this.depth;
      this.depth = this.depthFilter.approach(measured, dt, rate);
      if (!this.resetPending) {
        // Bound the per-update jump: at close range segments leave the frame
        // and the median can swing, popping the whole suit's scale.
        const maxDelta = prevDepth * 0.45 * dt + 0.02;
        this.depth = clamp(this.depth, prevDepth - maxDelta, prevDepth + maxDelta);
      }
    }

    const cam = (i: number, out: THREE.Vector3) =>
      this.unproject(Id[i * 4], Id[i * 4 + 1], Math.max(0.25, this.depth + Wd[i * 4 + 2]), out);
    const r = this.raw;
    for (const key of Object.keys(LM)) {
      if (key in r) cam(LM[key], r[key as Joint]);
    }
    r.hips.addVectors(r.hip_L, r.hip_R).multiplyScalar(0.5);
    const sMid = this.t1.addVectors(r.shoulder_L, r.shoulder_R).multiplyScalar(0.5);
    r.spine.lerpVectors(r.hips, sMid, this.tSpine);
    r.chest.lerpVectors(r.hips, sMid, this.tChest);
    r.neck.lerpVectors(r.hips, sMid, this.tNeck);

    // torso orientation from raw points (used for fallbacks)
    this.vx.subVectors(r.shoulder_L, r.shoulder_R).normalize();
    this.vy.subVectors(sMid, r.hips).normalize();
    this.vz.crossVectors(this.vx, this.vy).normalize();
    this.vy.crossVectors(this.vz, this.vx);
    this.m.makeBasis(this.vx, this.vy, this.vz);
    this.qT.setFromRotationMatrix(this.m);
    this.qTi.copy(this.qT).invert();

    // ---- per-user length calibration (slow EMA, only with good visibility) ----
    const a = this.resetPending ? 1 : 1 - Math.exp(-dt / 1.5);
    const v = (i: number) => Id[i * 4 + 3];
    const freezeLengths = this.depth < 0.9 && !this.resetPending;
    const ema = (key: keyof BodyTracker["lengths"], value: number, ok: boolean) => {
      if (ok && !freezeLengths && Number.isFinite(value)) this.lengths[key] += (value - this.lengths[key]) * a;
    };
    ema("shoulderW", r.shoulder_L.distanceTo(r.shoulder_R), v(11) > 0.6 && v(12) > 0.6);
    ema("torso", sMid.distanceTo(r.hips), v(11) > 0.6 && v(23) > 0.5);
    ema("hipW", r.hip_L.distanceTo(r.hip_R), v(23) > 0.5 && v(24) > 0.5);
    ema("upperArm", (r.shoulder_L.distanceTo(r.elbow_L) + r.shoulder_R.distanceTo(r.elbow_R)) / 2, v(13) > 0.7 && v(14) > 0.7);
    ema("foreArm", (r.elbow_L.distanceTo(r.wrist_L) + r.elbow_R.distanceTo(r.wrist_R)) / 2, v(15) > 0.7 && v(16) > 0.7);
    ema("thigh", (r.hip_L.distanceTo(r.knee_L) + r.hip_R.distanceTo(r.knee_R)) / 2, v(25) > 0.7 && v(26) > 0.7);
    ema("shin", (r.knee_L.distanceTo(r.ankle_L) + r.knee_R.distanceTo(r.ankle_R)) / 2, v(27) > 0.7 && v(28) > 0.7);
    this.bodyScale = clamp(
      0.5 * (this.lengths.shoulderW / this.restShoulderW) + 0.5 * (this.lengths.torso / this.restTorso),
      0.55,
      1.6,
    );

    // ---- hidden limbs: keep last reliable pose relative to torso, relax to rest ----
    for (const [j, p] of CHAINS) {
      const vis = Id[LM[j] * 4 + 3];
      this.vis[j] = vis;
      // Hysteresis: a limb must clear minVis+margin to appear but only fall
      // below minVis-margin to disappear — hovering at the threshold no
      // longer strobes the limb between tracked pose and rest-relax pose.
      const shownNow = this.limbShown[j] ?? false;
      const showNow = shownNow ? vis >= this.minVis - 0.06 : vis >= this.minVis + 0.07;
      this.limbShown[j] = showNow;
      if (showNow) {
        (this.local[j] ??= new THREE.Vector3()).subVectors(r[j], r[p]).applyQuaternion(this.qTi);
        this.hiddenMs[j] = 0;
      } else {
        this.hiddenMs[j] += dt * 1000;
        const rest = this.t2.copy(this.restLocal[j]!).multiplyScalar(this.bodyScale);
        const L = (this.local[j] ??= rest.clone());
        if (this.hiddenMs[j] > 1500) L.lerp(rest, 1 - Math.exp(-dt * 1.5));
        r[j].copy(L).applyQuaternion(this.qT).add(r[p]);
      }
    }
    for (const j of ["shoulder_L", "shoulder_R", "hip_L", "hip_R"] as const) this.vis[j] = Id[LM[j] * 4 + 3];
    this.vis.hips = Math.min(this.vis.hip_L, this.vis.hip_R);
    this.vis.chest = this.vis.spine = this.vis.neck = Math.min(this.vis.shoulder_L, this.vis.shoulder_R);

    // head = ear midpoint (helmet centre) or kinematic estimate
    const earVis = Math.min(v(7), v(8));
    this.vis.head = earVis;
    if (earVis > 0.2) {
      cam(7, this.t2);
      cam(8, this.t3);
      r.head.addVectors(this.t2, this.t3).multiplyScalar(0.5);
    } else {
      r.head.copy(this.headUp).multiplyScalar(this.bodyScale).applyQuaternion(this.qT).add(r.neck);
    }

    // knuckles (hand bone end) from hand landmarks when fresh, otherwise pose index/pinky
    for (const side of SIDES) {
      const h = this.hands[side];
      const wrist = r[`wrist_${side}`];
      const kn = r[`knuckle_${side}`];
      if (h.valid && now - h.lastSeen < 400) {
        kn.copy(wrist).add(h.knuckleOffset);
      } else {
        cam(LM[`index_${side}`], this.t2);
        cam(LM[`pinky_${side}`], this.t3);
        kn.addVectors(this.t2, this.t3).multiplyScalar(0.5);
        if (kn.distanceTo(wrist) < 0.02) kn.copy(wrist).add(this.t4.set(0, -0.08, 0).applyQuaternion(this.qT));
      }
      this.vis[`knuckle_${side}`] = this.vis[`wrist_${side}`];
    }

    // ---- temporal filtering ----
    for (const j of JOINTS) {
      if (this.resetPending) this.filters[j].reset();
      this.filters[j].filter(this.target[j].copy(r[j]), dt);
    }

    // ---- head orientation from ears + eyes (clamped relative to the torso) ----
    const eyeVis = Math.min(v(2), v(5));
    if (!this.backFacing && this.faceScore > 0.5 && earVis > 0.4 && eyeVis > 0.4) {
      cam(7, this.t2); // left ear
      cam(8, this.t3); // right ear
      cam(2, this.t4); // left eye inner
      this.hA.copy(this.t4);
      cam(5, this.t4); // right eye inner
      this.hA.add(this.t4).multiplyScalar(0.5); // eye midpoint (on the Frankfurt plane)
      this.vx.subVectors(this.t2, this.t3).normalize();
      const earMid = this.t2.add(this.t3).multiplyScalar(0.5);
      this.vz.subVectors(this.hA, earMid);
      this.vz.addScaledVector(this.vx, -this.vz.dot(this.vx)).normalize();
      if (this.vz.lengthSq() > 1e-6) {
        this.vy.crossVectors(this.vz, this.vx);
        this.m.makeBasis(this.vx, this.vy, this.vz);
        this.q2.setFromRotationMatrix(this.m);
        const rel = this.q2.premultiply(this.qTi);
        this.e.setFromQuaternion(rel, "YXZ");
        this.e.set(
          clamp(this.e.x, -HEAD_PITCH_LIMIT, HEAD_PITCH_LIMIT),
          clamp(this.e.y, -HEAD_YAW_LIMIT, HEAD_YAW_LIMIT),
          clamp(this.e.z, -HEAD_ROLL_LIMIT, HEAD_ROLL_LIMIT),
          "YXZ",
        );
        rel.setFromEuler(this.e);
        this.headTarget.copy(this.qT).multiply(rel);
        this.headFromFace = true;
      } else {
        this.headTarget.copy(this.qT);
        this.headFromFace = false;
      }
    } else {
      this.headTarget.copy(this.qT);
      this.headFromFace = false;
    }

    // ---- metric head size from WORLD landmarks (view-angle independent) ----
    // Used to fit the helmet to the actual head instead of a blanket multiplier.
    if (earVis > 0.5) {
      const span = Math.hypot(Wd[7 * 4] - Wd[8 * 4], Wd[7 * 4 + 1] - Wd[8 * 4 + 1]);
      if (span > 0.05 && span < 0.4) {
        this.headSpanM += (span - this.headSpanM) * (this.resetPending ? 1 : 1 - Math.exp(-dt / 1.2));
        this.headSpanValid = true;
      }
    }

    // ---- head orientation (separate from body yaw) ----
    // Head rotation relative to the torso, plus an approximate gaze vector
    // (head forward axis). This is head direction, not precise eye gaze.
    {
      const rel = this.q2.copy(this.headTarget).premultiply(this.qTi);
      this.e.setFromQuaternion(rel, "YXZ");
      this.headYawDeg = (this.e.y * 180) / Math.PI;
      this.headPitchDeg = (this.e.x * 180) / Math.PI;
      this.headRollDeg = (this.e.z * 180) / Math.PI;
      this.gaze.set(0, 0, 1).applyQuaternion(this.headTarget).normalize();
    }

    // ---- orientation, facing and activity ----
    const T = this.target;
    this.vx.subVectors(T.shoulder_L, T.shoulder_R);
    this.vy.subVectors(T.neck, T.hips);
    this.vz.crossVectors(this.vx, this.vy).normalize();
    const yaw = (Math.atan2(this.vz.x, this.vz.z) * 180) / Math.PI;
    let dy = yaw - this.prevYaw;
    if (dy > 180) dy -= 360;
    if (dy < -180) dy += 360;
    this.yawRate += ((dy / dt) - this.yawRate) * (1 - Math.exp(-dt * 5));
    this.prevYaw = yaw;
    this.yawDeg = yaw;
    const ay = Math.abs(yaw);
    this.facing = ay <= 50 ? "FRONT" : ay >= 130 ? "BACK" : yaw > 0 ? "LEFT" : "RIGHT";

    if (!this.resetPending) {
      this.t2.subVectors(T.hips, this.prevHips).divideScalar(dt);
      this.hipsVel.lerp(this.t2, 1 - Math.exp(-dt * 6));
      if (v(27) > 0.5 && v(28) > 0.5) {
        const s =
          (this.t2.subVectors(T.ankle_L, this.prevAnkles[0]).length() + this.t3.subVectors(T.ankle_R, this.prevAnkles[1]).length()) /
          (2 * dt);
        this.ankleSpeed += (s - this.ankleSpeed) * (1 - Math.exp(-dt * 4));
      } else {
        this.ankleSpeed *= 0.8;
      }
    }
    this.prevHips.copy(T.hips);
    this.prevAnkles[0].copy(T.ankle_L);
    this.prevAnkles[1].copy(T.ankle_R);
    const horiz = Math.hypot(this.hipsVel.x, this.hipsVel.z);
    this.speed = horiz;
    if (Number.isNaN(this.baselineY) || this.resetPending) this.baselineY = T.hips.y;
    else if (Math.abs(this.hipsVel.y) < 0.25) this.baselineY += (T.hips.y - this.baselineY) * (1 - Math.exp(-dt / 3));
    const legLen = this.lengths.thigh + this.lengths.shin;
    const kneeAngle = (side: Side) => {
      this.t2.subVectors(T[`hip_${side}`], T[`knee_${side}`]);
      this.t3.subVectors(T[`ankle_${side}`], T[`knee_${side}`]);
      return (this.t2.angleTo(this.t3) * 180) / Math.PI;
    };
    const knees = (kneeAngle("L") + kneeAngle("R")) / 2;
    if (T.hips.y > this.baselineY + 0.08 * legLen && this.hipsVel.y > 0.35) this.jumpUntil = now + 450;
    const noseY = Id[1]; // landmark 0 (nose), y component
    const wristUp = (i: number) => Id[i * 4 + 3] > 0.5 && Id[i * 4 + 1] < noseY;
    const upL = Id[15 * 4 + 3] > 0.5 && Id[15 * 4 + 1] < Id[11 * 4 + 1];
    const upR = Id[16 * 4 + 3] > 0.5 && Id[16 * 4 + 1] < Id[12 * 4 + 1];
    const legsVisible = v(25) > 0.5 && v(26) > 0.5;
    if (now < this.jumpUntil) this.activity = "JUMPING";
    else if (legsVisible && knees < 125 && T.hips.y < this.baselineY - 0.12 * legLen) this.activity = "CROUCHING";
    else if (Math.abs(this.yawRate) > 100) this.activity = "TURNING";
    else if (this.ankleSpeed > 1.8 || horiz > 1.6) this.activity = "RUNNING";
    else if (this.ankleSpeed > 0.55 || horiz > 0.45) this.activity = "WALKING";
    else if (wristUp(15) && wristUp(16)) this.activity = "ARMS ABOVE HEAD";
    else if (upL && upR) this.activity = "ARMS RAISED";
    else if (upL || upR) this.activity = "ARM RAISED";
    else this.activity = "STANDING";

    this.tracking = true;
    this.everSeen = true;
    if (!this.valid || this.resetPending) this.snapRender = true;
    this.valid = true;
    this.lostMs = 0;
    this.resetPending = false;
  }

  /**
   * Wrist-centred search windows for the zoomed hand pass. The window follows
   * the hand landmarks when available, otherwise the pose wrist and forearm
   * direction. During a short dropout the last window expands instead of jumping.
   */
  getHandSearchRegions(now: number): HandSearchRegion[] {
    this.searchRegions.length = 0;
    for (const side of SIDES) {
      const h = this.hands[side];
      const state = this.regionState[side];
      const region = this.regionPool[side === "L" ? 0 : 1];
      const wi = side === "L" ? 15 : 16;
      const ei = side === "L" ? 13 : 14;
      const handFresh = h.valid && now - h.lastSeen < 700 && h.pixelSize > 0;
      const poseVis = this.img[wi * 4 + 3];
      let x = state.x;
      let y = state.y;
      let radius = state.radius;
      let have = false;

      if (handFresh) {
        // Centre between wrist and middle MCP: this keeps the whole palm in
        // frame even when the fingers point in an unexpected direction.
        x = ((h.img[0] + h.img[27]) * 0.5) * this.videoW;
        y = ((h.img[1] + h.img[28]) * 0.5) * this.videoH;
        // Extrapolate while the detection ages, so the window LEADS a moving
        // hand instead of lagging behind it (this is what makes reacquisition
        // possible at speed rather than after the hand stops).
        const age = Math.min(0.5, Math.max(0, (now - h.lastSeen) / 1000));
        if (age > 0.09) {
          x += h.vel.x * age;
          y += h.vel.y * age;
          radius *= 1 + age * 1.1;
        }
        radius = clamp(Math.max(42, radius), 44, 210);
        have = true;
      } else if (poseVis > 0.2) {
        x = this.img[wi * 4] * this.videoW;
        y = this.img[wi * 4 + 1] * this.videoH;
        const ex = this.img[ei * 4] * this.videoW;
        const ey = this.img[ei * 4 + 1] * this.videoH;
        const dx = x - ex;
        const dy = y - ey;
        const len = Math.hypot(dx, dy) || 1;
        const handPx = clamp((0.18 * this.focal) / Math.max(0.35, this.depth), 14, 170);
        x += (dx / len) * handPx * 0.6;
        y += (dy / len) * handPx * 0.6;
        radius = clamp(handPx * 3.1, 48, 200);
        have = true;
      } else if (state.ready && now - state.last < 1800) {
        // Reacquisition: predict forward from the hand's own velocity and widen
        // the window, so a fast-moving hand is found again without a jump.
        const dtLost = Math.min(0.35, (now - state.last) / 1000);
        x = state.x + h.vel.x * dtLost;
        y = state.y + h.vel.y * dtLost;
        radius = state.radius * (1.45 + dtLost * 1.6);
        have = true;
      }
      if (!have) continue;

      const stale = !state.ready || now - state.last > 600;
      const k = stale ? 1 : 0.42;
      state.x += (x - state.x) * k;
      state.y += (y - state.y) * k;
      state.radius += (radius - state.radius) * (stale ? 1 : 0.25);
      state.ready = true;
      state.last = now;
      // Push a snapshot, never the pooled object: callers may hold these across
      // calls, and aliasing would silently rewrite a region they already read.
      region.side = side;
      region.x = state.x;
      region.y = state.y;
      region.radius = state.radius;
      this.searchRegions.push({ side, x: state.x, y: state.y, radius: state.radius });
    }
    return this.searchRegions;
  }

  /**
   * Associate hand detections with the left/right arms.
   *
   * This is a GLOBAL assignment over every (side, detection) pair, not a
   * per-side first-match loop. A per-side loop lets one hand steal the other
   * hand's detection (and a side with no pose anchor would fall back to the
   * image centre and match anything). Every candidate is scored, the best pair
   * is committed, and the process repeats — so each physical hand can only ever
   * be claimed once, by the arm it actually belongs to.
   */
  updateHands(dets: HandDetection[], count: number, now: number) {
    const aspect = this.videoW / this.videoH;
    const n = Math.min(count, dets.length);
    const claimedDet = new Array<boolean>(n).fill(false);
    const claimedSide: Record<Side, boolean> = { L: false, R: false };

    const anchor = (side: Side): { u: number; v: number; confident: boolean } => {
      const h = this.hands[side];
      const wi = side === "L" ? 15 : 16;
      const poseUsable = this.valid && this.img[wi * 4 + 3] > 0.15;
      if (poseUsable) return { u: this.img[wi * 4], v: this.img[wi * 4 + 1], confident: true };
      // Held hand position is the next best anchor; the image centre is NOT an
      // anchor, because a centred guess would happily claim either hand.
      if (h.valid && h.pixelSize > 0) return { u: h.img[0], v: h.img[1], confident: false };
      return { u: NaN, v: NaN, confident: false };
    };

    const scorePair = (side: Side, k: number): number => {
      const det = dets[k];
      if (!det || det.pixelSize <= 0) return -Infinity;
      const a = anchor(side);
      const sideMatch = det.side === side;
      // A wrist-directed crop belongs to its own arm, full stop.
      if (det.source === "roi" && det.side && !sideMatch) return -Infinity;
      let d = 0;
      if (Number.isFinite(a.u)) {
        d = Math.hypot((det.img[0] - a.u) * aspect, det.img[1] - a.v);
        const maxD = det.source === "roi" ? 0.34 : a.confident ? 0.25 : 0.16;
        if (d > maxD) return -Infinity;
      } else {
        // No usable anchor: only accept a detection whose own label agrees,
        // and keep it tight so a hand is never invented for the wrong arm.
        if (!sideMatch) {
          if (!det.label) return -Infinity;
          const labelMatch = (det.label === "Left") === (side === "R");
          if (!labelMatch) return -Infinity;
        }
        d = 0.12;
      }
      // Zoomed candidates win for small/distant hands; a large confident
      // full-frame detection stays preferable up close.
      const zoomBonus = det.source === "roi" ? (det.pixelSize < 42 ? 0.9 : 0.15) : 0;
      const sizeBonus = clamp(det.pixelSize / 60, 0, 0.6);
      return det.score * 2 + (sideMatch ? 2.5 : 0) - d * 3 + zoomBonus + sizeBonus * det.score;
    };

    for (let round = 0; round < 2; round++) {
      let bestSide: Side | null = null;
      let bestK = -1;
      let bestScore = -Infinity;
      for (const side of SIDES) {
        if (claimedSide[side]) continue;
        for (let k = 0; k < n; k++) {
          if (claimedDet[k]) continue;
          const s = scorePair(side, k);
          if (s > bestScore) {
            bestScore = s;
            bestSide = side;
            bestK = k;
          }
        }
      }
      if (bestSide === null || bestK < 0) break;
      claimedSide[bestSide] = true;
      claimedDet[bestK] = true;
      this.applyHand(bestSide, dets[bestK], now);
    }
    // Distant detections can be intermittent; hold the last reliable hand pose
    // briefly while confidence decays, but never indefinitely, so a stale hand
    // cannot keep a gesture alive.
    for (const side of SIDES) {
      const h = this.hands[side];
      const age = now - h.lastSeen;
      h.valid = age < 1450;
      if (h.valid) {
        h.misses = 0;
      } else {
        h.misses++;
        h.conf = Math.max(0, h.conf - 0.12);
        h.pixelSize = 0;
      }
    }
  }

  /**
   * Independent metric depth for one hand.
   *
   * MediaPipe's hand WORLD landmarks are metric (metres, wrist-origin), so the
   * physical wrist→middle-MCP length is known. Comparing it with the same
   * segment's length in pixels gives the hand's own camera depth:
   *   depth = focal * metricLength / pixelLength
   * This is what lets a hand reaching toward or away from the camera be placed
   * at its real distance instead of inheriting the pose wrist's depth.
   */
  private handDepth(side: Side, det: HandDetection, now: number, stale: boolean): number {
    const h = this.hands[side];
    const w = det.world;
    const metric = Math.hypot(w[27] - w[0], w[28] - w[1], w[29] - w[2]);
    const px = Math.hypot((det.img[27] - det.img[0]) * this.videoW, (det.img[28] - det.img[1]) * this.videoH);
    if (metric < 0.03 || metric > 0.3 || px < 6) {
      this.handDepthValid[side] = false;
      return h.depthM;
    }
    const raw = clamp((this.focal * metric) / px, 0.3, 8);
    const f = this.handFilters[side].depth;
    if (stale) f.reset();
    h.depthM = f.filter(raw, stale ? 1 / 15 : clamp((now - h.lastSeen) / 1000, 0.001, 0.3));
    this.handDepthValid[side] = true;
    return h.depthM;
  }

  private applyHand(side: Side, det: HandDetection, now: number) {
    const w = det.world;
    const P = (i: number, out: THREE.Vector3) => out.set(w[i * 3] - w[0], -(w[i * 3 + 1] - w[1]), -(w[i * 3 + 2] - w[2]));
    const h = this.hands[side];
    const f = this.handFilters[side];
    const stale = now - h.lastSeen > 1800;
    const dt = stale ? 1 / 15 : clamp((now - h.lastSeen) / 1000, 0.001, 0.3);
    if (stale) {
      f.y.reset();
      f.n.reset();
      f.curl.reset();
      h.normalFlipSince = -1;
      h.vel.x = 0;
      h.vel.y = 0;
    }

    // ---- confidence + outlier rejection -------------------------------
    // A distant hand is only a few pixels wide, so its landmarks are noisier.
    // Confidence combines the detector score with apparent size, and drives how
    // hard we smooth (low confidence -> heavier smoothing, no teleports).
    const sizeConf = clamp(h.pixelSize > 0 ? det.pixelSize / 55 : 0.5, 0.25, 1);
    const conf = clamp(det.score * (0.45 + 0.55 * sizeConf), 0.05, 1);
    h.conf += (conf - h.conf) * (stale ? 1 : 0.4);

    const px = det.img[0] * this.videoW;
    const py = det.img[1] * this.videoH;
    const prev = this.prevHandPx[side];
    let outlier = false;
    if (!stale && prev.t > 0) {
      const expected = Math.hypot(h.vel.x, h.vel.y) * dt + 26;
      const jumped = Math.hypot(px - (prev.x + h.vel.x * dt), py - (prev.y + h.vel.y * dt));
      // Reject a detection that moved far beyond what its own velocity predicts.
      outlier = jumped > Math.max(expected * 2.2, 90) && h.conf > 0.3;
    }
    if (!stale) {
      const k = outlier ? 0.06 : 0.55;
      h.vel.x += ((px - prev.x) / Math.max(dt, 1e-3) - h.vel.x) * k;
      h.vel.y += ((py - prev.y) / Math.max(dt, 1e-3) - h.vel.y) * k;
    }
    prev.x = px;
    prev.y = py;
    prev.t = now;

    // Confidence-aware filter tuning: trusted hands stay responsive, weak
    // detections get heavier smoothing instead of flickering.
    const cut = 0.9 + 2.6 * h.conf;
    const beta = 0.35 + 1.1 * h.conf;
    f.y.setTuning(cut, beta);
    f.n.setTuning(cut, beta);

    const depth = this.handDepth(side, det, now, stale);

    // Refine the pose wrist with the specialised hand detector, placed at the
    // hand's OWN metric depth. Clamped and smoothed so a bad detection cannot
    // teleport the arm, and blended in gently on reacquisition.
    if (this.valid) {
      const wrist = this.target[`wrist_${side}`];
      // Measure the correction against the UNCORRECTED pose wrist, not against a
      // wrist this accumulator already moved. Otherwise the offset compounds
      // every inference pass and the hand drifts metres away from the arm.
      const base = this.hE.copy(wrist).sub(this.wristCorrection[side]);
      const useDepth = this.handDepthValid[side] ? clamp(depth, -base.z * 0.55, -base.z * 1.9) : -base.z;
      const desired = this.unproject(det.img[0], det.img[1], Math.max(0.25, useDepth), this.hA);
      const correction = this.hB.subVectors(desired, base);
      // Confidence-aware: a small, distant, low-score hand gets a tighter clamp
      // and a slower blend, so its armour is steady instead of flickering, while
      // a large confident hand stays responsive.
      const maxCorrection = (outlier ? 0.05 : 0.16 + 0.2 * h.conf) * this.bodyScale;
      if (correction.length() > maxCorrection) correction.setLength(maxCorrection);
      const blend = stale ? 0.45 : outlier ? 0.08 : 0.1 + 0.45 * h.conf;
      this.wristCorrection[side].lerp(correction, blend);
      wrist.copy(base).add(this.wristCorrection[side]);
    }

    const index = P(5, this.hC);
    const pinky = P(17, this.hD);
    const middle = P(9, this.hE);
    const ring = P(13, this.hF);
    const rawSize = middle.length();
    const expectedSize = 0.085 * this.bodyScale;
    const measuredSize = Number.isFinite(rawSize) && rawSize > expectedSize * 0.25 ? clamp(rawSize, expectedSize * 0.45, expectedSize * 1.8) : expectedSize;
    h.sizeM += (measuredSize - h.sizeM) * (stale ? 1 : 0.3);

    // Average the palm's MCP directions instead of relying on one noisy finger.
    const direction = this.hA.copy(middle).multiplyScalar(0.7);
    const palmCenter = this.hB.set(0, 0, 0).add(index).add(middle).add(ring).add(pinky).multiplyScalar(0.25);
    direction.addScaledVector(palmCenter, 0.3);
    if (direction.lengthSq() < 1e-8) direction.copy(h.y);
    else direction.normalize();
    f.y.filter(direction, dt);
    h.y.copy(direction).normalize();
    const handScale = clamp(h.sizeM / expectedSize, 0.7, 1.35);
    h.knuckleOffset.copy(h.y).multiplyScalar(this.restHandLength * this.bodyScale * handScale);
    h.palmOffset.copy(palmCenter).multiplyScalar(clamp(h.sizeM / Math.max(rawSize, 1e-5), 0.7, 1.4));

    // Palm normal from several adjacent palm triangles. This is substantially
    // steadier than a single cross product when landmarks are only a few pixels.
    const normal = this.hA.set(0, 0, 0);
    const cross = this.hB;
    cross.crossVectors(index, middle);
    normal.add(cross);
    cross.crossVectors(middle, ring);
    normal.add(cross);
    cross.crossVectors(ring, pinky);
    normal.add(cross);
    if (side === "L") normal.negate();
    if (normal.lengthSq() < 1e-8) normal.copy(h.n);
    else normal.normalize();
    // Do not let a one-frame landmark flip reverse the repulsor direction.
    // (Only once the hand is already tracked; a fresh acquisition must be free
    // to adopt a sideways/up/down normal immediately.)
    if (!stale && h.n.lengthSq() > 0.5 && normal.dot(h.n) < 0.05) {
      if (h.normalFlipSince < 0) h.normalFlipSince = now;
      if (now - h.normalFlipSince < 180) normal.copy(h.n);
    } else {
      h.normalFlipSince = -1;
    }
    f.n.filter(normal, dt);
    h.n.copy(normal).normalize();

    let curled = 0;
    let extended = 0;
    let bend = 0;
    let indexRatio = 1;
    const p0 = this.vx;
    const p1 = this.vy;
    const p2 = this.vz;
    const wd = (a: number, b: number) => Math.hypot(w[a * 3] - w[b * 3], w[a * 3 + 1] - w[b * 3 + 1], w[a * 3 + 2] - w[b * 3 + 2]);
    // Per-finger articulation: [thumb, index, middle, ring, pinky]. Each finger
    // gets its own curl from its three joint bends, so the armour can follow
    // pointing, pinching and single-finger movement independently.
    const fingerChains: [number, number, number, number][] = [[1, 2, 3, 4], ...FINGERS];
    const rawCurl = [0, 0, 0, 0, 0];
    const rawExt = [0, 0, 0, 0, 0];
    for (let fi = 0; fi < fingerChains.length; fi++) {
      const [mc, pip, dip, tip] = fingerChains[fi];
      const dm = wd(0, mc);
      const dtp = wd(0, tip);
      const ratio = dtp / Math.max(dm, 1e-4);
      rawExt[fi] = ratio;
      P(mc, p0);
      P(pip, p1).sub(p0);
      const b1 = p0.angleTo(p1);
      P(dip, p2).sub(P(pip, p0));
      const b2 = p1.angleTo(p2);
      P(tip, p1).sub(P(dip, p0));
      const b3 = p2.angleTo(p1);
      const fb = (b1 + b2 + b3) / 3;
      rawCurl[fi] = clamp((fb - 0.5) / 1.8, 0, 1);
      h.fingerExtended[fi] = fi === 0 ? ratio > 1.12 : ratio > 1.5;
      if (fi > 0) {
        if (mc === 5) indexRatio = ratio;
        if (ratio < 1.25) curled++;
        if (ratio > 1.65) extended++;
        bend += b1 + b2 + b3;
      }
    }
    // Light per-finger smoothing (same dt as the whole-hand filter).
    for (let fi = 0; fi < 5; fi++) {
      const prev = h.fingerCurl[fi];
      // dt-aware blend clipped to [0.35, 0.9]: distant hands update rarely,
      // so a fixed 0.5 lagged ~1 s behind; saturating to 1 made fingers snap.
      const blend = stale ? 1 : clamp(0.35 + dt * 2.0, 0.35, 0.9);
      h.fingerCurl[fi] = prev + (rawCurl[fi] - prev) * blend;
    }
    h.curl = clamp(f.curl.filter(clamp((bend / 4 - 0.5) / 2.6, 0, 1), dt), 0, 1);
    // Pointing: index extended, middle/ring/pinky folded (thumb free).
    h.pointing = rawExt[1] > 1.55 && rawCurl[2] > 0.55 && rawCurl[3] > 0.55 && rawCurl[4] > 0.55;

    // Pinch uses both metric and image ratios. The image ratio is a fallback
    // for noisy world landmarks at long range.
    const palmWorld = Math.max(1e-5, wd(5, 17));
    const pinchWorld = wd(4, 8) / palmWorld;
    const palmImage = Math.max(1, Math.hypot((det.img[15] - det.img[51]) * this.videoW, (det.img[16] - det.img[52]) * this.videoH));
    const pinchImage = Math.hypot((det.img[12] - det.img[24]) * this.videoW, (det.img[13] - det.img[25]) * this.videoH) / palmImage;
    h.pinchRatio = Number.isFinite(pinchWorld) && pinchWorld < 1.8 ? pinchWorld : pinchImage;
    // A pinch is thumb-tip to index-tip contact. The other three fingers may be
    // relaxed OR loosely curled, so the whole-hand curl must not veto it; only a
    // genuinely closed fist (thumb tucked inside the fingers) does.
    const tightPinch = h.pinchRatio < 0.45;
    const loosePinch = h.pinchRatio < 0.62 && indexRatio > 1.0;
    // A hard fist has all four fingers folded AND the thumb tucked across them,
    // which is what distinguishes it from a thumb/index pinch.
    h.fistHard = curled >= 3 && h.curl > 0.82 && h.pinchRatio > 0.75;
    h.pinch = (tightPinch || loosePinch) && curled <= 2 && h.curl < 0.98 && !h.fistHard;
    h.fist = !h.pinch && !h.pointing && (h.fistHard || (curled >= 3 && h.curl > 0.5) || h.curl > 0.84);
    h.open = !h.pinch && !h.fist && ((extended >= 3 && h.curl < 0.58) || (extended >= 4 && h.curl < 0.72));
    h.pixelSize = det.pixelSize;
    h.score = det.score;
    h.misses = 0;
    h.source = det.source;
    h.img.set(det.img);
    if (this.valid) this.target[`knuckle_${side}`].copy(this.target[`wrist_${side}`]).add(h.knuckleOffset);
    h.lastSeen = now;
    h.valid = true;
  }

  /** per render frame: loss handling + smoothing toward the latest filtered targets */
  step(dt: number) {
    const d = Math.max(dt, 1e-3);
    if (!this.tracking && this.everSeen) {
      this.lostMs += dt * 1000;
      // Confidence hysteresis: a brief miss (a few dropped pose frames while
      // segmentation/hands contend for CPU) must not crash the integrity
      // readout — decay slowly and hold a floor while the track stays valid.
      const decay = Math.max(0.35, 1 - this.lostMs / (this.holdMs * 1.8));
      this.confidence = Math.min(this.confidence, decay);
      if (this.lostMs > this.holdMs) this.valid = false;
    } else if (this.tracking) {
      // Two-rate attack: first lock ramps quickly to a credible level, then
      // integrity eases to full over ~1 s of steady tracking instead of
      // snapping to 100% on the first good frame after a reacquire. Brief
      // misses never drop below the 0.35 floor while valid, so the readout
      // no longer saw-tooths between ~95% and ~45%.
      const attack = this.confidence < 0.35 ? 4.0 : 1.15;
      this.confidence = Math.min(1, this.confidence + dt * attack);
    }
    if (!this.valid) return;
    // Per-joint adaptive smoothing with velocity prediction. Filtered targets
    // only change at inference rate (10-18 Hz) while rendering runs faster,
    // so the armour otherwise trails the body by up to a frame of pipeline
    // latency (~100 ms pose + smoothing). Extrapolate each joint along its
    // own target velocity by a short lead; the lead fades on its own when
    // the motion stops, so a still pose is unaffected. A joint genuinely
    // moving fast still gets the fast rate; a near-stationary one is damped.
    for (const j of JOINTS) {
      const tgt = this.target[j];
      const cur = this.joints[j];
      const vel = this.vel[j];
      const prev = this.lastTgt[j];
      if (this.snapRender) {
        cur.copy(tgt);
        vel.set(0, 0, 0);
      } else {
        this.pv.subVectors(tgt, prev).divideScalar(d);
        if (this.pv.lengthSq() > 20.25) this.pv.setLength(4.5);
        vel.lerp(this.pv, 1 - Math.exp(-d * 9));
        this.pp.copy(tgt).addScaledVector(vel, 0.06);
        const predOff = this.pp.distanceTo(tgt);
        if (predOff > 0.14) this.pp.copy(tgt).addScaledVector(vel, 0.14 / predOff);
        const gap = cur.distanceTo(this.pp);
        const rate = gap > 0.09 ? 34 : gap > 0.03 ? 26 : 20;
        cur.lerp(this.pp, 1 - Math.exp(-d * rate));
      }
      prev.copy(tgt);
    }
    this.headQ.slerp(this.headTarget, this.snapRender ? 1 : 1 - Math.exp(-dt * 14));
    this.snapRender = false;
  }
}

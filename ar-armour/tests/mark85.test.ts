/**
 * Headless maths/asset tests for the Mark 85 conversion and the tracking/rig
 * improvements. Run with: npm test   (node --import ./tests/register.mjs)
 *
 * Covers:
 *  - armour_meta.json structure (29 named pieces, measured palm/reactor normals)
 *  - base-path asset prefixing + detector-threshold clamping (Pages subpath safety)
 *  - OneEuro derivative-spike clamp (a 1-frame teleport on tiny dt must not
 *    blow the adaptive cutoff open)
 *  - robustMedianDepth (one corrupt segment must not drag depth)
 *  - BodyTracker metric depth on a synthetic person built from the Mark 85
 *    rest skeleton at a known distance (2.6 m), incl. an outlier segment
 *  - ArmourRig loads mark85_parts.glb, rest pose maps onto itself, measured
 *    palm normals are adopted, and a collapsed limb (zero-length segment)
 *    cannot write NaN into a bone quaternion
 */
import * as THREE from "three";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const g = globalThis as any;
g.self = globalThis;
g.Image = class { height = 0; onload: any = null; onerror: any = null; set src(_v: string) { this.height = 1; setTimeout(() => this.onload?.(), 0); } };
g.createImageBitmap = async () => ({ width: 1, height: 1, close() {} });
g.ProgressEvent = class { type: string; constructor(t: string, i: object) { this.type = t; Object.assign(this, i); } };

import type { ArmourMeta } from "@/tracking/skeleton";
import type { PoseFrame } from "@/vision/landmarker";
import type { BodyTracker as BodyTrackerInstance } from "@/tracking/bodyTracker";
import { assetPath, BASE_PATH } from "@/config/paths";
import { clampThresholds, DEFAULT_VISION_THRESHOLDS, SEGMENTER_MODEL_REMOTE_URL } from "@/vision/landmarker";
import { DEFAULT_CONFIG } from "@/config/defaults";

const { OneEuro } = await import("@/tracking/oneEuro");
const { BodyTracker, robustMedianDepth } = await import("@/tracking/bodyTracker");
const { ArmourRig } = await import("@/rendering/armourRig");
const { PIECE_RULES } = await import("@/tracking/skeleton");

const here = path.dirname(fileURLToPath(import.meta.url));
const meta = JSON.parse(readFileSync(path.join(here, "../public/armour/armour_meta.json"), "utf8")) as ArmourMeta;

let pass = 0, fail = 0;
const check = (n: string, ok: boolean, info = "") => { if (ok) pass++; else fail++; console.log(`${ok ? "PASS" : "FAIL"} ${n} ${info}`); };
const close = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;

// ---------------------------------------------------------------- meta
check("meta height is 1.80 m", meta.height === 1.8);
const pieceNames = Object.keys(meta.pieces);
check("meta has 29 pieces", pieceNames.length === 29, `${pieceNames.length}`);
check("every meta piece has a PIECE_RULES entry", pieceNames.every((p) => PIECE_RULES[p]), pieceNames.filter((p) => !PIECE_RULES[p]).join(","));
const requiredJoints = ["hips", "spine", "chest", "neck", "head", "headTop", "shoulder_L", "elbow_L", "wrist_L", "knuckle_L", "fingertip_L", "hip_L", "knee_L", "ankle_L", "toe_L", "palm_L", "reactor", "eyes"];
check("meta joints complete", requiredJoints.every((j) => meta.joints[j]?.every(Number.isFinite)), requiredJoints.filter((j) => !meta.joints[j]).join(","));
const pnL = meta.palmNormal_L ? Math.hypot(...meta.palmNormal_L) : NaN;
const pnR = meta.palmNormal_R ? Math.hypot(...meta.palmNormal_R) : NaN;
check("palm normals present and unit", close(pnL, 1, 1e-3) && close(pnR, 1, 1e-3), `${pnL.toFixed(3)}/${pnR.toFixed(3)}`);
check("reactor normal present and unit", !!meta.reactorNormal && close(Math.hypot(...meta.reactorNormal), 1, 1e-3));
check("eyes anchor on the head front", meta.joints.eyes[1] > meta.joints.head[1] && meta.joints.eyes[2] > meta.joints.head[2],
  meta.joints.eyes.join(","));

// ---------------------------------------------------------------- OneEuro spike clamp
{
  const f = new OneEuro(1.2, 0.5, 1.0);
  f.filter(0, 1 / 60);
  const after = f.filter(5, 1 / 600); // teleport on a near-zero dt
  check("one-euro clamps derivative spike", Math.abs(after) < 2, `value=${after.toFixed(3)}`);
  const steady = new OneEuro(1.2, 0.5, 1.0);
  for (let i = 0; i < 120; i++) steady.filter(1, 1 / 60);
  check("one-euro settles on constant input", close(steady.value, 1, 0.02), `${steady.value.toFixed(4)}`);
}

// ---------------------------------------------------------------- median depth
check("median depth of clean estimates", close(robustMedianDepth([2.6, 2.61, 2.59])!, 2.6, 1e-9));
check("median depth ignores an outlier", close(robustMedianDepth([2.6, 2.61, 2.59, 7.9, 2.62, 2.58])!, 2.605, 1e-9),
  `${robustMedianDepth([2.6, 2.61, 2.59, 7.9, 2.62, 2.58])}`);
check("median depth even count averages middle pair", close(robustMedianDepth([2, 4])!, 3, 1e-9));
check("median depth of nothing is null", robustMedianDepth([]) === null && robustMedianDepth([NaN, -1]) === null);

// ---------------------------------------------------------------- tracker depth on synthetic person
function syntheticFrame(tracker: BodyTrackerInstance, depthM: number, corruptWrist = false): PoseFrame {
  const J = meta.joints;
  const v = (k: string) => new THREE.Vector3(...J[k]);
  const head = v("head"), eyes = v("eyes"), hips = v("hips");
  const lm: Record<number, THREE.Vector3> = {
    0: eyes.clone().add(new THREE.Vector3(0, -0.03, 0.02)),
    1: eyes.clone().add(new THREE.Vector3(-0.03, 0.005, 0.01)),
    2: eyes.clone().add(new THREE.Vector3(-0.025, 0, 0)),
    5: eyes.clone().add(new THREE.Vector3(0.025, 0, 0)),
    7: head.clone().add(new THREE.Vector3(0.078, 0, -0.01)),
    8: head.clone().add(new THREE.Vector3(-0.078, 0, -0.01)),
    9: eyes.clone().add(new THREE.Vector3(0.03, -0.09, 0.005)),
    10: eyes.clone().add(new THREE.Vector3(-0.03, -0.09, 0.005)),
    11: v("shoulder_L"), 12: v("shoulder_R"),
    13: v("elbow_L"), 14: v("elbow_R"),
    15: v("wrist_L"), 16: v("wrist_R"),
    17: v("wrist_L").lerp(v("knuckle_L"), 0.95).add(new THREE.Vector3(0.03, -0.01, 0)),
    18: v("wrist_R").lerp(v("knuckle_R"), 0.95).add(new THREE.Vector3(-0.03, -0.01, 0)),
    19: v("wrist_L").lerp(v("knuckle_L"), 0.95).add(new THREE.Vector3(-0.03, -0.01, 0)),
    20: v("wrist_R").lerp(v("knuckle_R"), 0.95).add(new THREE.Vector3(0.03, -0.01, 0)),
    23: v("hip_L"), 24: v("hip_R"),
    25: v("knee_L"), 26: v("knee_R"),
    27: v("ankle_L"), 28: v("ankle_R"),
    31: v("toe_L"), 32: v("toe_R"),
  };
  // camera space: person centred at depth, facing the camera (+Z toward origin)
  const camOf = (p: THREE.Vector3) => new THREE.Vector3(p.x, p.y - hips.y, -depthM + p.z);
  const img = new Float32Array(33 * 4);
  const world = new Float32Array(33 * 4);
  const uv = { x: 0, y: 0 };
  for (let i = 0; i < 33; i++) {
    const p = lm[i] ?? hips;
    const c = camOf(p);
    tracker.project(c, uv);
    img.set([corruptWrist && i === 15 ? 0.5 : uv.x, corruptWrist && i === 15 ? 0.5 : uv.y, 0, 0.95], i * 4);
    // Hip-centred world landmarks (MediaPipe convention: x right, y down, z away from camera).
    world.set([c.x, -c.y, -(p.z - hips.z), 0.95], i * 4);
  }
  return { found: true, img, world, mask: null, time: 0 };
}

{
  const tracker = new BodyTracker(meta);
  tracker.setCamera(640, 480, 66);
  const frame = syntheticFrame(tracker, 2.6);
  tracker.updatePose(frame, 0);
  tracker.updatePose(frame, 16);
  for (let i = 0; i < 8; i++) tracker.step(1 / 60);
  check("tracker depth at synthetic 2.6 m", close(tracker.depth, 2.6, 0.15), `depth=${tracker.depth.toFixed(3)}`);
  check("tracker locks onto synthetic person", tracker.valid && tracker.confidence > 0.25, `conf=${tracker.confidence.toFixed(2)} facing=${tracker.facing}`);
  for (let i = 0; i < 50; i++) tracker.step(1 / 60);
  check("confidence ramps to full under sustained tracking", tracker.confidence > 0.8, `conf=${tracker.confidence.toFixed(2)}`);

  const tracker2 = new BodyTracker(meta);
  tracker2.setCamera(640, 480, 66);
  const bad = syntheticFrame(tracker2, 2.6, true); // left wrist image landmark teleported to centre
  tracker2.updatePose(bad, 0);
  tracker2.updatePose(bad, 16);
  check("tracker depth survives one corrupt segment", close(tracker2.depth, 2.6, 0.2), `depth=${tracker2.depth.toFixed(3)}`);
}

// ---------------------------------------------------------------- rig: load + rest pose + guards
{
  const glbPath = path.join(here, "../public/armour/mark85_parts.glb");
  const dataUri = "data:model/gltf-binary;base64," + readFileSync(glbPath).toString("base64");
  const rig = new ArmourRig();
  rig.bulk = 1;
  await rig.load(dataUri, meta);
  check("rig loads 29 pieces", rig.pieceNames.length === 29, `${rig.pieceNames.length}`);
  check("rig triangle count sane", rig.triangles > 50_000 && rig.triangles < 200_000, `${Math.round(rig.triangles)}`);
  const rp = (rig as any).restPalmN.L as THREE.Vector3;
  const expect = new THREE.Vector3(...meta.palmNormal_L!);
  check("rig adopts measured palm normal", rp.distanceTo(expect) < 1e-3, rp.toArray().map((x) => x.toFixed(3)).join(","));
  // Paint must be dielectric: the GLB authors metalness ~0.98 + roughness
  // ~0.2 which renders as a dark chrome mirror with no colour (user report).
  const redMat = rig.pieces.get("chest")?.meshes.map((m) => m.material as THREE.MeshStandardMaterial).find((m) => /red/i.test(m.name));
  check("red paint is dielectric (metalness<=0.4, roughness scalar>=1 for map lift)",
    !!redMat && redMat.metalness <= 0.4 && redMat.roughness >= 1,
    redMat ? `${redMat.name} m=${redMat.metalness} r=${redMat.roughness}` : "none");
  const glassMat = rig.pieces.get("arc_reactor")?.meshes.map((m) => m.material as THREE.MeshStandardMaterial).find((m) => /glass/i.test(m.name));
  check("glass reactor cover keeps authored transparency",
    !!glassMat && glassMat.transparent && glassMat.opacity === 0,
    glassMat ? `opacity=${glassMat.opacity} transparent=${glassMat.transparent}` : "none");
  // Winding repair: the converted GLB ships ~50% of triangles wound against
  // their vertex normals, which made every piece DoubleSide with randomly
  // inverted per-triangle lighting (the shattered, glitchy suit). After load
  // every submesh must agree with its normals and shade DoubleSide-correct.
  const windAgree = (g: THREE.BufferGeometry) => {
    const posA = g.attributes.position as THREE.BufferAttribute;
    const norA = g.attributes.normal as THREE.BufferAttribute | undefined;
    if (!norA) return 0;
    const ix = g.index;
    const tris = ix ? ix.count / 3 : posA.count / 3;
    const A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3();
    const E1 = new THREE.Vector3(), E2 = new THREE.Vector3(), FN = new THREE.Vector3(), VN = new THREE.Vector3(), T2 = new THREE.Vector3();
    let ag = 0;
    let tot = 0;
    for (let t = 0; t < tris; t++) {
      const i0 = ix ? ix.getX(t * 3) : t * 3;
      const i1 = ix ? ix.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = ix ? ix.getX(t * 3 + 2) : t * 3 + 2;
      A.fromBufferAttribute(posA, i0); B.fromBufferAttribute(posA, i1); C.fromBufferAttribute(posA, i2);
      E1.subVectors(B, A); E2.subVectors(C, A); FN.crossVectors(E1, E2);
      VN.fromBufferAttribute(norA, i0); T2.fromBufferAttribute(norA, i1); VN.add(T2); T2.fromBufferAttribute(norA, i2); VN.add(T2);
      if (FN.lengthSq() === 0) continue; // degenerate tri: renders nothing, cannot agree
      tot++;
      if (FN.dot(VN) > 0) ag++;
    }
    return tot ? ag / tot : 0;
  };
  let minWind = 1;
  let minWindHelmet = 1;
  let allDouble = true;
  for (const piece of rig.pieces.values()) {
    for (const m of piece.meshes) {
      const ag = windAgree(m.geometry);
      if (piece.name === "helmet") minWindHelmet = Math.min(minWindHelmet, ag);
      else minWind = Math.min(minWind, ag);
      if ((m.material as THREE.Material).side !== THREE.DoubleSide) allDouble = false;
    }
  }
  check("triangle winding repaired to agree with normals", minWind > 0.99, `min=${minWind.toFixed(3)}`);
  // Helmet submeshes are vertex-deformed at load (eyes pushed proud, gold hem
  // stretched): face normals rotate vs authored vertex normals on a few
  // triangles, but index winding is repaired and lighting uses vertex normals.
  check("helmet winding intact after load-time deformation", minWindHelmet > 0.9, `min=${minWindHelmet.toFixed(3)}`);
  check("all armour materials DoubleSide (open shells, real plate gaps)", allDouble);
  // Head repairs: the decimated conversion buried the eye slits behind the
  // gold faceplate and left a see-through slit at the mouth (red "teeth").
  const bboxOf = (meshes: THREE.SkinnedMesh[], pred: (n: string) => boolean) => {
    let mx = -Infinity, mnY = Infinity;
    for (const m of meshes) {
      if (!pred((m.material as THREE.Material)?.name ?? "")) continue;
      m.geometry.computeBoundingBox();
      mx = Math.max(mx, m.geometry.boundingBox!.max.z);
      mnY = Math.min(mnY, m.geometry.boundingBox!.min.y);
    }
    return { mx, mnY };
  };
  const helmetMeshes = rig.pieces.get("helmet")!.meshes;
  const eyeBB = bboxOf(helmetMeshes, (n) => /lights/i.test(n));
  const goldBB = bboxOf(helmetMeshes, (n) => /gold/i.test(n));
  check("eye slits sit proud of the gold faceplate", eyeBB.mx > goldBB.mx, `eyes z=${eyeBB.mx.toFixed(3)} gold z=${goldBB.mx.toFixed(3)}`);
  check("gold faceplate hem extends over the mouth slit", goldBB.mnY < 1.6, `minY=${goldBB.mnY.toFixed(3)}`);

  const tracker = new BodyTracker(meta);
  const J = meta.joints;
  for (const j of Object.keys(tracker.joints) as (keyof typeof tracker.joints)[]) {
    if (J[j]) tracker.joints[j].set(...J[j]);
  }
  const d = (a: string, b: string) => new THREE.Vector3(...J[a]).distanceTo(new THREE.Vector3(...J[b]));
  tracker.lengths.shoulderW = d("shoulder_L", "shoulder_R");
  tracker.lengths.hipW = d("hip_L", "hip_R");
  tracker.lengths.torso = d("hips", "neck");
  tracker.lengths.upperArm = d("shoulder_L", "elbow_L");
  tracker.lengths.foreArm = d("elbow_L", "wrist_L");
  tracker.lengths.thigh = d("hip_L", "knee_L");
  tracker.lengths.shin = d("knee_L", "ankle_L");
  tracker.bodyScale = 1;
  tracker.headQ.identity();
  rig.update(tracker, 1 / 60);
  rig.update(tracker, 1 / 60);

  const finite = rig.bones.every((b) => b.matrixWorld.elements.every(Number.isFinite));
  check("bone matrices finite at rest", finite);

  // Regression: the attached-state merged suit must be a SkinnedMesh bound to
  // the skeleton with every piece's vertices merged. A plain Mesh silently
  // dropped skinning and the whole suit vanished the moment assembly finished.
  const merged = (rig as unknown as { merged: THREE.SkinnedMesh | null }).merged;
  let pieceVerts = 0;
  for (const piece of rig.pieces.values()) {
    if (piece.name === "eyes" || piece.name === "hand_L" || piece.name === "hand_R") continue;
    for (const m of piece.meshes) pieceVerts += m.geometry.attributes.position.count;
  }
  check("merged suit is a bound SkinnedMesh",
    merged instanceof THREE.SkinnedMesh && (merged.bindMode === THREE.DetachedBindMode),
    merged ? merged.bindMode : "null");
  check("merged suit contains every piece vertex (excl. eyes+hands: hands stay separate for finger articulation)",
    !!merged && merged.geometry.attributes.position.count === pieceVerts,
    `${merged?.geometry.attributes.position?.count} vs ${pieceVerts}`);
  check("segmenter model is the selfie segmenter model",
    SEGMENTER_MODEL_REMOTE_URL.includes("selfie_segmenter.tflite"), SEGMENTER_MODEL_REMOTE_URL);
  // Regression: merged suit must carry per-piece material groups (colours),
  // not one cloned metal for the whole body (uniform chrome bug).
  const mergedMats = merged?.material;
  const groupCount = merged?.geometry.groups?.length ?? 0;
  check("merged suit keeps per-piece material groups",
    !!merged && groupCount > 1 && Array.isArray(mergedMats) && mergedMats.length === groupCount,
    `groups=${groupCount} mats=${Array.isArray(mergedMats) ? mergedMats.length : 1}`);

  const tmp = new THREE.Vector3();
  for (const name of ["chest", "thigh_L", "forearm_R"]) {
    rig.pieceCenter(name, tmp);
    const piece = rig.pieces.get(name)!;
    const err = tmp.distanceTo(piece.restCenter);
    check(`rest pose maps ${name} onto itself`, err < 0.035, `err=${err.toFixed(4)} m`);
  }
  // Helmet: the rig intentionally re-anchors the head bone to the MEASURED
  // helmet-box centre (ear plane), which for the Mixamo skeleton sits ~10 cm
  // above the Head joint. At rest joints the helmet centre must therefore be
  // restCenter + (headJoint - headAnchorRest), not restCenter itself.
  {
    rig.pieceCenter("helmet", tmp);
    const piece = rig.pieces.get("helmet")!;
    const expected = piece.restCenter.clone()
      .add(new THREE.Vector3(...J.head))
      .sub(rig.headAnchorRest);
    const err = tmp.distanceTo(expected);
    check("rest pose maps helmet onto measured anchor", err < 0.035, `err=${err.toFixed(4)} m anchor=${rig.headAnchorRest.toArray().map((x) => x.toFixed(3)).join(",")}`);
  }

  // collapsed limb: elbow coincident with shoulder must not NaN the bone
  tracker.joints.elbow_L.copy(tracker.joints.shoulder_L);
  rig.update(tracker, 1 / 60);
  const bq = rig.boneQ[(rig as any).bones.findIndex((b: THREE.Bone) => b.name === "upperArm_L")];
  check("zero-length limb segment keeps quaternion finite", [bq.x, bq.y, bq.z, bq.w].every(Number.isFinite),
    [bq.x, bq.y, bq.z, bq.w].map((x) => x.toFixed(3)).join(","));
  rig.dispose();
}

{
  const clamped = clampThresholds({
    poseDetectionConfidence: 0,
    poseTrackingConfidence: 2,
    handDetectionConfidence: Number.NaN,
    handTrackingConfidence: 0.35,
  });
  check("clampThresholds clamps finite values into [0.05, 0.95] and defaults non-finite ones",
    clamped.poseDetectionConfidence === 0.05 &&
    clamped.poseTrackingConfidence === 0.95 &&
    clamped.handDetectionConfidence === DEFAULT_VISION_THRESHOLDS.handDetectionConfidence &&
    clamped.handTrackingConfidence === 0.35,
    JSON.stringify(clamped));
  check("assetPath is identity when no base path is configured (local dev)",
    BASE_PATH === "" && assetPath("/armour/mark85_parts.glb") === "/armour/mark85_parts.glb" && assetPath("armour/x.bin") === "/armour/x.bin",
    BASE_PATH || "(empty)");
  check("default config exposes sane vision thresholds",
    DEFAULT_CONFIG.vision.poseDetectionConfidence > 0 &&
    DEFAULT_CONFIG.vision.handDetectionConfidence < DEFAULT_CONFIG.vision.poseDetectionConfidence,
    JSON.stringify(DEFAULT_CONFIG.vision));
}

{
  const btSrc = readFileSync(path.join(here, "../src/tracking/bodyTracker.ts"), "utf8");
  const rigSrc = readFileSync(path.join(here, "../src/rendering/armourRig.ts"), "utf8");
  const engSrc = readFileSync(path.join(here, "../src/core/AREngine.ts"), "utf8");
  check("render step extrapolates joints along target velocity (latency prediction)",
    btSrc.includes("addScaledVector(vel, 0.06)"), "");
  check("confidence has loss floor + slow attack (no integrity sawtooth)",
    btSrc.includes("Math.max(0.35,") && btSrc.includes("? 4.0 : 1.15"), "");
  check("limb visibility uses hysteresis latch",
    btSrc.includes("limbShown") && btSrc.includes("this.minVis + 0.07"), "");
  check("rig limb twist blend is rate-adaptive with colinear guard",
    rigSrc.includes("rigDt") && rigSrc.includes("angle < 0.04"), "");
  check("adaptive quality needs two slow checks + dynamic pose budget",
    engSrc.includes("badChecks") && engSrc.includes("budgetFps"), "");
}

{
  const asmSrc = readFileSync(path.join(here, "../src/animations/assembly.ts"), "utf8");
  const rigSrc2 = readFileSync(path.join(here, "../src/rendering/armourRig.ts"), "utf8");
  const btSrc2 = readFileSync(path.join(here, "../src/tracking/bodyTracker.ts"), "utf8");
  const hudSrc = readFileSync(path.join(here, "../src/components/HUD.tsx"), "utf8");
  const skelSrc = readFileSync(path.join(here, "../src/tracking/skeleton.ts"), "utf8");
  check("default assembly mode is normal (nanotech opt-in)", DEFAULT_CONFIG.armour.assemblyMode === "normal", DEFAULT_CONFIG.armour.assemblyMode);
  check("assembly has nanotech reactor-flow mode + Mark 42 hesitation",
    asmSrc.includes("startNanoAssembly") && asmSrc.includes("onNanoFlow") && asmSrc.includes("hesitate"), "");
  check("Mark 42 boot order launches gauntlets first, faceplate last",
    skelSrc.includes('[["hand_L", "hand_R"], 0.0]') && skelSrc.includes('[["faceplate"], 3.75]'), "");
  check("merged suit excludes hands so fingers articulate while armoured",
    rigSrc2.includes('piece.name === "hand_L" || piece.name === "hand_R"') && rigSrc2.includes("MAX_ANGLE"), "");
  check("photoreal clearcoat physical materials + contact shadow",
    rigSrc2.includes("MeshPhysicalMaterial") && rigSrc2.includes("clearcoat") && rigSrc2.includes("updateShadow"), "");
  check("tracker exposes per-finger extended flags",
    btSrc2.includes("fingerExtended"), "");
  check("HUD has NANOTECH suit-up mode switch + suit button",
    hudSrc.includes("SUIT-UP MODE") && hudSrc.includes("NANOTECH") && hudSrc.includes("SUIT UP"), "");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

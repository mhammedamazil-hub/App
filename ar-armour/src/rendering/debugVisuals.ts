import * as THREE from "three";
import type { ArmourRig } from "@/rendering/armourRig";
import type { BodyTracker } from "@/tracking/bodyTracker";
import { BONE_INDEX, SIDES } from "@/tracking/skeleton";

/**
 * Temporary alignment diagnostics (Priority 5). Everything is drawn in the SAME
 * camera space as the armour, so what you see is what the rig computes:
 *  - tracked body joints and the head anchor
 *  - the measured helmet bounding box, carried by the live head bone
 *  - the helmet attachment pivot and its local axes
 *  - all 21 hand landmarks per hand, coloured by tracked side
 *  - palm normal + repulsor shot ray
 *  - armour piece attachment centres
 * Nothing here is part of the normal AR experience; it is toggled off by default.
 */

const HAND_EDGES: [number, number][] = [
  [0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10],
  [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [17, 18],
  [18, 19], [19, 20], [0, 17],
];

const BODY_EDGES: [string, string][] = [
  ["shoulder_L", "shoulder_R"], ["shoulder_L", "hip_L"], ["shoulder_R", "hip_R"], ["hip_L", "hip_R"],
  ["shoulder_L", "elbow_L"], ["elbow_L", "wrist_L"], ["wrist_L", "knuckle_L"],
  ["shoulder_R", "elbow_R"], ["elbow_R", "wrist_R"], ["wrist_R", "knuckle_R"],
  ["hip_L", "knee_L"], ["knee_L", "ankle_L"], ["ankle_L", "toe_L"],
  ["hip_R", "knee_R"], ["knee_R", "ankle_R"], ["ankle_R", "toe_R"],
  ["neck", "head"], ["chest", "neck"], ["hips", "chest"],
];

export class DebugVisuals {
  readonly group = new THREE.Group();
  visible = false;

  private jointPoints: THREE.Points;
  private jointPos: Float32Array;
  private jointCol: Float32Array;
  private bodyLines: THREE.LineSegments;
  private bodyPos: Float32Array;
  private handLines: THREE.LineSegments;
  private handPos: Float32Array;
  private handCol: Float32Array;
  private handPoints: THREE.Points;
  private handPtPos: Float32Array;
  private handPtCol: Float32Array;
  private helmetBox: THREE.LineSegments;
  private pivot: THREE.AxesHelper;
  private anchorDot: THREE.Mesh;
  private rays: THREE.LineSegments;
  private rayPos: Float32Array;
  private rayCol: Float32Array;
  private pieceDots: THREE.Points;
  private piecePos: Float32Array;

  private tmp = new THREE.Vector3();
  private tmp2 = new THREE.Vector3();

  constructor() {
    this.group.name = "debug";
    this.group.visible = false;
    this.group.renderOrder = 900;

    const jointMat = new THREE.PointsMaterial({ size: 0.022, vertexColors: true, sizeAttenuation: true, depthTest: false, transparent: true });
    this.jointPos = new Float32Array(64 * 3);
    this.jointCol = new Float32Array(64 * 3);
    const jg = new THREE.BufferGeometry();
    jg.setAttribute("position", new THREE.BufferAttribute(this.jointPos, 3).setUsage(THREE.DynamicDrawUsage));
    jg.setAttribute("color", new THREE.BufferAttribute(this.jointCol, 3).setUsage(THREE.DynamicDrawUsage));
    this.jointPoints = new THREE.Points(jg, jointMat);
    this.jointPoints.frustumCulled = false;
    this.jointPoints.renderOrder = 901;

    this.bodyPos = new Float32Array(BODY_EDGES.length * 6);
    const bg = new THREE.BufferGeometry();
    bg.setAttribute("position", new THREE.BufferAttribute(this.bodyPos, 3).setUsage(THREE.DynamicDrawUsage));
    this.bodyLines = new THREE.LineSegments(bg, new THREE.LineBasicMaterial({ color: 0x5ee7ff, depthTest: false, transparent: true, opacity: 0.85 }));
    this.bodyLines.frustumCulled = false;
    this.bodyLines.renderOrder = 901;

    this.handPos = new Float32Array(HAND_EDGES.length * 2 * 6);
    this.handCol = new Float32Array(HAND_EDGES.length * 2 * 6);
    const hg = new THREE.BufferGeometry();
    hg.setAttribute("position", new THREE.BufferAttribute(this.handPos, 3).setUsage(THREE.DynamicDrawUsage));
    hg.setAttribute("color", new THREE.BufferAttribute(this.handCol, 3).setUsage(THREE.DynamicDrawUsage));
    this.handLines = new THREE.LineSegments(hg, new THREE.LineBasicMaterial({ vertexColors: true, depthTest: false, transparent: true }));
    this.handLines.frustumCulled = false;
    this.handLines.renderOrder = 902;

    this.handPtPos = new Float32Array(2 * 21 * 3);
    this.handPtCol = new Float32Array(2 * 21 * 3);
    const hpg = new THREE.BufferGeometry();
    hpg.setAttribute("position", new THREE.BufferAttribute(this.handPtPos, 3).setUsage(THREE.DynamicDrawUsage));
    hpg.setAttribute("color", new THREE.BufferAttribute(this.handPtCol, 3).setUsage(THREE.DynamicDrawUsage));
    this.handPoints = new THREE.Points(hpg, new THREE.PointsMaterial({ size: 0.014, vertexColors: true, depthTest: false, transparent: true }));
    this.handPoints.frustumCulled = false;
    this.handPoints.renderOrder = 903;

    this.helmetBox = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)),
      new THREE.LineBasicMaterial({ color: 0xffd479, depthTest: false, transparent: true }),
    );
    this.helmetBox.frustumCulled = false;
    this.helmetBox.renderOrder = 904;

    this.pivot = new THREE.AxesHelper(0.16);
    (this.pivot.material as THREE.Material).depthTest = false;
    this.pivot.renderOrder = 905;

    this.anchorDot = new THREE.Mesh(
      new THREE.SphereGeometry(0.014, 10, 8),
      new THREE.MeshBasicMaterial({ color: 0xff5fa2, depthTest: false, transparent: true }),
    );
    this.anchorDot.renderOrder = 905;

    // palm normals, gaze ray, and per-piece attachment rays
    this.rayPos = new Float32Array(64 * 6);
    this.rayCol = new Float32Array(64 * 6);
    const rg = new THREE.BufferGeometry();
    rg.setAttribute("position", new THREE.BufferAttribute(this.rayPos, 3).setUsage(THREE.DynamicDrawUsage));
    rg.setAttribute("color", new THREE.BufferAttribute(this.rayCol, 3).setUsage(THREE.DynamicDrawUsage));
    this.rays = new THREE.LineSegments(rg, new THREE.LineBasicMaterial({ vertexColors: true, depthTest: false, transparent: true }));
    this.rays.frustumCulled = false;
    this.rays.renderOrder = 906;

    this.piecePos = new Float32Array(64 * 3);
    const pg = new THREE.BufferGeometry();
    pg.setAttribute("position", new THREE.BufferAttribute(this.piecePos, 3).setUsage(THREE.DynamicDrawUsage));
    this.pieceDots = new THREE.Points(pg, new THREE.PointsMaterial({ size: 0.016, color: 0x9dff9d, depthTest: false, transparent: true, opacity: 0.9 }));
    this.pieceDots.frustumCulled = false;
    this.pieceDots.renderOrder = 906;

    this.group.add(this.jointPoints, this.bodyLines, this.handLines, this.handPoints, this.helmetBox, this.pivot, this.anchorDot, this.rays, this.pieceDots);
  }

  setVisible(v: boolean) {
    this.visible = v;
    this.group.visible = v;
  }

  update(t: BodyTracker, rig: ArmourRig, showPieces: boolean) {
    if (!this.visible) return;
    const J = t.joints;

    // body joints + skeleton
    let ji = 0;
    let bi = 0;
    const setColor = (arr: Float32Array, i: number, r: number, g: number, b: number) => { arr[i] = r; arr[i + 1] = g; arr[i + 2] = b; };
    for (const name of Object.keys(J)) {
      const p = (J as unknown as Record<string, THREE.Vector3>)[name];
      this.jointPos[ji * 3] = p.x; this.jointPos[ji * 3 + 1] = p.y; this.jointPos[ji * 3 + 2] = p.z;
      const head = name === "head" || name === "neck";
      setColor(this.jointCol, ji * 3, head ? 1 : 0.36, head ? 0.35 : 0.95, head ? 0.9 : 1);
      ji++;
    }
    for (const [a, b] of BODY_EDGES) {
      const pa = (J as unknown as Record<string, THREE.Vector3>)[a];
      const pb = (J as unknown as Record<string, THREE.Vector3>)[b];
      if (!pa || !pb) continue;
      this.bodyPos[bi++] = pa.x; this.bodyPos[bi++] = pa.y; this.bodyPos[bi++] = pa.z;
      this.bodyPos[bi++] = pb.x; this.bodyPos[bi++] = pb.y; this.bodyPos[bi++] = pb.z;
    }
    (this.jointPoints.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (this.jointPoints.geometry.attributes.color as THREE.BufferAttribute).needsUpdate = true;
    this.jointPoints.geometry.setDrawRange(0, ji);
    (this.bodyLines.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    this.bodyLines.geometry.setDrawRange(0, bi / 3);

    // hands: 21 landmarks each, side-coloured, plus palm normal + shot ray
    let hi = 0;
    let hpi = 0;
    let ri = 0;
    for (const side of SIDES) {
      const h = t.hands[side];
      const [cr, cg, cb] = side === "L" ? [0.4, 1.0, 0.55] : [1.0, 0.55, 0.35];
      if (!h.valid) continue;
      // Reconstruct landmark world positions from the wrist + the hand frame so
      // the drawn skeleton is the tracked hand, not a screen-space overlay.
      const wrist = t.joints[`wrist_${side}`];
      const scale = Math.max(0.05, h.sizeM);
      for (let i = 0; i < 21; i++) {
        const lx = h.img[i * 3], ly = h.img[i * 3 + 1];
        // image-space offset from the wrist, projected into the camera plane
        const wx = (lx - h.img[0]) * scale * 2.2;
        const wy = -(ly - h.img[1]) * scale * 2.2;
        const wz = -h.img[i * 3 + 2] * scale * 2.2;
        this.tmp2.set(wx, wy, wz);
        // rotate into the tracked hand frame
        this.tmp.copy(this.tmp2).applyQuaternion(this.handQuat(side, h.y, h.n));
        this.tmp.add(wrist);
        this.handPtPos[hpi * 3] = this.tmp.x; this.handPtPos[hpi * 3 + 1] = this.tmp.y; this.handPtPos[hpi * 3 + 2] = this.tmp.z;
        setColor(this.handPtCol, hpi * 3, cr, cg, cb);
        hpi++;
      }
      const q = this.handQuat(side, h.y, h.n);
      for (const [a, b] of HAND_EDGES) {
        const pa = this.landmark(t, side, a, wrist, scale, q);
        const pb = this.landmark(t, side, b, wrist, scale, q);
        this.handPos[hi++] = pa.x; this.handPos[hi++] = pa.y; this.handPos[hi++] = pa.z;
        this.handPos[hi++] = pb.x; this.handPos[hi++] = pb.y; this.handPos[hi++] = pb.z;
      }
      // palm normal (repulsor direction) from the ARMOUR palm, not the raw hand
      rig.palm(side, this.tmp, this.tmp2);
      this.rayPos[ri++] = this.tmp.x; this.rayPos[ri++] = this.tmp.y; this.rayPos[ri++] = this.tmp.z;
      this.rayPos[ri++] = this.tmp.x + this.tmp2.x * 0.6; this.rayPos[ri++] = this.tmp.y + this.tmp2.y * 0.6; this.rayPos[ri++] = this.tmp.z + this.tmp2.z * 0.6;
      setColor(this.rayCol, (ri / 3 - 2) * 3, 0.45, 0.85, 1); setColor(this.rayCol, (ri / 3 - 1) * 3, 0.45, 0.85, 1);
    }
    (this.handLines.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (this.handLines.geometry.attributes.color as THREE.BufferAttribute).needsUpdate = true;
    this.handLines.geometry.setDrawRange(0, hi / 3);
    (this.handPoints.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (this.handPoints.geometry.attributes.color as THREE.BufferAttribute).needsUpdate = true;
    this.handPoints.geometry.setDrawRange(0, hpi);

    // gaze ray from the head
    this.rayPos[ri++] = J.head.x; this.rayPos[ri++] = J.head.y; this.rayPos[ri++] = J.head.z;
    this.rayPos[ri++] = J.head.x + t.gaze.x * 0.5; this.rayPos[ri++] = J.head.y + t.gaze.y * 0.5; this.rayPos[ri++] = J.head.z + t.gaze.z * 0.5;
    setColor(this.rayCol, (ri / 3 - 2) * 3, 1, 0.35, 0.6); setColor(this.rayCol, (ri / 3 - 1) * 3, 1, 0.35, 0.6);
    (this.rays.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (this.rays.geometry.attributes.color as THREE.BufferAttribute).needsUpdate = true;
    this.rays.geometry.setDrawRange(0, ri / 3);

    // helmet box + pivot carried by the live head bone
    const headBone = rig.bones[BONE_INDEX.head];
    const box = rig.helmetBoxRest;
    if (!box.isEmpty() && headBone) {
      const size = box.getSize(this.tmp);
      const center = box.getCenter(this.tmp2);
      this.helmetBox.scale.copy(size);
      this.helmetBox.matrixAutoUpdate = false;
      const m = new THREE.Matrix4().makeTranslation(center.x, center.y, center.z).premultiply(headBone.matrixWorld);
      this.helmetBox.matrix.copy(m);
      this.helmetBox.matrixWorld.copy(m);
      this.pivot.matrixAutoUpdate = false;
      const pm = new THREE.Matrix4().makeRotationFromQuaternion(t.headQ).setPosition(J.head);
      this.pivot.matrix.copy(pm);
      this.pivot.matrixWorld.copy(pm);
      this.anchorDot.position.copy(rig.headAnchorRest).applyMatrix4(headBone.matrixWorld);
    }

    // armour attachment centres
    if (showPieces) {
      let pi = 0;
      for (const name of rig.pieceNames) {
        if (pi >= 64) break;
        rig.pieceCenter(name, this.tmp);
        this.piecePos[pi * 3] = this.tmp.x; this.piecePos[pi * 3 + 1] = this.tmp.y; this.piecePos[pi * 3 + 2] = this.tmp.z;
        pi++;
      }
      (this.pieceDots.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
      this.pieceDots.geometry.setDrawRange(0, pi);
      this.pieceDots.visible = true;
    } else {
      this.pieceDots.visible = false;
    }
  }

  private qScratch = new THREE.Quaternion();
  private mScratch = new THREE.Matrix4();
  private xScratch = new THREE.Vector3();
  private zScratch = new THREE.Vector3();

  /** hand frame from the tracked finger direction (y) and palm normal (n) */
  private handQuat(side: "L" | "R", y: THREE.Vector3, n: THREE.Vector3): THREE.Quaternion {
    this.zScratch.copy(n).addScaledVector(y, -n.dot(y));
    if (this.zScratch.lengthSq() < 1e-8) this.zScratch.set(0, 0, 1);
    this.zScratch.normalize();
    this.xScratch.crossVectors(y, this.zScratch).normalize();
    if (side === "L") this.xScratch.negate();
    this.mScratch.makeBasis(this.xScratch, this.tmp.copy(y).normalize(), this.zScratch);
    return this.qScratch.setFromRotationMatrix(this.mScratch);
  }

  private landmark(t: BodyTracker, side: "L" | "R", i: number, wrist: THREE.Vector3, scale: number, q: THREE.Quaternion) {
    const h = t.hands[side];
    const out = new THREE.Vector3(
      (h.img[i * 3] - h.img[0]) * scale * 2.2,
      -(h.img[i * 3 + 1] - h.img[1]) * scale * 2.2,
      -h.img[i * 3 + 2] * scale * 2.2,
    );
    return out.applyQuaternion(q).add(wrist);
  }

  dispose() {
    this.group.traverse((o) => {
      const any = o as THREE.Mesh;
      if (any.geometry) any.geometry.dispose();
      const mat = (any as unknown as { material?: THREE.Material | THREE.Material[] }).material;
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else mat?.dispose();
    });
  }
}

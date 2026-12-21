import * as THREE from "three";
import type { ArmourRig } from "@/rendering/armourRig";
import type { BodyTracker } from "@/tracking/bodyTracker";
import { BONE_INDEX } from "@/tracking/skeleton";
import type { SuitState } from "./assembly";

const IDENTITY = new THREE.Matrix4();
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const smooth = (v: number) => {
  const t = clamp01(v);
  return t * t * (3 - 2 * t);
};

export type HelmetState = "HELMET_CLOSED" | "HELMET_OPENING" | "HELMET_OPEN" | "HELMET_CLOSING";

/**
 * Articulated helmet opening with an explicit state machine.
 *
 * The offsets are applied after the suit state machine, in camera space, around
 * a hinge transformed by the live head bone every frame. The faceplate therefore
 * follows head motion instead of being a screen-space trick, and because the
 * hinge is recomputed from the current head matrix (never accumulated), the
 * helmet cannot drift away from the head. No meshes or materials are created
 * during the animation — only the two existing piece matrices are rewritten.
 */
export class HelmetController {
  state: HelmetState = "HELMET_CLOSED";
  /** 0 = fully closed, 1 = fully open (frame-independent, damped) */
  progress = 0;

  private hingeRest = new THREE.Vector3();
  private hingeLive = new THREE.Vector3();
  private edgeRest = new THREE.Vector3();
  private edgeLive = new THREE.Vector3();
  private faceLive = new THREE.Vector3();
  private translation = new THREE.Vector3();
  private rotated = new THREE.Vector3();
  private qLocal = new THREE.Quaternion();
  private qWorld = new THREE.Quaternion();
  private qHeadInverse = new THREE.Quaternion();
  private matrix = new THREE.Matrix4();
  private temp = new THREE.Matrix4();
  private uv = { x: 0, y: 0 };
  private edgeUv = { x: 0, y: 0 };

  /** true while open or opening (used for HUD / face-reveal gating) */
  get open() {
    return this.state === "HELMET_OPEN" || this.state === "HELMET_OPENING";
  }

  get animating() {
    return this.state === "HELMET_OPENING" || this.state === "HELMET_CLOSING";
  }

  /**
   * Request an open/close. Returns false (and does nothing) while an animation
   * is already running, so a held or double pinch cannot retrigger it.
   */
  toggle(): boolean {
    if (this.state === "HELMET_CLOSED") {
      this.state = "HELMET_OPENING";
      return true;
    }
    if (this.state === "HELMET_OPEN") {
      this.state = "HELMET_CLOSING";
      return true;
    }
    return false;
  }

  reset() {
    this.state = "HELMET_CLOSED";
    this.progress = 0;
  }

  get faceReveal() {
    // Follow the actual animation in both directions, including while closing.
    return smooth((this.progress - 0.12) / 0.72);
  }

  update(dt: number, rig: ArmourRig, state: SuitState) {
    if (state !== "ARMOURED") {
      // Detachment/assembly own the piece matrices during those states.
      this.state = "HELMET_CLOSED";
      this.progress = 0;
      return;
    }
    const opening = this.state === "HELMET_OPENING" || this.state === "HELMET_OPEN";
    const target = opening ? 1 : 0;
    // Frame-independent exponential approach (dt-corrected, no per-frame allocation).
    const rate = opening ? 4.2 : 5.5;
    this.progress += (target - this.progress) * (1 - Math.exp(-dt * rate));
    if (Math.abs(target - this.progress) < 0.002) {
      this.progress = target;
      this.state = opening ? "HELMET_OPEN" : "HELMET_CLOSED";
    }
    const p = smooth(this.progress);
    if (p <= 0.0001) {
      rig.setPieceOffset("faceplate", IDENTITY);
      rig.setPieceOffset("helmet", IDENTITY);
      return;
    }

    const head = BONE_INDEX.head;
    const headMatrix = rig.bones[head].matrixWorld;
    const headQ = rig.boneQ[head];
    this.qHeadInverse.copy(headQ).invert();
    const headRest = rig.rest.head ?? new THREE.Vector3(0, 1.65, 0);

    // Hinge offsets are authored in metres for a ~0.24 m head; the helmet
    // bone itself is uniformly scaled by the measured headScale (ear-span fit),
    // so scale the offsets with it — otherwise on a larger/smaller head the
    // hinge sits proportionally wrong inside the shell and the faceplate
    // clips through the helmet instead of pivoting on its rim.
    const hs = rig.headScale;

    // Faceplate: hinge near the top of the helmet, swing the front upward.
    // The rotation is expressed in head-local space (qHead * qLocal * qHead^-1)
    // so it stays a pure pitch about the helmet's own hinge as the head moves.
    this.hingeRest.copy(headRest).add(this.translation.set(0, 0.095 * hs, 0));
    this.hingeLive.copy(this.hingeRest).applyMatrix4(headMatrix);
    this.qLocal.setFromAxisAngle(new THREE.Vector3(1, 0, 0), -1.72 * p);
    this.qWorld.copy(headQ).multiply(this.qLocal).multiply(this.qHeadInverse);
    this.translation.set(0, 0.035 * p * hs, 0.09 * p * hs).applyQuaternion(headQ);
    this.applyHinge(rig, "faceplate", this.qWorld, this.translation);

    // Front/side shell: lift and tip back a little, leaving the rear shell on.
    this.hingeRest.copy(headRest).add(this.translation.set(0, 0.04 * hs, -0.025 * hs));
    this.hingeLive.copy(this.hingeRest).applyMatrix4(headMatrix);
    this.qLocal.setFromAxisAngle(new THREE.Vector3(1, 0, 0), -0.38 * p);
    this.qWorld.copy(headQ).multiply(this.qLocal).multiply(this.qHeadInverse);
    this.translation.set(0, 0.13 * p * hs, -0.075 * p * hs).applyQuaternion(headQ);
    this.applyHinge(rig, "helmet", this.qWorld, this.translation);
  }

  private applyHinge(rig: ArmourRig, piece: string, q: THREE.Quaternion, translation: THREE.Vector3) {
    // M = T(hinge + translation) * R(q) * T(-hinge)
    this.matrix.makeRotationFromQuaternion(q);
    this.temp.makeTranslation(-this.hingeLive.x, -this.hingeLive.y, -this.hingeLive.z);
    this.matrix.multiply(this.temp);
    this.rotated.copy(this.hingeLive).applyQuaternion(q).negate().add(this.hingeLive).add(translation);
    this.matrix.setPosition(this.rotated);
    rig.setPieceOffset(piece, this.matrix);
  }

  /** Face centre and radii in unmirrored image coordinates for the occlusion shader. */
  faceFrame(rig: ArmourRig, tracker: BodyTracker, outCenter: THREE.Vector2, outRadius: THREE.Vector2) {
    const head = BONE_INDEX.head;
    const headMatrix = rig.bones[head].matrixWorld;
    const eyes = rig.rest.eyes ?? rig.rest.head ?? new THREE.Vector3(0, 1.65, 0.08);
    this.faceLive.copy(eyes).applyMatrix4(headMatrix);
    tracker.project(this.faceLive, this.uv);
    this.edgeRest.copy(eyes).add(this.translation.set(0.105 * rig.headScale, 0.015 * rig.headScale, 0));
    this.edgeLive.copy(this.edgeRest).applyMatrix4(headMatrix);
    tracker.project(this.edgeLive, this.edgeUv);
    const rx = Math.max(0.026, Math.abs(this.edgeUv.x - this.uv.x) * 1.35);
    const ry = Math.max(0.035, rx * (tracker.videoW / Math.max(1, tracker.videoH)) * 1.28);
    outCenter.set(this.uv.x, this.uv.y);
    outRadius.set(rx, ry);
    return -this.faceLive.z > 0.15;
  }
}

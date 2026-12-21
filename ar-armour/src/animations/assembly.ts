import * as THREE from "three";
import type { ArmourRig } from "@/rendering/armourRig";
import { ASSEMBLY_SEQUENCE } from "@/tracking/skeleton";
import type { AssemblyMode } from "@/config/defaults";

export type SuitState = "UNARMOURED" | "ASSEMBLING" | "ARMOURED" | "DETACHING";

type Ease = (t: number) => number;
const easeInOutCubic: Ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const easeOutQuart: Ease = (t) => 1 - Math.pow(1 - t, 4);
const easeInOutQuint: Ease = (t) => (t < 0.5 ? 16 * t ** 5 : 1 - Math.pow(-2 * t + 2, 5) / 2);
const easeOutCubic: Ease = (t) => 1 - Math.pow(1 - t, 3);
const easeInCubic: Ease = (t) => t * t * t;
const easeInQuad: Ease = (t) => t * t;

type SpawnKind = "below" | "side" | "top" | "camera" | "behind";

interface Flight {
  piece: string;
  start: number;
  dur: number;
  p0: THREE.Vector3;
  c1: THREE.Vector3;
  c2: THREE.Vector3;
  p3: THREE.Vector3;
  q0: THREE.Quaternion;
  spinAxis: THREE.Vector3;
  spin: number;
  ease: Ease;
  done: boolean;
  launched: boolean;
  anchor: THREE.Vector3;
  /** deterministic fold profile: axis flattened while folded + amounts */
  foldAxis: number;
  foldFlat: number;
  foldShrink: number;
  /** gyro-stabilisation wobble: axis + phase, amplitude decays to zero at dock */
  wobbleAxis: THREE.Vector3;
  wobblePhase: number;
  /** nanotech: piece flows out of the chest reactor and grows liquid-style */
  nano: boolean;
  /** Mark-42 hesitation: piece overshoots, loops wide and re-approaches */
  hesitate: boolean;
  loopLane: THREE.Vector3;
}

/** Stable per-piece fold profile (hash of the piece name). */
function foldProfile(piece: string) {
  let h = 0;
  for (let i = 0; i < piece.length; i++) h = (h * 31 + piece.charCodeAt(i)) >>> 0;
  return {
    foldAxis: h % 3,
    foldFlat: 0.55 + (h % 5) * 0.06,
    foldShrink: 0.38 + ((h >> 3) % 5) * 0.06,
    wobblePhase: (h % 100) / 10,
  };
}

export interface FrameContext {
  tanHalfFovY: number;
  aspect: number;
  hips: THREE.Vector3;
}

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const pick = <T,>(arr: T[]) => arr[Math.floor(Math.random() * arr.length)];
const IDENTITY = new THREE.Matrix4();
const IDENT_Q = new THREE.Quaternion();

function randomQuat(out: THREE.Quaternion) {
  const u1 = Math.random();
  const u2 = Math.random() * Math.PI * 2;
  const u3 = Math.random() * Math.PI * 2;
  const s1 = Math.sqrt(1 - u1);
  const s2 = Math.sqrt(u1);
  return out.set(s1 * Math.sin(u2), s1 * Math.cos(u2), s2 * Math.sin(u3), s2 * Math.cos(u3));
}

function spinAxisOf() {
  return new THREE.Vector3(rand(-1, 1), rand(-1, 1), rand(-1, 1)).normalize();
}

/** Wobble axis perpendicular to the flight direction (gyro correction plane). */
function wobbleAxisOf(spin: THREE.Vector3, from: THREE.Vector3) {
  const dir = from.clone().normalize();
  const w = new THREE.Vector3().crossVectors(spin, dir);
  if (w.lengthSq() < 0.01) w.set(0, 1, 0);
  return w.normalize();
}

function sideSign(piece: string) {
  if (piece.endsWith("_L")) return 1; // person's left = +X when facing the camera
  if (piece.endsWith("_R")) return -1;
  return Math.random() < 0.5 ? -1 : 1;
}

function spawnKind(piece: string): SpawnKind {
  if (/^(boot|shin|knee)/.test(piece)) return Math.random() < 0.7 ? "below" : "side";
  if (/^(thigh|waist|pelvis)/.test(piece)) return "side";
  if (piece === "chest" || piece === "arc_reactor" || piece === "faceplate") return "camera";
  if (piece === "back") return "behind";
  if (/^(ribs|abdomen)/.test(piece)) return Math.random() < 0.5 ? "side" : "camera";
  if (/^(shoulder|upperarm|forearm|hand)/.test(piece)) return "side";
  if (/^(helmet|neck)/.test(piece)) return Math.random() < 0.6 ? "top" : "behind";
  return "side";
}

function detachKind(piece: string): SpawnKind {
  if (/^(boot|shin|knee|thigh)/.test(piece)) return pick<SpawnKind>(["below", "side"]);
  if (/^(helmet|faceplate|neck)/.test(piece)) return pick<SpawnKind>(["top", "camera", "behind"]);
  if (/^(chest|arc_reactor|abdomen)/.test(piece)) return pick<SpawnKind>(["camera", "side"]);
  return pick<SpawnKind>(["side", "side", "top", "behind"]);
}

function bezier(p0: THREE.Vector3, c1: THREE.Vector3, c2: THREE.Vector3, p3: THREE.Vector3, t: number, out: THREE.Vector3) {
  const it = 1 - t;
  const a = it * it * it;
  const b = 3 * it * it * t;
  const c = 3 * it * t * t;
  const d = t * t * t;
  return out.set(
    a * p0.x + b * c1.x + c * c2.x + d * p3.x,
    a * p0.y + b * c1.y + c * c2.y + d * p3.y,
    a * p0.z + b * c1.z + c * c2.z + d * p3.z,
  );
}

/**
 * Suit state machine + per-piece cinematic flight animation.
 * Assembly offsets are BODY-RELATIVE (pieces home in on the moving body);
 * detachment offsets are WORLD-ANCHORED at the release point (pieces leave the body).
 */
export class SuitController {
  state: SuitState = "UNARMOURED";
  progress = 0;
  stateSince = 0;
  flights: Flight[] = [];
  onAttach: ((piece: string, pos: THREE.Vector3) => void) | null = null;
  onRelease: ((piece: string, pos: THREE.Vector3) => void) | null = null;
  /** "normal" = pieces fly in and attach; "nanotech" = suit flows from the reactor */
  mode: AssemblyMode = "normal";
  /** normal-mode thruster ignition burst hook (fired at each piece's launch) */
  onLaunch: ((piece: string, pos: THREE.Vector3) => void) | null = null;
  /** nanotech particle-stream hook: reactor -> forming piece home over its flight */
  onNanoFlow: ((piece: string, from: THREE.Vector3, to: THREE.Vector3, dur: number) => void) | null = null;
  onStateChange: ((s: SuitState) => void) | null = null;

  private t0 = 0;
  private c = new THREE.Vector3();
  private off = new THREE.Vector3();
  private q = new THREE.Quaternion();
  private qs = new THREE.Quaternion();
  private m = new THREE.Matrix4();
  private mt = new THREE.Matrix4();
  private ms = new THREE.Matrix4();
  private sv = new THREE.Vector3();
  private fs = [1, 1, 1];
  private zero = new THREE.Vector3();

  constructor(private rig: ArmourRig) {}

  get busy() {
    return this.state === "ASSEMBLING" || this.state === "DETACHING";
  }

  private setState(s: SuitState, now: number) {
    this.state = s;
    this.stateSince = now;
    this.onStateChange?.(s);
  }

  trigger(now: number, ctx: FrameContext): boolean {
    if (this.state === "UNARMOURED") {
      this.startAssembly(now, ctx);
      return true;
    }
    if (this.state === "ARMOURED") {
      this.startDetach(now, ctx);
      return true;
    }
    return false;
  }

  private offscreen(kind: SpawnKind, P: THREE.Vector3, ctx: FrameContext, sign: number, out: THREE.Vector3) {
    const d = Math.max(0.6, -P.z);
    const halfH = d * ctx.tanHalfFovY;
    const halfW = halfH * ctx.aspect;
    switch (kind) {
      case "below":
        return out.set(P.x + sign * rand(0.1, 0.6) * halfW, -rand(1.3, 1.5) * halfH, P.z + rand(-0.4, 0.7));
      case "side":
        return out.set(sign * rand(1.25, 1.6) * halfW, P.y + rand(-0.35, 0.35) * halfH, P.z + rand(-0.6, 0.9));
      case "top":
        return out.set(P.x + rand(-0.6, 0.6) * halfW, rand(1.3, 1.5) * halfH, P.z + rand(-0.5, 0.5));
      case "camera":
        return out.set(rand(-0.14, 0.14), rand(-0.1, 0.1), -0.3);
      case "behind":
      default:
        return out.set(P.x + sign * rand(0.4, 1.0), P.y + rand(0.1, 0.6), P.z - rand(2.0, 3.0));
    }
  }

  private startAssembly(now: number, ctx: FrameContext) {
    if (this.mode === "nanotech") return this.startNanoAssembly(now, ctx);
    this.flights = [];
    for (const [names, t] of ASSEMBLY_SEQUENCE) {
      for (const name of names) {
        if (!this.rig.pieces.has(name)) continue;
        const P = this.rig.pieceCenter(name, new THREE.Vector3());
        const kind = spawnKind(name);
        const sign = sideSign(name);
        const S = this.offscreen(kind, P, ctx, sign, new THREE.Vector3());
        const p0 = S.sub(P);
        const out = new THREE.Vector3().subVectors(P, ctx.hips);
        out.z = 0;
        if (out.lengthSq() < 1e-4) out.set(sign, 0.2, 0);
        out.normalize();
        out.z = 0.6;
        out.normalize();
        const c2 = out.multiplyScalar(rand(0.2, 0.38));
        const swirl = new THREE.Vector3(rand(-1, 1), rand(-1, 1), rand(-0.5, 0.5)).normalize().multiplyScalar(rand(0.25, 0.6));
        const c1 = p0.clone().multiplyScalar(rand(0.4, 0.6)).add(swirl);
        const spinAxis = spinAxisOf();
        const ignition = name === "arc_reactor" || name === "chest";
        const helmetPiece = name === "helmet" || name === "helmet_rear" || name === "faceplate";
        this.flights.push({
          piece: name,
          start: t * 0.92 + (names.length > 1 ? rand(0, 0.12) : 0),
          // Reactor and helmet get a slower, heavier Mark-style arrival.
          dur: ignition ? rand(1.25, 1.5) : helmetPiece ? rand(1.15, 1.45) : kind === "camera" ? rand(1.0, 1.3) : rand(0.85, 1.25),
          p0,
          c1,
          c2,
          p3: new THREE.Vector3(),
          q0: randomQuat(new THREE.Quaternion()),
          spinAxis,
          wobbleAxis: wobbleAxisOf(spinAxis, p0),
          spin: (ignition || helmetPiece ? rand(0.45, 1.1) : rand(1.5, 3.2)) * Math.PI * (Math.random() < 0.5 ? -1 : 1),
          ease: ignition ? easeInOutQuint : helmetPiece ? easeInOutCubic : pick([easeInOutCubic, easeOutQuart, easeInOutQuint]),
          done: false,
          launched: false,
          anchor: new THREE.Vector3(),
          nano: false,
          hesitate: false,
          loopLane: new THREE.Vector3(),
          ...foldProfile(name),
        });
      }
    }
    // Mark 42 character: one piece (the right shin — the boot that always
    // overshoots in the film) hesitates mid-flight, swings wide on thrusters
    // and re-approaches before it docks.
    const shy = this.flights.find((f) => f.piece === "shin_R") ?? this.flights[this.flights.length - 1];
    if (shy) {
      shy.hesitate = true;
      shy.loopLane.set(rand(0.25, 0.45), rand(0.15, 0.3), rand(-0.1, 0.25));
      if (shy.piece.endsWith("_R")) shy.loopLane.x *= -1;
    }
    for (const name of this.rig.pieceNames) this.rig.setPieceVisible(name, false);
    this.t0 = now;
    this.progress = 0;
    this.setState("ASSEMBLING", now);
  }

  /**
   * Nanotech (Mark 50): liquid-metal particles stream out of the chest
   * reactor; each shell piece wells up at the reactor, flows outward along
   * the body and swells into place. Order is by distance from the reactor —
   * chest/torso first, extremities and helmet later, faceplate sealing last.
   */
  private startNanoAssembly(now: number, ctx: FrameContext) {
    this.flights = [];
    const reactorPos = this.rig.pieceCenter(this.rig.pieces.has("arc_reactor") ? "arc_reactor" : "chest", new THREE.Vector3());
    const apex = new THREE.Vector3(ctx.hips.x, reactorPos.y, ctx.hips.z);
    for (const name of this.rig.pieceNames) {
      if (!this.rig.pieces.has(name) || name === "eyes") continue;
      const P = this.rig.pieceCenter(name, new THREE.Vector3());
      const dist = P.distanceTo(reactorPos);
      const radial = new THREE.Vector3().subVectors(P, apex);
      radial.y *= 0.25;
      if (radial.lengthSq() < 1e-4) radial.set(0, 0.05, 0.12);
      radial.normalize();
      const p0 = new THREE.Vector3().subVectors(reactorPos, P);
      p0.x += rand(-0.03, 0.03);
      p0.y += rand(-0.03, 0.03);
      p0.z += rand(-0.02, 0.02);
      const c2 = radial.clone().multiplyScalar(rand(0.05, 0.11));
      const c1 = p0.clone().multiplyScalar(0.55).addScaledVector(radial, rand(0.03, 0.08));
      const spinAxis = spinAxisOf();
      const face = name === "faceplate";
      const head = name === "helmet" || name === "helmet_rear" || face;
      this.flights.push({
        piece: name,
        start: Math.min(2.1, 0.12 + dist * 1.05) + (face ? 0.35 : 0),
        dur: (head ? rand(0.95, 1.15) : rand(0.7, 0.95)) + dist * 0.18,
        p0,
        c1,
        c2,
        p3: new THREE.Vector3(),
        q0: new THREE.Quaternion().setFromAxisAngle(spinAxis, rand(0.4, 1.3)),
        spinAxis,
        wobbleAxis: wobbleAxisOf(spinAxis, p0),
        spin: rand(0.3, 0.9) * Math.PI * (Math.random() < 0.5 ? -1 : 1),
        ease: easeInOutCubic,
        done: false,
        launched: false,
        anchor: new THREE.Vector3(),
        nano: true,
        hesitate: false,
        loopLane: new THREE.Vector3(),
        ...foldProfile(name),
      });
    }
    for (const name of this.rig.pieceNames) this.rig.setPieceVisible(name, false);
    this.t0 = now;
    this.progress = 0;
    this.setState("ASSEMBLING", now);
  }

  /** Nanotech removal: the shell liquefies and streams back into the reactor, chest first. */
  private startNanoDetach(now: number, ctx: FrameContext) {
    this.flights = [];
    const reactorPos = this.rig.pieceCenter(this.rig.pieces.has("arc_reactor") ? "arc_reactor" : "chest", new THREE.Vector3());
    const apex = new THREE.Vector3(ctx.hips.x, reactorPos.y, ctx.hips.z);
    for (const name of this.rig.pieceNames) {
      if (!this.rig.pieces.has(name) || name === "eyes") continue;
      const P = this.rig.pieceCenter(name, new THREE.Vector3());
      const dist = P.distanceTo(reactorPos);
      const p3 = new THREE.Vector3().subVectors(reactorPos, P);
      const radial = new THREE.Vector3().subVectors(P, apex);
      radial.y *= 0.25;
      if (radial.lengthSq() < 1e-4) radial.set(0, 0.05, 0.12);
      radial.normalize();
      const spinAxis = spinAxisOf();
      this.flights.push({
        piece: name,
        start: dist * 0.55,
        dur: 0.65 + dist * 0.2,
        p0: new THREE.Vector3(),
        c1: radial.clone().multiplyScalar(0.05),
        c2: p3.clone().multiplyScalar(0.5),
        p3,
        q0: new THREE.Quaternion(),
        spinAxis,
        wobbleAxis: wobbleAxisOf(spinAxis, p3),
        spin: rand(0.3, 0.8) * Math.PI * (Math.random() < 0.5 ? -1 : 1),
        ease: easeInOutCubic,
        done: false,
        launched: false,
        anchor: P.clone(),
        nano: true,
        hesitate: false,
        loopLane: new THREE.Vector3(),
        ...foldProfile(name),
      });
    }
    this.t0 = now;
    this.progress = 1;
    this.setState("DETACHING", now);
  }

  private startDetach(now: number, ctx: FrameContext) {
    if (this.mode === "nanotech") return this.startNanoDetach(now, ctx);
    this.flights = [];
    const seq = [...ASSEMBLY_SEQUENCE].reverse();
    seq.forEach(([names], idx) => {
      for (const name of names) {
        if (!this.rig.pieces.has(name)) continue;
        const P = this.rig.pieceCenter(name, new THREE.Vector3());
        const sign = sideSign(name);
        const S = this.offscreen(detachKind(name), P, ctx, sign, new THREE.Vector3());
        const p3 = S.sub(P);
        const out = new THREE.Vector3().subVectors(P, ctx.hips);
        out.z = 0.3;
        out.normalize();
        const c1 = out.clone().multiplyScalar(rand(0.06, 0.14));
        const swirl = new THREE.Vector3(rand(-1, 1), rand(-1, 1), rand(-1, 1)).normalize().multiplyScalar(rand(0.2, 0.5));
        const c2 = p3.clone().multiplyScalar(0.45).add(swirl);
        this.flights.push({
          piece: name,
          start: idx * 0.085 + rand(0, 0.05),
          dur: rand(0.85, 1.25),
          p0: new THREE.Vector3(),
          c1,
          c2,
          p3,
          q0: new THREE.Quaternion(),
          spinAxis: spinAxisOf(),
          wobbleAxis: wobbleAxisOf(spinAxisOf(), p3),
          spin: rand(1.2, 3.0) * Math.PI * (Math.random() < 0.5 ? -1 : 1),
          ease: pick([easeInCubic, easeInQuad]),
          done: false,
          launched: false,
          anchor: P.clone(),
          nano: false,
          hesitate: false,
          loopLane: new THREE.Vector3(),
          ...foldProfile(name),
        });
      }
    });
    this.t0 = now;
    this.progress = 1;
    this.setState("DETACHING", now);
  }

  /** instantly set a state (used when tracking is lost mid-sequence or for resets) */
  snapTo(state: "UNARMOURED" | "ARMOURED", now: number) {
    this.flights = [];
    this.progress = state === "ARMOURED" ? 1 : 0;
    for (const name of this.rig.pieceNames) {
      this.rig.setPieceOffset(name, IDENTITY);
      this.rig.setPieceVisible(name, state === "ARMOURED");
    }
    this.setState(state, now);
  }

  update(now: number) {
    const rig = this.rig;
    // Once attached, the body renders as one merged mesh (see ArmourRig);
    // pieces only fly individually during ASSEMBLING/DETACHING.
    rig.setAssembledMerged(this.state === "ARMOURED");
    if (this.state === "UNARMOURED" || this.state === "ARMOURED") {
      const vis = this.state === "ARMOURED";
      for (const name of rig.pieceNames) {
        rig.setPieceOffset(name, IDENTITY);
        rig.setPieceVisible(name, vis);
      }
      this.progress = vis ? 1 : 0;
      return;
    }
    const t = (now - this.t0) / 1000;
    let done = 0;
    const assembling = this.state === "ASSEMBLING";
    for (const f of this.flights) {
      const u = (t - f.start) / f.dur;
      if (assembling) {
        if (u <= 0) {
          rig.setPieceVisible(f.piece, false);
          continue;
        }
        if (u >= 1) {
          rig.setPieceOffset(f.piece, IDENTITY);
          rig.setPieceVisible(f.piece, true);
          if (!f.done) {
            f.done = true;
            rig.flashPiece(f.piece);
            this.onAttach?.(f.piece, rig.pieceCenter(f.piece, this.c));
          }
          done++;
          continue;
        }
        const e = f.ease(u);
        bezier(f.p0, f.c1, f.c2, f.p3, e, this.off);
        // Film physics: pieces gyro-stabilise and finish rotating well before
        // arrival (guided lock-on), then only translate in. Rotation is done
        // by ~62% of the flight; residual spin decays with it.
        const er = easeOutCubic(Math.min(1, u * (f.hesitate ? 1.1 : 1.6)));
        // Thruster-correction wobble: visible mid-flight, zero at spawn/dock.
        const wobAmp = 0.05 * Math.sin(Math.PI * Math.min(1, u)) * (1 - er * 0.6);
        this.off.addScaledVector(f.wobbleAxis, Math.sin(t * 20 + f.wobblePhase) * wobAmp);
        if (f.hesitate) {
          // Overshoot loop: swing wide of the target, then commit and dock.
          const lt = Math.min(1, Math.max(0, (u - 0.5) / 0.38));
          this.off.addScaledVector(f.loopLane, Math.sin(lt * Math.PI));
        }
        if (!f.launched) {
          f.launched = true;
          rig.pieceCenter(f.piece, this.c);
          this.sv.copy(this.c).add(this.off);
          if (f.nano) this.onNanoFlow?.(f.piece, this.sv, this.c.clone(), f.dur);
          else this.onLaunch?.(f.piece, this.sv);
        }
        this.q.slerpQuaternions(f.q0, IDENT_Q, er);
        this.qs.setFromAxisAngle(f.spinAxis, f.spin * (1 - er));
        this.q.premultiply(this.qs);
        rig.pieceCenter(f.piece, this.c);
        // Foldable armour: pieces travel folded flat/small like collapsed
        // plates, then unfold in the last stretch and dock at full size.
        if (f.nano) {
          this.nanoScales(f, easeOutCubic(Math.min(1, u * 1.15)));
        } else {
          const ft = easeOutCubic(Math.min(1, Math.max(0, (u - 0.45) / 0.55)));
          this.foldScales(f, 1 - ft, ft);
        }
        // M = T(c + off) * R(q) * S(fold) * T(-c)
        this.m.makeRotationFromQuaternion(this.q);
        this.ms.makeScale(this.fs[0], this.fs[1], this.fs[2]);
        this.m.multiply(this.ms);
        this.mt.makeTranslation(-this.c.x, -this.c.y, -this.c.z);
        this.m.multiply(this.mt);
        this.m.setPosition(this.zero.copy(this.c).add(this.off).add(this.rotMinus(this.q, this.c)));
        rig.setPieceOffset(f.piece, this.m);
        rig.setPieceVisible(f.piece, true);
      } else {
        if (u <= 0) {
          rig.setPieceOffset(f.piece, IDENTITY);
          rig.setPieceVisible(f.piece, true);
          continue;
        }
        if (!f.launched) {
          f.launched = true;
          rig.pieceCenter(f.piece, f.anchor);
          this.onRelease?.(f.piece, f.anchor);
        }
        if (u >= 1) {
          rig.setPieceVisible(f.piece, false);
          f.done = true;
          done++;
          continue;
        }
        const e = f.ease(u);
        bezier(f.p0, f.c1, f.c2, f.p3, e, this.off);
        this.q.setFromAxisAngle(f.spinAxis, f.spin * e);
        rig.pieceCenter(f.piece, this.c);
        // Reverse fold: plates collapse flat as they leave the body.
        if (f.nano) {
          this.nanoScales(f, 1 - easeInOutCubic(Math.min(1, u * 1.1)));
        } else {
          const ft = easeInCubic(Math.min(1, u * 1.2));
          this.foldScales(f, ft, 1 - ft);
        }
        // M = T(anchor + off) * R(q) * S(fold) * T(-c) -> world-anchored
        this.m.makeRotationFromQuaternion(this.q);
        this.ms.makeScale(this.fs[0], this.fs[1], this.fs[2]);
        this.m.multiply(this.ms);
        this.mt.makeTranslation(-this.c.x, -this.c.y, -this.c.z);
        this.m.multiply(this.mt);
        this.m.setPosition(this.zero.copy(f.anchor).add(this.off).add(this.rotMinus(this.q, this.c)));
        rig.setPieceOffset(f.piece, this.m);
        rig.setPieceVisible(f.piece, true);
      }
    }
    const n = Math.max(1, this.flights.length);
    this.progress = assembling ? done / n : 1 - done / n;
    if (done >= this.flights.length) {
      this.flights = [];
      this.setState(assembling ? "ARMOURED" : "UNARMOURED", now);
    }
  }

  private rm = new THREE.Vector3();
  /** returns -(R * S * c): translation part of R * S * T(-c) */
  private rotMinus(q: THREE.Quaternion, c: THREE.Vector3) {
    return this.rm.copy(c).multiply(this.sv.set(this.fs[0], this.fs[1], this.fs[2])).applyQuaternion(q).multiplyScalar(-1);
  }

  /** Liquid nanotech growth: g 0->1 grows from a point at the reactor to full shell, flatten axis lagging. */
  private nanoScales(f: Flight, g: number) {
    const s = (0.02 + 0.98 * g) * (1 + 0.05 * Math.sin(Math.min(1, g * 1.1) * Math.PI));
    const lag = 0.45 + 0.55 * g;
    this.fs[0] = f.foldAxis === 0 ? s * lag : s;
    this.fs[1] = f.foldAxis === 1 ? s * lag : s;
    this.fs[2] = f.foldAxis === 2 ? s * lag : s;
  }

  /** Per-axis fold scales into this.fs. k=1 fully folded, k=0 docked/full size. */
  private foldScales(f: Flight, k: number, unfoldT: number) {
    const overshoot = 1 + 0.045 * Math.sin(Math.min(1, Math.max(0, unfoldT)) * Math.PI);
    const uni = (1 - f.foldShrink * k) * overshoot;
    const flat = uni * (1 - f.foldFlat * k);
    this.fs[0] = f.foldAxis === 0 ? flat : uni;
    this.fs[1] = f.foldAxis === 1 ? flat : uni;
    this.fs[2] = f.foldAxis === 2 ? flat : uni;
  }
}

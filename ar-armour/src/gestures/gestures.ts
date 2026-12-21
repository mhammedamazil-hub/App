import type { SuitState } from "@/animations/assembly";
import type { AppConfig } from "@/config/defaults";
import type { BodyTracker } from "@/tracking/bodyTracker";
import { SIDES, type Side } from "@/tracking/skeleton";

export type GestureKind = "none" | "fist" | "repulsor" | "pinch" | "cooldown" | "blocked";

export interface GestureStatus {
  kind: GestureKind;
  label: string;
  progress: number;
  side: Side | null;
}

export interface ChargeState {
  active: boolean;
  side: Side | null;
  progress: number;
  startedAt: number;
}

export interface GestureEvents {
  toggle: boolean;
  /** first firing hand, retained for simple consumers */
  fire: Side | null;
  /** all hands whose five-second charge completed on this frame */
  fires: Side[];
  cancel: boolean;
  helmetToggle: boolean;
}

const emptyCharge = (): ChargeState => ({ active: false, side: null, progress: 0, startedAt: 0 });

/**
 * Gesture recognition with confirmation windows, re-arming and cooldowns.
 *  - Assembly / detachment: one hand raised above the shoulder + closed fist, held.
 *  - Helmet: thumb/index pinch, held briefly, only while fully armoured.
 *  - Repulsor: an open, presented palm held for five seconds. Either hand can
 *    charge independently and the shot direction is the tracked palm normal;
 *    there is deliberately no requirement to point at the camera.
 */
export class GestureEngine {
  status: GestureStatus = { kind: "none", label: "", progress: 0, side: null };
  /** The most advanced active charge, for the compact HUD. */
  charge: ChargeState = emptyCharge();
  readonly charges: Record<Side, ChargeState> = { L: emptyCharge(), R: emptyCharge() };
  readonly debug = {
    forwardL: 0,
    forwardR: 0,
    fistL: false,
    fistR: false,
    openL: false,
    openR: false,
    pinchL: false,
    pinchR: false,
    pointingL: false,
    pointingR: false,
  };

  private fistSince: Record<Side, number> = { L: -1, R: -1 };
  private armed = true;
  private noFistSince = 0;
  private lastToggle = -1e9;
  private cooldownUntil: Record<Side, number> = { L: 0, R: 0 };
  private chargeLastSeen: Record<Side, number> = { L: -1e9, R: -1e9 };
  private debugChargeUntil: Record<Side, number> = { L: 0, R: 0 };
  private pinchSince: Record<Side, number> = { L: -1, R: -1 };
  private pinchArmed = true;
  private noPinchSince = 0;
  private lastPinchToggle = -1e9;

  constructor(private cfg: AppConfig["gestures"]) {}

  setConfig(cfg: AppConfig["gestures"]) {
    this.cfg = cfg;
  }

  reset() {
    for (const side of SIDES) {
      this.clearCharge(side);
      this.cooldownUntil[side] = 0;
      this.debugChargeUntil[side] = 0;
      this.fistSince[side] = -1;
      this.pinchSince[side] = -1;
    }
    this.charge = emptyCharge();
    this.status = { kind: "none", label: "", progress: 0, side: null };
    this.armed = true;
    this.pinchArmed = true;
  }

  private clearCharge(side: Side) {
    const c = this.charges[side];
    c.active = false;
    c.side = null;
    c.progress = 0;
    c.startedAt = 0;
    this.chargeLastSeen[side] = -1e9;
  }

  private raised(t: BodyTracker, side: Side) {
    const s = side === "L" ? 11 : 12;
    const w = side === "L" ? 15 : 16;
    const imageRaised = t.img[w * 4 + 3] > 0.35 && t.img[w * 4 + 1] < t.img[s * 4 + 1] - 0.025;
    // The 3D fallback helps when a distant wrist has low 2D visibility.
    const worldRaised = t.target[`wrist_${side}`].y > t.target[`shoulder_${side}`].y + 0.1;
    return imageRaised || worldRaised;
  }

  /**
   * Is the arm presented for a repulsor? Direction is intentionally unrestricted:
   * forward, sideways, upward and downward palms are all valid. This only rejects
   * a hand resting against the torso, reducing accidental five-second charges.
   */
  private armExtended(t: BodyTracker, side: Side) {
    const sh = t.target[`shoulder_${side}`];
    const wr = t.target[`wrist_${side}`];
    const chest = t.target.chest;
    const ax = wr.x - sh.x;
    const ay = wr.y - sh.y;
    const az = wr.z - sh.z;
    const len3 = Math.hypot(ax, ay, az) || 1;
    const forward = az / len3;
    if (side === "L") this.debug.forwardL = forward;
    else this.debug.forwardR = forward;
    const armLength = t.lengths.upperArm + t.lengths.foreArm;
    const awayFromChest = wr.distanceTo(chest);
    return len3 > armLength * 0.48 || awayFromChest > 0.24 || wr.y > t.target.hips.y + 0.08;
  }

  /** Debug/helper trigger for the manual HUD button. */
  debugCharge(side: Side, now: number) {
    const c = this.charges[side];
    c.active = true;
    c.side = side;
    c.progress = 0;
    c.startedAt = now;
    this.chargeLastSeen[side] = now;
    this.debugChargeUntil[side] = now + this.cfg.repulsorChargeMs + 250;
    this.charge = { ...c };
  }

  update(t: BodyTracker, suit: SuitState, now: number, helmetOpen = false): GestureEvents {
    const ev: GestureEvents = { toggle: false, fire: null, fires: [], cancel: false, helmetToggle: false };
    const cfg = this.cfg;
    const stable = suit === "UNARMOURED" || suit === "ARMOURED";
    this.status = { kind: "none", label: "", progress: 0, side: null };

    // ---------------- raised fist (assemble / detach) ----------------
    let fistSide: Side | null = null;
    if (t.valid) {
      for (const side of SIDES) {
        const h = t.hands[side];
        const isFist = h.valid && h.fist && !h.pinch;
        if (side === "L") {
          this.debug.fistL = isFist;
          this.debug.openL = h.valid && h.open;
          this.debug.pinchL = h.valid && h.pinch;
          this.debug.pointingL = h.valid && h.pointing;
        } else {
          this.debug.fistR = isFist;
          this.debug.openR = h.valid && h.open;
          this.debug.pinchR = h.valid && h.pinch;
          this.debug.pointingR = h.valid && h.pointing;
        }
        if (isFist && this.raised(t, side)) {
          if (this.fistSince[side] < 0) this.fistSince[side] = now;
          if (!fistSide || this.fistSince[side] < this.fistSince[fistSide]) fistSide = side;
        } else {
          this.fistSince[side] = -1;
        }
      }
    } else {
      this.fistSince.L = this.fistSince.R = -1;
    }

    if (!fistSide) {
      if (this.noFistSince === 0) this.noFistSince = now;
      if (!this.armed && now - this.noFistSince > 350) this.armed = true;
    } else {
      this.noFistSince = 0;
      const progress = Math.min(1, (now - this.fistSince[fistSide]) / cfg.fistHoldMs);
      if (!stable) {
        this.status = { kind: "blocked", label: "SEQUENCE IN PROGRESS", progress: 0, side: fistSide };
      } else if (!this.armed) {
        this.status = { kind: "cooldown", label: "OPEN HAND TO RE-ARM", progress: 0, side: fistSide };
      } else if (now - this.lastToggle < cfg.toggleCooldownMs) {
        this.status = { kind: "cooldown", label: "COOLDOWN", progress: 0, side: fistSide };
      } else {
        this.status = {
          kind: "fist",
          label: suit === "UNARMOURED" ? "FIST LOCK — SUMMONING MARK III" : "FIST LOCK — RELEASING SUIT",
          progress,
          side: fistSide,
        };
        if (progress >= 1) {
          ev.toggle = true;
          this.armed = false;
          this.lastToggle = now;
          this.fistSince.L = this.fistSince.R = -1;
        }
      }
    }

    // ---------------- thumb/index pinch (helmet) ----------------
    let pinchSide: Side | null = null;
    if (suit === "ARMOURED" && t.valid) {
      for (const side of SIDES) {
        const h = t.hands[side];
        if (h.valid && h.pinch && !h.fist) {
          if (this.pinchSince[side] < 0) this.pinchSince[side] = now;
          if (!pinchSide || this.pinchSince[side] < this.pinchSince[pinchSide]) pinchSide = side;
        } else {
          this.pinchSince[side] = -1;
        }
      }
    } else {
      this.pinchSince.L = this.pinchSince.R = -1;
    }
    if (!pinchSide) {
      if (this.noPinchSince === 0) this.noPinchSince = now;
      if (!this.pinchArmed && now - this.noPinchSince > 280) this.pinchArmed = true;
    } else {
      this.noPinchSince = 0;
      const progress = Math.min(1, (now - this.pinchSince[pinchSide]) / cfg.helmetPinchHoldMs);
      if (!this.pinchArmed || now - this.lastPinchToggle < cfg.helmetPinchCooldownMs) {
        if (this.status.kind === "none") this.status = { kind: "cooldown", label: "RELEASE PINCH TO RE-ARM", progress: 0, side: pinchSide };
      } else {
        this.status = {
          kind: "pinch",
          label: helmetOpen ? "PINCH — CLOSE HELMET" : "PINCH — OPEN HELMET",
          progress,
          side: pinchSide,
        };
        if (progress >= 1) {
          ev.helmetToggle = true;
          this.pinchArmed = false;
          this.lastPinchToggle = now;
          this.pinchSince.L = this.pinchSince.R = -1;
        }
      }
    }

    // ---------------- independent repulsor charges ----------------
    if (suit === "ARMOURED") {
      for (const side of SIDES) {
        const h = t.hands[side];
        const presented = t.valid && h.valid && h.open && !h.pinch && this.armExtended(t, side);
        const debugActive = now < this.debugChargeUntil[side];
        const c = this.charges[side];
        if ((presented || debugActive) && now >= this.cooldownUntil[side]) {
          if (!c.active) {
            c.active = true;
            c.side = side;
            c.progress = 0;
            c.startedAt = now;
          }
          this.chargeLastSeen[side] = now;
        }
        if (!c.active) continue;
        if (now - this.chargeLastSeen[side] > cfg.repulsorGraceMs) {
          ev.cancel = true;
          this.clearCharge(side);
          continue;
        }
        c.progress = Math.min(1, (now - c.startedAt) / cfg.repulsorChargeMs);
        if (c.progress >= 1) {
          ev.fires.push(side);
          if (!ev.fire) ev.fire = side;
          this.clearCharge(side);
          this.cooldownUntil[side] = now + cfg.repulsorCooldownMs;
          this.debugChargeUntil[side] = 0;
        }
      }
    } else {
      for (const side of SIDES) {
        if (this.charges[side].active) {
          ev.cancel = true;
          this.clearCharge(side);
        }
      }
    }

    // Pick the most advanced charge for the single-ring HUD. Both hands still
    // update and fire independently in `charges` / `ev.fires`.
    let primary: ChargeState | null = null;
    for (const side of SIDES) {
      const c = this.charges[side];
      if (c.active && (!primary || c.progress > primary.progress)) primary = c;
    }
    this.charge = primary ? { ...primary } : emptyCharge();
    if (primary) {
      const both = this.charges.L.active && this.charges.R.active;
      this.status = {
        kind: "repulsor",
        label: both ? "DUAL REPULSORS CHARGING" : "REPULSOR CHARGING",
        progress: primary.progress,
        side: primary.side,
      };
    } else if (ev.fire) {
      this.status = {
        kind: "repulsor",
        label: ev.fires.length > 1 ? "DUAL REPULSORS FIRED" : "REPULSOR FIRED",
        progress: 1,
        side: ev.fire,
      };
    }
    return ev;
  }
}

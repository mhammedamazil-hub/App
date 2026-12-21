import type { Vector3 } from "three";

// One Euro filter (Casiez et al. 2012): low jitter at rest, low lag when moving.

/** Largest derivative (units/second) the filter believes. Without this clamp a
 *  single-frame jump on a tiny dt (duplicate timestamps, a dropped frame
 *  followed by a teleporting landmark) produces an enormous derivative, the
 *  adaptive cutoff explodes, and the spike passes through unfiltered. The
 *  values filtered here are metres / unitless curls, where 25/s is already
 *  faster than any real body part moves relative to the camera. */
const MAX_DERIVATIVE = 25;
/** Smallest dt (seconds) used for derivative estimation (~240 Hz). */
const MIN_DT = 1 / 240;

function smoothingFactor(cutoff: number, dt: number) {
  const tau = 1 / (2 * Math.PI * cutoff);
  return 1 / (1 + tau / dt);
}

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

export class OneEuro {
  private x = 0;
  private dx = 0;
  private ready = false;

  constructor(
    public minCutoff = 1.2,
    public beta = 0.5,
    public dCutoff = 1.0,
  ) {}

  reset() {
    this.ready = false;
  }

  get value() {
    return this.x;
  }

  /** Move toward `target` at an explicit exponential rate (no velocity term). */
  approach(target: number, dt: number, rate: number): number {
    if (!this.ready || !Number.isFinite(this.x)) {
      this.ready = true;
      this.x = target;
      this.dx = 0;
      return this.x;
    }
    const step = Math.max(dt, MIN_DT);
    this.x += (target - this.x) * (1 - Math.exp(-step * rate));
    this.dx = 0;
    return this.x;
  }

  filter(value: number, dt: number): number {
    if (!this.ready || !Number.isFinite(this.x)) {
      this.ready = true;
      this.x = value;
      this.dx = 0;
      return value;
    }
    const step = Math.max(dt, MIN_DT);
    const derivative = clamp((value - this.x) / step, -MAX_DERIVATIVE, MAX_DERIVATIVE);
    this.dx += smoothingFactor(this.dCutoff, step) * (derivative - this.dx);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dx);
    this.x += smoothingFactor(cutoff, step) * (value - this.x);
    return this.x;
  }
}

export class OneEuro3 {
  private fx: OneEuro;
  private fy: OneEuro;
  private fz: OneEuro;

  constructor(minCutoff = 1.2, beta = 0.5, dCutoff = 1.0) {
    this.fx = new OneEuro(minCutoff, beta, dCutoff);
    this.fy = new OneEuro(minCutoff, beta, dCutoff);
    this.fz = new OneEuro(minCutoff, beta, dCutoff);
  }

  reset() {
    this.fx.reset();
    this.fy.reset();
    this.fz.reset();
  }

  /** Retune all three axes (used for confidence-aware smoothing). */
  setTuning(minCutoff: number, beta: number) {
    for (const f of [this.fx, this.fy, this.fz]) {
      f.minCutoff = minCutoff;
      f.beta = beta;
    }
  }

  /** Blend toward a value with an explicit rate instead of a cutoff/beta pair. */
  approach(target: Vector3, dt: number, rate: number) {
    this.fx.approach(target.x, dt, rate);
    this.fy.approach(target.y, dt, rate);
    this.fz.approach(target.z, dt, rate);
  }

  /** filters `v` in place and returns it */
  filter(v: Vector3, dt: number): Vector3 {
    v.set(this.fx.filter(v.x, dt), this.fy.filter(v.y, dt), this.fz.filter(v.z, dt));
    return v;
  }
}

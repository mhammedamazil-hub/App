import * as THREE from "three";

/**
 * Camera-informed environmental lighting.
 *
 * A tiny 32x24 copy of the live camera frame is sampled a few times per second
 * (cheap: ~3k pixels). From it we estimate overall brightness, dominant colour,
 * warm/cool balance and which image quadrant is brightest (approximate light
 * direction). Those estimates drive the scene's lights, exposure and material
 * environment response so the armour looks like it is in the same room.
 *
 * This is an approximation, not a full image-based-lighting probe: no per-frame
 * PMREM regeneration (too expensive on a 4 GB tablet). The static RoomEnvironment
 * map is kept for metallic reflections and modulated by the camera estimate.
 */

export interface EnvironmentEstimate {
  /** 0..1 linear-ish brightness */
  brightness: number;
  /** dominant colour (linear, 0..1) */
  color: THREE.Color;
  /** -1 (cool) .. +1 (warm) */
  warmth: number;
  /** approximate light direction in camera space (unit, +Z toward camera) */
  lightDir: THREE.Vector3;
  /** 0..1 how directional the light is */
  directionality: number;
  /** brightest quadrant brightness 0..1 */
  peak: number;
}

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

/** Pure estimator (unit-testable): analyse a small RGBA pixel buffer. */
export function estimateEnvironment(data: Uint8ClampedArray, w: number, h: number): EnvironmentEstimate {
  let r = 0, g = 0, b = 0;
  const n = w * h;
  // quadrant sums for light direction (image coords: x right, y down)
  const q = [0, 0, 0, 0]; // TL, TR, BL, BR
  const qc = [0, 0, 0, 0];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const R = data[i] / 255, G = data[i + 1] / 255, B = data[i + 2] / 255;
      r += R; g += G; b += B;
      const qi = (y < h / 2 ? 0 : 2) + (x < w / 2 ? 0 : 1);
      q[qi] += (R + G + B) / 3;
      qc[qi]++;
    }
  }
  r /= n; g /= n; b /= n;
  const brightness = clamp((r * 0.2126 + g * 0.7152 + b * 0.0722), 0, 1);
  const color = new THREE.Color(r, g, b);
  // warmth: red vs blue balance, normalised
  const warmth = clamp((r - b) / Math.max(0.05, r + b), -1, 1);
  // brightest quadrant -> light direction (camera space: +X right, +Y up, +Z toward camera)
  let best = 0;
  for (let i = 1; i < 4; i++) if (q[i] / Math.max(1, qc[i]) > q[best] / Math.max(1, qc[best])) best = i;
  const qx = best === 1 || best === 3 ? 0.75 : -0.75;
  const qy = best < 2 ? 0.75 : -0.75; // top quadrants are +Y (up)
  const lightDir = new THREE.Vector3(qx, qy, 0.9).normalize();
  const avg = (q[0] + q[1] + q[2] + q[3]) / Math.max(1, n);
  const peak = clamp((q[best] / Math.max(1, qc[best])) / Math.max(0.05, avg), 0, 2);
  const directionality = clamp((peak - 1) * 0.9, 0, 1);
  return { brightness, color, warmth, lightDir, directionality, peak };
}

export class CameraEnvironmentLighting {
  estimate: EnvironmentEstimate | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private lastSample = 0;
  private intervalMs = 220;
  private smoothed = {
    brightness: 0.5,
    warmth: 0,
    color: new THREE.Color(0.5, 0.5, 0.5),
    lightDir: new THREE.Vector3(-0.4, 0.6, 0.7).normalize(),
    directionality: 0.4,
  };

  constructor(
    private renderer: THREE.WebGLRenderer,
    private scene: THREE.Scene,
    private hemi: THREE.HemisphereLight,
    private key: THREE.DirectionalLight,
    private rim: THREE.DirectionalLight,
    private rig: { setEnvironmentResponse: (brightness: number, warmth: number, color: THREE.Color) => void },
  ) {}

  /** Sample the video (throttled) and ease the lights toward the estimate. */
  update(video: HTMLVideoElement, now: number, dt: number) {
    if (now - this.lastSample < this.intervalMs || video.readyState < 2 || video.videoWidth === 0) return;
    this.lastSample = now;
    if (!this.ctx) {
      if (typeof document === "undefined") return;
      this.canvas = document.createElement("canvas");
      this.canvas.width = 32;
      this.canvas.height = 24;
      this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });
      if (!this.ctx) return;
    }
    const ctx = this.ctx;
    try {
      ctx.drawImage(video, 0, 0, 32, 24);
      const img = ctx.getImageData(0, 0, 32, 24);
      this.estimate = estimateEnvironment(img.data, 32, 24);
    } catch {
      return; // tainted / not ready — keep previous lighting
    }
    const e = this.estimate;
    const k = 1 - Math.exp(-dt * 3);
    const s = this.smoothed;
    s.brightness += (e.brightness - s.brightness) * k;
    s.warmth += (e.warmth - s.warmth) * k;
    s.color.lerp(e.color, k);
    s.lightDir.lerp(e.lightDir, k).normalize();
    s.directionality += (e.directionality - s.directionality) * k;
    this.apply();
  }

  private apply() {
    const s = this.smoothed;
    const b = s.brightness;
    // Exposure: dark rooms get a gentle lift, bright rooms a gentle pull-down.
    this.renderer.toneMappingExposure = clamp(1.25 - b * 0.55, 0.72, 1.3);
    // Hemisphere (ambient): colour + intensity follow the room.
    this.hemi.color.copy(s.color).lerp(new THREE.Color(1, 1, 1), 0.35);
    this.hemi.groundColor.copy(s.color).multiplyScalar(0.55);
    this.hemi.intensity = clamp(0.25 + b * 1.15, 0.25, 1.5);
    // Key light: position from the brightest quadrant, colour from the room.
    const d = s.lightDir;
    this.key.position.set(d.x * 2.2, d.y * 2.2 + 0.6, Math.max(0.6, d.z * 2.2));
    this.key.color.copy(s.color).lerp(new THREE.Color(1, 1, 1), 0.45);
    this.key.intensity = clamp(0.7 + b * 2.2 + s.directionality * 0.8, 0.7, 3.4);
    // Rim: complementary cool fill so the silhouette reads in warm rooms.
    this.rim.color.setRGB(0.55, 0.75, 1.0).lerp(s.color, 0.25);
    this.rim.intensity = clamp(0.5 + (1 - b) * 0.9, 0.5, 1.6);
    // Environment map response (metallic reflections) without re-tinting materials.
    const env = this.scene.environmentIntensity;
    if (typeof env === "number") this.scene.environmentIntensity = clamp(0.35 + b * 0.95, 0.35, 1.35);
    this.rig.setEnvironmentResponse(b, s.warmth, s.color);
  }

  dispose() {
    this.canvas = null;
    this.ctx = null;
  }
}

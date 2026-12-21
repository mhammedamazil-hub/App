// Shared runtime configuration. The Next.js API route (/api/config) serves these
// defaults, optionally overridden by the local Python backend (backend/main.py).

export type QualityLevel = "low" | "medium" | "high";

/** Suit-up behaviour: "normal" pieces fly in and attach (Mark 42 style);
 *  "nanotech" armour flows out of the chest reactor over the body (Mark 50). */
export type AssemblyMode = "normal" | "nanotech";

export interface QualityPreset {
  label: string;
  /** fraction of CSS pixels * devicePixelRatio used for the WebGL drawing buffer */
  renderScale: number;
  maxDpr: number;
  /** hard cap on drawing-buffer pixels (protects low-end GPUs) */
  maxPixels: number;
  /** render-loop frame cap */
  renderFps: number;
  /** pose inference target rate */
  poseFps: number;
  /** run hand landmarker once every N pose inferences (interleaved on other frames) */
  handEvery: number;
  /** resolution of the upscaled wrist crop used for distant/small hands */
  handRoiResolution: number;
  /** person segmentation (needed to hide the real body behind the armour) */
  segmentation: boolean;
  /** particle budget multiplier */
  particles: number;
}

export const QUALITY_PRESETS: Record<QualityLevel, QualityPreset> = {
  low: {
    label: "Low",
    renderScale: 0.6,
    maxDpr: 1,
    maxPixels: 520_000,
    renderFps: 24,
    poseFps: 15,
    handEvery: 2,
    handRoiResolution: 160,
    segmentation: true,
    particles: 0.45,
  },
  medium: {
    label: "Medium",
    renderScale: 0.8,
    maxDpr: 1.25,
    maxPixels: 1_000_000,
    renderFps: 30,
    poseFps: 18,
    handEvery: 1,
    handRoiResolution: 192,
    segmentation: true,
    particles: 0.7,
  },
  high: {
    label: "High",
    renderScale: 1,
    maxDpr: 1.5,
    maxPixels: 2_000_000,
    renderFps: 60,
    poseFps: 24,
    handEvery: 1,
    handRoiResolution: 256,
    segmentation: true,
    particles: 1,
  },
};

export interface AppConfig {
  camera: { width: number; height: number; frameRate: number; facingMode: "user" | "environment" };
  quality: QualityLevel;
  adaptiveQuality: boolean;
  /** assumed field of view (degrees) of the LONGER image side of the front camera */
  cameraFovDeg: number;
  gestures: {
    fistHoldMs: number;
    toggleCooldownMs: number;
    repulsorChargeMs: number;
    repulsorGraceMs: number;
    repulsorCooldownMs: number;
    /** thumb/index pinch confirmation for opening or closing the helmet */
    helmetPinchHoldMs: number;
    helmetPinchCooldownMs: number;
  };
  armour: { bulk: number; headBulk: number; hideBody: boolean; assemblyMode: AssemblyMode };
  tracking: { holdMs: number; minVisibility: number };
  /**
   * MediaPipe detector confidence thresholds, exposed as runtime parameters
   * (instead of being buried in the landmarker setup) so they can be tuned
   * per device without a rebuild: lower = more sensitive but more false
   * positives. Defaults preserve the previously hard-coded values.
   */
  vision: {
    poseDetectionConfidence: number;
    poseTrackingConfidence: number;
    handDetectionConfidence: number;
    handTrackingConfidence: number;
  };
}

export const DEFAULT_CONFIG: AppConfig = {
  camera: { width: 640, height: 480, frameRate: 30, facingMode: "user" },
  quality: "medium",
  adaptiveQuality: true,
  cameraFovDeg: 66,
  gestures: {
    fistHoldMs: 650,
    toggleCooldownMs: 1200,
    repulsorChargeMs: 5000,
    // Short dropouts are common for small/distant hands; don't cancel instantly.
    repulsorGraceMs: 520,
    repulsorCooldownMs: 1500,
    helmetPinchHoldMs: 320,
    helmetPinchCooldownMs: 900,
  },
  // Coverage multipliers. `bulk` is radial clearance for the torso/limbs (hands
  // derive about half of the excess from it, see ArmourRig). The Mark 85 shell
  // already sits ~15-30% proud of the body it was modelled on, so the clearance
  // needed is far smaller than it was for the thin low-poly shell (which used
  // 1.5): 1.12 keeps the user's body from poking through at the joints without
  // turning the armour into a balloon. `headBulk` is NOT a blind scale: the
  // helmet is fitted from the tracked ear span, and this is only the clearance
  // over that measured head size, so the shell can never float above the skull.
  armour: { bulk: 1.12, headBulk: 1.12, hideBody: true, assemblyMode: "normal" },
  tracking: { holdMs: 1200, minVisibility: 0.35 },
  vision: {
    poseDetectionConfidence: 0.5,
    poseTrackingConfidence: 0.5,
    // Hand thresholds are deliberately lower: the zoomed wrist crops recover
    // small/distant hands that the full-frame detector misses at distance.
    handDetectionConfidence: 0.35,
    handTrackingConfidence: 0.35,
  },
};

/** Deep-merge only keys that exist in `base` and have the same primitive type. */
export function mergeConfig<T>(base: T, patch: unknown): T {
  if (typeof base !== "object" || base === null || typeof patch !== "object" || patch === null) {
    return base;
  }
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (!(key in out)) continue;
    const current = out[key];
    if (typeof current === "object" && current !== null && !Array.isArray(current)) {
      out[key] = mergeConfig(current, value);
    } else if (typeof current === typeof value) {
      out[key] = value;
    }
  }
  return out as T;
}

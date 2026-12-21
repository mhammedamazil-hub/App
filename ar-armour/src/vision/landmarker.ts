import { assetPath } from "@/config/paths";
import type {
  HandLandmarker,
  HandLandmarkerResult,
  ImageSegmenter,
  MPMask,
  PoseLandmarker,
  PoseLandmarkerResult,
} from "@mediapipe/tasks-vision";

// All files are served locally from /public — no cloud vision. The remote
// URLs below are only a fallback for checkouts where `python backend/main.py
// setup` has not been run (their .task models are not committed): inference
// still runs fully on-device, only the static model file is fetched.
export const WASM_BASE = assetPath("/mediapipe/wasm");
export const POSE_MODEL_URL = assetPath("/models/pose/pose_landmarker_lite.task");
export const HAND_MODEL_URL = assetPath("/models/hands/hand_landmarker.task");
export const WASM_CDN_BASE = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/wasm";
export const POSE_MODEL_REMOTE_URL =
  "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task";
export const HAND_MODEL_REMOTE_URL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/latest/hand_landmarker.task";
/** Dedicated person-segmentation model for the erase-me compositor. The lite
 * pose landmarker has NO segmentation head (its segmentationMasks are always
 * empty), so erase mode needs this separate selfie segmenter. It only runs
 * while erase mode is on; failure to load is non-fatal (body stays visible). */
export const SEGMENTER_MODEL_URL = assetPath("/models/segment/selfie_segmentation.tflite");
export const SEGMENTER_MODEL_REMOTE_URL =
  "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/1/selfie_segmenter.tflite";

export interface MaskFrame {
  data: Uint8Array;
  width: number;
  height: number;
  version: number;
}

export interface PoseFrame {
  found: boolean;
  /** 33 x [x, y, z, visibility] normalised image landmarks (unmirrored camera image) */
  img: Float32Array;
  /** 33 x [x, y, z, visibility] world landmarks (metres, hip-centred, camera aligned, y down) */
  world: Float32Array;
  mask: MaskFrame | null;
  time: number;
}

export type HandSource = "full" | "roi";

export interface HandDetection {
  /** 21 x [x, y, z] normalised image landmarks, mapped back to the full camera frame */
  img: Float32Array;
  /** 21 x [x, y, z] world landmarks (metres, hand-centred) */
  world: Float32Array;
  label: string;
  score: number;
  /** set for a wrist-directed crop; full-frame candidates leave this null */
  side: "L" | "R" | null;
  source: HandSource;
  /** wrist → middle MCP in full-frame pixels; used to decide when zoom is useful */
  pixelSize: number;
}

/** A square search window in unmirrored video pixels. */
/** Detector confidence thresholds (runtime parameters; see DEFAULT_CONFIG.vision). */
export interface VisionThresholds {
  poseDetectionConfidence: number;
  poseTrackingConfidence: number;
  handDetectionConfidence: number;
  handTrackingConfidence: number;
}

export const DEFAULT_VISION_THRESHOLDS: VisionThresholds = {
  poseDetectionConfidence: 0.5,
  poseTrackingConfidence: 0.5,
  handDetectionConfidence: 0.35,
  handTrackingConfidence: 0.35,
};

/**
 * Validate detector thresholds from config: non-finite/non-numeric values fall
 * back to the defaults, finite values are clamped to [0.05, 0.95] so a bad
 * config can change sensitivity but never disable a detector (0) or make it
 * unreachable (1).
 */
export function clampThresholds(t: VisionThresholds): VisionThresholds {
  const pick = (v: number, fallback: number) =>
    typeof v === "number" && Number.isFinite(v) ? clamp(v, 0.05, 0.95) : fallback;
  return {
    poseDetectionConfidence: pick(t.poseDetectionConfidence, DEFAULT_VISION_THRESHOLDS.poseDetectionConfidence),
    poseTrackingConfidence: pick(t.poseTrackingConfidence, DEFAULT_VISION_THRESHOLDS.poseTrackingConfidence),
    handDetectionConfidence: pick(t.handDetectionConfidence, DEFAULT_VISION_THRESHOLDS.handDetectionConfidence),
    handTrackingConfidence: pick(t.handTrackingConfidence, DEFAULT_VISION_THRESHOLDS.handTrackingConfidence),
  };
}

export interface HandSearchRegion {
  /** null is allowed for an automatic full-frame-seeded crop */
  side: "L" | "R" | null;
  x: number;
  y: number;
  radius: number;
}

export class VisionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VisionError";
  }
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

async function assetExists(url: string) {
  try {
    const r = await fetch(url, { method: "HEAD", cache: "no-store" });
    return r.ok;
  } catch {
    return false;
  }
}

const emptyHand = (): HandDetection => ({
  img: new Float32Array(21 * 3),
  world: new Float32Array(21 * 3),
  label: "",
  score: 0,
  side: null,
  source: "full",
  pixelSize: 0,
});

export class VisionPipeline {
  pose: PoseLandmarker | null = null;
  hands: HandLandmarker | null = null;
  delegate: "GPU" | "CPU" = "GPU";
  segmentation = false;
  /** last segmenter load error (surfaced in the HUD when erase is requested) */
  segError: string | null = null;
  get segmenterReady() {
    return this.segmenter !== null;
  }
  lastPoseMs = 0;
  lastHandMs = 0;
  handCount = 0;
  roiCount = 0;
  roiResolution = 192;

  readonly poseFrame: PoseFrame = {
    found: false,
    img: new Float32Array(33 * 4),
    world: new Float32Array(33 * 4),
    mask: null,
    time: 0,
  };
  // Two full-frame candidates + one zoomed candidate per wrist.
  readonly handsOut: HandDetection[] = [0, 1, 2, 3].map(emptyHand);

  private poseTs = 0;
  private handTs = 0;
  private maskData: Uint8Array | null = null;
  private maskVersion = 0;
  private maskFrame: MaskFrame | null = null;
  private visionMod: typeof import("@mediapipe/tasks-vision") | null = null;
  private fileset: Awaited<ReturnType<typeof import("@mediapipe/tasks-vision").FilesetResolver.forVisionTasks>> | null = null;
  private segmenter: ImageSegmenter | null = null;
  private segFailed = false;
  private segModelUrl: string | null = null;
  private segTs = 0;
  private roiCanvas: HTMLCanvasElement | null = null;
  private roiCtx: CanvasRenderingContext2D | null = null;
  private workRegions: HandSearchRegion[] = [
    { side: null, x: 0, y: 0, radius: 64 },
    { side: null, x: 0, y: 0, radius: 64 },
  ];

  async init(
    segmentation: boolean,
    onStatus: (s: string) => void,
    thresholds: VisionThresholds = DEFAULT_VISION_THRESHOLDS,
  ) {
    const th = clampThresholds(thresholds);
    onStatus("Checking tracking model files…");
    // Local files first (the committed/offline path); remote fallbacks only
    // when a local file is absent, so a fresh checkout still runs.
    const wasmBase = (await assetExists(`${WASM_BASE}/vision_wasm_internal.wasm`)) ? WASM_BASE : WASM_CDN_BASE;
    const poseModelUrl = (await assetExists(POSE_MODEL_URL)) ? POSE_MODEL_URL : POSE_MODEL_REMOTE_URL;
    const handModelUrl = (await assetExists(HAND_MODEL_URL)) ? HAND_MODEL_URL : HAND_MODEL_REMOTE_URL;
    this.visionMod = await import("@mediapipe/tasks-vision").catch(() => null);
    const segModelUrl = (await assetExists(SEGMENTER_MODEL_URL)) ? SEGMENTER_MODEL_URL : SEGMENTER_MODEL_REMOTE_URL;
    this.segModelUrl = segModelUrl;

    let vision: typeof import("@mediapipe/tasks-vision");
    try {
      vision = await import("@mediapipe/tasks-vision");
    } catch (e) {
      throw new VisionError(`Failed to load MediaPipe Tasks Vision: ${errText(e)}`);
    }

    onStatus("Starting MediaPipe WASM runtime…");
    let fileset: Awaited<ReturnType<typeof vision.FilesetResolver.forVisionTasks>>;
    try {
      fileset = await vision.FilesetResolver.forVisionTasks(wasmBase);
    } catch (e) {
      throw new VisionError(`MediaPipe runtime failed to start: ${errText(e)}`);
    }
    this.fileset = fileset;

    this.segmentation = segmentation;
    const create = async (delegate: "GPU" | "CPU") => {
      onStatus(`Loading pose landmarker (${delegate})…`);
      const pose = await vision.PoseLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: poseModelUrl, delegate },
        runningMode: "VIDEO",
        numPoses: 1,
        minPoseDetectionConfidence: th.poseDetectionConfidence,
        minPosePresenceConfidence: th.poseDetectionConfidence,
        minTrackingConfidence: th.poseTrackingConfidence,
        // Lite pose model has no segmentation head; masks come from the
        // dedicated selfie segmenter below (see ensureSegmenter).
        outputSegmentationMasks: false,
      });
      onStatus(`Loading hand landmarker (${delegate})…`);
      let hands: HandLandmarker;
      try {
        hands = await vision.HandLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: handModelUrl, delegate },
          runningMode: "VIDEO",
          numHands: 2,
          minHandDetectionConfidence: th.handDetectionConfidence,
          minHandPresenceConfidence: th.handDetectionConfidence,
          minTrackingConfidence: th.handTrackingConfidence,
        });
      } catch (e) {
        pose.close();
        throw e;
      }
      return { pose, hands };
    };

    try {
      const r = await create("GPU");
      this.pose = r.pose;
      this.hands = r.hands;
      this.delegate = "GPU";
    } catch (gpuErr) {
      console.warn("[vision] GPU delegate failed, falling back to CPU:", gpuErr);
      try {
        const r = await create("CPU");
        this.pose = r.pose;
        this.hands = r.hands;
        this.delegate = "CPU";
      } catch (cpuErr) {
        throw new VisionError(`Tracking models failed to load: ${errText(cpuErr)}`);
      }
    }
    if (segmentation) {
      // Non-fatal: erase mode without a working segmenter just shows the body.
      await this.ensureSegmenter().catch((e) => console.warn("[vision] segmenter unavailable", e));
    }
  }

  /** Lazily create the selfie segmenter (GPU, then CPU). Latched on failure. */
  private async ensureSegmenter() {
    if (this.segmenter || this.segFailed || !this.visionMod || !this.fileset || !this.segModelUrl) return;
    const vision = this.visionMod;
    const fileset = this.fileset;
    const modelAssetPath = this.segModelUrl;
    const create = (delegate: "GPU" | "CPU") =>
      vision.ImageSegmenter.createFromOptions(fileset, {
        baseOptions: { modelAssetPath, delegate },
        runningMode: "VIDEO",
        outputConfidenceMasks: true,
        outputCategoryMask: false,
      });
    try {
      this.segmenter = await create(this.delegate);
    } catch (gpuErr) {
      console.warn("[vision] segmenter GPU failed, trying CPU", gpuErr);
      try {
        this.segmenter = await create("CPU");
      } catch (cpuErr) {
        this.segFailed = true;
        this.segError = errText(cpuErr);
        throw cpuErr;
      }
    }
  }

  async setSegmentation(on: boolean) {
    if (!this.pose || on === this.segmentation) return;
    this.segmentation = on;
    this.maskFrame = null;
    if (on) {
      // Allow a retry: a transient network failure at boot must not latch
      // erase mode off forever (re-toggling recovers it).
      this.segFailed = false;
      this.segError = null;
      // Non-fatal: if the segmenter cannot load, erase mode simply has no
      // mask and the real body remains visible (toggle still respected).
      await this.ensureSegmenter().catch((e) => console.warn("[vision] segmenter unavailable", e));
    }
  }

  setHandRoiResolution(size: number) {
    const next = clamp(Math.round(size), 128, 256);
    if (next === this.roiResolution) return;
    this.roiResolution = next;
    this.roiCanvas = null;
    this.roiCtx = null;
  }

  detectPose(video: HTMLVideoElement): PoseFrame {
    const pf = this.poseFrame;
    pf.found = false;
    pf.mask = null;
    if (!this.pose) return pf;
    const t0 = performance.now();
    this.poseTs = Math.max(this.poseTs + 1, Math.round(t0));
    this.pose.detectForVideo(video, this.poseTs, (res: PoseLandmarkerResult) => {
      const lm = res.landmarks[0];
      const wl = res.worldLandmarks[0];
      // Validate shapes before touching them: MediaPipe is an opaque WASM
      // boundary, and a malformed/truncated result must read as "no pose",
      // never as garbage coordinates downstream.
      if (!lm || !wl || lm.length !== 33 || wl.length !== 33) return;
      for (let i = 0; i < 33; i++) {
        if (!lm[i] || !wl[i]) return;
      }
      pf.found = true;
      for (let i = 0; i < 33; i++) {
        const a = lm[i];
        const b = wl[i];
        const o = i * 4;
        pf.img[o] = a.x;
        pf.img[o + 1] = a.y;
        pf.img[o + 2] = a.z;
        pf.img[o + 3] = a.visibility ?? 0;
        pf.world[o] = b.x;
        pf.world[o + 1] = b.y;
        pf.world[o + 2] = b.z;
        pf.world[o + 3] = b.visibility ?? 0;
      }
      // Person mask for erase mode, from the dedicated selfie segmenter on
      // this same video frame (lite pose masks are always empty).
      if (this.segmentation && this.segmenter) {
        try {
          this.segTs = Math.max(this.segTs + 1, this.poseTs);
          const sres = this.segmenter.segmentForVideo(video, this.segTs);
          const m = sres.confidenceMasks?.[0];
          if (m) this.copyMask(m as unknown as MPMask);
        } catch {
          /* keep previous mask */
        }
      }
    });
    pf.time = t0;
    this.lastPoseMs = performance.now() - t0;
    return pf;
  }

  /** Downsample the confidence mask into a reusable 8-bit buffer (cheap texture upload). */
  private copyMask(m: MPMask) {
    const w = m.width;
    const h = m.height;
    if (!(w > 0) || !(h > 0)) return;
    const step = w >= 480 ? 4 : w >= 240 ? 2 : 1;
    const ow = Math.floor(w / step);
    const oh = Math.floor(h / step);
    if (!this.maskData || this.maskData.length !== ow * oh) this.maskData = new Uint8Array(ow * oh);
    const src = m.getAsFloat32Array();
    if (!src || src.length < w * h) return;
    const dst = this.maskData;
    for (let y = 0; y < oh; y++) {
      const row = y * step * w;
      const orow = y * ow;
      for (let x = 0; x < ow; x++) {
        const v = src[row + x * step] * 255;
        dst[orow + x] = v > 255 ? 255 : v < 0 ? 0 : v | 0;
      }
    }
    this.maskVersion++;
    this.maskFrame = { data: dst, width: ow, height: oh, version: this.maskVersion };
    this.poseFrame.mask = this.maskFrame;
  }

  private nextHandTimestamp() {
    this.handTs = Math.max(this.handTs + 1, Math.round(performance.now()));
    return this.handTs;
  }

  private ensureRoiCanvas() {
    if (this.roiCanvas && this.roiCtx) return this.roiCtx;
    if (typeof document === "undefined") return null;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = this.roiResolution;
    const ctx = canvas.getContext("2d", { alpha: false, willReadFrequently: false });
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    this.roiCanvas = canvas;
    this.roiCtx = ctx;
    return ctx;
  }

  private writeLandmarks(res: HandLandmarkerResult, k: number, out: HandDetection, region?: HandSearchRegion, videoW = 1, videoH = 1, crop?: { x: number; y: number; size: number }) {
    const lm = res.landmarks[k];
    const wl = res.worldLandmarks[k];
    if (!lm || !wl || lm.length !== 21 || wl.length !== 21) return false;
    for (let i = 0; i < 21; i++) {
      const a = lm[i];
      const b = wl[i];
      if (!a || !b) return false;
      if (crop) {
        // ROI landmarks are normalised to the crop. Convert them back to the
        // original image, including the crop's scale for normalized z.
        out.img[i * 3] = (crop.x + a.x * crop.size) / videoW;
        out.img[i * 3 + 1] = (crop.y + a.y * crop.size) / videoH;
        out.img[i * 3 + 2] = a.z * (crop.size / videoW);
      } else {
        out.img[i * 3] = a.x;
        out.img[i * 3 + 1] = a.y;
        out.img[i * 3 + 2] = a.z;
      }
      out.world[i * 3] = b.x;
      out.world[i * 3 + 1] = b.y;
      out.world[i * 3 + 2] = b.z;
    }
    const cat = res.handedness[k]?.[0];
    out.label = cat?.categoryName ?? "";
    out.score = cat?.score ?? (region ? 0.45 : 0);
    out.side = region?.side ?? null;
    out.source = region ? "roi" : "full";
    out.pixelSize = Math.hypot((out.img[9 * 3] - out.img[0]) * videoW, (out.img[9 * 3 + 1] - out.img[1]) * videoH);
    return Number.isFinite(out.pixelSize) && out.pixelSize > 1;
  }

  /**
   * Detect hands in the full frame and, only where useful, in upscaled wrist
   * crops. A distant hand gets a 192–256 px input instead of a handful of pixels.
   * The returned array contains candidates, not necessarily unique physical hands;
   * BodyTracker performs side-aware de-duplication.
   */
  detectHands(
    video: HTMLVideoElement,
    regions: HandSearchRegion[] = [],
    opts?: { fullFrame?: boolean },
  ): number {
    this.handCount = 0;
    this.roiCount = 0;
    if (!this.hands || video.videoWidth === 0) return 0;
    const t0 = performance.now();
    const vw = video.videoWidth;
    const vh = video.videoHeight;

    try {
      // Full-frame inference is the expensive pass; callers skip it on
      // ROI-refinement ticks and only run it for (re)acquisition.
      if (opts?.fullFrame !== false) {
        const full = this.hands.detectForVideo(video, this.nextHandTimestamp());
        const n = Math.min(2, full.landmarks.length);
        for (let k = 0; k < n; k++) {
          const out = this.handsOut[this.handCount];
          if (this.writeLandmarks(full, k, out, undefined, vw, vh) && out.score > 0.2) this.handCount++;
        }
      }

      // Build at most two crop jobs. Pose-directed regions have priority;
      // tiny full-frame detections seed a crop when pose is weak or absent.
      let regionCount = 0;
      for (const region of regions) {
        if (regionCount >= 2) break;
        Object.assign(this.workRegions[regionCount], region);
        regionCount++;
      }
      for (let k = 0; k < this.handCount && regionCount < 2; k++) {
        const c = this.handsOut[k];
        if (c.source !== "full" || c.pixelSize > 58) continue;
        const x = (c.img[0] + (c.img[27] - c.img[0]) * 0.5) * vw;
        const y = (c.img[1] + (c.img[28] - c.img[1]) * 0.5) * vh;
        const radius = clamp(c.pixelSize * 3.2, 44, 130);
        let duplicate = false;
        for (let r = 0; r < regionCount; r++) {
          const other = this.workRegions[r];
          if (Math.hypot(other.x - x, other.y - y) < Math.max(radius, other.radius) * 1.4) duplicate = true;
        }
        if (duplicate) continue;
        const auto = this.workRegions[regionCount++];
        auto.side = c.label ? (c.label === "Left" ? "R" : "L") : null;
        auto.x = x;
        auto.y = y;
        auto.radius = radius;
      }

      const ctx = regionCount ? this.ensureRoiCanvas() : null;
      const canvas = this.roiCanvas;
      if (ctx && canvas) {
        for (let ri = 0; ri < regionCount; ri++) {
          const region = this.workRegions[ri];
          const radius = clamp(region.radius, 32, 240);
          // If the full-frame detector already sees a reasonably large hand in
          // this window, don't spend another inference on it.
          let hasGoodFull = false;
          for (let k = 0; k < this.handCount; k++) {
            const c = this.handsOut[k];
            if (c.source !== "full") continue;
            const d = Math.hypot(c.img[0] * vw - region.x, c.img[1] * vh - region.y);
            if (d < radius * 1.35 && c.pixelSize > Math.max(42, radius * 0.55)) {
              hasGoodFull = true;
              break;
            }
          }
          if (hasGoodFull && radius > 82) continue;

          const size = radius * 2;
          const sx = region.x - radius;
          const sy = region.y - radius;
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.fillStyle = "#000";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          // Transform the whole video into the crop. This also handles windows
          // partially outside the image without changing the coordinate mapping.
          ctx.setTransform(canvas.width / size, 0, 0, canvas.height / size, (-sx * canvas.width) / size, (-sy * canvas.height) / size);
          ctx.drawImage(video, 0, 0, vw, vh);
          ctx.setTransform(1, 0, 0, 1, 0, 0);

          const roi = this.hands.detectForVideo(canvas, this.nextHandTimestamp());
          let best = -1;
          let bestScore = -Infinity;
          for (let k = 0; k < Math.min(2, roi.landmarks.length); k++) {
            const lm = roi.landmarks[k];
            if (!lm?.[0]) continue;
            const cat = roi.handedness[k]?.[0];
            const score = (cat?.score ?? 0.45) - Math.hypot(lm[0].x - 0.5, lm[0].y - 0.5) * 0.35;
            if (score > bestScore) {
              bestScore = score;
              best = k;
            }
          }
          if (best >= 0 && this.handCount < this.handsOut.length) {
            const out = this.handsOut[this.handCount];
            if (this.writeLandmarks(roi, best, out, region, vw, vh, { x: sx, y: sy, size }) && out.score > 0.18) {
              this.handCount++;
              this.roiCount++;
            }
          }
        }
      }
    } catch (e) {
      // A single bad crop must not kill the render loop. Full-frame candidates
      // collected before the error remain usable.
      console.warn("[vision] hand detection pass failed", e);
    }
    this.lastHandMs = performance.now() - t0;
    return this.handCount;
  }

  close() {
    try {
      this.pose?.close();
      this.hands?.close();
      this.segmenter?.close();
    } catch {
      /* ignore */
    }
    this.pose = null;
    this.hands = null;
    this.segmenter = null;
    this.roiCanvas = null;
    this.roiCtx = null;
  }
}

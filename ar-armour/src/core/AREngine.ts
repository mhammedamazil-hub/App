import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { SuitController, type SuitState } from "@/animations/assembly";
import { HelmetController } from "@/animations/helmet";
import { QUALITY_PRESETS, type AppConfig, type AssemblyMode, type QualityLevel } from "@/config/defaults";
import { assetPath } from "@/config/paths";
import { GestureEngine, type GestureStatus } from "@/gestures/gestures";
import { ArmourRig } from "@/rendering/armourRig";
import { BackgroundCompositor } from "@/rendering/background";
import { CameraEnvironmentLighting } from "@/rendering/environmentLighting";
import { DebugVisuals } from "@/rendering/debugVisuals";
import { EffectsSystem } from "@/rendering/effects";
import { drawOverlay } from "@/rendering/overlay";
import { BodyTracker } from "@/tracking/bodyTracker";
import { SIDES, type ArmourMeta, type Side } from "@/tracking/skeleton";
import { CameraError, startCamera, stopCamera } from "@/vision/camera";
import { VisionError, VisionPipeline } from "@/vision/landmarker";

export type EngineErrorKind = "webgl" | "asset" | "models" | "camera" | "unknown";

export class EngineError extends Error {
  constructor(
    public kind: EngineErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "EngineError";
  }
}

export interface EngineSettings {
  quality: QualityLevel;
  adaptive: boolean;
  hideBody: boolean;
  /** normal = pieces fly in and attach; nanotech = suit flows from the reactor */
  assemblyMode: AssemblyMode;
  landmarks: "auto" | "on" | "off";
  hands: boolean;
  /** alignment diagnostics: 3D pivots, helmet box, hand landmarks, transforms */
  debug: boolean;
}

export interface EngineMetrics {
  fps: number;
  poseFps: number;
  poseMs: number;
  handMs: number;
  /** 95th-percentile inference latency over the recent window (ms). */
  poseMs95: number;
  handMs95: number;
  renderScale: number;
  pixels: string;
  drawCalls: number;
  triangles: number;
  heapMB: number | null;
  delegate: string;
  tracking: "LOCKED" | "HOLDING" | "SEARCHING";
  confidence: number;
  facing: string;
  yaw: number;
  headYaw: number;
  headPitch: number;
  headRoll: number;
  activity: string;
  swapped: boolean;
  depth: number;
  suit: SuitState;
  suitProgress: number;
  gesture: GestureStatus;
  charge: { active: boolean; progress: number; side: Side | null };
  dualCharge: boolean;
  hands: { L: boolean; R: boolean; fistL: boolean; fistR: boolean; openL: boolean; openR: boolean; pinchL: boolean; pinchR: boolean; pointingL: boolean; pointingR: boolean; pixelL: number; pixelR: number; roiL: boolean; roiR: boolean; fingersL: boolean[]; fingersR: boolean[] };
  helmetOpen: boolean;
  helmetState: string;
  helmetProgress: number;
  handRoiCount: number;
  lightBrightness: number;
  lightWarmth: number;
  maskActive: boolean;
  segmentation: boolean;
  video: string;
  firedAt: number;
  culledPieces: number;
  pieces: number;
  armourTriangles: number;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const ema = (prev: number, v: number, k = 0.15) => (prev ? prev + (v - prev) * k : v);

/** 95th percentile of a latency ring buffer (0 when empty). */
function p95(buf: Float32Array, count: number): number {
  if (count <= 0) return 0;
  const sorted = Array.from(buf.subarray(0, count)).sort((a, b) => a - b);
  return sorted[Math.min(count - 1, Math.floor(count * 0.95))] ?? 0;
}
/** Erase-me strength target: complete erase whenever the body is tracked
 * (the 3D suit alone mimics the user); drops to 0 when tracking is lost so
 * the real person reappears and can reposition to recover the lock. */
function eraseTarget(hideBody: boolean, tracked: boolean) {
  return hideBody && tracked ? 1 : 0;
}

function hasWebGL2() {
  try {
    const c = document.createElement("canvas");
    return !!c.getContext("webgl2");
  } catch {
    return false;
  }
}

export class AREngine {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(50, 4 / 3, 0.05, 60);
  readonly rig = new ArmourRig();
  readonly fx: EffectsSystem;
  readonly bg: BackgroundCompositor;
  readonly vision = new VisionPipeline();
  readonly suit: SuitController;
  readonly gestures: GestureEngine;
  readonly helmet: HelmetController;
  readonly envLight: CameraEnvironmentLighting;
  readonly debugVisuals: DebugVisuals;
  tracker: BodyTracker | null = null;
  settings: EngineSettings;
  metrics: EngineMetrics;
  onVideoResize: ((w: number, h: number) => void) | null = null;
  onAutoStop: (() => void) | null = null;
  onFatal: ((kind: EngineErrorKind, message: string) => void) | null = null;

  private stream: MediaStream | null = null;
  private running = false;
  private raf = 0;
  private vw = 0;
  private vh = 0;
  private cssW = 1;
  private cssH = 1;
  private lastRender = 0;
  private lastPoseAt = 0;
  private lastVideoTime = -1;
  private poseCount = 0;
  private handMark = 0;
  private lastFullHandAt = 0;
  private handRoiRes = 192;
  private lastRoiAdj = 0;
  // Rolling inference-latency windows (ring buffers) for p95 HUD reporting:
  // means hide the spikes that make AR feel broken and the slow drift caused
  // by thermal throttling, percentiles do not.
  private poseLatencies = new Float32Array(150);
  private poseLatencyWrite = 0;
  private poseLatencyCount = 0;
  private handLatencies = new Float32Array(150);
  private handLatencyWrite = 0;
  private handLatencyCount = 0;
  private poseFps: number;
  private adaptiveFactor = 1;
  private fpsEma = 0;
  private poseEvents: number[] = [];
  private perfCheckAt = 0;
  private goodChecks = 0;
  private badChecks = 0;
  private overlayCtx: CanvasRenderingContext2D | null;
  private time = 0;
  private wasValid = false;
  private tmpP = new THREE.Vector3();
  private tmpD = new THREE.Vector3();
  private faceCenter = new THREE.Vector2(0.5, 0.5);
  private faceRadius = new THREE.Vector2(0.08, 0.12);
  private diagnostics: import("@/rendering/overlay").OverlayDiagnostics = {
    depth: 0, bodyScale: 1, headScale: 1, headSpanM: 0, modelHeadHeight: 0,
    headPitch: 0, headYaw: 0, headRoll: 0, facing: "FRONT", swapped: false,
    handSourceL: "none", handSourceR: "none", handPxL: 0, handPxR: 0,
    focal: 0, fovY: 0, videoW: 0, videoH: 0, helmetAnchor: [0, 0, 0],
  };
  private pmrem: THREE.PMREMGenerator;
  private envRT: THREE.WebGLRenderTarget | null = null;

  constructor(
    private canvas: HTMLCanvasElement,
    private overlay: HTMLCanvasElement,
    private video: HTMLVideoElement,
    private config: AppConfig,
  ) {
    if (!hasWebGL2()) {
      throw new EngineError(
        "webgl",
        "WebGL 2 is not available. Use an up-to-date Chrome on Android and make sure hardware acceleration is enabled.",
      );
    }
    try {
      this.renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: false,
        alpha: false,
        depth: true,
        stencil: false,
        powerPreference: "high-performance",
        preserveDrawingBuffer: false,
      });
    } catch (e) {
      throw new EngineError("webgl", `Could not create a WebGL context: ${errText(e)}`);
    }
    const r = this.renderer;
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 1.05;
    r.autoClear = false;
    r.info.autoReset = false;
    r.setClearColor(0x000000, 1);

    const hemi = new THREE.HemisphereLight(0xcfe6ff, 0x2a1a10, 0.9);
    const key = new THREE.DirectionalLight(0xffffff, 2.4);
    key.position.set(-1.5, 2.5, 2.0);
    const rim = new THREE.DirectionalLight(0x7fd4ff, 1.4);
    rim.position.set(2.0, 1.0, -2.5);
    this.scene.add(hemi, key, rim);
    this.envLight = new CameraEnvironmentLighting(r, this.scene, hemi, key, rim, this.rig);
    this.pmrem = new THREE.PMREMGenerator(r);
    try {
      // metallic reflections; needs half-float render targets — degrade gracefully if missing
      const room = new RoomEnvironment();
      this.envRT = this.pmrem.fromScene(room, 0.04);
      room.dispose();
      this.scene.environment = this.envRT.texture;
    } catch (e) {
      console.warn("[engine] environment map unavailable, using lights only", e);
      this.envRT = null;
    }

    this.scene.add(this.rig.group);
    this.debugVisuals = new DebugVisuals();
    this.scene.add(this.debugVisuals.group);
    this.fx = new EffectsSystem();
    this.scene.add(this.fx.group);
    this.bg = new BackgroundCompositor(video);
    this.suit = new SuitController(this.rig);
    this.gestures = new GestureEngine(config.gestures);
    this.helmet = new HelmetController();
    this.settings = {
      quality: config.quality,
      adaptive: config.adaptiveQuality,
      hideBody: config.armour.hideBody,
      assemblyMode: config.armour.assemblyMode,
      landmarks: "auto",
      hands: true,
      debug: false,
    };
    this.poseFps = QUALITY_PRESETS[this.settings.quality].poseFps;
    this.fx.budget = QUALITY_PRESETS[this.settings.quality].particles;
    this.rig.bulk = config.armour.bulk;
    this.rig.headBulk = config.armour.headBulk;
    this.overlayCtx = overlay.getContext("2d");
    this.metrics = {
      fps: 0,
      poseFps: 0,
      poseMs: 0,
      handMs: 0,
      poseMs95: 0,
      handMs95: 0,
      renderScale: 1,
      pixels: "",
      drawCalls: 0,
      triangles: 0,
      heapMB: null,
      delegate: "",
      tracking: "SEARCHING",
      confidence: 0,
      facing: "—",
      yaw: 0,
      headYaw: 0,
      headPitch: 0,
      headRoll: 0,
      activity: "—",
      swapped: false,
      depth: 0,
      suit: "UNARMOURED",
      suitProgress: 0,
      gesture: { kind: "none", label: "", progress: 0, side: null },
      charge: { active: false, progress: 0, side: null },
      dualCharge: false,
      hands: { L: false, R: false, fistL: false, fistR: false, openL: false, openR: false, pinchL: false, pinchR: false, pointingL: false, pointingR: false, pixelL: 0, pixelR: 0, roiL: false, roiR: false, fingersL: [true, true, true, true, true], fingersR: [true, true, true, true, true] },
      helmetOpen: false,
      helmetState: "HELMET_CLOSED",
      helmetProgress: 0,
      handRoiCount: 0,
      lightBrightness: 0.5,
      lightWarmth: 0,
      maskActive: false,
      segmentation: false,
      video: "",
      firedAt: 0,
      culledPieces: 0,
      pieces: 0,
      armourTriangles: 0,
    };

    this.suit.onAttach = (piece, pos) => {
      const keyPiece = piece === "faceplate" || piece === "arc_reactor" || piece === "chest";
      const nano = this.suit.mode === "nanotech";
      this.fx.burst(pos, (piece === "faceplate" ? 34 : keyPiece ? 22 : 12) * (nano ? 0.45 : 1), !nano);
      if (piece === "faceplate") this.fx.flash = Math.max(this.fx.flash, 0.28);
      if (piece === "arc_reactor") {
        // Classic boot beat: the reactor ignites before the rest of the shell.
        this.fx.burst(pos, 34, false);
        this.fx.flash = Math.max(this.fx.flash, 0.38);
        this.rig.reactorLevel = 1.5;
      }
      if (piece === "chest") this.fx.flash = Math.max(this.fx.flash, 0.16);
    };
    this.suit.onRelease = (_piece, pos) => this.fx.burst(pos, 6, false);
    // Normal mode: thruster ignition burst where each piece launches from.
    this.suit.onLaunch = (piece, pos) => {
      this.fx.burst(pos, piece === "helmet" || piece === "faceplate" ? 16 : 10, true);
    };
    // Nanotech: a stream of liquid particles pours from the chest reactor out
    // to each forming shell piece; the ignition pieces flare the reactor.
    this.suit.onNanoFlow = (piece, from, to, dur) => {
      this.fx.nanoFlow(from, to, dur, 30);
      if (piece === "arc_reactor" || piece === "chest") {
        this.fx.burst(from, 18, false);
        this.fx.flash = Math.max(this.fx.flash, 0.32);
        this.rig.reactorLevel = 1.7;
      }
    };
    canvas.addEventListener("webglcontextlost", this.onContextLost, false);
  }

  private onContextLost = (e: Event) => {
    e.preventDefault();
    this.stopCamera();
    this.onFatal?.("webgl", "The WebGL context was lost (GPU memory pressure). Reload the page to continue.");
  };

  private onVisibility = () => {
    if (document.hidden && this.running) {
      this.stopCamera();
      this.onAutoStop?.();
    }
  };

  async init(onStatus: (s: string) => void) {
    onStatus("Loading armour geometry…");
    let meta: ArmourMeta;
    try {
      const res = await fetch(assetPath("/armour/armour_meta.json"), { cache: "no-cache" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      meta = (await res.json()) as ArmourMeta;
    } catch (e) {
      throw new EngineError("asset", `Required asset missing: /armour/armour_meta.json (${errText(e)})`);
    }
    try {
      await this.rig.load(assetPath("/armour/mark85_parts.glb"), meta);
    } catch (e) {
      throw new EngineError("asset", `Armour model failed to load: ${assetPath("/armour/mark85_parts.glb")} (${errText(e)})`);
    }
    this.metrics.culledPieces = this.rig.culledPieces;
    this.metrics.pieces = this.rig.pieceNames.length;
    this.metrics.armourTriangles = Math.round(this.rig.triangles);
    this.tracker = new BodyTracker(meta);
    this.tracker.holdMs = this.config.tracking.holdMs;
    this.tracker.minVis = this.config.tracking.minVisibility;
    try {
      await this.vision.init(this.settings.hideBody, onStatus, this.config.vision);
    } catch (e) {
      throw new EngineError("models", e instanceof VisionError ? e.message : `Tracking models failed to load: ${errText(e)}`);
    }
    this.metrics.delegate = this.vision.delegate;
    this.handRoiRes = QUALITY_PRESETS[this.settings.quality].handRoiResolution;
    this.vision.setHandRoiResolution(this.handRoiRes);
    onStatus("Compiling shaders…");
    for (const n of this.rig.pieceNames) this.rig.setPieceVisible(n, true);
    this.renderer.compile(this.scene, this.camera);
    for (const n of this.rig.pieceNames) this.rig.setPieceVisible(n, false);
  }

  get isRunning() {
    return this.running;
  }

  async startCamera() {
    if (!this.tracker) throw new EngineError("unknown", "Engine not initialised");
    try {
      this.stream = await startCamera(this.video, this.config.camera);
    } catch (e) {
      throw new EngineError("camera", e instanceof CameraError ? e.message : errText(e));
    }
    this.onVideoDims();
    this.bg.resetPlate();
    this.running = true;
    this.lastRender = performance.now();
    document.addEventListener("visibilitychange", this.onVisibility);
    this.raf = requestAnimationFrame(this.loop);
  }

  stopCamera() {
    this.running = false;
    cancelAnimationFrame(this.raf);
    document.removeEventListener("visibilitychange", this.onVisibility);
    stopCamera(this.video, this.stream);
    this.stream = null;
    this.bg.clearMask();
    this.bg.setFaceReveal(this.faceCenter, this.faceRadius, 0);
    this.gestures.reset();
    this.helmet.reset();
    if (this.rig.pieceNames.length) this.suit.snapTo("UNARMOURED", performance.now());
    this.overlayCtx?.clearRect(0, 0, this.overlay.width, this.overlay.height);
    try {
      this.renderer.setRenderTarget(null);
      this.renderer.clear();
    } catch {
      /* context may be gone */
    }
  }

  private onVideoDims() {
    const w = this.video.videoWidth;
    const h = this.video.videoHeight;
    if (!w || !h || !this.tracker) return;
    this.vw = w;
    this.vh = h;
    this.tracker.setCamera(w, h, this.config.cameraFovDeg);
    this.camera.fov = this.tracker.fovYDeg;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.bg.setVideoSize(w, h);
    this.metrics.video = `${w}×${h}`;
    this.onVideoResize?.(w, h);
  }

  resize(cssW: number, cssH: number) {
    this.cssW = Math.max(1, Math.round(cssW));
    this.cssH = Math.max(1, Math.round(cssH));
    const preset = QUALITY_PRESETS[this.settings.quality];
    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    let pr = Math.min(dpr, preset.maxDpr) * preset.renderScale * this.adaptiveFactor;
    pr = Math.max(0.25, Math.min(pr, Math.sqrt(preset.maxPixels / (this.cssW * this.cssH))));
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(this.cssW, this.cssH, false);
    const opr = Math.min(1.25, dpr);
    this.overlay.width = Math.round(this.cssW * opr);
    this.overlay.height = Math.round(this.cssH * opr);
    this.fx.setViewport(this.cssH * pr, this.camera.fov);
    this.metrics.renderScale = pr;
    this.metrics.pixels = `${Math.round(this.cssW * pr)}×${Math.round(this.cssH * pr)}`;
  }

  async applySettings(next: EngineSettings) {
    const prev = this.settings;
    this.settings = { ...next };
    if (next.quality !== prev.quality) {
      this.adaptiveFactor = 1;
      this.poseFps = QUALITY_PRESETS[next.quality].poseFps;
      this.fx.budget = QUALITY_PRESETS[next.quality].particles;
      this.handRoiRes = QUALITY_PRESETS[next.quality].handRoiResolution;
      this.vision.setHandRoiResolution(this.handRoiRes);
      this.resize(this.cssW, this.cssH);
    }
    this.suit.mode = next.assemblyMode;
    if (next.hideBody !== this.vision.segmentation) {
      try {
        await this.vision.setSegmentation(next.hideBody);
      } catch (e) {
        console.warn("[engine] segmentation toggle failed", e);
      }
      if (!next.hideBody) this.bg.clearMask();
      else this.bg.resetPlate();
    }
  }

  /** gesture or manual trigger: assemble / detach */
  triggerSuit(now = performance.now()) {
    const t = this.tracker;
    if (!t || !t.valid || !this.running) return false;
    return this.suit.trigger(now, {
      tanHalfFovY: Math.tan((this.camera.fov * Math.PI) / 360),
      aspect: this.camera.aspect,
      hips: t.joints.hips,
    });
  }

  /** manual test: simulate a held repulsor gesture on the right hand (armoured only) */
  debugFire() {
    if (this.suit.state !== "ARMOURED") return false;
    this.gestures.debugCharge("R", performance.now());
    return true;
  }

  /** Keep the hand ROI canvas as small as measured latency allows. */
  private adjustHandRoi(now: number) {
    if (now - this.lastRoiAdj < 2000) return;
    const presetRes = QUALITY_PRESETS[this.settings.quality].handRoiResolution;
    if (this.metrics.handMs > 300 && this.handRoiRes > 144) {
      this.handRoiRes -= 32;
    } else if (this.metrics.handMs < 90 && this.handRoiRes < presetRes) {
      this.handRoiRes += 32;
    } else {
      return;
    }
    this.lastRoiAdj = now;
    this.vision.setHandRoiResolution(this.handRoiRes);
  }

  /** Manual helmet test, equivalent to a confirmed thumb/index pinch. */
  debugHelmet() {
    if (this.suit.state !== "ARMOURED" || !this.tracker?.valid) return false;
    this.helmet.toggle();
    this.rig.pieceCenter("faceplate", this.tmpP);
    this.fx.burst(this.tmpP, 18, false);
    return true;
  }

  private fireRepulsor(side: Side) {
    this.rig.palm(side, this.tmpP, this.tmpD);
    this.fx.fire(this.tmpP, this.tmpD, this.camera);
    this.rig.recoil[side].copy(this.tmpD).multiplyScalar(-0.07);
    this.metrics.firedAt = performance.now();
  }

  private loop = (now: number) => {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this.loop);
    const tracker = this.tracker;
    if (!tracker) return;
    const preset = QUALITY_PRESETS[this.settings.quality];
    if (now - this.lastRender < 1000 / preset.renderFps - 1.5) return;
    const dt = Math.min(0.1, Math.max(0.001, (now - this.lastRender) / 1000));
    this.lastRender = now;
    this.time += dt;
    const video = this.video;
    if (video.readyState < 2 || video.videoWidth === 0) return;
    if (video.videoWidth !== this.vw || video.videoHeight !== this.vh) this.onVideoDims();
    this.renderer.info.reset();

    // ---- inference: pose and hands on different frames to spread the load ----
    let newPose = false;
    let gotMask = false;
    let inferred = false;
    const vt = video.currentTime;
    const fresh = vt !== this.lastVideoTime;
    try {
      if (fresh && now - this.lastPoseAt >= 1000 / this.poseFps) {
        const pf = this.vision.detectPose(video);
        this.lastVideoTime = vt;
        this.lastPoseAt = now;
        this.poseCount++;
        newPose = inferred = true;
        this.poseEvents.push(now);
        if (pf.found) tracker.updatePose(pf, now);
        else tracker.markNoPose();
        if (pf.mask && this.settings.hideBody) {
          this.bg.setMask(pf.mask.data, pf.mask.width, pf.mask.height);
          gotMask = true;
        }
        this.metrics.poseMs = ema(this.metrics.poseMs, this.vision.lastPoseMs);
        this.poseLatencies[this.poseLatencyWrite % this.poseLatencies.length] = this.vision.lastPoseMs;
        this.poseLatencyWrite++;
        this.poseLatencyCount = Math.min(this.poseLatencyCount + 1, this.poseLatencies.length);
        this.metrics.poseMs95 = p95(this.poseLatencies, this.poseLatencyCount);
      } else if (fresh && this.settings.hands && this.poseCount - this.handMark >= preset.handEvery) {
        // One wrist per pass, alternating to the stalest hand. A dual-hand
        // pass (full frame + both crops) measured >1.1 s on the tablet and
        // starved everything; ROI-only ticks are ~3x cheaper. The full
        // frame runs only for (re)acquisition while a hand is stale.
        const allRegions = tracker.getHandSearchRegions(now);
        let regions = allRegions;
        if (allRegions.length > 1) {
          const pickL = tracker.hands.L.lastSeen <= tracker.hands.R.lastSeen;
          const chosen = allRegions.filter((r) => r.side === (pickL ? "L" : "R"));
          if (chosen.length > 0) regions = chosen;
        }
        const bothFresh = SIDES.every((s) => now - tracker.hands[s].lastSeen < 500);
        const doFull = !bothFresh && now - this.lastFullHandAt > 700;
        const n = this.vision.detectHands(video, regions, { fullFrame: doFull });
        if (doFull) this.lastFullHandAt = now;
        this.lastVideoTime = vt;
        this.handMark = this.poseCount;
        inferred = true;
        tracker.updateHands(this.vision.handsOut, n, now);
        this.adjustHandRoi(now);
        this.metrics.handMs = ema(this.metrics.handMs, this.vision.lastHandMs);
        this.handLatencies[this.handLatencyWrite % this.handLatencies.length] = this.vision.lastHandMs;
        this.handLatencyWrite++;
        this.handLatencyCount = Math.min(this.handLatencyCount + 1, this.handLatencies.length);
        this.metrics.handMs95 = p95(this.handLatencies, this.handLatencyCount);
      }
    } catch (e) {
      console.error("[engine] inference error", e);
    }
    for (const s of SIDES) if (now - tracker.hands[s].lastSeen > 1450) tracker.hands[s].valid = false;

    tracker.step(dt);
    if (!tracker.valid && this.wasValid) this.rig.resetContinuity();
    this.wasValid = tracker.valid;

    // ---- gestures -> suit state machine + helmet + repulsors ----
    const ev = this.gestures.update(tracker, this.suit.state, now, this.helmet.open);
    if (ev.toggle) this.triggerSuit(now);
    if (tracker.valid) this.rig.update(tracker, dt);
    if (ev.helmetToggle && this.suit.state === "ARMOURED") {
      this.helmet.toggle();
      this.rig.pieceCenter("faceplate", this.tmpP);
      this.fx.burst(this.tmpP, 22, false);
    }
    // Each hand owns its charge and its own palm-normal shot direction.
    // No repulsor fire while turned away: the gesture would shoot a beam
    // through the wearer's back from the camera's point of view.
    if (tracker.valid && !tracker.backFacing) for (const side of ev.fires) this.fireRepulsor(side);
    this.suit.update(now);
    const st = this.suit.state;
    // Apply after SuitController, which resets piece offsets in stable states.
    this.helmet.update(dt, this.rig, st);
    // Per-finger articulation from the 21 hand landmarks (assembled suit only).
    this.rig.updateFingerArticulation(tracker, st === "ARMOURED" && tracker.valid);
    this.rig.group.visible = tracker.valid && st !== "UNARMOURED";
    // Alignment diagnostics (off by default; never part of the normal experience).
    this.debugVisuals.setVisible(this.settings.debug && tracker.valid);
    if (this.settings.debug) this.debugVisuals.update(tracker, this.rig, st !== "UNARMOURED");

    // Reactor ignites only after the chest plate has locked (Mark boot beat).
    const chestLocked = st === "ARMOURED" || (st === "ASSEMBLING" && this.rig.isPieceVisible("chest") && !this.suit.flights.some((f) => f.piece === "chest" && !f.done));
    const reactorOn = st === "ARMOURED" || (chestLocked && this.rig.isPieceVisible("arc_reactor") && !this.suit.flights.some((f) => f.piece === "arc_reactor" && !f.done));
    const reactorTarget = reactorOn ? (st === "ASSEMBLING" ? 1.25 : 1) : 0.15;
    this.rig.reactorLevel += (reactorTarget - this.rig.reactorLevel) * (1 - Math.exp(-dt * 3));
    const eyesOn = st === "ARMOURED" && this.helmet.progress < 0.45;
    this.rig.eyeLevel += ((eyesOn ? 1 : 0) - this.rig.eyeLevel) * (1 - Math.exp(-dt * (eyesOn ? 2.5 : 8)));
    for (const s of SIDES) {
      const c = this.gestures.charges[s];
      const lvl = c.active ? c.progress : 0;
      this.rig.palmLevel[s] += (lvl - this.rig.palmLevel[s]) * (1 - Math.exp(-dt * 10));
    }
    this.rig.updateMaterials(dt, this.time);
    // Arc-reactor glow anchored to the 3D chest (not screen space).
    if (tracker.valid && st !== "UNARMOURED") {
      this.rig.reactor(this.tmpP, this.tmpD);
      this.fx.setReactor(this.tmpP, this.tmpD, this.rig.reactorLevel);
    } else {
      this.fx.setReactor(this.tmpP, this.tmpD, 0);
    }

    for (const s of SIDES) {
      const c = this.gestures.charges[s];
      const active = c.active && tracker.valid;
      if (active) this.rig.palm(s, this.tmpP, this.tmpD);
      this.fx.updateCharge(s, active, c.progress, this.tmpP, this.tmpD, dt);
    }
    this.fx.update(dt);
    // Camera-informed room lighting (throttled internally to ~4 Hz).
    this.envLight.update(video, now, dt);

    // ---- body hiding: segmentation mask + clean background plate ----
    const maskTarget = eraseTarget(this.settings.hideBody, tracker.valid);
    this.bg.maskStrength += (maskTarget - this.bg.maskStrength) * (1 - Math.exp(-dt * 6));
    // An open helmet reveals the real face through a tracked hole in the
    // occlusion mask; the hole follows the live head bone, not a fixed screen UV.
    let faceAmount = 0;
    if (tracker.valid && st === "ARMOURED" && this.helmet.progress > 0.001) {
      const inFront = this.helmet.faceFrame(this.rig, tracker, this.faceCenter, this.faceRadius);
      faceAmount = inFront ? this.helmet.faceReveal : 0;
    }
    this.bg.setFaceReveal(this.faceCenter, this.faceRadius, faceAmount);
    const synced = this.bg.maskStrength > 0.02;
    if (!synced || newPose) this.bg.videoTex.needsUpdate = true;
    if (gotMask) this.bg.updateBuffers(this.renderer);

    // ---- camera shake (identical offset for video + 3D keeps them aligned) ----
    this.camera.updateProjectionMatrix();
    const amp = this.fx.shake * 0.014;
    const sx = (Math.random() - 0.5) * amp;
    const sy = (Math.random() - 0.5) * amp;
    if (amp > 1e-5) {
      this.camera.projectionMatrix.elements[8] += sx;
      this.camera.projectionMatrix.elements[9] += sy;
      this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert();
    }
    this.bg.shake.set(sx / 2, sy / 2);

    const r = this.renderer;
    r.setRenderTarget(null);
    r.clear();
    this.bg.render(r, this.fx.flash * 0.35, this.fx.distort, this.fx.distortCenter, this.time);
    r.clearDepth();
    r.render(this.scene, this.camera);
    if (this.fx.flash > 0.01) r.render(this.fx.overlayScene, this.fx.overlayCamera);

    if (inferred || this.settings.debug) {
      const show =
        this.settings.debug ||
        this.settings.landmarks === "on" ||
        (this.settings.landmarks === "auto" && st === "UNARMOURED");
      drawOverlay(this.overlayCtx, this.overlay.width, this.overlay.height, tracker, show, this.settings.debug ? this.diagnostics : null);
    }

    // ---- metrics + adaptive quality ----
    const m = this.metrics;
    this.fpsEma = this.fpsEma ? this.fpsEma + (1 / dt - this.fpsEma) * 0.08 : 1 / dt;
    while (this.poseEvents.length && now - this.poseEvents[0] > 1000) this.poseEvents.shift();
    m.fps = this.fpsEma;
    m.poseFps = this.poseEvents.length;
    m.drawCalls = r.info.render.calls;
    m.triangles = r.info.render.triangles;
    const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
    m.heapMB = mem ? mem.usedJSHeapSize / 1048576 : null;
    m.tracking = tracker.valid ? (tracker.tracking ? "LOCKED" : "HOLDING") : "SEARCHING";
    m.confidence = tracker.confidence;
    m.facing = tracker.facing;
    m.yaw = tracker.yawDeg;
    m.headYaw = tracker.headYawDeg;
    m.headPitch = tracker.headPitchDeg;
    m.headRoll = tracker.headRollDeg;
    m.activity = tracker.valid ? tracker.activity : "—";
    m.swapped = tracker.swapped;
    m.depth = tracker.depth;
    m.suit = st;
    m.suitProgress = this.suit.progress;
    m.gesture = this.gestures.status;
    const primaryCharge = this.gestures.charge;
    m.charge = { active: primaryCharge.active, progress: primaryCharge.progress, side: primaryCharge.side };
    m.dualCharge = this.gestures.charges.L.active && this.gestures.charges.R.active;
    const d = this.gestures.debug;
    m.hands = {
      L: tracker.hands.L.valid,
      R: tracker.hands.R.valid,
      fistL: d.fistL,
      fistR: d.fistR,
      openL: d.openL,
      openR: d.openR,
      pinchL: d.pinchL,
      pinchR: d.pinchR,
      pointingL: d.pointingL,
      pointingR: d.pointingR,
      pixelL: tracker.hands.L.pixelSize,
      pixelR: tracker.hands.R.pixelSize,
      roiL: tracker.hands.L.source === "roi",
      roiR: tracker.hands.R.source === "roi",
      fingersL: [...tracker.hands.L.fingerExtended],
      fingersR: [...tracker.hands.R.fingerExtended],
    };
    m.helmetOpen = this.helmet.open;
    m.helmetState = this.helmet.state;
    m.helmetProgress = this.helmet.progress;
    m.handRoiCount = this.vision.roiCount;
    m.lightBrightness = this.envLight.estimate?.brightness ?? 0.5;
    m.lightWarmth = this.envLight.estimate?.warmth ?? 0;
    const dg = this.diagnostics;
    dg.depth = tracker.depth;
    dg.bodyScale = tracker.bodyScale;
    dg.headScale = this.rig.headScale;
    dg.headSpanM = tracker.headSpanM;
    dg.modelHeadHeight = this.rig.modelHeadHeight;
    dg.headPitch = tracker.headPitchDeg;
    dg.headYaw = tracker.headYawDeg;
    dg.headRoll = tracker.headRollDeg;
    dg.facing = tracker.facing;
    dg.swapped = tracker.swapped;
    dg.handSourceL = tracker.hands.L.source;
    dg.handSourceR = tracker.hands.R.source;
    dg.handPxL = tracker.hands.L.pixelSize;
    dg.handPxR = tracker.hands.R.pixelSize;
    dg.focal = tracker.focal;
    dg.fovY = tracker.fovYDeg;
    dg.videoW = tracker.videoW;
    dg.videoH = tracker.videoH;
    dg.helmetAnchor = [this.rig.headAnchorRest.x, this.rig.headAnchorRest.y, this.rig.headAnchorRest.z];
    m.maskActive = this.bg.maskStrength > 0.05 && this.bg.hasMask;
    // "segmentation" metric = erase mask actually available right now
    // (segmenter loaded), not merely requested — drives the HUD warning.
    m.segmentation = this.vision.segmentation && this.vision.segmenterReady;

    if (this.settings.adaptive && now - this.perfCheckAt > 2000) {
      this.perfCheckAt = now;
      const target = preset.renderFps;
      if (this.fpsEma < target * 0.8 && this.adaptiveFactor > 0.55) {
        this.goodChecks = 0;
        // Two consecutive slow checks before stepping down: a single 2 s
        // hitch (GC pause, thermal spike) must not trigger a render-target
        // resize — the resize itself stutters and the factor yo-yos.
        if (++this.badChecks >= 2) {
          this.badChecks = 0;
          this.adaptiveFactor = Math.max(0.55, this.adaptiveFactor - 0.12);
          this.resize(this.cssW, this.cssH);
        }
      } else if (this.fpsEma > target * 0.93) {
        this.badChecks = 0;
        if (++this.goodChecks >= 3 && this.adaptiveFactor < 1) {
          this.adaptiveFactor = Math.min(1, this.adaptiveFactor + 0.1);
          this.goodChecks = 0;
          this.resize(this.cssW, this.cssH);
        }
      } else {
        this.badChecks = 0;
      }
      // Dynamic pose budget: pose inference runs on the main thread, so its
      // rate must leave the renderer CPU headroom. Cap poseFps so inference
      // occupies ~55% of the CPU budget (floor 8 Hz — below that the suit
      // would step instead of glide), walking back up as latency allows.
      // The tracker's velocity prediction covers the gaps between poses.
      const poseMs = Math.max(this.vision.lastPoseMs, 1);
      const budgetFps = Math.min(preset.poseFps, Math.max(8, Math.round(550 / poseMs)));
      if (this.poseFps > budgetFps) this.poseFps = Math.max(budgetFps, this.poseFps - 1);
      else if (this.poseFps < budgetFps) this.poseFps = Math.min(budgetFps, this.poseFps + 1);
    }
  };

  dispose() {
    this.stopCamera();
    this.canvas.removeEventListener("webglcontextlost", this.onContextLost);
    this.vision.close();
    this.rig.dispose();
    this.fx.dispose();
    this.envLight.dispose();
    this.debugVisuals.dispose();
    this.bg.dispose();
    this.envRT?.dispose();
    this.pmrem.dispose();
    this.renderer.dispose();
  }
}

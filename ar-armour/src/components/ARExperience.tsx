"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_CONFIG, mergeConfig, QUALITY_PRESETS, type AppConfig } from "@/config/defaults";
import { assetPath } from "@/config/paths";
import type { AREngine, EngineErrorKind, EngineMetrics, EngineSettings } from "@/core/AREngine";
import HUD, { type Phase, type UiError } from "./HUD";

const TITLES: Record<EngineErrorKind, string> = {
  camera: "Camera unavailable",
  webgl: "WebGL unavailable",
  models: "Tracking models failed to load",
  asset: "Required asset missing",
  unknown: "Something went wrong",
};

export default function ARExperience() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<AREngine | null>(null);
  const configRef = useRef<AppConfig>(DEFAULT_CONFIG);
  const [phase, setPhase] = useState<Phase>("idle");
  const [status, setStatus] = useState("");
  const [error, setError] = useState<UiError | null>(null);
  const [metrics, setMetrics] = useState<EngineMetrics | null>(null);
  const [configSource, setConfigSource] = useState("builtin");
  const [settings, setSettings] = useState<EngineSettings>({
    quality: DEFAULT_CONFIG.quality,
    adaptive: DEFAULT_CONFIG.adaptiveQuality,
    hideBody: DEFAULT_CONFIG.armour.hideBody && QUALITY_PRESETS[DEFAULT_CONFIG.quality].segmentation,
    assemblyMode: DEFAULT_CONFIG.armour.assemblyMode,
    landmarks: "auto",
    hands: true,
    debug: false,
  });
  const [facingMode, setFacingMode] = useState(DEFAULT_CONFIG.camera.facingMode);
  const [videoAspect, setVideoAspect] = useState(4 / 3);
  const [viewport, setViewport] = useState({ w: 1280, h: 800 });

  useEffect(() => {
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    onResize();
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onResize);
    };
  }, []);

  // cover-fit stage with the video's aspect so 3D and camera pixels share one projection
  const stage = useMemo(() => {
    let width = viewport.w;
    let height = viewport.w / videoAspect;
    if (height < viewport.h) {
      height = viewport.h;
      width = viewport.h * videoAspect;
    }
    return { width, height, left: (viewport.w - width) / 2, top: (viewport.h - height) / 2 };
  }, [viewport, videoAspect]);

  useEffect(() => {
    engineRef.current?.resize(stage.width, stage.height);
  }, [stage]);

  useEffect(() => {
    fetch(assetPath("/api/config"), { cache: "no-store" })
      .then((r) => r.json())
      .then((j: { source?: string; config?: unknown }) => {
        const cfg = mergeConfig(DEFAULT_CONFIG, j.config);
        configRef.current = cfg;
        setFacingMode(cfg.camera.facingMode);
        setConfigSource(j.source ?? "builtin");
        setSettings((s) => ({
          ...s,
          quality: cfg.quality,
          adaptive: cfg.adaptiveQuality,
          hideBody: cfg.armour.hideBody && QUALITY_PRESETS[cfg.quality].segmentation,
        }));
      })
      .catch(() => setConfigSource("builtin (offline)"));
  }, []);

  useEffect(() => {
    if (phase !== "running") return;
    const id = window.setInterval(() => {
      const e = engineRef.current;
      if (!e) return;
      const m = e.metrics;
      setMetrics({ ...m, gesture: { ...m.gesture }, charge: { ...m.charge }, hands: { ...m.hands } });
    }, 150);
    return () => window.clearInterval(id);
  }, [phase]);

  useEffect(() => {
    void engineRef.current?.applySettings(settings);
  }, [settings]);

  useEffect(() => {
    const onHide = () => engineRef.current?.stopCamera();
    window.addEventListener("pagehide", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
      engineRef.current?.dispose();
      engineRef.current = null;
    };
  }, []);

  const start = useCallback(async () => {
    setError(null);
    setPhase("loading");
    try {
      let engine = engineRef.current;
      if (!engine) {
        if (!canvasRef.current || !overlayRef.current || !videoRef.current) throw new Error("UI not ready");
        setStatus("Initialising WebGL renderer…");
        const { AREngine } = await import("@/core/AREngine");
        const cfg = configRef.current;
        engine = new AREngine(canvasRef.current, overlayRef.current, videoRef.current, {
          ...cfg,
          quality: settings.quality,
          adaptiveQuality: settings.adaptive,
          armour: { ...cfg.armour, hideBody: settings.hideBody },
        });
        engine.onVideoResize = (w, h) => setVideoAspect(w / h);
        engine.onAutoStop = () => setPhase("stopped");
        engine.onFatal = (kind, message) => {
          setError({ kind, title: TITLES[kind], message });
          setPhase("stopped");
        };
        engineRef.current = engine;
        await engine.init(setStatus);
      }
      setStatus("Requesting camera…");
      await engine.startCamera();
      engine.resize(stage.width, stage.height);
      await engine.applySettings(settings);
      setPhase("running");
    } catch (e) {
      const kind = ((e as { kind?: EngineErrorKind }).kind ?? "unknown") as EngineErrorKind;
      setError({ kind, title: TITLES[kind], message: e instanceof Error ? e.message : String(e) });
      if (kind !== "camera") {
        engineRef.current?.dispose();
        engineRef.current = null;
      }
      setPhase("idle");
    }
  }, [settings, stage]);

  const stop = useCallback(() => {
    engineRef.current?.stopCamera();
    setPhase("stopped");
  }, []);

  const mirror = facingMode === "user";

  return (
    <main className="fixed inset-0 select-none overflow-hidden bg-black text-white">
      <video
        ref={videoRef}
        className="pointer-events-none absolute left-0 top-0 h-px w-px opacity-0"
        playsInline
        muted
        autoPlay
      />
      <div
        className="absolute"
        style={{
          left: stage.left,
          top: stage.top,
          width: stage.width,
          height: stage.height,
          transform: mirror ? "scaleX(-1)" : undefined,
        }}
      >
        <canvas ref={canvasRef} className="absolute inset-0 h-full w-full" />
        <canvas ref={overlayRef} className="pointer-events-none absolute inset-0 h-full w-full" />
      </div>
      <HUD
        phase={phase}
        status={status}
        error={error}
        metrics={metrics}
        settings={settings}
        configSource={configSource}
        onSettings={setSettings}
        onStart={start}
        onStop={stop}
        onDismissError={() => setError(null)}
        onToggleSuit={() => engineRef.current?.triggerSuit()}
        onTestFire={() => engineRef.current?.debugFire()}
        onToggleHelmet={() => engineRef.current?.debugHelmet()}
        onResetBackground={() => engineRef.current?.bg.resetPlate()}
      />
    </main>
  );
}

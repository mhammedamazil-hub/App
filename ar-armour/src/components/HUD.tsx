"use client";

import { useState } from "react";
import { QUALITY_PRESETS, type QualityLevel } from "@/config/defaults";
import type { EngineErrorKind, EngineMetrics, EngineSettings } from "@/core/AREngine";

export type Phase = "idle" | "loading" | "running" | "stopped";
export interface UiError {
  kind: EngineErrorKind;
  title: string;
  message: string;
}

interface Props {
  phase: Phase;
  status: string;
  error: UiError | null;
  metrics: EngineMetrics | null;
  settings: EngineSettings;
  configSource: string;
  onSettings: (s: EngineSettings) => void;
  onStart: () => void;
  onStop: () => void;
  onDismissError: () => void;
  onToggleSuit: () => void;
  onTestFire: () => void;
  onToggleHelmet: () => void;
  onResetBackground: () => void;
}

const SUIT_COPY: Record<string, string> = {
  UNARMOURED: "UNARMOURED",
  ASSEMBLING: "ASSEMBLING",
  ARMOURED: "ARMOURED",
  DETACHING: "DETACHING",
};

function Ring({ progress, size = 92, color = "#7fe3ff", children }: { progress: number; size?: number; color?: string; children?: React.ReactNode }) {
  const r = size / 2 - 6;
  const c = 2 * Math.PI * r;
  return (
    <div className="relative" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={r} stroke="rgba(127,227,255,0.15)" strokeWidth={4} fill="none" />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          stroke={color}
          strokeWidth={4}
          fill="none"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - Math.min(1, Math.max(0, progress)))}
          style={{ filter: `drop-shadow(0 0 6px ${color})` }}
        />
      </svg>
      <div className="absolute inset-0 grid place-items-center text-center">{children}</div>
    </div>
  );
}

function FingerDots({ flags, on }: { flags: boolean[]; on: boolean }) {
  return (
    <span className="flex gap-0.5" title="thumb · index · middle · ring · pinky">
      {flags.map((f, i) => (
        <span key={i} className={`inline-block h-1.5 w-1.5 rounded-full ${on && f ? "bg-cyan-300" : "bg-white/20"}`} />
      ))}
    </span>
  );
}

function Dot({ on, warn }: { on: boolean; warn?: boolean }) {
  return (
    <span
      className={`inline-block h-2 w-2 rounded-full ${on ? (warn ? "bg-amber-400" : "bg-cyan-300") : "bg-red-500"}`}
      style={{ boxShadow: on ? "0 0 8px currentColor" : undefined }}
    />
  );
}

function Toggle({ label, value, onChange }: { label: string; value: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      onClick={() => onChange(!value)}
      className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left hover:bg-white/5"
    >
      <span className="hud-label">{label}</span>
      <span className={`h-4 w-8 rounded-full p-0.5 transition ${value ? "bg-cyan-400/80" : "bg-white/15"}`}>
        <span className={`block h-3 w-3 rounded-full bg-white transition ${value ? "translate-x-4" : ""}`} />
      </span>
    </button>
  );
}

export default function HUD(p: Props) {
  const [panel, setPanel] = useState(false);
  const m = p.metrics;
  const running = p.phase === "running";
  const s = p.settings;
  const set = (patch: Partial<EngineSettings>) => p.onSettings({ ...s, ...patch });

  const trackingColor = m?.tracking === "LOCKED" ? "text-cyan-300" : m?.tracking === "HOLDING" ? "text-amber-300" : "text-red-400";
  const suitColor =
    m?.suit === "ARMOURED" ? "text-red-400" : m?.suit === "ASSEMBLING" || m?.suit === "DETACHING" ? "text-amber-300" : "text-white/70";

  return (
    <div className="pointer-events-none absolute inset-0 font-mono text-[11px] tracking-wider">
      {running && m && (
        <>
          {/* top-left: tracking */}
          <div className="hud-panel pointer-events-auto absolute left-3 top-3 w-[min(46vw,15rem)] p-2.5">
            <div className="flex items-center justify-between">
              <span className="hud-label">BODY TRACK</span>
              <span className={`font-semibold ${trackingColor}`}>{m.tracking}</span>
            </div>
            <div className="mt-1.5 h-1 w-full overflow-hidden rounded bg-white/10">
              <div className="h-full bg-cyan-300/80" style={{ width: `${Math.round(m.confidence * 100)}%` }} />
            </div>
            <div className="mt-2 grid grid-cols-2 gap-x-2 gap-y-0.5 text-white/80">
              <span className="hud-label">FACING</span>
              <span className="text-right">
                {m.facing} {Math.round(m.yaw)}°
              </span>
              <span className="hud-label">HEAD</span>
              <span className="text-right">
                {Math.round(m.headYaw)}° / {Math.round(m.headPitch)}° / {Math.round(m.headRoll)}°
              </span>
              <span className="hud-label">MOTION</span>
              <span className="truncate text-right">{m.activity}</span>
              <span className="hud-label">DEPTH</span>
              <span className="text-right">{m.depth.toFixed(2)} m</span>
              <span className="hud-label">HANDS</span>
              <span className="flex items-center justify-end gap-2">
                <span className="flex items-center gap-1">
                  <Dot on={m.hands.L} warn={m.hands.fistL} />L{m.hands.pinchL ? "🤏" : m.hands.pointingL ? "👉" : m.hands.fistL ? "✊" : m.hands.openL ? "✋" : ""}
                </span>
                <span className="flex items-center gap-1">
                  <Dot on={m.hands.R} warn={m.hands.fistR} />R{m.hands.pinchR ? "🤏" : m.hands.pointingR ? "👉" : m.hands.fistR ? "✊" : m.hands.openR ? "✋" : ""}
                </span>
              </span>
              <span className="hud-label">FINGERS</span>
              <span className="flex items-center justify-end gap-2">
                <FingerDots flags={m.hands.fingersL} on={m.hands.L} />
                <FingerDots flags={m.hands.fingersR} on={m.hands.R} />
              </span>
              <span className="hud-label">HAND PX</span>
              <span className="text-right">
                {Math.round(m.hands.pixelL)}/{Math.round(m.hands.pixelR)}
                {m.handRoiCount > 0 ? ` · ZOOM ${m.handRoiCount}` : ""}
              </span>
            </div>
          </div>

          {/* top-center: armour state */}
          <div className="absolute left-1/2 top-3 -translate-x-1/2 text-center">
            <div className={`hud-title text-sm sm:text-base ${suitColor}`}>
              {m.suit === "ASSEMBLING" ? (s.assemblyMode === "nanotech" ? "NANOTECH · DEPLOYING" : "MARK III · BOOT SEQUENCE") : SUIT_COPY[m.suit]}
            </div>
            {m.suit === "ARMOURED" && (
              <div className={`mt-1 text-[10px] ${m.helmetOpen ? "text-amber-200" : "text-cyan-200/70"}`}>
                {m.helmetState} {m.helmetProgress > 0.01 && m.helmetProgress < 0.99 ? `· ${Math.round(m.helmetProgress * 100)}%` : ""}
              </div>
            )}
            {(m.suit === "ASSEMBLING" || m.suit === "DETACHING") && (
              <div className="mx-auto mt-1 h-0.5 w-40 overflow-hidden bg-white/10">
                <div className="h-full bg-amber-300" style={{ width: `${Math.round(m.suitProgress * 100)}%` }} />
              </div>
            )}
            {m.maskActive && <div className="mt-1 text-[10px] text-cyan-200/70">BODY OCCLUSION ACTIVE</div>}
            {s.hideBody && !m.segmentation && (
              <div className="mt-1 text-[10px] text-amber-300/90">ERASE MASK UNAVAILABLE — CHECK CONNECTION</div>
            )}
          </div>

          {/* top-right: performance */}
          <div className="hud-panel pointer-events-auto absolute right-3 top-3 p-2.5 text-right">
            <div className="text-lg font-semibold leading-none text-cyan-200">
              {Math.round(m.fps)}
              <span className="ml-1 text-[10px] text-white/50">FPS</span>
            </div>
            <div className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-0.5 text-white/70">
              <span className="hud-label text-left">POSE</span>
              <span>
                {m.poseFps}/s · {m.poseMs.toFixed(0)}ms · p95 {m.poseMs95.toFixed(0)}ms
              </span>
              <span className="hud-label text-left">HANDS</span>
              <span>{m.handMs.toFixed(0)}ms · p95 {m.handMs95.toFixed(0)}ms</span>
              <span className="hud-label text-left">GPU</span>
              <span>
                {m.delegate} · {m.drawCalls}dc
              </span>
              <span className="hud-label text-left">RES</span>
              <span>{m.pixels}</span>
              <span className="hud-label text-left">CAM</span>
              <span>{m.video}</span>
              <span className="hud-label text-left">LIGHT</span>
              <span>
                {Math.round(m.lightBrightness * 100)}% {m.lightWarmth > 0.15 ? "WARM" : m.lightWarmth < -0.15 ? "COOL" : "NEUTRAL"}
              </span>
              {m.heapMB !== null && (
                <>
                  <span className="hud-label text-left">HEAP</span>
                  <span>{m.heapMB.toFixed(0)} MB</span>
                </>
              )}
            </div>
          </div>

          {/* bottom-center: gesture + repulsor */}
          <div className="absolute bottom-4 left-1/2 flex -translate-x-1/2 flex-col items-center gap-2">
            {m.charge.active ? (
              <Ring progress={m.charge.progress} size={104} color="#bff3ff">
                <div>
                  <div className="text-xl font-semibold text-white">
                    {Math.max(0, 5 * (1 - m.charge.progress)).toFixed(1)}
                  </div>
                  <div className="text-[9px] text-cyan-200/80">{m.dualCharge ? "DUAL REPULSOR" : `REPULSOR ${m.charge.side}`}</div>
                </div>
              </Ring>
            ) : m.gesture.kind === "fist" ? (
              <Ring progress={m.gesture.progress} color="#ff6b5b">
                <span className="text-2xl">✊</span>
              </Ring>
            ) : m.gesture.kind === "pinch" ? (
              <Ring progress={m.gesture.progress} color="#ffd479">
                <span className="text-2xl">🤏</span>
              </Ring>
            ) : null}
            <div className="hud-panel px-3 py-1.5 text-center text-white/85">
              {m.gesture.label ||
                (m.tracking === "SEARCHING"
                  ? "STEP BACK — FULL BODY IN VIEW (≈2–3 m)"
                  : m.suit === "UNARMOURED"
                    ? "RAISE ONE HAND ABOVE SHOULDER + CLOSE FIST TO SUMMON"
                    : m.suit === "ARMOURED"
                      ? "OPEN PALM 5 s = REPULSOR (ANY DIRECTION) · 🤏 PINCH = HELMET · ✊ RAISED = RELEASE"
                      : "STAND STILL…")}
            </div>
          </div>
        </>
      )}

      {/* bottom-left controls */}
      {(running || p.phase === "stopped") && (
        <div className="pointer-events-auto absolute bottom-4 left-3 flex flex-col gap-2">
          <button onClick={running ? p.onStop : p.onStart} className="hud-btn">
            {running ? "■ STOP CAMERA" : "▶ START CAMERA"}
          </button>
          <button onClick={() => setPanel((v) => !v)} className="hud-btn">
            ⚙ SETTINGS
          </button>
          {running && (
            <button
              onClick={p.onToggleSuit}
              disabled={m?.suit === "ASSEMBLING" || m?.suit === "DETACHING"}
              className="hud-btn disabled:opacity-40"
            >
              {m?.suit === "ARMOURED" ? "⬇ REMOVE ARMOUR" : "⬆ SUIT UP"}
            </button>
          )}
        </div>
      )}

      {/* settings drawer */}
      {panel && (running || p.phase === "stopped") && (
        <div className="hud-panel pointer-events-auto absolute bottom-24 left-3 w-64 p-3">
          <div className="hud-label mb-2">QUALITY</div>
          <div className="mb-3 grid grid-cols-3 gap-1">
            {(Object.keys(QUALITY_PRESETS) as QualityLevel[]).map((q) => (
              <button
                key={q}
                onClick={() => set({ quality: q, hideBody: QUALITY_PRESETS[q].segmentation })}
                className={`rounded px-2 py-1 ${s.quality === q ? "bg-cyan-400/80 text-black" : "bg-white/10 text-white/80"}`}
              >
                {QUALITY_PRESETS[q].label}
              </button>
            ))}
          </div>
          <Toggle label="ADAPTIVE QUALITY" value={s.adaptive} onChange={(v) => set({ adaptive: v })} />
          <Toggle label="ERASE ME — DIGITAL DOUBLE" value={s.hideBody} onChange={(v) => set({ hideBody: v })} />
          <div className="mt-1 flex items-center justify-between px-2">
            <span className="hud-label">SUIT-UP MODE</span>
            <div className="flex gap-1">
              {([["normal", "NORMAL"], ["nanotech", "NANOTECH"]] as const).map(([v, label]) => (
                <button
                  key={v}
                  onClick={() => set({ assemblyMode: v })}
                  className={`rounded px-2 py-0.5 ${s.assemblyMode === v ? "bg-cyan-400/80 text-black" : "bg-white/10"}`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <Toggle label="HAND TRACKING" value={s.hands} onChange={(v) => set({ hands: v })} />
          <Toggle label="ALIGNMENT DEBUG (3D)" value={s.debug} onChange={(v) => set({ debug: v })} />
          <div className="mt-2 flex items-center justify-between px-2">
            <span className="hud-label">LANDMARKS</span>
            <div className="flex gap-1">
              {(["auto", "on", "off"] as const).map((v) => (
                <button
                  key={v}
                  onClick={() => set({ landmarks: v })}
                  className={`rounded px-1.5 py-0.5 ${s.landmarks === v ? "bg-cyan-400/80 text-black" : "bg-white/10"}`}
                >
                  {v.toUpperCase()}
                </button>
              ))}
            </div>
          </div>
          <div className="mt-3 border-t border-white/10 pt-2">
            <div className="hud-label mb-1.5">MANUAL TEST TRIGGERS</div>
            <div className="grid grid-cols-2 gap-1">
              <button onClick={p.onToggleSuit} className="rounded bg-white/10 px-2 py-1 hover:bg-white/20">
                SUIT ON/OFF
              </button>
              <button onClick={p.onTestFire} className="rounded bg-white/10 px-2 py-1 hover:bg-white/20">
                TEST REPULSOR
              </button>
              <button onClick={p.onToggleHelmet} className="col-span-2 rounded bg-white/10 px-2 py-1 hover:bg-white/20">
                🤏 TOGGLE HELMET
              </button>
              <button onClick={p.onResetBackground} className="col-span-2 rounded bg-white/10 px-2 py-1 hover:bg-white/20">
                RE-LEARN BACKGROUND
              </button>
            </div>
          </div>
          {m && (
            <div className="mt-2 text-[10px] leading-relaxed text-white/45">
              {m.pieces} pieces · {m.armourTriangles.toLocaleString()} tris · {m.culledPieces} back-face culled
              <br />
              config: {p.configSource} · L/R swap {m.swapped ? "on" : "off"}
            </div>
          )}
        </div>
      )}

      {/* intro / loading */}
      {(p.phase === "idle" || p.phase === "loading") && (
        <div className="pointer-events-auto absolute inset-0 grid place-items-center bg-[radial-gradient(ellipse_at_center,rgba(40,10,10,0.55),rgba(0,0,0,0.96))] p-4">
          <div className="w-full max-w-md text-center">
            <div className="mx-auto mb-5 h-20 w-20 rounded-full border border-cyan-300/40 p-2">
              <div className="h-full w-full animate-pulse rounded-full bg-[radial-gradient(circle,#e8fbff_0%,#62d8ff_35%,rgba(0,90,160,0.2)_70%,transparent_75%)]" />
            </div>
            <h1 className="hud-title text-2xl text-white sm:text-3xl">IRON MAN · AR</h1>
            <p className="mt-2 text-xs leading-relaxed text-white/60">
              Real-time body-tracked armour. On-device MediaPipe pose + hand tracking, genuine 3D GLB armour, no cloud.
            </p>
            {p.phase === "loading" ? (
              <div className="mt-8 flex flex-col items-center gap-3 text-cyan-200">
                <div className="h-8 w-8 animate-spin rounded-full border-2 border-cyan-300/30 border-t-cyan-200" />
                <span>{p.status}</span>
              </div>
            ) : (
              <button onClick={p.onStart} className="hud-btn mx-auto mt-8 px-6 py-3 text-sm">
                ▶ INITIALISE CAMERA
              </button>
            )}
            <ul className="mt-8 space-y-1.5 text-left text-[11px] text-white/55">
              <li>• Prop the phone/tablet up, step back 2–3 m so your whole body is visible.</li>
              <li>• ✊ Raise one hand above your shoulder and close your fist → suit assembles. Repeat → suit detaches.</li>
              <li>• ✋ Armoured: hold an open palm for 5 s → repulsor fires wherever that palm points (either/both hands).</li>
              <li>• 🤏 Armoured: pinch thumb + index finger for a moment → open/close the helmet and reveal your face.</li>
              <li>• ⚙️ Settings → “ERASE ME — DIGITAL DOUBLE”: computer vision removes your real body live; only the 3D suit remains, copying your pose. Turn it off any time to see yourself again.</li>
              <li>• ⚙️ Settings → SUIT-UP MODE → NANOTECH: armour pours from your chest reactor and flows over your body (Mark 50). NORMAL sends the pieces flying in to attach (Mark 42).</li>
              <li>• 🖐 Every finger is tracked: point, count, pinch or grip — the gauntlets copy each finger you raise or fold (see FINGERS dots in BODY TRACK).</li>
              <li>• Needs HTTPS (this preview link) or http://localhost on the device itself.</li>
            </ul>
            <p className="mt-6 text-[10px] text-white/35">
              Armour model: “Iron-Man Mark 85 | Rigged” by 9A Films (Sketchfab), CC-BY-4.0 — converted into 29
              body-tracked pieces.
            </p>
          </div>
        </div>
      )}

      {/* errors */}
      {p.error && (
        <div className="pointer-events-auto absolute inset-0 grid place-items-center bg-black/80 p-4">
          <div className="hud-panel w-full max-w-md border-red-400/40 p-5">
            <div className="hud-title text-base text-red-300">{p.error.title}</div>
            <p className="mt-2 text-xs leading-relaxed text-white/80">{p.error.message}</p>
            <div className="mt-4 flex gap-2">
              <button
                onClick={() => {
                  p.onDismissError();
                  p.onStart();
                }}
                className="hud-btn"
              >
                RETRY
              </button>
              <button onClick={p.onDismissError} className="hud-btn opacity-70">
                DISMISS
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

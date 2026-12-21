import type { BodyTracker } from "@/tracking/bodyTracker";
import { SIDES } from "@/tracking/skeleton";

const POSE_EDGES: [number, number][] = [
  [11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24],
  [23, 25], [25, 27], [24, 26], [26, 28], [27, 29], [28, 30], [27, 31], [28, 32],
  [29, 31], [30, 32], [15, 19], [16, 20], [15, 17], [16, 18], [0, 7], [0, 8],
];
const HAND_EDGES: [number, number][] = [
  [0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11],
  [11, 12], [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [17, 18], [18, 19], [19, 20], [0, 17],
];

const isLeft = (i: number) => (i >= 7 ? i % 2 === 1 : i >= 1 && i <= 3);

export interface OverlayDiagnostics {
  depth: number;
  bodyScale: number;
  headScale: number;
  headSpanM: number;
  modelHeadHeight: number;
  headPitch: number;
  headYaw: number;
  headRoll: number;
  facing: string;
  swapped: boolean;
  handSourceL: string;
  handSourceR: string;
  handPxL: number;
  handPxR: number;
  focal: number;
  fovY: number;
  videoW: number;
  videoH: number;
  helmetAnchor: [number, number, number];
}

/** Debug skeleton + coordinate-transform readout, in unmirrored image space. */
export function drawOverlay(
  ctx: CanvasRenderingContext2D | null,
  w: number,
  h: number,
  t: BodyTracker,
  show: boolean,
  diag?: OverlayDiagnostics | null,
) {
  if (!ctx) return;
  ctx.clearRect(0, 0, w, h);
  if (!show || !t.valid) return;
  const I = t.img;
  const lw = Math.max(1.5, w / 420);
  ctx.lineWidth = lw;
  ctx.lineCap = "round";
  for (const [a, b] of POSE_EDGES) {
    if (I[a * 4 + 3] < 0.3 || I[b * 4 + 3] < 0.3) continue;
    ctx.strokeStyle = isLeft(a) && isLeft(b) ? "rgba(94,231,255,0.85)" : !isLeft(a) && !isLeft(b) && a > 0 ? "rgba(255,181,71,0.85)" : "rgba(230,240,255,0.75)";
    ctx.beginPath();
    ctx.moveTo(I[a * 4] * w, I[a * 4 + 1] * h);
    ctx.lineTo(I[b * 4] * w, I[b * 4 + 1] * h);
    ctx.stroke();
  }
  for (let i = 0; i < 33; i++) {
    const v = I[i * 4 + 3];
    if (v < 0.3) continue;
    ctx.fillStyle = `rgba(255,255,255,${0.35 + 0.65 * v})`;
    ctx.fillRect(I[i * 4] * w - lw, I[i * 4 + 1] * h - lw, lw * 2, lw * 2);
  }
  for (const side of SIDES) {
    const hd = t.hands[side];
    if (!hd.valid) continue;
    const H = hd.img;
    ctx.strokeStyle = hd.pinch
      ? "rgba(255,212,121,0.95)"
      : hd.fist
        ? "rgba(255,80,80,0.95)"
        : hd.open
          ? "rgba(120,255,170,0.95)"
          : "rgba(200,220,255,0.9)";
    ctx.lineWidth = lw * 0.8;
    for (const [a, b] of HAND_EDGES) {
      ctx.beginPath();
      ctx.moveTo(H[a * 3] * w, H[a * 3 + 1] * h);
      ctx.lineTo(H[b * 3] * w, H[b * 3 + 1] * h);
      ctx.stroke();
    }
    // per-finger curl bars: proves independent articulation is being measured
    const bx = (side === "L" ? 0.06 : 0.78) * w;
    const by = 0.72 * h;
    for (let f = 0; f < 5; f++) {
      ctx.fillStyle = "rgba(255,255,255,0.18)";
      ctx.fillRect(bx + f * w * 0.032, by, w * 0.022, h * 0.06);
      ctx.fillStyle = hd.pointing && f === 1 ? "rgba(255,212,121,0.95)" : "rgba(94,231,255,0.9)";
      const c = hd.fingerCurl[f] ?? 0;
      ctx.fillRect(bx + f * w * 0.032, by + h * 0.06 * (1 - c), w * 0.022, h * 0.06 * c);
    }
  }

  if (!diag) return;
  // Coordinate-transform readout: shows the actual mapping, not a guess.
  const lines = [
    `video ${diag.videoW}x${diag.videoH}  focal ${diag.focal.toFixed(0)}px  fovY ${diag.fovY.toFixed(1)}deg`,
    `depth ${diag.depth.toFixed(2)}m  bodyScale ${diag.bodyScale.toFixed(3)}  facing ${diag.facing}  swap ${diag.swapped ? "Y" : "N"}`,
    `head span ${diag.headSpanM.toFixed(3)}m -> model head ${diag.modelHeadHeight.toFixed(3)}m => headScale ${diag.headScale.toFixed(3)}`,
    `head pitch/yaw/roll ${diag.headPitch.toFixed(1)} / ${diag.headYaw.toFixed(1)} / ${diag.headRoll.toFixed(1)} deg`,
    `helmet anchor ${diag.helmetAnchor.map((v) => v.toFixed(3)).join(", ")}`,
    `handL ${diag.handSourceL} ${diag.handPxL.toFixed(0)}px   handR ${diag.handSourceR} ${diag.handPxR.toFixed(0)}px`,
  ];
  ctx.font = `${Math.max(9, Math.round(h * 0.021))}px ui-monospace, monospace`;
  ctx.textBaseline = "top";
  const pad = Math.round(w * 0.012);
  const lh = Math.max(11, Math.round(h * 0.028));
  const bw = Math.round(w * 0.62);
  const bh = lines.length * lh + pad * 2;
  ctx.fillStyle = "rgba(4,10,14,0.62)";
  ctx.fillRect(pad, h - bh - pad, bw, bh);
  ctx.strokeStyle = "rgba(127,227,255,0.25)";
  ctx.lineWidth = 1;
  ctx.strokeRect(pad + 0.5, h - bh - pad + 0.5, bw - 1, bh - 1);
  lines.forEach((text, i) => {
    ctx.fillStyle = i === 0 ? "rgba(160,225,255,0.75)" : "rgba(226,246,255,0.9)";
    ctx.fillText(text, pad * 2, h - bh - pad + pad + i * lh);
  });
}

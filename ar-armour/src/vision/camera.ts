import type { AppConfig } from "@/config/defaults";

export type CameraErrorCode =
  | "insecure"
  | "unsupported"
  | "denied"
  | "notfound"
  | "busy"
  | "overconstrained"
  | "unknown";

export class CameraError extends Error {
  constructor(
    public code: CameraErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CameraError";
  }
}

function describe(err: unknown): CameraError {
  const name = (err as { name?: string })?.name ?? "";
  const msg = (err as { message?: string })?.message ?? String(err);
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return new CameraError(
        "denied",
        "Camera permission was denied. Allow camera access for this site (Chrome: lock icon → Permissions → Camera) and try again.",
      );
    case "NotFoundError":
    case "DevicesNotFoundError":
      return new CameraError("notfound", "No camera was found on this device.");
    case "NotReadableError":
    case "TrackStartError":
    case "AbortError":
      return new CameraError(
        "busy",
        "The camera is unavailable — it may be in use by another app. Close other camera apps and retry.",
      );
    case "OverconstrainedError":
      return new CameraError("overconstrained", "The camera does not support the requested resolution.");
    default:
      return new CameraError("unknown", `Camera error: ${msg}`);
  }
}

/** Opens the (front) camera at a conservative resolution and plays it into `video`. */
export async function startCamera(video: HTMLVideoElement, cfg: AppConfig["camera"]): Promise<MediaStream> {
  if (typeof window === "undefined") throw new CameraError("unsupported", "Camera requires a browser.");
  if (!window.isSecureContext) {
    throw new CameraError(
      "insecure",
      "Camera access needs a secure context. Open the HTTPS preview link, or http://localhost:3000 on the same device (a LAN IP over plain http is blocked by Chrome).",
    );
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new CameraError("unsupported", "This browser does not support camera access (getUserMedia).");
  }

  const base: MediaTrackConstraints = {
    facingMode: { ideal: cfg.facingMode },
    width: { ideal: cfg.width },
    height: { ideal: cfg.height },
    frameRate: { ideal: cfg.frameRate, max: 30 },
  };

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: base });
  } catch (err) {
    const name = (err as { name?: string })?.name;
    if (name === "OverconstrainedError" || name === "NotFoundError") {
      // retry with no constraints other than "any camera"
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
      } catch (err2) {
        throw describe(err2);
      }
    } else {
      throw describe(err);
    }
  }

  video.muted = true;
  video.playsInline = true;
  video.setAttribute("playsinline", "true");
  video.srcObject = stream;

  await new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => reject(new CameraError("unknown", "Camera stream did not start.")), 8000);
    const ready = () => {
      if (video.videoWidth > 0) {
        window.clearTimeout(timeout);
        resolve();
      }
    };
    video.onloadedmetadata = ready;
    video.onresize = ready;
    ready();
  });

  try {
    await video.play();
  } catch (err) {
    stopCamera(video, stream);
    throw describe(err);
  }
  return stream;
}

/** Stops every track and detaches the stream so Android releases the camera immediately. */
export function stopCamera(video: HTMLVideoElement | null, stream: MediaStream | null) {
  stream?.getTracks().forEach((t) => {
    t.stop();
    stream.removeTrack(t);
  });
  if (video) {
    video.pause();
    video.srcObject = null;
    video.removeAttribute("src");
    video.load();
  }
}

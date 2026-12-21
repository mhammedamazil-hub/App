import { DEFAULT_CONFIG, mergeConfig } from "@/config/defaults";

export const dynamic = "force-dynamic";

// Optional local Python backend (backend/main.py, Termux). Not required: if it is
// not running we immediately fall back to the built-in defaults. No .env needed.
const PYTHON_BACKEND = "http://127.0.0.1:8765";

export async function GET() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 350);
  try {
    const res = await fetch(`${PYTHON_BACKEND}/config`, { signal: ctrl.signal, cache: "no-store" });
    if (res.ok) {
      const cfg: unknown = await res.json();
      return Response.json({ source: "python-backend", config: mergeConfig(DEFAULT_CONFIG, cfg) });
    }
  } catch {
    /* backend not running — expected in the hosted preview */
  } finally {
    clearTimeout(timer);
  }
  return Response.json({ source: "builtin", config: DEFAULT_CONFIG });
}

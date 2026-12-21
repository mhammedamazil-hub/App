#!/usr/bin/env python3
"""
Iron Man AR - lightweight Python backend (standard library only, Termux friendly).

The browser does ALL computer vision on-device (MediaPipe Tasks Vision + WebGL).
Python is deliberately limited to things that genuinely benefit from it:

  * check    - verify the Termux / Python / Node environment and required assets
  * setup    - download the MediaPipe model files and copy the WASM runtime locally
  * convert  - rebuild the Mark 85 armour GLB + meta from the rigged source
                 (alias: segment, kept for compatibility)
  * serve    - localhost config service consumed by Next.js /api/config (optional)

The Next.js app works without this backend: /api/config falls back to built-in
defaults when http://127.0.0.1:8765 is not reachable. No database, no .env.

Usage:
  python backend/main.py check
  python backend/main.py setup
  python backend/main.py convert [path/to/iron-man_mark_85__rigged.glb]
  python backend/main.py serve [--port 8765]
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import shutil
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parent.parent
CONFIG_FILE = Path(__file__).resolve().parent / "config.json"

# Official MediaPipe model locations (Google storage, documented in the MediaPipe guides)
MODELS = {
    "public/models/pose/pose_landmarker_lite.task": "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task",
    "public/models/hands/hand_landmarker.task": "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/latest/hand_landmarker.task",
}
WASM_FILES = ["vision_wasm_internal.js", "vision_wasm_internal.wasm"]
REQUIRED = [
    "public/armour/mark85_parts.glb",
    "public/armour/armour_meta.json",
    *(f"public/mediapipe/wasm/{f}" for f in WASM_FILES),
    *MODELS.keys(),
]

# keys accepted by POST /config (Next.js deep-merges and type-checks them again)
ALLOWED_KEYS = {
    "quality": str,
    "adaptiveQuality": bool,
    "cameraFovDeg": (int, float),
    "camera": dict,
    "gestures": dict,
    "armour": dict,
    "tracking": dict,
}
ALLOWED_ORIGINS = {"http://localhost:3000", "http://127.0.0.1:3000"}


# --------------------------------------------------------------------- config
def load_config() -> dict:
    try:
        data = json.loads(CONFIG_FILE.read_text())
        return data if isinstance(data, dict) else {}
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def validate_config(data: object) -> dict:
    if not isinstance(data, dict):
        raise ValueError("config must be a JSON object")
    clean = {}
    for key, value in data.items():
        expected = ALLOWED_KEYS.get(key)
        if expected is None:
            raise ValueError(f"unknown key: {key}")
        if not isinstance(value, expected):
            raise ValueError(f"bad type for {key}")
        clean[key] = value
    if "quality" in clean and clean["quality"] not in ("low", "medium", "high"):
        raise ValueError("quality must be low | medium | high")
    return clean


# --------------------------------------------------------------------- check
def tool_version(tool: str) -> str | None:
    path = shutil.which(tool)
    if not path:
        return None
    try:
        out = subprocess.run([tool, "--version"], capture_output=True, text=True, timeout=10)
        return (out.stdout or out.stderr).strip().splitlines()[0]
    except (OSError, subprocess.SubprocessError):
        return "unknown"


def environment_report() -> dict:
    assets = {}
    for rel in REQUIRED:
        p = ROOT / rel
        assets[rel] = p.stat().st_size if p.exists() else None
    return {
        "python": platform.python_version(),
        "platform": platform.platform(),
        "termux": "com.termux" in os.environ.get("PREFIX", ""),
        "node": tool_version("node"),
        "npm": tool_version("npm"),
        "assets": assets,
    }


def cmd_check() -> int:
    rep = environment_report()
    print(f"Python   : {rep['python']}  ({rep['platform']})")
    print(f"Termux   : {'yes' if rep['termux'] else 'no'}")
    print(f"Node.js  : {rep['node'] or 'NOT FOUND  (pkg install nodejs-lts)'}")
    print(f"npm      : {rep['npm'] or 'NOT FOUND'}")
    ok = bool(rep["node"] and rep["npm"])
    for rel, size in rep["assets"].items():
        print(f"  [{'ok' if size else 'MISSING':7}] {rel} {f'({size / 1e6:.1f} MB)' if size else ''}")
        ok = ok and bool(size)
    print("\nREADY" if ok else "\nNOT READY - run: python backend/main.py setup")
    return 0 if ok else 1


# --------------------------------------------------------------------- setup
def download(url: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    req = Request(url, headers={"User-Agent": "ironman-ar-setup"})
    with urlopen(req, timeout=60) as res, open(tmp, "wb") as fh:
        total = int(res.headers.get("Content-Length") or 0)
        done = 0
        while chunk := res.read(1 << 16):
            fh.write(chunk)
            done += len(chunk)
            if total:
                print(f"\r  {dest.name}: {done * 100 // total}%", end="", flush=True)
    tmp.replace(dest)
    print(f"\r  {dest.name}: {dest.stat().st_size / 1e6:.1f} MB")


def cmd_setup() -> int:
    for rel, url in MODELS.items():
        dest = ROOT / rel
        if dest.exists() and dest.stat().st_size > 0:
            print(f"  {rel} already present")
        else:
            download(url, dest)
    src = ROOT / "node_modules/@mediapipe/tasks-vision/wasm"
    dst = ROOT / "public/mediapipe/wasm"
    dst.mkdir(parents=True, exist_ok=True)
    for name in WASM_FILES:
        if (src / name).exists():
            shutil.copy2(src / name, dst / name)
            print(f"  copied {name}")
        elif not (dst / name).exists():
            print(f"  MISSING {name}: run `npm install` first")
    return cmd_check()


# --------------------------------------------------------------------- segment
def cmd_segment(source: str | None) -> int:
    # The Mark 85 source is already skinned, so conversion is a pure-Python
    # dominant-bone split + normalisation (tools/convert_mark85.py) — no
    # Blender/bpy needed any more.
    src = Path(source) if source else ROOT / "source" / "iron-man_mark_85__rigged.glb"
    if not src.exists():
        print(f"source GLB not found: {src}")
        return 1
    script = ROOT / "tools" / "convert_mark85.py"
    out_glb = ROOT / "public" / "armour" / "mark85_parts.glb"
    out_meta = ROOT / "public" / "armour" / "armour_meta.json"
    print("Converting rigged Mark 85 -> named armour pieces (pure Python)...")
    return subprocess.call([sys.executable, str(script), str(src), str(out_glb), str(out_meta)])


# --------------------------------------------------------------------- serve
class Handler(BaseHTTPRequestHandler):
    server_version = "IronManAR/1.0"

    def _send(self, code: int, payload: object) -> None:
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        origin = self.headers.get("Origin")
        if origin in ALLOWED_ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self) -> None:  # noqa: N802
        self._send(204, {})

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/health":
            self._send(200, {"ok": True})
        elif self.path == "/config":
            self._send(200, load_config())
        elif self.path == "/status":
            self._send(200, environment_report())
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self) -> None:  # noqa: N802
        if self.path != "/config":
            self._send(404, {"error": "not found"})
            return
        try:
            length = min(int(self.headers.get("Content-Length") or 0), 64 * 1024)
            data = validate_config(json.loads(self.rfile.read(length) or b"{}"))
        except (ValueError, json.JSONDecodeError) as exc:
            self._send(400, {"error": str(exc)})
            return
        CONFIG_FILE.write_text(json.dumps(data, indent=2))
        self._send(200, data)

    def log_message(self, fmt: str, *args) -> None:
        sys.stderr.write("[backend] " + (fmt % args) + "\n")


def cmd_serve(port: int) -> int:
    httpd = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"Iron Man AR backend on http://127.0.0.1:{port}  (GET /health /config /status, POST /config)")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd")
    sub.add_parser("check")
    sub.add_parser("setup")
    seg = sub.add_parser("segment", help="alias for convert")
    seg.add_argument("source", nargs="?", default=None)
    seg.set_defaults(func=cmd_segment)
    conv = sub.add_parser("convert")
    conv.add_argument("source", nargs="?", default=None)
    conv.set_defaults(func=cmd_segment)
    srv = sub.add_parser("serve")
    srv.add_argument("--port", type=int, default=8765)
    args = ap.parse_args()
    if args.cmd == "check":
        return cmd_check()
    if args.cmd == "setup":
        return cmd_setup()
    if args.cmd == "segment":
        return cmd_segment(args.source)
    return cmd_serve(getattr(args, "port", 8765))


if __name__ == "__main__":
    sys.exit(main())

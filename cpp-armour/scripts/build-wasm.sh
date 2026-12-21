#!/usr/bin/env bash
# Build the C++ OpenCV/tracker module to WebAssembly with Emscripten.
#
# Usage:  bash cpp-armour/scripts/build-wasm.sh [output-dir]
#         default output: cpp-armour/wasm-out/
#
# Requires an Emscripten SDK in the environment (EMSDK set). On GitHub
# Actions this runs via .github/actions/build-cpp-wasm with a cached
# OpenCV build, so local runs are only needed for development.
# OpenCV is built once into cpp-armour/cpp/build/opencv-build (cached in CI).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CPP="$ROOT/cpp"
OUT_DIR="${1:-$ROOT/wasm-out}"
OPENCV_REF="${OPENCV_REF:-4.10.0}"
SRC_DIR="$CPP/build/opencv-src"
BUILD_DIR="$CPP/build/opencv-build"
WASM_BUILD="$CPP/build/wasm"

if [ -z "${EMSDK:-}" ]; then
  echo "error: EMSDK not set - source emsdk_env.sh first (or run in CI)" >&2
  exit 1
fi
command -v em++ >/dev/null || { echo "error: em++ not on PATH" >&2; exit 1; }

TOOLCHAIN="$EMSDK/upstream/emscripten/cmake/Modules/Platform/Emscripten.cmake"

# ---- OpenCV (only the modules we use: core, imgproc, objdetect, video) ----
# A restored cache whose toolchain path no longer exists is worse than a
# rebuild: detect it via the absolute Emscripten.cmake path in CMakeCache.
if [ -f "$BUILD_DIR/lib/libopencv_core.a" ] && [ -f "$BUILD_DIR/CMakeCache.txt" ]; then
  cached_tc="$(grep -m1 -E '^CMAKE_TOOLCHAIN_FILE(:[^=]*)?=' "$BUILD_DIR/CMakeCache.txt" | cut -d= -f2- || true)"
  if [ -n "$cached_tc" ] && [ ! -f "$cached_tc" ]; then
    echo "cached OpenCV build is stale (toolchain gone); rebuilding"
    rm -rf "$BUILD_DIR"
  fi
fi
if [ ! -f "$BUILD_DIR/lib/libopencv_core.a" ]; then
  echo "== building OpenCV $OPENCV_REF for wasm (first run is slow) =="
  if [ ! -d "$SRC_DIR/.git" ]; then
    git clone --depth 1 --branch "$OPENCV_REF" https://github.com/opencv/opencv.git "$SRC_DIR"
  fi
  cmake -S "$SRC_DIR" -B "$BUILD_DIR" \
    -DCMAKE_TOOLCHAIN_FILE="$TOOLCHAIN" \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_C_FLAGS="-msimd128" \
    -DCMAKE_CXX_FLAGS="-msimd128" \
    -DCPU_BASELINE= \
    -DCPU_DISPATCH= \
    -DBUILD_LIST=core,imgproc,objdetect,video \
    -DBUILD_SHARED_LIBS=OFF \
    -DBUILD_TESTS=OFF -DBUILD_PERF_TESTS=OFF -DBUILD_EXAMPLES=OFF -DBUILD_opencv_apps=OFF \
    -DENABLE_PRECOMPILED_HEADERS=OFF \
    -DWITH_OPENCL=OFF -DWITH_IPP=OFF -DWITH_PROTOBUF=OFF -DWITH_ITT=OFF \
    -DWITH_JPEG=OFF -DWITH_PNG=OFF -DWITH_TIFF=OFF -DWITH_WEBP=OFF -DWITH_OPENEXR=OFF \
    -DWITH_VTK=OFF -DWITH_GTK=OFF -DWITH_FFMPEG=OFF -DWITH_QUIRC=OFF -DWITH_LAPACK=OFF
  cmake --build "$BUILD_DIR" -j"$(nproc)"
fi

# ---- our module ----
CASCADE="$SRC_DIR/data/haarcascades/haarcascade_frontalface_default.xml"
cmake -S "$CPP" -B "$WASM_BUILD" \
  -DCMAKE_TOOLCHAIN_FILE="$TOOLCHAIN" \
  -DCMAKE_BUILD_TYPE=Release \
  -DOpenCV_DIR="$BUILD_DIR" \
  -DFACE_CASCADE="$CASCADE"
cmake --build "$WASM_BUILD" -j"$(nproc)"

mkdir -p "$OUT_DIR"
cp -f "$WASM_BUILD/cpp-armour.js" "$OUT_DIR/"
cp -f "$WASM_BUILD/cpp-armour.wasm" "$OUT_DIR/"
cp -f "$WASM_BUILD/cpp-armour.data" "$OUT_DIR/" 2>/dev/null || true
echo "wasm module ready in $OUT_DIR:"
ls -la "$OUT_DIR"

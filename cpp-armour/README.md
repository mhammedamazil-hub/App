# cpp-armour — standalone C++ tracking project

A separate, fully-C++ computer-vision project that runs in the browser and
drives the same Mark 85 armour model as the main app (`ar-armour/`). The
existing TypeScript/Next.js app is untouched; this project lives alongside it
and is deployed at `/cpp-armour/` on the same GitHub Pages site.

## What it does

- **MediaPipe Tasks Vision** (in the web shell) detects pose (33 landmarks),
  hands (21 landmarks each) and a selfie-segmentation mask on-device.
- **C++ core** (`cpp/src/tracker.cpp`) turns those landmarks into smoothed
  metric joints: depth from apparent shoulder span, One Euro filtering,
  visibility latching, head orientation quaternion with clamped pitch/yaw/roll,
  body proportions and finger curl — a faithful port of the shipped TS tracker
  (`ar-armour/src/tracking/`), with native unit tests.
- **OpenCV pipeline** (`cpp/src/cv_pipeline.cpp`) enhances each assisted frame
  (grayscale → downscale → histogram equalisation), tracks the face with a
  Haar cascade + Lucas–Kanade optical-flow carry between detections, and
  computes a MOG2 background mask. The face box assists head placement; the
  mask feeds the armour's reveal/erase shading.
- Both are compiled to **WebAssembly with Emscripten** (OpenCV 4.10.0:
  core/imgproc/objdetect/video) and called from the TypeScript web shell
  (`web/main.ts`) through Embind. If the WASM module fails to load, the shell
  transparently falls back to an equivalent in-JS tracker, so the page never
  hard-fails.
- Rendering reuses the proven `ArmourRig` from the main app
  (`ar-armour/src/rendering/armourRig.ts`) — the merged, winding-repaired suit
  from PR #13 — so the 3D armour is identical to the main app and cannot
  regress independently.

## Layout

```
cpp/                  C++ core (tracker, OpenCV pipeline, Embind bindings)
  include/armour/     one_euro.hpp, tracker.hpp, cv_pipeline.hpp
  src/                tracker.cpp, cv_pipeline.cpp, bindings.cpp
  tests/              native C++ tests (armour_tests)
  CMakeLists.txt      native test build + Emscripten WASM module
scripts/build-wasm.sh builds OpenCV + the module (needs EMSDK; CI caches OpenCV)
tests/smoke.mjs       Node smoke test for the built WASM module
web/                  browser shell: index.html + main.ts (MediaPipe + rig)
```

## Coordinate convention

Landmarks stay in **raw camera coordinates** (x right as captured, y down) all
the way into C++ — exactly as MediaPipe returns them and as the shipped TS
tracker consumes them. Mirroring happens only at display time (background
canvas flipped, GL canvas CSS `scaleX(-1)`), so the wearer's left side appears
on the viewer's right. The synthetic tests in `cpp/tests/test_main.cpp` pin
this convention (yaw response, head angles, lengths).

## Build & test

CI (`.github/workflows/cpp-armour-ci.yml`) runs on every PR touching this
project:

1. **native-tests** — builds `armour_tests` against apt OpenCV and runs the
   synthetic-pose/hand/OpenCV safety tests.
2. **wasm-build** — builds the Emscripten module via
   `.github/actions/build-cpp-wasm` (cached OpenCV build).
3. **wasm-smoke** — loads the module in Node and exercises the tracker,
   hand tracker and OpenCV pipeline on synthetic/blank frames.

The Pages workflow (`.github/workflows/pages.yml`) builds the same module in
a `continue-on-error` job and copies it to `_site/cpp-armour/wasm/`; the
existing `/ar-armour/` deploy is independent and unaffected if the C++ build
ever hiccups.

Local WASM build (needs an Emscripten SDK):

```bash
source <emsdk>/emsdk_env.sh
bash cpp-armour/scripts/build-wasm.sh cpp-armour/wasm-out
node cpp-armour/tests/smoke.mjs cpp-armour/wasm-out
```

## Design references

Pipeline decisions follow the image-processing skills the project was seeded
from, notably the MediaPipe tracking guidance (single-person + 3D depth +
hands ⇒ MediaPipe; normalised landmarks; Z is relative, not absolute;
RGB↔BGR care at the OpenCV boundary) from `aeren23/image-processing-skills`,
plus the senior computer-vision / OpenCV skills (davila7, alirezarezvani,
borghei, ruvnet/ruv-FANN, Mindrally, votecoffee, ECNU-ICALK, leomrocha,
majiayu000, mcpmarket, rohitg00) for OpenCV module selection and
preprocessing order (grayscale → resize → equalise → detect → track).

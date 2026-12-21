# Iron Man Mark 85 AR — real-time body-tracked armour

A browser AR experience: the front camera tracks your body and hands **on-device**
(MediaPipe Tasks Vision, WASM + WebGL). A genuine 3D Mark 85 armour (GLB, split
into 29 named pieces) assembles around you, follows you, shows its back plate when
you turn around, detaches on command, and fires a palm repulsor.

> **Mark 85 update:** the armour model is now the rigged Mark 85 from Sketchfab
> (see §4 and Attribution) instead of the low-poly model. The tracking maths was
> hardened at the same time: median-based metric depth (one bad landmark segment
> can no longer drag the suit), a derivative-spike clamp in the One-Euro filters,
> zero-direction guards in the limb IK so a collapsed segment cannot poison a
> bone quaternion with NaN, palm/reactor normals measured from the model's own
> emissive discs, and helmet hinge offsets that scale with the measured head.
> `npm test` covers these (28 headless checks).

No cloud vision, no paid APIs, no APK, no root, no database, no `.env`.

---

## 1. Use it

1. Open the **HTTPS preview link** in Chrome on the Galaxy Tab A9 (camera access
   requires HTTPS, or `http://localhost` on the device itself).
2. Tap **INITIALISE CAMERA** and allow camera access.
3. Prop the tablet up and step back **2–3 m** so your whole body is visible.

| Gesture | Effect |
|---|---|
| ✊ Raise one hand **above your shoulder** and **close the fist**, hold ~0.65 s | UNARMOURED → ASSEMBLING → ARMOURED |
| ✊ Same gesture while armoured | ARMOURED → DETACHING → UNARMOURED |
| ✋ (armoured) Extend an arm **toward the camera**, **open palm** facing the camera, hold **5 s** | Repulsor charges, then fires from the 3D palm |

Settings (⚙): quality Low / Medium / High, adaptive quality, body hiding
(segmentation), hand tracking, landmark overlay, plus **manual test triggers**
(suit on/off, test repulsor, re-learn background) for checking animations
independently of gesture recognition.

---

## 2. Architecture

```
Camera (getUserMedia, 640×480, front)
   │
   ├─► MediaPipe PoseLandmarker (lite, GPU→CPU fallback) ─ 33 landmarks + world landmarks + person mask
   ├─► MediaPipe HandLandmarker  (interleaved frames)    ─ 21 landmarks × 2 hands
   │
   ▼
BodyTracker (src/tracking)                       GestureEngine (src/gestures)
 • metric depth: median of per-segment estimates  • raised fist + confirmation + re-arm + cooldown
 • every joint unprojected on its own camera ray   • extended arm (3D direction or 2D foreshortening)
 • One-Euro filtering + per-frame smoothing        • open palm + palm normal toward camera, 5 s charge
 • front/back disambiguation (face visibility vs     with grace period, cancel, cooldown
   torso normal) → automatic L/R swap
 • hidden limbs: last reliable pose relative to torso, relaxing to rest
 • hold last pose 1.2 s on loss, then fade
 • yaw / facing / activity (walk, run, jump, crouch, turn, arms raised)
   │
   ▼
ArmourRig (src/rendering/armourRig.ts)           SuitController (src/animations/assembly.ts)
 • 29 GLB pieces → SkinnedMeshes on ONE skeleton    • UNARMOURED / ASSEMBLING / ARMOURED / DETACHING
 • 18 bones written directly from tracked joints    • per-piece Bézier flight, own timing/easing/spin
 • distance-based skin weights near joints           • assembly = body-relative homing
 • finger hinge driven by measured finger curl       • detachment = world-anchored release
 • per-piece mesh matrix = flight offset (DetachedBindMode)
   │
   ▼
Three.js WebGL: camera background compositor (body hiding) → armour (PBR, env map,
depth test, back-face culling) → repulsor FX (particles, beam, light, flash, ripple, shake)
```

**Single-camera honesty:** one RGB camera cannot see your back. Orientation is
estimated from MediaPipe's 3D landmarks plus face visibility. When MediaPipe mirrors
the skeleton in a back view, the tracker swaps left/right so the armour's back plate
faces the camera. All visibility (front/side/back surfaces) comes from real geometry,
depth testing and back-face culling. There are no front/back sprites.

**"I shouldn't see any body part":** when armoured, the pose model's segmentation mask
replaces your body pixels with a **clean background plate**, learned over time from
pixels where you are not standing. Regions never seen use a blurred inpainting fill.
The armour then renders on top. Step aside for a second once to give it a sharp
background.

---

## 3. Project layout

The Next.js app lives at the repository root so the Arena preview can build it.
The requested folders map like this:

```
src/app/                 Next.js App Router (page, layout, /api/health, /api/config)
src/components/          ARExperience (stage + lifecycle), HUD
src/core/AREngine.ts     render loop, inference scheduling, adaptive quality, metrics
src/vision/              camera.ts (getUserMedia + errors), landmarker.ts (MediaPipe)
src/tracking/            bodyTracker.ts, oneEuro.ts, skeleton.ts (bones, pieces, order)
src/gestures/            gestures.ts
src/animations/          assembly.ts (state machine + flights)
src/rendering/           armourRig.ts, background.ts, effects.ts, overlay.ts
src/config/defaults.ts   quality presets + gesture/tracking config
backend/main.py          Python backend (stdlib only)
tools/convert_mark85.py  rigged Mark 85 → named armour pieces + meta (pure Python)
source/                  iron-man_mark_85__rigged.glb (the original rigged model, 48 MB)
public/armour/           mark85_parts.glb (29 pieces, ~94k triangles, 8.4 MB), armour_meta.json
public/models/pose/      pose_landmarker_lite.task (fetched by `backend/main.py setup`)
public/models/hands/     hand_landmarker.task (fetched by `backend/main.py setup`)
public/mediapipe/wasm/   MediaPipe WASM runtime (served locally, committed)
tests/mark85.test.ts     headless maths/asset tests (`npm test`)
scripts/build-pages.sh   static-export build for GitHub Pages
```

---

## 4. The armour asset (Mark 85 conversion)

The source model, `source/iron-man_mark_85__rigged.glb`, is a single skinned
character on a 66-joint Mixamo skeleton (10 meshes split only by material
colour, ~640k triangles, 48 MB). The engine needs named pieces in metres, so
`tools/convert_mark85.py` (pure Python stdlib, + optional Pillow for texture
re-encoding — no Blender) converts it once, offline:

1. **Rest-pose worldspace**: every vertex is skinned through the model's own
   inverse bind matrices (the same formula three.js uses), giving rest
   positions in world space. The result is normalised to metres: feet at
   y = 0, x/z centred, **1.80 m** tall, facing +Z, model left = +X.
2. **Piece split by dominant bone**: each triangle goes to a piece by its
   dominant skin-influencing joint (Head→helmet/faceplate/helmet_rear by
   position, Spine2→chest, LeftForeArm→forearm_L, …), with the torso split
   front/back/sides by sector and the arc-reactor disc (plus chest-front
   triangles around it) going to `arc_reactor`. All 29 engine piece names are
   produced. The output GLB carries no skin — the rig re-skins pieces to the
   tracked skeleton exactly as it did for the low-poly armour.
3. **Measured anchors**: `armour_meta.json` joints are the Mixamo bone
   positions (normalised), and the palm repulsor / arc-reactor / eye anchors
   are measured from the model's emissive-disc geometry (centroids + average
   normals), stored as `palmNormal_L/R` and `reactorNormal`. The rig uses
   those instead of constants tuned for the old model.
4. **Budget**: vertex-cluster decimation (position cells + normal-direction
   buckets, duplicates dropped) brings the geometry to a **120k-triangle
   budget** (94,315 triangles out), and textures are re-encoded to ≤1024²
   WebP (lossless for normal/roughness-metal data maps). Output:
   `public/armour/mark85_parts.glb` (8.4 MB) + `armour_meta.json`.

```bash
python tools/convert_mark85.py            # defaults: source/ → public/armour/
python tools/convert_mark85.py --target-triangles 300000   # higher detail
python tools/convert_mark85.py --target-triangles 0 --texture-size 0  # full res
python backend/main.py convert            # same thing via the backend
```

The processed files are committed, so the tablet never runs the converter.
Decimation trades a little close-range detail for a model a tablet GPU can
actually push at 30 FPS; piece borders can show faint seams at arm's length
(§7).

## 5. Running locally on Android (Termux)

```bash
pkg install nodejs-lts python git
git clone <this project> ironman-ar && cd ironman-ar
npm install
python backend/main.py check        # verifies Python, Node, assets, models
python backend/main.py setup        # (re)downloads models + copies the WASM runtime if missing
python backend/main.py convert      # rebuild mark85_parts.glb from source/ (optional)
npm test                            # headless maths/asset tests (28 checks)
npm run dev -- --hostname 127.0.0.1 # then open http://localhost:3000 in Chrome on the tablet
python backend/main.py serve        # optional: config service on 127.0.0.1:8765
```

Limitations to expect on Termux, stated plainly:

* Next.js does not publish a native Android build of its SWC compiler, so on Termux
  it may fall back to the WebAssembly build. That build does not support Turbopack;
  if `npm run dev` fails, use `npx next dev --webpack`.
* Chrome only allows the camera on `https://` or `http://localhost`. Opening the
  Termux server from another device's LAN IP over plain http will be blocked.
* The hosted HTTPS preview link avoids both problems and is the recommended way to
  use the app on the tablet.

The Python backend is optional. `/api/config` asks `127.0.0.1:8765/config` first
and falls back to built-in defaults in under 0.4 s. Likewise the MediaPipe
`.task` model files are fetched from Google's official model CDN **only** when
the local copies are absent (inference itself always runs on-device); run
`backend/main.py setup` once to make the app fully offline.

---

## 6. Performance (Tab A9: Helio G99, Mali-G57 MC2, 4 GB)

Defaults are conservative: camera 640×480, **pose 18 Hz** (lite model), hands
interleaved on other frames, render capped at **30 FPS**, drawing buffer ≤ 1 MP,
~94k-triangle Mark 85 armour (decimated from ~640k by the converter), ~100 draw
calls (29 pieces × material groups), 1024² WebP textures, no shadows, and fixed
particle pools with no per-frame allocations in the hot loops. **Adaptive quality**
lowers render resolution and pose rate when FPS drops, then raises them again when
there's headroom. The HUD shows render FPS, pose rate and latency, hand latency,
draw calls, resolution and JS heap. **Low** turns off segmentation (no body hiding)
to save GPU readback cost.

---

## 7. Verification status

| Item | Status |
|---|---|
| Mark 85 conversion (dominant-bone split, 29 pieces, 640k→94k triangles, 1.80 m normalisation) | **Implemented + tested** (converter re-run; bounds match three.js skinned bounds of the source scaled to metres; `npm test` loads the result in three.js) |
| Next.js type-gen, TypeScript, production build, server health | **Implemented + tested** in the build sandbox |
| Static export for GitHub Pages (subpath base path; server-only `/api/*` stashed during export) | **Implemented + tested** (export builds; GLB/meta/WASM verified serving under `/App/ar-armour/`) |
| Python backend (check / setup / serve, config validation) | **Implemented + tested** in the build sandbox |
| Tracker maths on synthetic MediaPipe-format frames: median metric depth (2.641 m vs 2.6 m true, and unchanged with one corrupt segment), FRONT facing, lock/confidence | **Tested headlessly (Node, `npm test`)** |
| Rig: rest pose maps exactly for torso/limbs (helmet onto its measured anchor), measured palm normals adopted, zero-length limb cannot NaN a bone | **Tested headlessly (`npm test`)** |
| Previous version additionally: joints on their image rays, FRONT/SIDE/BACK, L/R swap on a mirrored back view, hold-then-invalidate on loss; CPU-skinned posed renders inspected | **Tested headlessly (previous model)** |
| Suit state machine: staggered assembly in ~4.8 s with 28 attachments, detachment, re-triggers ignored mid-sequence | **Tested headlessly** |
| Gestures on synthetic landmarks: raised fist toggles once after 650 ms; repulsor fires at 5.0 s; cancels when released | **Tested headlessly** |
| Live camera, real MediaPipe inference, GPU rendering, body hiding, effects | **Implemented, NOT tested.** The sandbox has no camera or GPU browser |
| Behaviour and FPS on the Galaxy Tab A9 / Android 14 | **Not tested.** Android compatibility is not claimed until you run it on the device |

Known limitations:

* The Mark 85 is decimated for tablet GPUs (~94k of ~640k triangles); up close
  the clustering can show slight faceting and faint seams where pieces meet.
  Re-run the converter with `--target-triangles 0` for full detail on desktop.
* Fingers bend as one hinge per finger group (fist vs open), not per joint.
* Rigid plates around the shoulders can stretch slightly at extreme poses.
* The camera FOV is assumed to be 66° on the long side. This affects depth cues,
  not overlay alignment.
* Back-view detection depends on MediaPipe face visibility and is the least
  reliable part.
* Gestures are made of thresholds tuned on synthetic data; they may need tuning
  in `src/config/defaults.ts` and `src/gestures/gestures.ts` after real-device
  testing.

---

## 8. GitHub Pages deployment

The repo-root workflow `.github/workflows/pages.yml` ("Deploy site + AR Armour
to GitHub Pages") deploys this app as a static export under
`/<repository>/ar-armour/` alongside the Craft apps launcher. It triggers on
pushes to `main` that touch `ar-armour/**` (or the workflow/site/scripts) and
can be run manually from the Actions tab.

- `scripts/build-pages.sh [basePath]` builds the export locally
  (`NEXT_STATIC_EXPORT=1`, `NEXT_PUBLIC_BASE_PATH=<basePath>`, default
  `/App/ar-armour`); the CI job copies `out/` to `_site/ar-armour/`.
- `basePath` prefixes all `_next` assets; files under `public/` are
  referenced through `assetPath()` (`src/config/paths.ts`), so the same build
  works at the origin root locally and under a subpath when hosted.
- The `/api/*` routes are server-only (optional local Python backend), so the
  build script stashes them aside during export and restores them afterwards.
  Hosted, the config fetch 404s and the app uses its built-in defaults — the
  same fallback as running without the backend locally.
- Inference stays on-device; when the `.task` models are not present the
  browser fetches the pinned MediaPipe model files from the fallback URLs
  (see `src/vision/landmarker.ts`).
- Detector confidence thresholds are runtime config (`config.vision` in
  `src/config/defaults.ts`), validated and clamped to [0.05, 0.95] before use.
  The HUD shows p95 inference latency next to the EMA values — watch the p95,
  not the mean, for spikes and thermal throttling on long sessions.

## 9. Attribution

Armour model: **“Iron-Man Mark 85 | Rigged”** by **9A Films / Nihar Arora**
(Sketchfab), licensed **CC-BY-4.0**. Split into pieces, normalised to metres,
decimated and re-textured (WebP) for this project by `tools/convert_mark85.py`;
the untouched source is kept in `source/`. The previous low-poly model
(“Low Poly Iron Man” by aneeqayounas, CC-BY-4.0) is no longer used.
Iron Man is a Marvel character; this is a non-commercial fan/tech demo.

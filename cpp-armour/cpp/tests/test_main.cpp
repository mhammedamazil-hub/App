// Native unit tests for the C++ tracker + OpenCV pipeline.
// Run: cmake -S cpp-armour/cpp -B build && cmake --build build && ./build/armour_tests
#include <cmath>
#include <cstdio>
#include <string>
#include <vector>
#include "armour/cv_pipeline.hpp"
#include "armour/tracker.hpp"

using namespace armour;

static int g_pass = 0, g_fail = 0;
static void check(const char* name, bool ok, const std::string& detail = "") {
  std::printf("%s %s %s\n", ok ? "PASS" : "FAIL", name, detail.c_str());
  if (ok) g_pass++; else g_fail++;
}
static bool finiteF(float v) { return std::isfinite(v); }

// Build a synthetic 21-landmark hand (wrist-relative units) with fingers
// pointing +Y; `curlAmt` 0=straight, 1=fully folded toward +Z.
static std::array<float, 63> synthHand(float curlAmt) {
  std::array<float, 63> lm{};
  auto set = [&](int i, float x, float y, float z) { lm[i * 3] = x; lm[i * 3 + 1] = y; lm[i * 3 + 2] = z; };
  set(0, 0, 0, 0);
  const float mcps[5][2] = {{0.035f, 0.03f}, {0.03f, 0.085f}, {0.01f, 0.095f}, {-0.01f, 0.09f}, {-0.03f, 0.08f}};
  const int base[5] = {1, 5, 9, 13, 17};
  // segment directions rotate from +Y toward +Z as curlAmt grows
  const float a1 = curlAmt * 1.7f, a2 = curlAmt * 3.3f, a3 = curlAmt * 4.5f;
  auto seg = [&](float ang, float len) { return Vec3{0, std::cos(ang) * len, std::sin(ang) * len}; };
  for (int f = 0; f < 5; f++) {
    const int b = base[f];
    const Vec3 m{mcps[f][0], mcps[f][1], 0};
    const Vec3 s1 = seg(a1 * (f == 0 ? 0.4f : 1.0f), 0.04f);
    const Vec3 s2 = seg(a2 * (f == 0 ? 0.4f : 1.0f), 0.035f);
    const Vec3 s3 = seg(a3 * (f == 0 ? 0.4f : 1.0f), 0.03f);
    const Vec3 pip = m + s1, dip = pip + s2, tip = dip + s3;
    set(b, m.x, m.y, m.z);
    set(b + 1, pip.x, pip.y, pip.z);
    set(b + 2, dip.x, dip.y, dip.z);
    set(b + 3, tip.x, tip.y, tip.z);
  }
  return lm;
}

static std::vector<float> synthRest() {
  std::vector<float> rest(jointNames().size() * 3, 0.0f);
  auto set = [&](const char* name, float x, float y, float z) {
    const int i = jointIndex(name);
    rest[i * 3] = x; rest[i * 3 + 1] = y; rest[i * 3 + 2] = z;
  };
  set("hips", 0, 1.02f, 0);
  set("spine", 0, 1.18f, 0);
  set("chest", 0, 1.37f, 0);
  set("neck", 0, 1.52f, 0);
  set("head", 0, 1.66f, 0);
  set("headTop", 0, 1.79f, 0);
  set("shoulder_L", 0.21f, 1.47f, 0); set("elbow_L", 0.28f, 1.19f, 0); set("wrist_L", 0.31f, 0.93f, 0); set("knuckle_L", 0.32f, 0.81f, 0);
  set("shoulder_R", -0.21f, 1.47f, 0); set("elbow_R", -0.28f, 1.19f, 0); set("wrist_R", -0.31f, 0.93f, 0); set("knuckle_R", -0.32f, 0.81f, 0);
  set("hip_L", 0.1f, 1.02f, 0); set("knee_L", 0.12f, 0.55f, 0); set("ankle_L", 0.13f, 0.08f, 0); set("toe_L", 0.13f, 0.03f, 0.16f);
  set("hip_R", -0.1f, 1.02f, 0); set("knee_R", -0.12f, 0.55f, 0); set("ankle_R", -0.13f, 0.08f, 0); set("toe_R", -0.13f, 0.03f, 0.16f);
  return rest;
}

// Synthetic pose in RAW camera coords (person's left at large u). Face
// points are authored in metric lift space and projected through the same
// per-point depth the tracker uses (d = depth + worldZ, depth = 1.2773m
// from the shoulder span below), so lift() recovers them exactly: frontal
// gives ~0 head angles; yawDeg rotates the whole head frame (ears too).
static void synthPoseFull(float yawDeg, std::vector<float>& norm, std::vector<float>& vis,
                          std::vector<float>& world) {
  norm.assign(33 * 3, 0.5f);
  vis.assign(33, 1.0f);
  world.assign(33 * 3, 0.0f);
  auto set = [&](int i, float x, float y) { norm[i * 3] = x; norm[i * 3 + 1] = y; norm[i * 3 + 2] = 0; };
  set(11, 0.58f, 0.35f); set(12, 0.42f, 0.35f);         // shoulders
  set(13, 0.62f, 0.52f); set(14, 0.38f, 0.52f);         // elbows
  set(15, 0.64f, 0.68f); set(16, 0.36f, 0.68f);         // wrists
  set(17, 0.67f, 0.74f); set(19, 0.63f, 0.75f);
  set(18, 0.33f, 0.74f); set(20, 0.37f, 0.75f);
  set(25, 0.56f, 0.62f); set(26, 0.44f, 0.62f);         // hips
  set(27, 0.43f, 0.8f); set(28, 0.57f, 0.8f);           // knees
  set(29, 0.43f, 0.97f); set(30, 0.57f, 0.97f);         // ankles
  set(31, 0.43f, 0.97f); set(32, 0.57f, 0.97f);         // heels
  for (int i = 21; i <= 24; i++) set(i, 0.5f, 0.6f);
  const float focal = 622.8f, depth = 1.2773f, Yc = 0.38f;
  const float th = yawDeg * 3.14159265f / 180.0f, cs = std::cos(th), sn = std::sin(th);
  auto face = [&](int i, float dx, float dy, float wz) {
    const float xr = dx * cs - wz * sn;
    const float wr = dx * sn + wz * cs;
    const float d = depth + wr;
    norm[i * 3] = 0.5f + xr * focal / (1280.0f * d);
    norm[i * 3 + 1] = 0.5f - (Yc + dy) * focal / (720.0f * d);
    norm[i * 3 + 2] = 0;
    world[i * 3] = xr; world[i * 3 + 1] = dy; world[i * 3 + 2] = wr;
  };
  face(2, 0.032f, 0.0f, -0.030f);    // left eye
  face(5, -0.032f, 0.0f, -0.030f);   // right eye
  face(7, 0.042f, 0.0f, 0.0f);       // left ear
  face(8, -0.042f, 0.0f, 0.0f);      // right ear
  face(0, 0.0f, -0.016f, -0.048f);   // nose
  for (int i = 0; i < 33; i++) {
    if (i != 0 && i != 2 && i != 5 && i != 7 && i != 8) {
      world[i * 3] = norm[i * 3];
      world[i * 3 + 1] = norm[i * 3 + 1];
      world[i * 3 + 2] = 0.0f;
    }
  }
}

int main() {
  // One Euro: settles on constant input, clamps derivative spikes (TS parity).
  {
    OneEuro f;
    float v = 0;
    for (int i = 0; i < 60; i++) v = f.filter(1.0f, 1.0f / 60);
    check("one-euro settles on constant input", std::fabs(v - 1.0f) < 0.02, std::to_string(v));
    OneEuro g;
    for (int i = 0; i < 60; i++) g.filter(0.0f, 1.0f / 60);
    const float after = g.filter(100.0f, 1.0f / 240);
    check("one-euro clamps derivative spike", std::fabs(after) < 25.0f, std::to_string(after));
    OneEuro3 f3;
    const Vec3 r = f3.filter({1, 2, 3}, 1.0f / 60);
    check("one-euro3 seeds finite", finiteF(r.x) && finiteF(r.y) && finiteF(r.z));
  }

  // Finger curl: straight hand -> low curl + extended; folded -> high curl.
  {
    const auto straight = synthHand(0.0f);
    std::array<float, 5> prev{0, 0, 0, 0, 0};
    HandFrame hf;
    for (int i = 0; i < 30; i++) hf = fingerCurlFromLandmarks(straight, 1.0f / 60, prev), prev = hf.fingerCurl;
    check("straight hand: index extended, curl low",
          hf.fingerExtended[1] == 1 && hf.fingerCurl[1] < 0.2f,
          "curl=" + std::to_string(hf.fingerCurl[1]));
    const auto folded = synthHand(1.0f);
    std::array<float, 5> prev2{0, 0, 0, 0, 0};
    HandFrame hf2;
    for (int i = 0; i < 60; i++) hf2 = fingerCurlFromLandmarks(folded, 1.0f / 60, prev2), prev2 = hf2.fingerCurl;
    check("folded hand: index curl high", hf2.fingerCurl[1] > 0.5f, "curl=" + std::to_string(hf2.fingerCurl[1]));
    check("folded hand: whole-hand curl high", hf2.curl > 0.4f, "curl=" + std::to_string(hf2.curl));
    HandTracker ht;
    std::vector<float> lm(63);
    for (int i = 0; i < 63; i++) lm[i] = straight[i] + (i % 3 == 0 ? 0.4f : 0.3f);  // offset from wrist
    const HandFrame h3 = ht.update(lm, 1.0f / 60);
    check("hand tracker wraps finger math", h3.valid && finiteF(h3.curl));
  }

  // Pose tracker: frontal pose -> finite joints, near-zero head angles.
  {
    PoseTracker tracker(synthRest(), 1280, 720, 1.047f);
    std::vector<float> norm, vis;
    std::vector<float> world;
    synthPoseFull(0.0f, norm, vis, world);
    PoseFrame fr;
    for (int i = 0; i < 30; i++) fr = tracker.update(norm, vis, world, 1.0f / 60);
    bool finite = fr.valid;
    for (float v : fr.joints) finite = finite && finiteF(v);
    check("pose tracker frontal: valid + finite joints", finite);
    check("pose tracker frontal: head angles near zero",
          std::fabs(fr.headPitchDeg) < 12 && std::fabs(fr.headYawDeg) < 12,
          "pitch=" + std::to_string(fr.headPitchDeg) + " yaw=" + std::to_string(fr.headYawDeg));
    check("pose tracker: lengths sane",
          fr.lengths.size() == 7 && fr.lengths[0] > 0.2f && fr.lengths[0] < 0.8f,
          "shoulderW=" + std::to_string(fr.lengths.empty() ? -1 : fr.lengths[0]));
    check("pose tracker: depth in range", fr.depth > 0.6f && fr.depth < 6.0f, std::to_string(fr.depth));
    // Head turned pose (nose/eyes shifted) -> yaw responds.
    synthPoseFull(35.0f, norm, vis, world);
    for (int i = 0; i < 30; i++) fr = tracker.update(norm, vis, world, 1.0f / 60);
    check("pose tracker: head yaw responds to turned face", std::fabs(fr.headYawDeg) > 10,
          "yaw=" + std::to_string(fr.headYawDeg));
    // Empty input must not crash.
    const PoseFrame empty = tracker.update({}, {}, {}, 1.0f / 60);
    check("pose tracker: empty input safe", !empty.valid);
  }

  // Joint name table sanity (shell contract).
  check("joint names count", jointNames().size() == 22);
  check("joint index lookup", jointIndex("head") == 4 && jointIndex("toe_R") == 21 && jointIndex("nope") == -1);

  // OpenCV pipeline: safe on blank/noise frames without a cascade.
  {
    CvPipeline pipe;
    const bool ready = pipe.init("");
    check("cv pipeline init without cascade is safe", !ready && !pipe.ready());
    std::vector<uint8_t> blank(64 * 64 * 4, 0);
    const FaceBox fb = pipe.processFrame(blank.data(), 64, 64);
    check("cv pipeline blank frame: no face, no crash", !fb.found);
    std::vector<uint8_t> noise(160 * 120 * 4);
    uint32_t s = 12345;
    for (auto& b : noise) { s = s * 1664525u + 1013904223u; b = (uint8_t)(s >> 24); }
    const FaceBox fb2 = pipe.processFrame(noise.data(), 160, 120);
    check("cv pipeline noise frame: finite output", finiteF(fb2.x) && finiteF(fb2.cx));
    std::vector<uint8_t> mask;
    int mw = 0, mh = 0;
    const bool mok = pipe.backgroundMask(noise.data(), 160, 120, mask, mw, mh);
    check("cv pipeline background mask runs", mok && mw == 160 && mh > 0 && (int)mask.size() == mw * mh);
  }

  std::printf("\n%d passed, %d failed\n", g_pass, g_fail);
  return g_fail ? 1 : 0;
}

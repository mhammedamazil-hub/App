#include "armour/tracker.hpp"
#include <algorithm>
#include <cmath>
#include <cstring>

namespace armour {
namespace {

constexpr float kPi = 3.141592653589793f;
constexpr float kHeadPitchLimit = 0.95f;  // ~54 deg, mirrors TS BodyTracker
constexpr float kHeadYawLimit = 1.35f;
constexpr float kHeadRollLimit = 0.7f;

float clamp01(float v) { return clampf(v, 0.0f, 1.0f); }

// --- small quaternion helpers (x,y,z,w), enough for head/torso frames ---
struct Quat {
  float x = 0, y = 0, z = 0, w = 1;
};
Quat qMul(const Quat& a, const Quat& b) {
  return {a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
          a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
          a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
          a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z};
}
Quat qConj(const Quat& q) { return {-q.x, -q.y, -q.z, q.w}; }
Quat qNorm(const Quat& q) {
  const float l = std::sqrt(q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w);
  if (!(l > 1e-12f)) return {0, 0, 0, 1};
  return {q.x / l, q.y / l, q.z / l, q.w / l};
}
Quat qFromAxisAngle(const Vec3& axis, float ang) {
  const float h = ang * 0.5f, s = std::sin(h);
  return {axis.x * s, axis.y * s, axis.z * s, std::cos(h)};
}
// Basis columns (xAxis,yAxis,zAxis) -> quaternion (right-handed, orthonormal input)
Quat qFromBasis(const Vec3& xA, const Vec3& yA, const Vec3& zA) {
  const float m00 = xA.x, m01 = yA.x, m02 = zA.x;
  const float m10 = xA.y, m11 = yA.y, m12 = zA.y;
  const float m20 = xA.z, m21 = yA.z, m22 = zA.z;
  const float tr = m00 + m11 + m22;
  Quat q;
  if (tr > 0) {
    const float s = std::sqrt(tr + 1.0f) * 2;
    q = {(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, 0.25f * s};
  } else if (m00 > m11 && m00 > m22) {
    const float s = std::sqrt(1.0f + m00 - m11 - m22) * 2;
    q = {0.25f * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s};
  } else if (m11 > m22) {
    const float s = std::sqrt(1.0f + m11 - m00 - m22) * 2;
    q = {(m01 + m10) / s, 0.25f * s, (m12 + m21) / s, (m02 - m20) / s};
  } else {
    const float s = std::sqrt(1.0f + m22 - m00 - m11) * 2;
    q = {(m02 + m20) / s, (m12 + m21) / s, 0.25f * s, (m10 - m01) / s};
  }
  return qNorm(q);
}
Quat qFromEulerYXZ(float x, float y, float z) {
  const Quat qx = qFromAxisAngle({1, 0, 0}, x);
  const Quat qy = qFromAxisAngle({0, 1, 0}, y);
  const Quat qz = qFromAxisAngle({0, 0, 1}, z);
  return qNorm(qMul(qy, qMul(qx, qz)));  // three.js Euler 'YXZ': R = Ry*Rx*Rz
}
// Extract YXZ euler (x=pitch, y=yaw, z=roll) from a quaternion.
void qToEulerYXZ(const Quat& qIn, float& ex, float& ey, float& ez) {
  const Quat q = qNorm(qIn);
  const float m02 = 2 * (q.x * q.z + q.y * q.w);
  const float m10 = 2 * (q.x * q.y + q.z * q.w);
  const float m11 = 1 - 2 * (q.x * q.x + q.z * q.z);
  const float m12 = 2 * (q.y * q.z - q.x * q.w);
  const float m22 = 1 - 2 * (q.x * q.x + q.y * q.y);
  ex = std::asin(clampf(-m12, -1.0f, 1.0f));
  ey = std::atan2(m02, m22);
  ez = std::atan2(m10, m11);
}
Quat qSlerp(Quat a, Quat b, float t) {
  a = qNorm(a);
  b = qNorm(b);
  float d = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w;
  if (d < 0) {
    b = {-b.x, -b.y, -b.z, -b.w};
    d = -d;
  }
  if (d > 0.9995f) {
    return qNorm({a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t,
                  a.w + (b.w - a.w) * t});
  }
  const float th = std::acos(clampf(d, -1, 1));
  const float s = std::sin(th);
  const float wa = std::sin((1 - t) * th) / s;
  const float wb = std::sin(t * th) / s;
  return {a.x * wa + b.x * wb, a.y * wa + b.y * wb, a.z * wa + b.z * wb, a.w * wa + b.w * wb};
}
Vec3 qRotate(const Quat& q, const Vec3& v) {
  const Vec3 u{q.x, q.y, q.z};
  const Vec3 uv = cross(u, v);
  const Vec3 uuv = cross(u, uv);
  return v + uv * (2.0f * q.w) + uuv * 2.0f;
}

// MediaPipe pose indices
constexpr int kNose = 0, kEyeL = 2, kEyeR = 5, kEarL = 7, kEarR = 8;
constexpr int kShL = 11, kShR = 12, kElL = 13, kElR = 14, kWrL = 15, kWrR = 16;
constexpr int kPinkL = 17, kPinkR = 18, kIdxL = 19, kIdxR = 20;
constexpr int kHipL = 25, kHipR = 26, kKneeL = 27, kKneeR = 28;
constexpr int kAnkL = 29, kAnkR = 30, kHeelL = 31, kHeelR = 32;

}  // namespace

HandFrame fingerCurlFromLandmarks(const std::array<float, 63>& lm, float dt,
                                  const std::array<float, 5>& prevCurl) {
  HandFrame out;
  // lm is wrist-relative, aspect-corrected (x already scaled by W/H by caller).
  auto P = [&](int i) { return Vec3{lm[i * 3], lm[i * 3 + 1], lm[i * 3 + 2]}; };
  static const int kChains[5][4] = {{1, 2, 3, 4}, {5, 6, 7, 8}, {9, 10, 11, 12}, {13, 14, 15, 16}, {17, 18, 19, 20}};
  const Vec3 wrist = P(0);
  float bend = 0;
  for (int fi = 0; fi < 5; fi++) {
    const int mc = kChains[fi][0], pip = kChains[fi][1], dip = kChains[fi][2], tip = kChains[fi][3];
    const float ratio = length(P(tip) - wrist) / std::max(1e-4f, length(P(mc) - wrist));
    const float b1 = angleBetween(P(mc) - wrist, P(pip) - P(mc));
    const float b2 = angleBetween(P(pip) - P(mc), P(dip) - P(pip));
    const float b3 = angleBetween(P(dip) - P(pip), P(tip) - P(dip));
    const float fb = (b1 + b2 + b3) / 3.0f;
    const float raw = clamp01((fb - 0.5f) / 1.8f);
    const float blend = clampf(0.35f + dt * 2.0f, 0.35f, 0.9f);
    out.fingerCurl[fi] = prevCurl[fi] + (raw - prevCurl[fi]) * blend;
    out.fingerExtended[fi] = (fi == 0 ? ratio > 1.12f : ratio > 1.5f) ? 1 : 0;
    if (fi > 0) bend += b1 + b2 + b3;
  }
  out.curl = clamp01((bend / 4.0f - 0.5f) / 2.6f);
  out.valid = true;
  return out;
}

HandFrame HandTracker::update(const std::vector<float>& lm21, float dt) {
  HandFrame out;
  if (lm21.size() < 63) {
    out.valid = false;
    out.fingerCurl = curl_;
    return out;
  }
  std::array<float, 63> lm{};
  const Vec3 w{lm21[0], lm21[1], lm21[2]};
  for (int i = 0; i < 21; i++) {
    lm[i * 3] = lm21[i * 3] - w.x;
    lm[i * 3 + 1] = lm21[i * 3 + 1] - w.y;
    lm[i * 3 + 2] = lm21[i * 3 + 2] - w.z;
  }
  out = fingerCurlFromLandmarks(lm, dt, curl_);
  curl_ = out.fingerCurl;
  out.curl = fistFilter_.filter(out.curl, dt);
  return out;
}

PoseTracker::PoseTracker(const std::vector<float>& restJoints, int imageW, int imageH, float fovYRad)
    : imgW_(std::max(16, imageW)), imgH_(std::max(16, imageH)) {
  focalPx_ = (imgH_ * 0.5f) / std::tan(std::max(0.05f, fovYRad) * 0.5f);
  const int n = (int)jointNames().size();
  rest_.assign(n, Vec3{});
  for (int i = 0; i < n && i * 3 + 2 < (int)restJoints.size(); i++)
    rest_[i] = {restJoints[i * 3], restJoints[i * 3 + 1], restJoints[i * 3 + 2]};
  const int iSL = jointIndex("shoulder_L"), iSR = jointIndex("shoulder_R");
  if (iSL >= 0 && iSR >= 0) {
    const float span = length(rest_[iSL] - rest_[iSR]);
    if (span > 0.05f) restShoulderW_ = span;
  }
  smoothed_ = rest_;
  lastGood_ = rest_;
}

PoseFrame PoseTracker::update(const std::vector<float>& normLm, const std::vector<float>& vis,
                              const std::vector<float>& worldLm, float dt) {
  PoseFrame frame;
  const int n = (int)jointNames().size();
  auto J = [&](const char* name) { return jointIndex(name); };
  if (normLm.size() < 99 || vis.size() < 33) {
    frame.valid = false;
    frame.joints.assign(n * 3, 0.0f);
    for (int i = 0; i < n; i++) {
      frame.joints[i * 3] = smoothed_[i].x;
      frame.joints[i * 3 + 1] = smoothed_[i].y;
      frame.joints[i * 3 + 2] = smoothed_[i].z;
    }
    frame.lengths = {restShoulderW_, 0.36f, 0.55f, 0.3f, 0.28f, 0.42f, 0.42f};
    frame.bodyScale = bodyScale_;
    frame.depth = depth_;
    frame.headQuat = {headQuat_[0], headQuat_[1], headQuat_[2], headQuat_[3]};
    return frame;
  }
  const bool haveWorld = worldLm.size() >= 99;
  dt = clampf(dt, 1e-4f, 0.25f);

  auto lm2 = [&](int i) { return Vec3{normLm[i * 3], normLm[i * 3 + 1], normLm[i * 3 + 2]}; };
  auto lmV = [&](int i) { return vis[i]; };

  // Depth from apparent shoulder span (same idea as TS tracker.depth).
  {
    const Vec3 a = lm2(kShL), b = lm2(kShR);
    const float spanPx = std::hypot((a.x - b.x) * imgW_, (a.y - b.y) * imgH_);
    if (spanPx > 20 && lmV(kShL) > 0.3f && lmV(kShR) > 0.3f) {
      const float measured = clampf(focalPx_ * restShoulderW_ / spanPx, 0.7f, 6.0f);
      if (!headInit_) {
        depth_ = measured;
      } else {
        const float prev = depth_;
        depth_ += (measured - depth_) * (1.0f - std::exp(-dt * 2.0f));
        const float maxDelta = prev * 0.45f * dt + 0.02f;  // bound jumps (TS parity)
        depth_ = clampf(depth_, prev - maxDelta, prev + maxDelta);
      }
    }
  }

  // Lift a normalised landmark into rig-frame metres: x = person's left,
  // y up, z forward (out of chest). Landmarks arrive in RAW camera image
  // coordinates (unmirrored): the person's left side is at large image-x,
  // hence X = (u - 0.5); the shell mirrors only the display (CSS/canvas),
  // matching the shipped TS tracker. Z from world landmarks (metric,
  // hip-centred) negated (world +z is away from the camera in this API).
  auto lift = [&](int i) {
    const Vec3 p = lm2(i);
    const float wz = haveWorld ? worldLm[i * 3 + 2] : 0.0f;
    const float d = std::max(0.25f, depth_ + wz);
    return Vec3{(p.x - 0.5f) * imgW_ / focalPx_ * d, (0.5f - p.y) * imgH_ / focalPx_ * d, -wz};
  };

  std::array<Vec3, 33> rawPt{};
  for (int i = 0; i < 33; i++) rawPt[i] = lift(i);

  // Raw named joints.
  std::array<Vec3, 22> raw{};
  std::array<float, 22> rawVis{};
  auto setJ = [&](const char* name, const Vec3& v, float visv) {
    const int i = J(name);
    if (i >= 0) {
      raw[i] = v;
      rawVis[i] = visv;
    }
  };
  setJ("shoulder_L", rawPt[kShL], lmV(kShL));
  setJ("elbow_L", rawPt[kElL], lmV(kElL));
  setJ("wrist_L", rawPt[kWrL], lmV(kWrL));
  setJ("shoulder_R", rawPt[kShR], lmV(kShR));
  setJ("elbow_R", rawPt[kElR], lmV(kElR));
  setJ("wrist_R", rawPt[kWrR], lmV(kWrR));
  setJ("hip_L", rawPt[kHipL], lmV(kHipL));
  setJ("knee_L", rawPt[kKneeL], lmV(kKneeL));
  setJ("ankle_L", rawPt[kAnkL], lmV(kAnkL));
  setJ("hip_R", rawPt[kHipR], lmV(kHipR));
  setJ("knee_R", rawPt[kKneeR], lmV(kKneeR));
  setJ("ankle_R", rawPt[kAnkR], lmV(kAnkR));
  const Vec3 hips = (rawPt[kHipL] + rawPt[kHipR]) * 0.5f;
  const Vec3 shMid = (rawPt[kShL] + rawPt[kShR]) * 0.5f;
  setJ("hips", hips, std::min(lmV(kHipL), lmV(kHipR)));
  setJ("spine", lerpVec(hips, shMid, 0.35f), 0.9f);
  setJ("chest", lerpVec(hips, shMid, 0.7f), 0.9f);
  setJ("neck", lerpVec(hips, shMid, 0.95f), 0.9f);
  const float earVis = std::min(lmV(kEarL), lmV(kEarR));
  const Vec3 earMid = (rawPt[kEarL] + rawPt[kEarR]) * 0.5f;
  Vec3 headPos = earMid;
  if (earVis <= 0.2f) {
    // Kinematic fallback: above the neck along the torso up direction.
    const Vec3 up = normalizeOr(shMid - hips, {0, 1, 0});
    headPos = raw[J("neck")] + up * (0.24f * bodyScale_);
  }
  setJ("head", headPos, earVis);
  const Vec3 torsoUp = normalizeOr(shMid - hips, {0, 1, 0});
  setJ("headTop", headPos + torsoUp * (0.13f * bodyScale_), 0.5f);
  setJ("knuckle_L", (rawPt[kPinkL] + rawPt[kIdxL]) * 0.5f, std::min(lmV(kPinkL), lmV(kIdxL)));
  setJ("knuckle_R", (rawPt[kPinkR] + rawPt[kIdxR]) * 0.5f, std::min(lmV(kPinkR), lmV(kIdxR)));
  auto toeOf = [&](int ank, int heel) {
    const Vec3 fwd = rawPt[ank] - rawPt[heel];
    const Vec3 flat{fwd.x, 0, fwd.z};
    const Vec3 dir = normalizeOr(flat, {0, 0, 1});
    return rawPt[ank] + dir * (0.15f * bodyScale_) + Vec3{0, -0.02f, 0};
  };
  setJ("toe_L", toeOf(kAnkL, kHeelL), lmV(kAnkL));
  setJ("toe_R", toeOf(kAnkR, kHeelR), lmV(kAnkR));

  // Smoothing with visibility latch (hold last good through dropouts).
  for (int i = 0; i < n; i++) {
    const bool see = rawVis[i] >= 0.35f || !seen_[i];
    if (see) {
      smoothed_[i] = filters_[i].filter(raw[i], dt);
      lastGood_[i] = smoothed_[i];
      seen_[i] = true;
      holdFrames_[i] = 0;
    } else {
      smoothed_[i] = lastGood_[i];
      holdFrames_[i]++;
    }
  }

  // Torso frame quaternion (for head-relative maths), TS basis order.
  const Vec3 sL = smoothed_[J("shoulder_L")], sR = smoothed_[J("shoulder_R")];
  const Vec3 sMidS = (sL + sR) * 0.5f;
  Vec3 vx = normalizeOr(sL - sR, {1, 0, 0});
  Vec3 vy = normalizeOr(sMidS - smoothed_[J("hips")], {0, 1, 0});
  Vec3 vz = normalizeOr(cross(vx, vy), {0, 0, 1});
  vy = cross(vz, vx);
  const Quat qT = qFromBasis(vx, vy, vz);
  const Quat qTi = qConj(qT);

  // Head orientation from face landmarks (port of TS head frame block).
  float yawDeg = 0, pitchDeg = 0, rollDeg = 0;
  Quat headTarget = qT;
  const float eyeVis = std::min(lmV(kEyeL), lmV(kEyeR));
  bool usedFace = false;
  if (earVis > 0.4f && eyeVis > 0.4f) {  // TS gate: ears + eyes both visible
    const Vec3 eL = rawPt[kEarL], eR = rawPt[kEarR];
    const Vec3 eyeMid = (rawPt[kEyeL] + rawPt[kEyeR]) * 0.5f;
    const Vec3 hx = normalizeOr(eL - eR, vx);
    Vec3 hz = eyeMid - (eL + eR) * 0.5f;
    hz = hz - hx * dot(hz, hx);
    if (lengthSq(hz) > 1e-8f) {
      hz = normalizeOr(hz, vz);
      const Vec3 hy = cross(hz, hx);
      const Quat qH = qFromBasis(hx, hy, hz);
      Quat rel = qMul(qTi, qH);  // TS: q2.premultiply(qTi) -> qTi * qH
      float ex, ey, ez2;
      qToEulerYXZ(rel, ex, ey, ez2);
      ex = clampf(ex, -kHeadPitchLimit, kHeadPitchLimit);
      ey = clampf(ey, -kHeadYawLimit, kHeadYawLimit);
      ez2 = clampf(ez2, -kHeadRollLimit, kHeadRollLimit);
      pitchDeg = ex * 180.0f / kPi;
      yawDeg = ey * 180.0f / kPi;
      rollDeg = ez2 * 180.0f / kPi;
      rel = qFromEulerYXZ(ex, ey, ez2);
      headTarget = qNorm(qMul(qT, rel));
      usedFace = true;
    }
  }
  if (!usedFace) {
    float ex, ey, ez2;
    qToEulerYXZ(qMul(qTi, headTarget), ex, ey, ez2);
    pitchDeg = ex * 180.0f / kPi;
    yawDeg = ey * 180.0f / kPi;
    rollDeg = ez2 * 180.0f / kPi;
  }
  {
    const Quat cur{headQuat_[0], headQuat_[1], headQuat_[2], headQuat_[3]};
    const float t = headInit_ ? (1.0f - std::exp(-dt * 14.0f)) : 1.0f;
    const Quat next = qSlerp(cur, headTarget, t);
    headQuat_ = {next.x, next.y, next.z, next.w};
    headInit_ = true;
  }

  // Metric ear span from world landmarks (view-angle independent, TS parity).
  if (haveWorld && earVis > 0.5f) {
    const Vec3 a{worldLm[kEarL * 3], worldLm[kEarL * 3 + 1], worldLm[kEarL * 3 + 2]};
    const Vec3 b{worldLm[kEarR * 3], worldLm[kEarR * 3 + 1], worldLm[kEarR * 3 + 2]};
    const float span = length(a - b);
    if (span > 0.05f && span < 0.4f) {
      headSpanM_ += (span - headSpanM_) * (1.0f - std::exp(-dt / 1.2f));
      headSpanValid_ = true;
    }
  }

  // Lengths + body scale from smoothed joints.
  auto sj = [&](const char* name) { return smoothed_[J(name)]; };
  const float shoulderW = length(sL - sR);
  const float hipW = length(sj("hip_L") - sj("hip_R"));
  const float torso = length(sj("neck") - sj("hips"));
  const float upperArm = length(sL - sj("elbow_L"));
  const float foreArm = length(sj("elbow_L") - sj("wrist_L"));
  const float thigh = length(sj("hip_L") - sj("knee_L"));
  const float shin = length(sj("knee_L") - sj("ankle_L"));
  if (shoulderW > 0.05f) {
    const float target = clampf(shoulderW / restShoulderW_, 0.5f, 1.8f);
    bodyScale_ += (target - bodyScale_) * (1.0f - std::exp(-dt * 3.0f));
  }

  // Ground shift: lowest ankle to y=0.02 (rig rest frame has feet at 0).
  const float groundY = std::min(smoothed_[J("ankle_L")].y, smoothed_[J("ankle_R")].y);
  const float shiftY = 0.02f - groundY;

  frame.joints.assign(n * 3, 0.0f);
  for (int i = 0; i < n; i++) {
    frame.joints[i * 3] = smoothed_[i].x;
    frame.joints[i * 3 + 1] = smoothed_[i].y + shiftY;
    frame.joints[i * 3 + 2] = smoothed_[i].z;
  }
  frame.lengths = {shoulderW, hipW, torso, upperArm, foreArm, thigh, shin};
  frame.bodyScale = bodyScale_;
  frame.depth = depth_;
  frame.headQuat = {headQuat_[0], headQuat_[1], headQuat_[2], headQuat_[3]};
  frame.headYawDeg = yawDeg;
  frame.headPitchDeg = pitchDeg;
  frame.headRollDeg = rollDeg;
  frame.headSpanM = headSpanM_;
  frame.headSpanValid = headSpanValid_;
  const float coreVis = (lmV(kShL) + lmV(kShR) + lmV(kHipL) + lmV(kHipR)) * 0.25f;
  frame.confidence = clamp01(coreVis);
  frame.valid = coreVis > 0.15f || shoulderW > 0.05f;
  return frame;
}

}  // namespace armour

#pragma once
#include <array>
#include <string>
#include <vector>
#include "armour/one_euro.hpp"

namespace armour {

// Named joints shared with the web shell (same order on both sides), values
// in metres in camera space (x right, y up, z away from camera).
inline const std::vector<const char*>& jointNames() {
  static const std::vector<const char*> names = {
      "hips",     "spine",      "chest",     "neck",       "head",       "headTop",
      "shoulder_L", "elbow_L",  "wrist_L",   "knuckle_L",  "shoulder_R", "elbow_R",
      "wrist_R",  "knuckle_R",  "hip_L",     "knee_L",     "ankle_L",    "toe_L",
      "hip_R",    "knee_R",     "ankle_R",   "toe_R"};
  return names;
}
inline int jointIndex(const char* name) {
  const auto& n = jointNames();
  for (int i = 0; i < (int)n.size(); i++)
    if (std::string(n[i]) == name) return i;
  return -1;
}

struct PoseFrame {
  std::vector<float> joints;  // flat xyz per jointNames() order, smoothed metric
  std::vector<float> lengths; // [shoulderW, hipW, torso, upperArm, foreArm, thigh, shin]
  float bodyScale = 1.0f;
  float depth = 2.5f;
  std::array<float, 4> headQuat{0, 0, 0, 1};  // x,y,z,w
  float headYawDeg = 0, headPitchDeg = 0, headRollDeg = 0;
  float headSpanM = 0.155f;
  bool headSpanValid = false;
  bool valid = false;
  float confidence = 0;
};

struct HandFrame {
  std::array<float, 5> fingerCurl{0, 0, 0, 0, 0};       // thumb..pinky
  std::array<int, 5> fingerExtended{1, 1, 1, 1, 1};
  float curl = 0;                                        // whole-hand fist amount
  bool valid = false;
};

// Per-finger curl from 21 MediaPipe hand landmarks (normalised image coords,
// x/y pixels-corrected by the caller via aspect). Pure function, unit-tested.
HandFrame fingerCurlFromLandmarks(const std::array<float, 63>& lm, float dt,
                                  const std::array<float, 5>& prevCurl);

// Stateful pose tracker: normalised MediaPipe pose (33 lm) + visibility ->
// smoothed metric joints for the named joint set, head orientation quaternion
// (same convention as the TS BodyTracker), finger-independent lengths.
class PoseTracker {
 public:
  // restJoints: flat xyz in jointNames() order (from armour_meta.json).
  PoseTracker(const std::vector<float>& restJoints, int imageW, int imageH, float fovYRad);
  PoseFrame update(const std::vector<float>& normLm, const std::vector<float>& vis,
                   const std::vector<float>& worldLm, float dt);

 private:
  std::vector<Vec3> rest_;
  int imgW_, imgH_;
  float focalPx_;
  float restShoulderW_ = 0.45f;
  std::array<OneEuro3, 22> filters_;
  std::array<int, 22> holdFrames_{};
  std::array<Vec3, 22> lastGood_{};
  std::array<Vec3, 22> smoothed_{};
  std::array<bool, 22> seen_{};
  float depth_ = 2.5f;
  float headSpanM_ = 0.155f;
  bool headSpanValid_ = false;
  std::array<float, 4> headQuat_{0, 0, 0, 1};
  bool headInit_ = false;
  float bodyScale_ = 1.0f;
};

// Stateful per-hand tracker (curl smoothing).
class HandTracker {
 public:
  HandTracker() = default;
  HandFrame update(const std::vector<float>& lm21, float dt);  // normalised xyz interleaved

 private:
  std::array<float, 5> curl_{0, 0, 0, 0, 0};
  OneEuro fistFilter_;
};

}  // namespace armour

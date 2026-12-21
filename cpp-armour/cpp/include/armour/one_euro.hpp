#pragma once
#include <cmath>

// One Euro filter (Casiez et al. 2012): low jitter at rest, low lag when
// moving. Faithful port of ar-armour/src/tracking/oneEuro.ts (same clamps so
// behaviour matches the shipped TypeScript tracker).

namespace armour {

inline float clampf(float v, float lo, float hi) { return v < lo ? lo : (v > hi ? hi : v); }

constexpr float kMaxDerivative = 25.0f;       // units/second the filter believes
constexpr float kMinDt = 1.0f / 240.0f;       // ~240 Hz floor for derivative dt

inline float smoothingFactor(float cutoff, float dt) {
  const float tau = 1.0f / (2.0f * 3.141592653589793f * cutoff);
  return 1.0f / (1.0f + tau / dt);
}

class OneEuro {
 public:
  float minCutoff = 1.2f;
  float beta = 0.5f;
  float dCutoff = 1.0f;

  OneEuro() = default;
  OneEuro(float minCutoff_, float beta_, float dCutoff_) : minCutoff(minCutoff_), beta(beta_), dCutoff(dCutoff_) {}

  void reset() { ready_ = false; }
  float value() const { return x_; }

  float approach(float target, float dt, float rate) {
    if (!ready_ || !std::isfinite(x_)) {
      ready_ = true;
      x_ = target;
      dx_ = 0;
      return x_;
    }
    const float step = dt < kMinDt ? kMinDt : dt;
    x_ += (target - x_) * (1.0f - std::exp(-step * rate));
    dx_ = 0;
    return x_;
  }

  float filter(float value, float dt) {
    if (!ready_ || !std::isfinite(x_)) {
      ready_ = true;
      x_ = value;
      dx_ = 0;
      return value;
    }
    const float step = dt < kMinDt ? kMinDt : dt;
    const float derivative = clampf((value - x_) / step, -kMaxDerivative, kMaxDerivative);
    dx_ += smoothingFactor(dCutoff, step) * (derivative - dx_);
    const float cutoff = minCutoff + beta * std::fabs(dx_);
    x_ += smoothingFactor(cutoff, step) * (value - x_);
    return x_;
  }

 private:
  float x_ = 0;
  float dx_ = 0;
  bool ready_ = false;
};

struct Vec3 {
  float x = 0, y = 0, z = 0;
  Vec3() = default;
  Vec3(float x_, float y_, float z_) : x(x_), y(y_), z(z_) {}
  Vec3 operator+(const Vec3& o) const { return {x + o.x, y + o.y, z + o.z}; }
  Vec3 operator-(const Vec3& o) const { return {x - o.x, y - o.y, z - o.z}; }
  Vec3 operator*(float s) const { return {x * s, y * s, z * s}; }
  Vec3 operator/(float s) const { return {x / s, y / s, z / s}; }
};

inline float dot(const Vec3& a, const Vec3& b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
inline Vec3 cross(const Vec3& a, const Vec3& b) {
  return {a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x};
}
inline float length(const Vec3& a) { return std::sqrt(dot(a, a)); }
inline float lengthSq(const Vec3& a) { return dot(a, a); }
inline Vec3 normalizeOr(const Vec3& a, const Vec3& fallback) {
  const float l = length(a);
  if (!(l > 1e-9f) || !std::isfinite(l)) return fallback;
  return a / l;
}
inline Vec3 lerpVec(const Vec3& a, const Vec3& b, float t) { return a + (b - a) * t; }
inline float angleBetween(const Vec3& a, const Vec3& b) {
  const float d = clampf(dot(a, b) / (length(a) * length(b) + 1e-12f), -1.0f, 1.0f);
  return std::acos(d);
}

class OneEuro3 {
 public:
  OneEuro3() = default;
  OneEuro3(float minCutoff, float beta, float dCutoff) { setTuning(minCutoff, beta, dCutoff); }

  void reset() {
    fx_.reset();
    fy_.reset();
    fz_.reset();
  }
  void setTuning(float minCutoff, float beta, float dCutoff = 1.0f) {
    fx_.minCutoff = minCutoff; fx_.beta = beta; fx_.dCutoff = dCutoff;
    fy_.minCutoff = minCutoff; fy_.beta = beta; fy_.dCutoff = dCutoff;
    fz_.minCutoff = minCutoff; fz_.beta = beta; fz_.dCutoff = dCutoff;
  }
  Vec3 filter(const Vec3& v, float dt) {
    return {fx_.filter(v.x, dt), fy_.filter(v.y, dt), fz_.filter(v.z, dt)};
  }
  Vec3 approach(const Vec3& target, float dt, float rate) {
    return {fx_.approach(target.x, dt, rate), fy_.approach(target.y, dt, rate),
            fz_.approach(target.z, dt, rate)};
  }

 private:
  OneEuro fx_, fy_, fz_;
};

}  // namespace armour

// Emscripten bindings: exposes the C++ tracker + OpenCV pipeline to the web
// shell (cpp-armour/web/main.ts). Compiled only for the WASM build.
#ifdef __EMSCRIPTEN__
#include <emscripten/bind.h>
#include "armour/cv_pipeline.hpp"
#include "armour/tracker.hpp"

using namespace emscripten;
using namespace armour;

namespace {

std::vector<float> handCurlVec(const HandFrame& f) { return {f.fingerCurl.begin(), f.fingerCurl.end()}; }
std::vector<int> handExtVec(const HandFrame& f) { return {f.fingerExtended.begin(), f.fingerExtended.end()}; }
std::vector<float> quatVec(const PoseFrame& f) {
  return {f.headQuat[0], f.headQuat[1], f.headQuat[2], f.headQuat[3]};
}

std::vector<float> toFloatVec(const val& v) {
  std::vector<float> out;
  if (v.isUndefined() || v.isNull()) return out;
  const unsigned n = v["length"].as<unsigned>();
  out.reserve(n);
  for (unsigned i = 0; i < n; ++i) out.push_back(v[i].as<float>());
  return out;
}

std::vector<uint8_t> toByteVec(const val& v) {
  std::vector<uint8_t> out;
  if (v.isUndefined() || v.isNull()) return out;
  const unsigned n = v["length"].as<unsigned>();
  out.reserve(n);
  for (unsigned i = 0; i < n; ++i) out.push_back(v[i].as<uint8_t>());
  return out;
}

PoseFrame poseUpdate(PoseTracker& self, const val& norm, const val& vis, const val& world, float dt) {
  return self.update(toFloatVec(norm), toFloatVec(vis), toFloatVec(world), dt);
}

HandFrame handUpdate(HandTracker& self, const val& lm, float dt) {
  return self.update(toFloatVec(lm), dt);
}

FaceBox cvProcess(CvPipeline& self, const val& rgbaV, int w, int h) {
  if (w <= 0 || h <= 0) return FaceBox{};
  const std::vector<uint8_t> rgba = toByteVec(rgbaV);
  if ((int)rgba.size() < w * h * 4) return FaceBox{};
  return self.processFrame(rgba.data(), w, h);
}

}  // namespace

EMSCRIPTEN_BINDINGS(cpp_armour) {
  register_vector<float>("FloatVector");
  register_vector<std::string>("StringVector");
  register_vector<int>("IntVector");
  register_vector<uint8_t>("ByteVector");

  class_<PoseFrame>("PoseFrame")
      .property("joints", &PoseFrame::joints)
      .property("lengths", &PoseFrame::lengths)
      .property("bodyScale", &PoseFrame::bodyScale)
      .property("depth", &PoseFrame::depth)
      .function("headQuat", &quatVec)
      .property("headYawDeg", &PoseFrame::headYawDeg)
      .property("headPitchDeg", &PoseFrame::headPitchDeg)
      .property("headRollDeg", &PoseFrame::headRollDeg)
      .property("headSpanM", &PoseFrame::headSpanM)
      .property("headSpanValid", &PoseFrame::headSpanValid)
      .property("valid", &PoseFrame::valid)
      .property("confidence", &PoseFrame::confidence);

  class_<PoseTracker>("PoseTracker").function("update", &poseUpdate);

  class_<HandFrame>("HandFrame")
      .function("fingerCurl", &handCurlVec)
      .function("fingerExtended", &handExtVec)
      .property("curl", &HandFrame::curl)
      .property("valid", &HandFrame::valid);

  class_<HandTracker>("HandTracker")
      .constructor<>()
      .function("update", &handUpdate);

  class_<FaceBox>("FaceBox")
      .property("found", &FaceBox::found)
      .property("x", &FaceBox::x)
      .property("y", &FaceBox::y)
      .property("w", &FaceBox::w)
      .property("h", &FaceBox::h)
      .property("cx", &FaceBox::cx)
      .property("cy", &FaceBox::cy);

  class_<CvPipeline>("CvPipeline")
      .constructor<>()
      .function("init", &CvPipeline::init)
      .function("ready", &CvPipeline::ready)
      .function("processFrame", &cvProcess);

  function("createPoseTracker",
           +[](const val& rest, int w, int h, float fov) {
             return new PoseTracker(toFloatVec(rest), w, h, fov);
           },
           return_value_policy::take_ownership());

  function("version", +[]() { return std::string("cpp-armour 1.0 (OpenCV + C++ tracker, Emscripten)"); });
  function("jointNames", +[]() {
    std::vector<std::string> out;
    for (auto* n : jointNames()) out.emplace_back(n);
    return out;
  });
}

#endif  // __EMSCRIPTEN__

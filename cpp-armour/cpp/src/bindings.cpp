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

FaceBox cvProcess(CvPipeline& self, const std::vector<uint8_t>& rgba, int w, int h) {
  if (w <= 0 || h <= 0 || (int)rgba.size() < w * h * 4) return FaceBox{};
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

  class_<PoseTracker>("PoseTracker")
      .constructor<const std::vector<float>&, int, int, float>("restJoints", "imageW", "imageH", "fovYRad")
      .function("update", &PoseTracker::update);

  class_<HandFrame>("HandFrame")
      .function("fingerCurl", &handCurlVec)
      .function("fingerExtended", &handExtVec)
      .property("curl", &HandFrame::curl)
      .property("valid", &HandFrame::valid);

  class_<HandTracker>("HandTracker")
      .constructor<>()
      .function("update", &HandTracker::update);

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

  function("version", +[]() { return std::string("cpp-armour 1.0 (OpenCV + C++ tracker, Emscripten)"); });
  function("jointNames", +[]() {
    std::vector<std::string> out;
    for (auto* n : jointNames()) out.emplace_back(n);
    return out;
  });
}

#endif  // __EMSCRIPTEN__

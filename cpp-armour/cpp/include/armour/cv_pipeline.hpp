#pragma once
#include <cstdint>
#include <string>
#include <vector>
#include <opencv2/core.hpp>
#include <opencv2/objdetect.hpp>
#include <opencv2/video/background_segm.hpp>

namespace armour {

struct FaceBox {
  bool found = false;
  float x = 0, y = 0, w = 0, h = 0;  // normalised 0..1, top-left origin
  float cx = 0, cy = 0;              // centre, normalised
};

// OpenCV stage of the pipeline (the browser-side C++): RGBA frame ->
// grey -> equalise -> Haar face detect, with Lucas-Kanade tracking of the
// face box between detections so the head anchor stays smooth when the
// detector drops a frame. Also a MOG2 background mask for the erase-me
// fallback. Everything is downscaled first (real-time budget rule:
// never run detectors at full camera resolution).
class CvPipeline {
 public:
  CvPipeline() = default;
  // cascadePath may be empty (detector disabled, LK-only/no-op safe).
  bool init(const std::string& cascadePath);
  bool ready() const { return ready_; }

  // rgba: packed RGBA8, row-major, length >= w*h*4. Returns normalised box.
  FaceBox processFrame(const uint8_t* rgba, int w, int h);

  // Foreground mask (255 = person) downscaled to outW x outH. False if the
  // background model is unavailable. outMask resized to outW*outH.
  bool backgroundMask(const uint8_t* rgba, int w, int h, std::vector<uint8_t>& outMask,
                      int& outW, int& outH);

 private:
  cv::CascadeClassifier cascade_;
  bool ready_ = false;
  cv::Ptr<cv::BackgroundSubtractorMOG2> bg_;
  cv::Mat prevGray_;
  cv::Rect prevBox_;
  bool hasPrev_ = false;
  float prevScale_ = 1.0f;  // downscale factor used for prevGray_
};

}  // namespace armour

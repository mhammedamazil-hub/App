#include "armour/cv_pipeline.hpp"
#include <algorithm>
#include <cmath>
#include <opencv2/imgproc.hpp>
#include <opencv2/video/tracking.hpp>

namespace armour {

bool CvPipeline::init(const std::string& cascadePath) {
  ready_ = false;
  if (!cascadePath.empty()) {
    try {
      ready_ = cascade_.load(cascadePath);
    } catch (...) {
      ready_ = false;
    }
  }
  bg_ = cv::createBackgroundSubtractorMOG2(300, 16.0, false);
  hasPrev_ = false;
  return ready_;
}

namespace {
cv::Mat toGrayDownscaled(const uint8_t* rgba, int w, int h, float& scale) {
  cv::Mat src(h, w, CV_8UC4, const_cast<uint8_t*>(rgba));
  cv::Mat gray;
  cv::cvtColor(src, gray, cv::COLOR_RGBA2GRAY);  // browser frames are RGBA (not BGR)
  scale = 1.0f;
  const int kMaxDim = 640;
  if (std::max(w, h) > kMaxDim) {
    scale = (float)kMaxDim / (float)std::max(w, h);
    cv::Mat resized;
    cv::resize(gray, resized, cv::Size(), scale, scale, cv::INTER_AREA);
    gray = resized;
  }
  return gray;
}
}  // namespace

FaceBox CvPipeline::processFrame(const uint8_t* rgba, int w, int h) {
  FaceBox out;
  if (!rgba || w <= 0 || h <= 0) return out;
  float scale = 1.0f;
  cv::Mat gray = toGrayDownscaled(rgba, w, h, scale);
  if (gray.empty()) return out;
  const int gw = gray.cols, gh = gray.rows;

  cv::Rect best;
  bool detected = false;
  if (ready_) {
    cv::Mat eq;
    cv::equalizeHist(gray, eq);  // preprocessing: flatten illumination before detection
    std::vector<cv::Rect> rects;
    const int minSize = std::max(24, std::min(gw, gh) / 6);
    cascade_.detectMultiScale(eq, rects, 1.1, 4, 0, cv::Size(minSize, minSize));
    float bestArea = -1;
    for (const auto& r : rects) {
      const float area = (float)r.area();
      if (area > bestArea) {
        bestArea = area;
        best = r;
        detected = true;
      }
    }
  }

  // Lucas-Kanade carry: track the previous box centre/corner points so a
  // missed detection does not drop the head anchor for a frame.
  if (!detected && hasPrev_ && !prevGray_.empty() && prevBox_.width > 0 &&
      prevGray_.size() == gray.size()) {
    std::vector<cv::Point2f> prevPts = {
        cv::Point2f((float)prevBox_.x, (float)prevBox_.y),
        cv::Point2f((float)(prevBox_.x + prevBox_.width), (float)prevBox_.y),
        cv::Point2f((float)prevBox_.x, (float)(prevBox_.y + prevBox_.height)),
        cv::Point2f((float)(prevBox_.x + prevBox_.width), (float)(prevBox_.y + prevBox_.height)),
        cv::Point2f(prevBox_.x + prevBox_.width * 0.5f, prevBox_.y + prevBox_.height * 0.5f)};
    std::vector<cv::Point2f> nextPts;
    std::vector<uint8_t> status;
    std::vector<float> err;
    cv::calcOpticalFlowPyrLK(prevGray_, gray, prevPts, nextPts, status, err,
                             cv::Size(21, 21), 3,
                             cv::TermCriteria(cv::TermCriteria::COUNT | cv::TermCriteria::EPS, 30, 0.01));
    int ok = 0;
    for (uint8_t s : status) ok += s ? 1 : 0;
    if (ok >= 3 && (int)nextPts.size() == 5) {
      float minX = 1e9f, minY = 1e9f, maxX = -1e9f, maxY = -1e9f;
      for (int i = 0; i < 4; i++) {
        if (!status[i]) continue;
        minX = std::min(minX, nextPts[i].x);
        minY = std::min(minY, nextPts[i].y);
        maxX = std::max(maxX, nextPts[i].x);
        maxY = std::max(maxY, nextPts[i].y);
      }
      if (maxX > minX && maxY > minY) {
        best = cv::Rect((int)minX, (int)minY, (int)(maxX - minX), (int)(maxY - minY));
        detected = true;
      }
    }
  }

  prevGray_ = gray.clone();
  prevScale_ = scale;
  if (detected) {
    prevBox_ = best;
    hasPrev_ = true;
    out.found = true;
    out.x = std::max(0.0f, best.x / (float)gw);
    out.y = std::max(0.0f, best.y / (float)gh);
    out.w = std::min(1.0f, best.width / (float)gw);
    out.h = std::min(1.0f, best.height / (float)gh);
    out.cx = out.x + out.w * 0.5f;
    out.cy = out.y + out.h * 0.5f;
  } else {
    hasPrev_ = false;
  }
  return out;
}

bool CvPipeline::backgroundMask(const uint8_t* rgba, int w, int h, std::vector<uint8_t>& outMask,
                                int& outW, int& outH) {
  outMask.clear();
  outW = outH = 0;
  if (!rgba || w <= 0 || h <= 0 || !bg_) return false;
  float scale = 1.0f;
  cv::Mat gray = toGrayDownscaled(rgba, w, h, scale);
  if (gray.empty()) return false;
  cv::Mat mask;
  bg_->apply(gray, mask);
  // Morphology: close holes in the silhouette, then drop speckle noise.
  const cv::Mat kernel = cv::getStructuringElement(cv::MORPH_ELLIPSE, cv::Size(7, 7));
  cv::morphologyEx(mask, mask, cv::MORPH_CLOSE, kernel);
  cv::morphologyEx(mask, mask, cv::MORPH_OPEN, kernel);
  const int kOutW = 160;
  outW = kOutW;
  outH = std::max(1, (int)std::lround(gray.rows * (float)kOutW / (float)gray.cols));
  cv::Mat small;
  cv::resize(mask, small, cv::Size(outW, outH), 0, 0, cv::INTER_AREA);
  outMask.assign(small.data, small.data + (size_t)outW * outH);
  return true;
}

}  // namespace armour

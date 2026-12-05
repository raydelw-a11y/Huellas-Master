// Finds faces in a video: samples N frames and prints JSON with each face box in percent of the frame
// (top-left origin). Usage: detect-faces <video> [frames]
import AVFoundation
import Foundation
import Vision

let args = CommandLine.arguments
guard args.count >= 2 else {
  FileHandle.standardError.write("usage: detect-faces <video> [frames]\n".data(using: .utf8)!)
  exit(2)
}
let url = URL(fileURLWithPath: args[1])
let frames = max(1, min(30, Int(args.count >= 3 ? args[2] : "8") ?? 8))
let asset = AVURLAsset(url: url)
let duration = CMTimeGetSeconds(asset.duration)
guard duration.isFinite, duration > 0 else {
  print("{\"ok\":false,\"error\":\"no duration\"}")
  exit(0)
}
let gen = AVAssetImageGenerator(asset: asset)
gen.appliesPreferredTrackTransform = true
gen.maximumSize = CGSize(width: 1280, height: 1280)
gen.requestedTimeToleranceBefore = CMTime(seconds: 0.2, preferredTimescale: 600)
gen.requestedTimeToleranceAfter = CMTime(seconds: 0.2, preferredTimescale: 600)
var width = 0
var height = 0
var faces: [[String: Double]] = []
for i in 0..<frames {
  let t = duration * (Double(i) + 0.5) / Double(frames)
  guard let cg = try? gen.copyCGImage(at: CMTime(seconds: t, preferredTimescale: 600), actualTime: nil) else { continue }
  width = cg.width
  height = cg.height
  let req = VNDetectFaceRectanglesRequest()
  let handler = VNImageRequestHandler(cgImage: cg, options: [:])
  do { try handler.perform([req]) } catch { continue }
  for obs in req.results ?? [] {
    let b = obs.boundingBox
    faces.append([
      "t": (t * 100).rounded() / 100,
      "x0": (b.minX * 1000).rounded() / 10,
      "y0": ((1 - b.maxY) * 1000).rounded() / 10,
      "x1": (b.maxX * 1000).rounded() / 10,
      "y1": ((1 - b.minY) * 1000).rounded() / 10,
      "c": (Double(obs.confidence) * 100).rounded() / 100,
    ])
  }
}
let out: [String: Any] = ["ok": true, "w": width, "h": height, "duration": duration, "faces": faces]
let data = try! JSONSerialization.data(withJSONObject: out, options: [])
print(String(data: data, encoding: .utf8)!)

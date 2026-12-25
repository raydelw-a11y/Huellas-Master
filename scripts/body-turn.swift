// Which way the person of a clip faces, moment by moment, with Apple's Vision framework (on the Mac, no network).
// Usage: body-turn <clip.mp4> [seconds between looks]  →  one JSON line: [[second, shoulders, hips, hands, feet], ...]
// `shoulders` and `hips`: how far the person's left one is to the right of the right one, against the length of the
// trunk: positive seen from the front, 0 in profile, negative from behind; null when they are not seen.
// `hands` and `feet`: [left, right], how high each one is over the hips, against the length of the trunk (or null). A camera
// that goes round does not change it: only the person does.
import AVFoundation
import Foundation
import Vision

let args = CommandLine.arguments
guard args.count > 1 else { exit(2) }
let every = max(0.05, args.count > 2 ? Double(args[2]) ?? 0.25 : 0.25)
let asset = AVURLAsset(url: URL(fileURLWithPath: args[1]))
let seconds = CMTimeGetSeconds(asset.duration)
guard seconds.isFinite, seconds > 0 else { exit(3) }
let frames = AVAssetImageGenerator(asset: asset)
frames.appliesPreferredTrackTransform = true
frames.requestedTimeToleranceBefore = .zero
frames.requestedTimeToleranceAfter = .zero
frames.maximumSize = CGSize(width: 960, height: 960)

func round3(_ v: Double) -> Double { (v * 1000).rounded() / 1000 }

var out: [[Any]] = []
var t = 0.0
while t < seconds - 0.02 {
  autoreleasepool {
    var row: [Any] = [round3(t), NSNull(), NSNull(), [NSNull(), NSNull()], [NSNull(), NSNull()]]
    defer { out.append(row) }
    guard let img = try? frames.copyCGImage(at: CMTime(seconds: t, preferredTimescale: 600), actualTime: nil) else { return }
    let look = VNDetectHumanBodyPoseRequest()
    try? VNImageRequestHandler(cgImage: img, options: [:]).perform([look])
    let wide = Double(img.width) / Double(max(1, img.height))
    var most = 0.0
    // with more than one person, the one the camera goes round: the biggest, and near the middle of the frame
    for body in look.results ?? [] {
      guard let p = try? body.recognizedPoints(.all) else { continue }
      func at(_ j: VNHumanBodyPoseObservation.JointName) -> (x: Double, y: Double)? {
        guard let q = p[j], q.confidence > 0.15 else { return nil }
        return (Double(q.location.x) * wide, Double(q.location.y))
      }
      guard let neck = at(.neck), let root = at(.root) else { continue }
      let trunk = abs(neck.y - root.y)
      let size = trunk * (1 - min(0.9, abs(neck.x / wide - 0.5) * 1.6))
      if trunk < 0.03 || size <= most { continue }
      most = size
      row[1] = NSNull()
      row[2] = NSNull()
      if let l = at(.leftShoulder), let r = at(.rightShoulder) { row[1] = round3((l.x - r.x) / trunk) }
      if let l = at(.leftHip), let r = at(.rightHip) { row[2] = round3((l.x - r.x) / trunk) }
      let high = { (j: VNHumanBodyPoseObservation.JointName) -> Any in at(j).map { round3(($0.y - root.y) / trunk) } ?? NSNull() }
      row[3] = [high(.leftWrist), high(.rightWrist)]
      row[4] = [high(.leftAnkle), high(.rightAnkle)]
    }
  }
  t += every
}
print(String(data: try! JSONSerialization.data(withJSONObject: out, options: []), encoding: .utf8)!)

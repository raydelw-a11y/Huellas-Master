// Finds people in still frames with Apple's Vision framework (on the Mac, no network).
// Usage: vision-subjects <image> [<image> ...]  →  one JSON line: [{faces:[[x,y,w,h,c]], humans:[[x,y,w,h,c]], salient:[[x,y,w,h]]}, ...]
// Boxes are fractions of the frame with the origin at the TOP-left.
import Foundation
import Vision
import CoreImage

func box(_ r: CGRect) -> [Double] {
  return [Double(r.minX), Double(1 - r.maxY), Double(r.width), Double(r.height)].map { ($0 * 10000).rounded() / 10000 }
}
var out: [[String: Any]] = []
for p in CommandLine.arguments.dropFirst() {
  var item: [String: Any] = ["faces": [], "humans": [], "salient": []]
  guard let img = CIImage(contentsOf: URL(fileURLWithPath: p)) else { out.append(item); continue }
  let handler = VNImageRequestHandler(ciImage: img, options: [:])
  let faces = VNDetectFaceRectanglesRequest()
  let humans = VNDetectHumanRectanglesRequest()
  humans.upperBodyOnly = false
  let sal = VNGenerateAttentionBasedSaliencyImageRequest()
  try? handler.perform([faces, humans, sal])
  item["faces"] = (faces.results ?? []).map { box($0.boundingBox) + [Double($0.confidence)] }
  item["humans"] = (humans.results ?? []).map { box($0.boundingBox) + [Double($0.confidence)] }
  if let s = sal.results?.first as? VNSaliencyImageObservation {
    item["salient"] = (s.salientObjects ?? []).map { box($0.boundingBox) }
  }
  out.append(item)
}
let data = try! JSONSerialization.data(withJSONObject: out, options: [])
print(String(data: data, encoding: .utf8)!)

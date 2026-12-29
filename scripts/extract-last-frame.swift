// Extracts the final frame of a vertical video with AVFoundation (never ffmpeg -ss),
// writes the full 9:16 cover and the top 3:4 TikTok crop (y = 0 .. width * 4/3),
// and prints JSON with exact dimensions and an optional HD-badge ROI signal check.
//
// Usage:
//   extract-last-frame <mp4Path> <out9x16Path> <out3x4Path> [offsetSec=0.01] [hdBoxSpec]
//     where hdBoxSpec is either 4 absolute pixels `hdX hdY hdW hdH`
//     or normalized ratios `norm:<xFrac> <yFrac> <wFrac> <hFrac>` scaled against the real frame size.
import AVFoundation
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

func failJson(_ message: String, code: Int32 = 1) -> Never {
  let payload: [String: Any] = ["ok": false, "error": message]
  if let data = try? JSONSerialization.data(withJSONObject: payload),
     let text = String(data: data, encoding: .utf8) {
    print(text)
  } else {
    print("{\"ok\":false,\"error\":\"extract_failed\"}")
  }
  exit(code)
}

func writeImage(_ cgImage: CGImage, to path: String) -> Bool {
  let url = URL(fileURLWithPath: path)
  let dir = url.deletingLastPathComponent()
  try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
  let ext = url.pathExtension.lowercased()
  let uti: CFString = (ext == "png") ? (UTType.png.identifier as CFString) : (UTType.jpeg.identifier as CFString)
  guard let dest = CGImageDestinationCreateWithURL(url as CFURL, uti, 1, nil) else {
    return false
  }
  let props: [CFString: Any] = (ext == "png") ? [:] : [kCGImageDestinationLossyCompressionQuality: 0.94]
  CGImageDestinationAddImage(dest, cgImage, props as CFDictionary)
  return CGImageDestinationFinalize(dest)
}

/// Checks whether the top-right HD badge region contains bright gold/warm pixels with contrast
/// against its background (avoids false positives on uniform black/sky frames).
func inspectHdBadgeRoi(_ image: CGImage, rect: CGRect) -> (hasSignal: Bool, goldFrac: Double, lumaStd: Double) {
  let imgW = image.width
  let imgH = image.height
  let rx = max(0, min(imgW - 1, Int(rect.origin.x.rounded())))
  let ry = max(0, min(imgH - 1, Int(rect.origin.y.rounded())))
  let rw = max(1, min(imgW - rx, Int(rect.size.width.rounded())))
  let rh = max(1, min(imgH - ry, Int(rect.size.height.rounded())))
  let cropRect = CGRect(x: rx, y: ry, width: rw, height: rh)
  guard let roi = image.cropping(to: cropRect) else {
    return (false, 0.0, 0.0)
  }
  let bytesPerRow = rw * 4
  var buf = [UInt8](repeating: 0, count: rh * bytesPerRow)
  guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
        let ctx = CGContext(
          data: &buf,
          width: rw,
          height: rh,
          bitsPerComponent: 8,
          bytesPerRow: bytesPerRow,
          space: colorSpace,
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
    return (false, 0.0, 0.0)
  }
  ctx.draw(roi, in: CGRect(x: 0, y: 0, width: rw, height: rh))

  let total = rw * rh
  var goldCount = 0
  var sumLuma = 0.0
  var sumLumaSq = 0.0
  for i in 0..<total {
    let base = i * 4
    let r = Double(buf[base])
    let g = Double(buf[base + 1])
    let b = Double(buf[base + 2])
    let luma = 0.2126 * r + 0.7152 * g + 0.0722 * b
    sumLuma += luma
    sumLumaSq += luma * luma
    // Gold/amber tones typical of the official HD badge (hd_badge_9x16.png)
    if r >= 150 && g >= 105 && r >= b + 35 && g >= b + 15 {
      goldCount += 1
    }
  }
  let mean = sumLuma / Double(total)
  let variance = max(0.0, (sumLumaSq / Double(total)) - (mean * mean))
  let std = sqrt(variance)
  let goldFrac = Double(goldCount) / Double(total)
  let hasSignal = (goldFrac >= 0.04 && std >= 18.0) || (std >= 38.0 && goldFrac >= 0.015)
  return (hasSignal, (goldFrac * 10000).rounded() / 10000, (std * 100).rounded() / 100)
}

let args = CommandLine.arguments
guard args.count >= 4 else {
  failJson("usage: extract-last-frame <mp4Path> <out9x16Path> <out3x4Path> [offsetSec] [hdX hdY hdW hdH]", code: 2)
}

let mp4Path = args[1]
let out9x16Path = args[2]
let out3x4Path = args[3]
let offsetSec = (args.count >= 5 ? Double(args[4]) : nil) ?? 0.01
let safeOffset = (offsetSec.isFinite && offsetSec >= 0) ? offsetSec : 0.01

let hasHdBox = args.count >= 9
var hdBox = CGRect.zero
var hdBoxIsNormalized = false
if hasHdBox {
  let rawX = args[5]
  let isNorm = rawX.hasPrefix("norm:")
  let cleanX = isNorm ? String(rawX.dropFirst(5)) : rawX
  if let x = Double(cleanX),
     let y = Double(args[6]),
     let w = Double(args[7]),
     let h = Double(args[8]),
     w > 0, h > 0 {
    hdBox = CGRect(x: x, y: y, width: w, height: h)
    hdBoxIsNormalized = isNorm
  }
}

guard FileManager.default.fileExists(atPath: mp4Path) else {
  failJson("video_not_found")
}

let url = URL(fileURLWithPath: mp4Path)
let asset = AVURLAsset(url: url)
let durationSec = CMTimeGetSeconds(asset.duration)
guard durationSec.isFinite, durationSec > 0 else {
  failJson("invalid_duration")
}

let gen = AVAssetImageGenerator(asset: asset)
gen.appliesPreferredTrackTransform = true
gen.requestedTimeToleranceBefore = .zero
gen.requestedTimeToleranceAfter = .zero

let primaryTime = CMTime(seconds: max(0.0, durationSec - safeOffset), preferredTimescale: 60000)
let fallbackTime = CMTime(seconds: max(0.0, durationSec - 0.05), preferredTimescale: 60000)

var actualTime = CMTime.zero
var extracted: CGImage? = nil
var usedOffset = safeOffset

do {
  extracted = try gen.copyCGImage(at: primaryTime, actualTime: &actualTime)
} catch {
  usedOffset = 0.05
  extracted = try? gen.copyCGImage(at: fallbackTime, actualTime: &actualTime)
}

guard let frame = extracted else {
  failJson("copy_cgimage_failed")
}

let width = frame.width
let height = frame.height
guard width > 0, height > 0 else {
  failJson("empty_frame")
}
guard height > width else {
  failJson("not_vertical")
}

// CGImage.cropping uses top-left origin in pixels, so y = 0 keeps the globe and HD badge at the top.
let crop3x4Height = min(height, max(1, Int((Double(width) * 4.0 / 3.0).rounded())))
let cropRect = CGRect(x: 0, y: 0, width: width, height: crop3x4Height)
guard let crop3x4 = frame.cropping(to: cropRect) else {
  failJson("crop_3x4_failed")
}

// Stage BOTH covers to unique temp files preserving original extensions so PNG stays PNG,
// verify non-empty, REQUIRE backup copy success before overwriting, and verify rollback on failure.
let fm = FileManager.default
let token = "\(ProcessInfo.processInfo.processIdentifier).\(Int(Date().timeIntervalSince1970 * 1000))"
let ext9 = URL(fileURLWithPath: out9x16Path).pathExtension
let ext3 = URL(fileURLWithPath: out3x4Path).pathExtension
let tmp9x16 = ext9.isEmpty ? "\(out9x16Path).tmp.\(token)" : "\(out9x16Path).tmp.\(token).\(ext9)"
let tmp3x4 = ext3.isEmpty ? "\(out3x4Path).tmp.\(token)" : "\(out3x4Path).tmp.\(token).\(ext3)"
let bak9x16 = "\(out9x16Path).bak.\(token)"
guard writeImage(frame, to: tmp9x16) else {
  try? fm.removeItem(atPath: tmp9x16)
  failJson("write_9x16_failed")
}
guard writeImage(crop3x4, to: tmp3x4) else {
  try? fm.removeItem(atPath: tmp9x16)
  try? fm.removeItem(atPath: tmp3x4)
  failJson("write_3x4_failed")
}
let sz9 = (try? fm.attributesOfItem(atPath: tmp9x16)[.size] as? Int) ?? 0
let sz3 = (try? fm.attributesOfItem(atPath: tmp3x4)[.size] as? Int) ?? 0
guard sz9 > 0, sz3 > 0 else {
  try? fm.removeItem(atPath: tmp9x16)
  try? fm.removeItem(atPath: tmp3x4)
  failJson("empty_cover_written")
}
let hadOld9 = fm.fileExists(atPath: out9x16Path)
if hadOld9 {
  try? fm.removeItem(atPath: bak9x16)
  do {
    try fm.copyItem(atPath: out9x16Path, toPath: bak9x16)
  } catch {
    try? fm.removeItem(atPath: tmp9x16)
    try? fm.removeItem(atPath: tmp3x4)
    failJson("backup_9x16_failed")
  }
}
guard rename(tmp9x16, out9x16Path) == 0 else {
  try? fm.removeItem(atPath: tmp9x16)
  try? fm.removeItem(atPath: tmp3x4)
  if hadOld9 { try? fm.removeItem(atPath: bak9x16) }
  failJson("swap_9x16_failed")
}
guard rename(tmp3x4, out3x4Path) == 0 else {
  var rollbackOk = true
  if hadOld9 {
    rollbackOk = (rename(bak9x16, out9x16Path) == 0)
  } else {
    do {
      try fm.removeItem(atPath: out9x16Path)
    } catch {
      rollbackOk = false
    }
  }
  try? fm.removeItem(atPath: tmp3x4)
  failJson(rollbackOk ? "swap_3x4_failed" : "swap_3x4_failed_and_rollback_9x16_failed")
}
if hadOld9 {
  try? fm.removeItem(atPath: bak9x16)
}

var out: [String: Any] = [
  "ok": true,
  "durationSec": (durationSec * 1000).rounded() / 1000,
  "extractedAtSec": (CMTimeGetSeconds(actualTime) * 1000).rounded() / 1000,
  "offsetUsedSec": usedOffset,
  "usedFallbackOffset": usedOffset != safeOffset,
  "width": width,
  "height": height,
  "crop3x4Width": crop3x4.width,
  "crop3x4Height": crop3x4.height,
  "out9x16Path": out9x16Path,
  "out3x4Path": out3x4Path,
]

if hasHdBox && hdBox.width > 0 && hdBox.height > 0 {
  let resolvedHdBox = hdBoxIsNormalized
    ? CGRect(
        x: hdBox.origin.x * Double(width),
        y: hdBox.origin.y * Double(height),
        width: hdBox.size.width * Double(width),
        height: hdBox.size.height * Double(height)
      )
    : hdBox
  let check = inspectHdBadgeRoi(frame, rect: resolvedHdBox)
  out["hdRoiHasSignal"] = check.hasSignal
  out["hdRoiGoldFrac"] = check.goldFrac
  out["hdRoiLumaStd"] = check.lumaStd
}

if let data = try? JSONSerialization.data(withJSONObject: out),
   let text = String(data: data, encoding: .utf8) {
  print(text)
} else {
  failJson("json_encode_failed")
}

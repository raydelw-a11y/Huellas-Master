import Foundation
import Vision
import CoreGraphics

// motion_face_check.swift
// Apple Vision analyzer for two real person defects in Huellas Master clips:
// 1) Excessive eye blinking / eyelid flutter (VNDetectFaceLandmarksRequest, EAR @ 12 fps)
// 2) Walking in place / treadmill (VNDetectHumanBodyPoseRequest @ 6 fps + subpixel bg affine)
//
// Build: swiftc -O motion_face_check.swift -o motion_face_check
// Usage: motion_face_check <ffmpeg_path> <video_path> [--fps 12] [--w 960] [--h 540] [--debug]

struct Pt {
    var x: Double
    var y: Double
}

struct RectF {
    var x: Double // top-left normalized [0,1]
    var y: Double
    var w: Double
    var h: Double
    var area: Double { max(0, w) * max(0, h) }
    var cx: Double { x + w * 0.5 }
    var cy: Double { y + h * 0.5 }
}

func iou(_ a: RectF, _ b: RectF) -> Double {
    let x1 = max(a.x, b.x)
    let y1 = max(a.y, b.y)
    let x2 = min(a.x + a.w, b.x + b.w)
    let y2 = min(a.y + a.h, b.y + b.h)
    if x2 <= x1 || y2 <= y1 { return 0.0 }
    let inter = (x2 - x1) * (y2 - y1)
    let uni = a.area + b.area - inter
    return uni > 0 ? inter / uni : 0.0
}

func percentile(_ arr: [Double], _ p: Double) -> Double {
    guard !arr.isEmpty else { return 0.0 }
    let s = arr.sorted()
    let idx = min(s.count - 1, max(0, Int(Double(s.count - 1) * p)))
    return s[idx]
}

func r4(_ v: Double) -> Double { round(v * 10000.0) / 10000.0 }
func r3(_ v: Double) -> Double { round(v * 1000.0) / 1000.0 }
func r2(_ v: Double) -> Double { round(v * 100.0) / 100.0 }

func makeCGImage(rgb: Data, w: Int, h: Int) -> CGImage? {
    let cs = CGColorSpaceCreateDeviceRGB()
    let info = CGBitmapInfo(rawValue: CGImageAlphaInfo.none.rawValue)
    guard let provider = CGDataProvider(data: rgb as CFData) else { return nil }
    return CGImage(
        width: w, height: h,
        bitsPerComponent: 8, bitsPerPixel: 24,
        bytesPerRow: w * 3,
        space: cs, bitmapInfo: info,
        provider: provider, decode: nil,
        shouldInterpolate: false, intent: .defaultIntent
    )
}

func makeLuma(rgb: Data, w: Int, h: Int, sw: Int, sh: Int) -> [Float] {
    var out = [Float](repeating: 0, count: sw * sh)
    let stepX = Double(w) / Double(sw)
    let stepY = Double(h) / Double(sh)
    rgb.withUnsafeBytes { raw in
        guard let ptr = raw.bindMemory(to: UInt8.self).baseAddress else { return }
        for sy in 0..<sh {
            let y = min(h - 1, Int((Double(sy) + 0.5) * stepY))
            let rowOff = y * w * 3
            for sx in 0..<sw {
                let x = min(w - 1, Int((Double(sx) + 0.5) * stepX))
                let o = rowOff + x * 3
                out[sy * sw + sx] = 0.299 * Float(ptr[o]) + 0.587 * Float(ptr[o + 1]) + 0.114 * Float(ptr[o + 2])
            }
        }
    }
    return out
}

func frameLumaMad(_ a: [Float], _ b: [Float]) -> Double {
    guard a.count == b.count && !a.isEmpty else { return 0 }
    var sum: Double = 0
    for i in stride(from: 0, to: a.count, by: 4) {
        sum += Double(abs(a[i] - b[i]))
    }
    return sum / Double((a.count + 3) / 4)
}

// Subpixel robust background similarity transform (tx, ty, scale) on 320x180 luma
// Returns normalized (txNorm, tyNorm, ds, bgBlocks) where:
//   x_curr ≈ cx + (1 + ds)*(x_prev - cx) + txNorm*W
// Positive txNorm = background moved right (camera panned left).
// Negative ds = background shrank (camera dollied backward).
struct BgMotion {
    var tx: Double
    var ty: Double
    var ds: Double
    var blocks: Int
}

func estimateBgAffine(
    prev: [Float], curr: [Float], w: Int, h: Int,
    excludeBoxes: [RectF]
) -> BgMotion {
    let half = 6 // 13x13 patch sampled by stride 2
    let search = 16 // +/- 16 px on 320x180 (~5% of width per 0.5s step)

    func isExcluded(_ px: Int, _ py: Int) -> Bool {
        let nx = Double(px) / Double(w)
        let ny = Double(py) / Double(h)
        for b in excludeBoxes {
            let pad = 0.035
            if nx >= b.x - pad && nx <= b.x + b.w + pad && ny >= b.y - pad && ny <= b.y + b.h + pad {
                return true
            }
        }
        return false
    }

    func patchSad(_ cx: Int, _ cy: Int, _ sx: Int, _ sy: Int) -> Float {
        var sad: Float = 0
        for dy in stride(from: -half, through: half, by: 2) {
            let pRow = (cy + dy) * w + cx
            let cRow = (cy + dy + sy) * w + cx + sx
            for dx in stride(from: -half, through: half, by: 2) {
                sad += abs(prev[pRow + dx] - curr[cRow + dx])
            }
        }
        return sad
    }

    var flows: [(rx: Double, ry: Double, u: Double, v: Double)] = []
    let midX = Double(w) * 0.5
    let midY = Double(h) * 0.5

    for cy in stride(from: search + half + 2, to: h - search - half - 2, by: 20) {
        for cx in stride(from: search + half + 2, to: w - search - half - 2, by: 24) {
            if isExcluded(cx, cy) { continue }
            var sum: Float = 0
            var sum2: Float = 0
            var cnt: Float = 0
            for dy in stride(from: -half, through: half, by: 2) {
                let row = (cy + dy) * w
                for dx in stride(from: -half, through: half, by: 2) {
                    let v = prev[row + cx + dx]
                    sum += v
                    sum2 += v * v
                    cnt += 1
                }
            }
            let mean = sum / cnt
            let variance = sum2 / cnt - mean * mean
            if variance < 22.0 { continue }

            // Coarse search (step 2)
            var bestSad: Float = .greatestFiniteMagnitude
            var bx = 0
            var by = 0
            for sy in stride(from: -search, through: search, by: 2) {
                for sx in stride(from: -search, through: search, by: 2) {
                    let s = patchSad(cx, cy, sx, sy)
                    if s < bestSad {
                        bestSad = s
                        bx = sx
                        by = sy
                    }
                }
            }
            // Fine search (+/- 2 around coarse best)
            let fx0 = max(-search, bx - 2)
            let fx1 = min(search, bx + 2)
            let fy0 = max(-search, by - 2)
            let fy1 = min(search, by + 2)
            for sy in fy0...fy1 {
                for sx in fx0...fx1 {
                    let s = patchSad(cx, cy, sx, sy)
                    if s < bestSad {
                        bestSad = s
                        bx = sx
                        by = sy
                    }
                }
            }

            if bestSad / cnt >= 18.0 { continue }

            // Parabolic subpixel refinement in X and Y
            var subX = Double(bx)
            var subY = Double(by)
            if bx > -search && bx < search {
                let sl = Double(patchSad(cx, cy, bx - 1, by))
                let sc = Double(bestSad)
                let sr = Double(patchSad(cx, cy, bx + 1, by))
                let den = sl - 2.0 * sc + sr
                if den > 1e-3 {
                    subX += max(-0.5, min(0.5, 0.5 * (sl - sr) / den))
                }
            }
            if by > -search && by < search {
                let su = Double(patchSad(cx, cy, bx, by - 1))
                let sc = Double(bestSad)
                let sd = Double(patchSad(cx, cy, bx, by + 1))
                let den = su - 2.0 * sc + sd
                if den > 1e-3 {
                    subY += max(-0.5, min(0.5, 0.5 * (su - sd) / den))
                }
            }

            flows.append((Double(cx) - midX, Double(cy) - midY, subX, subY))
        }
    }

    guard flows.count >= 5 else {
        return BgMotion(tx: 0, ty: 0, ds: 0, blocks: flows.count)
    }

    // IRLS fit of u ≈ tx + ds*rx, v ≈ ty + ds*ry
    var tx = percentile(flows.map { $0.u }, 0.50)
    var ty = percentile(flows.map { $0.v }, 0.50)
    var ds = 0.0

    for _ in 0..<4 {
        var wsum = 0.0, swx = 0.0, swy = 0.0, swu = 0.0, swv = 0.0
        for f in flows {
            let err = hypot(f.u - (tx + ds * f.rx), f.v - (ty + ds * f.ry))
            let wt = 1.0 / max(0.35, err)
            wsum += wt
            swx += wt * f.rx
            swy += wt * f.ry
            swu += wt * f.u
            swv += wt * f.v
        }
        guard wsum > 1e-6 else { break }
        let mx = swx / wsum
        let my = swy / wsum
        let mu = swu / wsum
        let mv = swv / wsum
        var num = 0.0
        var den = 0.0
        for f in flows {
            let err = hypot(f.u - (tx + ds * f.rx), f.v - (ty + ds * f.ry))
            let wt = 1.0 / max(0.35, err)
            let drx = f.rx - mx
            let dry = f.ry - my
            num += wt * (drx * (f.u - mu) + dry * (f.v - mv))
            den += wt * (drx * drx + dry * dry)
        }
        ds = den > 1e-6 ? max(-0.15, min(0.15, num / den)) : 0.0
        tx = mu - ds * mx
        ty = mv - ds * my
    }

    return BgMotion(tx: tx / Double(w), ty: ty / Double(h), ds: ds, blocks: flows.count)
}

// =========================================================================
// 1. FACE / EYE BLINKING (VNDetectFaceLandmarksRequest, EAR @ 12 fps)
// =========================================================================

struct EyeMetrics {
    var ear: Double
    var widthPx: Double
    var pointCount: Int
}

func computeEyeEAR(_ pts: [CGPoint]) -> EyeMetrics? {
    guard pts.count >= 4 else { return nil }
    var maxDist2: Double = 0
    var ia = 0
    var ib = 1
    for i in 0..<pts.count {
        for j in (i + 1)..<pts.count {
            let dx = Double(pts[j].x - pts[i].x)
            let dy = Double(pts[j].y - pts[i].y)
            let d2 = dx * dx + dy * dy
            if d2 > maxDist2 {
                maxDist2 = d2
                ia = i
                ib = j
            }
        }
    }
    let L = sqrt(maxDist2)
    guard L >= 4.0 else { return nil }
    let ux = Double(pts[ib].x - pts[ia].x) / L
    let uy = Double(pts[ib].y - pts[ia].y) / L
    let vx = -uy
    let vy = ux

    var posVals: [Double] = []
    var negVals: [Double] = []
    var maxV: Double = 0
    var minV: Double = 0
    for (idx, p) in pts.enumerated() {
        if idx == ia || idx == ib { continue }
        let rx = Double(p.x - pts[ia].x)
        let ry = Double(p.y - pts[ia].y)
        let projU = rx * ux + ry * uy
        let projV = rx * vx + ry * vy
        if projU > 0.12 * L && projU < 0.88 * L {
            if projV >= 0 { posVals.append(projV) } else { negVals.append(projV) }
        }
        maxV = max(maxV, projV)
        minV = min(minV, projV)
    }

    let opening: Double
    if !posVals.isEmpty && !negVals.isEmpty {
        let topMean = posVals.reduce(0, +) / Double(posVals.count)
        let botMean = negVals.reduce(0, +) / Double(negVals.count)
        opening = topMean - botMean
    } else {
        opening = maxV - minV
    }
    return EyeMetrics(ear: opening / L, widthPx: L, pointCount: pts.count)
}

struct FaceDet {
    var box: RectF
    var yaw: Double?
    var leftEye: EyeMetrics?
    var rightEye: EyeMetrics?
    var usedEAR: Double?
    var bestEyeWidthPx: Double
}

struct FaceSample {
    var frameIdx: Int
    var timeSec: Double
    var box: RectF
    var leftEAR: Double?
    var rightEAR: Double?
    var usedEAR: Double?
    var eyeWidthPx: Double
    var yaw: Double?
}

class FaceTrack {
    var id: Int
    var shotId: Int
    var lastFrame: Int
    var lastBox: RectF
    var samples: [FaceSample] = []

    init(id: Int, shotId: Int, sample: FaceSample) {
        self.id = id
        self.shotId = shotId
        self.lastFrame = sample.frameIdx
        self.lastBox = sample.box
        self.samples.append(sample)
    }
}

struct BlinkEvent {
    var peakSec: Double
    var durSec: Double
    var minEAR: Double
    var relDepth: Double
    var prominence: Double
}

func detectFaces(_ cgImg: CGImage, w: Int, h: Int) -> [FaceDet] {
    let req = VNDetectFaceLandmarksRequest()
    let handler = VNImageRequestHandler(cgImage: cgImg, options: [:])
    try? handler.perform([req])
    guard let results = req.results else { return [] }
    let imgSize = CGSize(width: w, height: h)
    var out: [FaceDet] = []
    for f in results {
        let b = f.boundingBox
        let box = RectF(x: Double(b.minX), y: 1.0 - Double(b.maxY), w: Double(b.width), h: Double(b.height))
        if box.h < 0.055 { continue }
        let lEye: EyeMetrics? = f.landmarks?.leftEye.flatMap { computeEyeEAR($0.pointsInImage(imageSize: imgSize)) }
        let rEye: EyeMetrics? = f.landmarks?.rightEye.flatMap { computeEyeEAR($0.pointsInImage(imageSize: imgSize)) }

        var used: Double? = nil
        var bestW: Double = 0
        switch (lEye, rEye) {
        case let (l?, r?):
            bestW = max(l.widthPx, r.widthPx)
            if l.widthPx > r.widthPx * 1.35 {
                used = l.ear
            } else if r.widthPx > l.widthPx * 1.35 {
                used = r.ear
            } else {
                used = 0.5 * (l.ear + r.ear)
            }
        case let (l?, nil):
            bestW = l.widthPx
            used = l.ear
        case let (nil, r?):
            bestW = r.widthPx
            used = r.ear
        case (nil, nil):
            break
        }

        out.append(FaceDet(
            box: box,
            yaw: f.yaw?.doubleValue,
            leftEye: lEye,
            rightEye: rEye,
            usedEAR: used,
            bestEyeWidthPx: bestW
        ))
    }
    return out
}

// Local-trough prominence blink detector: catches rapid flutter even when eyelid
// only partially re-opens between consecutive blinks, while rejecting shallow squints
// and sustained downward gazes (> 0.75s).
func analyzeBlinks(track: FaceTrack, fps: Double) -> (
    validSamples: Int,
    seenSec: Double,
    medBoxH: Double,
    medEyePx: Double,
    baseEAR: Double,
    minEAR: Double,
    blinks: [BlinkEvent],
    maxBlinksIn1s: Int,
    maxBlinksIn1_5s: Int,
    maxBlinksIn2s: Int,
    minGapSec: Double,
    blinksPerMin: Double,
    earTrace: [[Double]]
) {
    let valid = track.samples.filter { $0.usedEAR != nil && $0.eyeWidthPx >= 7.0 }
    let boxHs = track.samples.map { $0.box.h }
    let medH = percentile(boxHs, 0.50)
    let medEyePx = valid.isEmpty ? 0.0 : percentile(valid.map { $0.eyeWidthPx }, 0.50)
    let seenSec = track.samples.count >= 2
        ? (track.samples.last!.timeSec - track.samples.first!.timeSec + 1.0 / fps)
        : (1.0 / fps)

    guard valid.count >= 10 else {
        return (valid.count, seenSec, medH, medEyePx, 0, 0, [], 0, 0, 0, 99.0, 0, [])
    }

    let ears = valid.map { $0.usedEAR! }
    let times = valid.map { $0.timeSec }
    let baseEAR = percentile(ears, 0.80)
    let minEARVal = ears.min() ?? 0.0

    var candidates: [BlinkEvent] = []
    if baseEAR >= 0.14 {
        let closeThresh = min(baseEAR * 0.58, baseEAR - 0.080)
        let n = valid.count

        // Identify local minima (or flat minima) below closeThresh
        var i = 1
        while i < n - 1 {
            let e = ears[i]
            if e <= closeThresh && e <= 0.165 {
                // Check if local minimum (allowing 1-frame ties)
                var j = i
                while j + 1 < n - 1 && abs(ears[j + 1] - e) < 1e-4 {
                    j += 1
                }
                let isLocalMin = (e <= ears[i - 1]) && (e <= ears[j + 1]) && (e < ears[i - 1] || e < ears[j + 1])
                if isLocalMin {
                    let midIdx = (i + j) / 2
                    let peakT = times[midIdx]

                    // Measure continuous duration below closeThresh around midIdx
                    var leftBound = midIdx
                    while leftBound > 0 && ears[leftBound - 1] <= closeThresh && (times[leftBound] - times[leftBound - 1]) <= 0.25 {
                        leftBound -= 1
                    }
                    var rightBound = midIdx
                    while rightBound < n - 1 && ears[rightBound + 1] <= closeThresh && (times[rightBound + 1] - times[rightBound]) <= 0.25 {
                        rightBound += 1
                    }
                    let closedDur = times[rightBound] - times[leftBound]

                    // Search left/right prominence peaks within +/- 0.65s (stopping if EAR dips again significantly)
                    var leftMax = e
                    var k = midIdx - 1
                    while k >= 0 && (peakT - times[k]) <= 0.70 {
                        if ears[k] > leftMax { leftMax = ears[k] }
                        // Stop once we passed a clear recovery peak and started dropping into an earlier blink
                        if leftMax - e >= 0.075 && ears[k] < leftMax - 0.04 { break }
                        k -= 1
                    }
                    var rightMax = e
                    k = midIdx + 1
                    while k < n && (times[k] - peakT) <= 0.70 {
                        if ears[k] > rightMax { rightMax = ears[k] }
                        if rightMax - e >= 0.075 && ears[k] < rightMax - 0.04 { break }
                        k += 1
                    }

                    let prom = min(leftMax, rightMax) - e
                    let relDepth = (baseEAR - e) / max(1e-6, baseEAR)

                    // Require genuine brief blink (<= 0.75s closed), clear reopen on both sides (prom >= 0.075),
                    // deep drop (>= 42% of baseEAR), and at least one side near baseline (>= 70% baseEAR)
                    if closedDur <= 0.75 && prom >= 0.075 && relDepth >= 0.42 && max(leftMax, rightMax) >= baseEAR * 0.70 {
                        candidates.append(BlinkEvent(
                            peakSec: peakT,
                            durSec: closedDur,
                            minEAR: e,
                            relDepth: relDepth,
                            prominence: prom
                        ))
                    }
                }
                i = j + 1
            } else {
                i += 1
            }
        }
    }

    // Merge troughs that are NOT separated by a real eye reopening (prominence >= 0.075)
    // or closer than 0.18s -> keeps deeper trough (prevents double-counting a single slow blink)
    var blinks: [BlinkEvent] = []
    for c in candidates {
        if let last = blinks.last {
            let gap = c.peakSec - last.peakSec
            // Check max EAR strictly between last.peakSec and c.peakSec
            var peakBetween = min(last.minEAR, c.minEAR)
            for idx in 0..<valid.count {
                if times[idx] > last.peakSec && times[idx] < c.peakSec {
                    peakBetween = max(peakBetween, ears[idx])
                }
            }
            let reopened = (peakBetween - max(last.minEAR, c.minEAR)) >= 0.075
            if gap < 0.18 || !reopened {
                if c.minEAR < last.minEAR {
                    blinks[blinks.count - 1] = c
                }
            } else {
                blinks.append(c)
            }
        } else {
            blinks.append(c)
        }
    }

    func maxInWindow(_ winSec: Double) -> Int {
        var best = 0
        for i in 0..<blinks.count {
            var c = 0
            for j in i..<blinks.count {
                if blinks[j].peakSec - blinks[i].peakSec <= winSec + 1e-6 {
                    c += 1
                } else {
                    break
                }
            }
            best = max(best, c)
        }
        return best
    }

    var minGap = 99.0
    if blinks.count >= 2 {
        for idx in 1..<blinks.count {
            minGap = min(minGap, blinks[idx].peakSec - blinks[idx - 1].peakSec)
        }
    }

    let bpm = seenSec > 0.5 ? (Double(blinks.count) / seenSec) * 60.0 : 0.0
    let trace = valid.map { [r2($0.timeSec), r3($0.usedEAR!)] }
    return (
        valid.count, seenSec, medH, medEyePx, baseEAR, minEARVal,
        blinks, maxInWindow(1.0), maxInWindow(1.5), maxInWindow(2.0), minGap, bpm, trace
    )
}

// =========================================================================
// 2. BODY POSE / TREADMILL WALKING-IN-PLACE (VNDetectHumanBodyPoseRequest, 6 fps)
// =========================================================================

let bodyJoints: [VNHumanBodyPoseObservation.JointName] = [
    .nose, .neck, .leftShoulder, .rightShoulder,
    .root, .leftHip, .rightHip,
    .leftKnee, .rightKnee, .leftAnkle, .rightAnkle
]

struct PoseDet {
    var box: RectF
    var hip: Pt
    var bodyHeight: Double
    var torsoHeight: Double?
    var legJoints: [String: Pt]
}

func detectBodyPoses(_ cgImg: CGImage) -> [PoseDet] {
    let req = VNDetectHumanBodyPoseRequest()
    let handler = VNImageRequestHandler(cgImage: cgImg, options: [:])
    try? handler.perform([req])
    guard let results = req.results else { return [] }

    var out: [PoseDet] = []
    for p in results {
        guard let pts = try? p.recognizedPoints(.all) else { continue }
        var minX = 1.0, minY = 1.0, maxX = 0.0, maxY = 0.0
        var validCnt = 0
        var allPts: [VNHumanBodyPoseObservation.JointName: Pt] = [:]
        for jn in bodyJoints {
            if let pt = pts[jn], pt.confidence >= 0.25 {
                let x = Double(pt.location.x)
                let y = 1.0 - Double(pt.location.y)
                allPts[jn] = Pt(x: x, y: y)
                minX = min(minX, x); maxX = max(maxX, x)
                minY = min(minY, y); maxY = max(maxY, y)
                validCnt += 1
            }
        }
        if validCnt < 4 { continue }

        let hip: Pt
        if let lh = allPts[.leftHip], let rh = allPts[.rightHip] {
            hip = Pt(x: 0.5 * (lh.x + rh.x), y: 0.5 * (lh.y + rh.y))
        } else if let rt = allPts[.root] {
            hip = rt
        } else if let lh = allPts[.leftHip] {
            hip = lh
        } else if let rh = allPts[.rightHip] {
            hip = rh
        } else {
            continue
        }

        var torsoH: Double? = nil
        if let nk = allPts[.neck] {
            torsoH = hypot(nk.x - hip.x, nk.y - hip.y)
        } else if let ls = allPts[.leftShoulder], let rs = allPts[.rightShoulder] {
            let sx = 0.5 * (ls.x + rs.x)
            let sy = 0.5 * (ls.y + rs.y)
            torsoH = hypot(sx - hip.x, sy - hip.y)
        }

        var legs: [String: Pt] = [:]
        if let lk = allPts[.leftKnee] { legs["lKnee"] = lk }
        if let rk = allPts[.rightKnee] { legs["rKnee"] = rk }
        if let la = allPts[.leftAnkle] { legs["lAnkle"] = la }
        if let ra = allPts[.rightAnkle] { legs["rAnkle"] = ra }

        let bh = max(0.06, maxY - minY)
        let bw = max(0.04, maxX - minX)
        let box = RectF(
            x: max(0.0, minX - bw * 0.15),
            y: max(0.0, minY - bh * 0.10),
            w: min(1.0, bw * 1.30),
            h: min(1.0, bh * 1.20)
        )
        out.append(PoseDet(
            box: box,
            hip: hip,
            bodyHeight: bh,
            torsoHeight: torsoH,
            legJoints: legs
        ))
    }
    return out
}

struct PoseSample {
    var poseFrameIdx: Int
    var timeSec: Double
    var box: RectF
    var hip: Pt
    var bgCumTx: Double
    var bgCumTy: Double
    var bgCumScale: Double
    var bodyHeight: Double
    var torsoHeight: Double?
    var legJoints: [String: Pt]
}

class PoseTrack {
    var id: Int
    var shotId: Int
    var lastPoseFrame: Int
    var lastBox: RectF
    var lastHip: Pt
    var samples: [PoseSample] = []

    init(id: Int, shotId: Int, sample: PoseSample) {
        self.id = id
        self.shotId = shotId
        self.lastPoseFrame = sample.poseFrameIdx
        self.lastBox = sample.box
        self.lastHip = sample.hip
        self.samples.append(sample)
    }
}

// Count alternating half-cycles (steps) of a 1D signal (e.g., lAnkle - rAnkle)
func countOscillationHalfCycles(_ series: [Double], minSwing: Double) -> Int {
    guard series.count >= 5 else { return 0 }
    let med = percentile(series, 0.50)
    let centered = series.map { $0 - med }
    var state = 0 // -1 below -minSwing, +1 above +minSwing
    var switches = 0
    for v in centered {
        if v >= minSwing {
            if state == -1 { switches += 1 }
            state = 1
        } else if v <= -minSwing {
            if state == 1 { switches += 1 }
            state = -1
        }
    }
    return switches
}

struct TreadmillMetrics {
    var trackId: Int
    var shotId: Int
    var seenSec: Double
    var samples: Int
    var legSteps: Int
    var medBodyH: Double
    var medHipX: Double
    var medHipY: Double
    var legMotionRaw: Double
    var legMotionNorm: Double
    var legMotionPerSec: Double
    var ankleMotionPerSec: Double
    var ankleSwingX: Double
    var ankleSwingY: Double
    var stepSwitchesX: Int
    var stepSwitchesY: Int
    var stepRatePerSec: Double
    var hipTransImgNorm: Double
    var bgShiftOverTrackNorm: Double   // net bg pan / bodyH during this track
    var bgShiftPerSec: Double          // bgShiftOverTrackNorm / seenSec
    var bgZoomOverTrack: Double        // |net bg scale change| during this track (camera dolly)
    var hipTransWorldNorm: Double      // net hip translation relative to bg / bodyH
    var scaleChangeRel: Double         // |endBodyScale - startBodyScale| / medBodyScale
    var effectiveAdvanceNorm: Double   // world hip translation + true depth advance (camera dolly or body growth)
    var effectiveAdvancePerSec: Double // effectiveAdvanceNorm / seenSec
    var legToAdvWorldRatio: Double
}

func analyzeTreadmill(track: PoseTrack, poseFps: Double) -> TreadmillMetrics? {
    let ss = track.samples
    guard ss.count >= 6 else { return nil }
    let seenSec = ss.last!.timeSec - ss.first!.timeSec + (1.0 / poseFps)
    guard seenSec >= 1.5 else { return nil }

    let heights = ss.map { $0.bodyHeight }
    let medH = max(0.08, percentile(heights, 0.50))
    let medHipX = percentile(ss.map { $0.hip.x }, 0.50)
    let medHipY = percentile(ss.map { $0.hip.y }, 0.50)

    var legMotionRaw = 0.0
    var legMotionNorm = 0.0
    var ankleMotionNorm = 0.0
    var legSteps = 0
    var ankleSteps = 0

    var strideDiffX: [Double] = []
    var strideDiffY: [Double] = []
    var kneeDiffY: [Double] = []

    for s in ss {
        if let la = s.legJoints["lAnkle"], let ra = s.legJoints["rAnkle"] {
            strideDiffX.append((la.x - ra.x) / medH)
            strideDiffY.append((la.y - ra.y) / medH)
        }
        if let lk = s.legJoints["lKnee"], let rk = s.legJoints["rKnee"] {
            kneeDiffY.append((lk.y - rk.y) / medH)
        }
    }

    for i in 1..<ss.count {
        let a = ss[i - 1]
        let b = ss[i]
        let gap = b.poseFrameIdx - a.poseFrameIdx
        if gap <= 0 || gap > 2 { continue }

        var stepDistsRaw: [Double] = []
        var ankDistsRaw: [Double] = []
        for k in ["lKnee", "rKnee", "lAnkle", "rAnkle"] {
            if let pa = a.legJoints[k], let pb = b.legJoints[k] {
                let d = hypot((pb.x - b.hip.x) - (pa.x - a.hip.x), (pb.y - b.hip.y) - (pa.y - a.hip.y))
                if d < 0.65 * medH {
                    stepDistsRaw.append(d)
                    if k == "lAnkle" || k == "rAnkle" {
                        ankDistsRaw.append(d)
                    }
                }
            }
        }
        if !stepDistsRaw.isEmpty {
            let avgRaw = stepDistsRaw.reduce(0, +) / Double(stepDistsRaw.count)
            legMotionRaw += avgRaw
            legMotionNorm += avgRaw / medH
            legSteps += 1
        }
        if !ankDistsRaw.isEmpty {
            ankleMotionNorm += (ankDistsRaw.reduce(0, +) / Double(ankDistsRaw.count)) / medH
            ankleSteps += 1
        }
    }

    guard legSteps >= 4 else { return nil }

    let kEnd = min(3, ss.count / 2)
    let startSlice = Array(ss.prefix(kEnd))
    let endSlice = Array(ss.suffix(kEnd))

    let sImgX = percentile(startSlice.map { $0.hip.x }, 0.50)
    let sImgY = percentile(startSlice.map { $0.hip.y }, 0.50)
    let eImgX = percentile(endSlice.map { $0.hip.x }, 0.50)
    let eImgY = percentile(endSlice.map { $0.hip.y }, 0.50)
    let hipTransImg = hypot(eImgX - sImgX, eImgY - sImgY)

    let dBgTx = percentile(endSlice.map { $0.bgCumTx }, 0.50) - percentile(startSlice.map { $0.bgCumTx }, 0.50)
    let dBgTy = percentile(endSlice.map { $0.bgCumTy }, 0.50) - percentile(startSlice.map { $0.bgCumTy }, 0.50)
    let dBgScale = abs(percentile(endSlice.map { $0.bgCumScale }, 0.50) - percentile(startSlice.map { $0.bgCumScale }, 0.50))

    let hipTransWorld = hypot((eImgX - sImgX) - dBgTx, (eImgY - sImgY) - dBgTy)
    let bgShiftOverTrackNorm = hypot(dBgTx, dBgTy) / medH

    // Robust body/torso scale change
    let startScale = percentile(startSlice.map { $0.torsoHeight ?? ($0.bodyHeight * 0.4) }, 0.50)
    let endScale = percentile(endSlice.map { $0.torsoHeight ?? ($0.bodyHeight * 0.4) }, 0.50)
    let medScale = max(0.03, percentile(ss.map { $0.torsoHeight ?? ($0.bodyHeight * 0.4) }, 0.50))
    let scaleChangeRel = abs(endScale - startScale) / medScale

    let hipTransImgNorm = hipTransImg / medH
    let hipTransWorldNorm = hipTransWorld / medH

    // Depth advance: genuine walking toward/away from camera causes either:
    // (a) camera dolly (dBgScale > 0.05) OR (b) person growth/shrinkage relative to background
    // Weight body scale change conservatively (0.8x) so minor 5-10% pose bobbing doesn't mask a treadmill,
    // while camera dolly zoom (dBgScale) is multiplied by 2.5x because 10% bg shrink = huge dolly travel!
    let depthAdvance = max(0.0, scaleChangeRel - 0.06) * 0.8 + max(0.0, dBgScale - 0.02) * 2.5
    let effectiveAdvanceNorm = hypot(hipTransWorldNorm, depthAdvance)

    let ankleSwingX = strideDiffX.count >= 4 ? (percentile(strideDiffX, 0.90) - percentile(strideDiffX, 0.10)) : 0.0
    let ankleSwingY = strideDiffY.count >= 4 ? (percentile(strideDiffY, 0.90) - percentile(strideDiffY, 0.10)) :
                      (kneeDiffY.count >= 4 ? (percentile(kneeDiffY, 0.90) - percentile(kneeDiffY, 0.10)) : 0.0)

    let swX = countOscillationHalfCycles(strideDiffX, minSwing: 0.045)
    let swY = max(
        countOscillationHalfCycles(strideDiffY, minSwing: 0.018),
        countOscillationHalfCycles(kneeDiffY, minSwing: 0.018)
    )
    let stepRate = Double(max(swX, swY)) / seenSec

    return TreadmillMetrics(
        trackId: track.id,
        shotId: track.shotId,
        seenSec: seenSec,
        samples: ss.count,
        legSteps: legSteps,
        medBodyH: medH,
        medHipX: medHipX,
        medHipY: medHipY,
        legMotionRaw: legMotionRaw,
        legMotionNorm: legMotionNorm,
        legMotionPerSec: legMotionNorm / seenSec,
        ankleMotionPerSec: ankleSteps >= 4 ? (ankleMotionNorm / seenSec) : 0.0,
        ankleSwingX: ankleSwingX,
        ankleSwingY: ankleSwingY,
        stepSwitchesX: swX,
        stepSwitchesY: swY,
        stepRatePerSec: stepRate,
        hipTransImgNorm: hipTransImgNorm,
        bgShiftOverTrackNorm: bgShiftOverTrackNorm,
        bgShiftPerSec: bgShiftOverTrackNorm / seenSec,
        bgZoomOverTrack: dBgScale,
        hipTransWorldNorm: hipTransWorldNorm,
        scaleChangeRel: scaleChangeRel,
        effectiveAdvanceNorm: effectiveAdvanceNorm,
        effectiveAdvancePerSec: effectiveAdvanceNorm / seenSec,
        legToAdvWorldRatio: legMotionNorm / max(0.05, effectiveAdvanceNorm)
    )
}

// =========================================================================
// MAIN
// =========================================================================

let args = CommandLine.arguments
if args.count < 3 {
    fputs("Usage: motion_face_check <ffmpeg_path> <video_path> [--fps 12] [--w 960] [--h 540] [--debug]\n", stderr)
    exit(1)
}

let ffmpegPath = args[1]
let videoPath = args[2]
var fps = 12.0
var W = 960
var H = 540
var debugMode = false

var ai = 3
while ai < args.count {
    switch args[ai] {
    case "--fps":
        if ai + 1 < args.count, let v = Double(args[ai + 1]) { fps = v; ai += 1 }
    case "--w":
        if ai + 1 < args.count, let v = Int(args[ai + 1]) { W = v; ai += 1 }
    case "--h":
        if ai + 1 < args.count, let v = Int(args[ai + 1]) { H = v; ai += 1 }
    case "--debug":
        debugMode = true
    default:
        break
    }
    ai += 1
}

let poseStride = max(1, Int(round(fps / 6.0)))
let poseFps = fps / Double(poseStride)
let frameBytes = W * H * 3
let bgW = 320
let bgH = 180
let bgStridePoseFrames = 3 // measure bg affine every 0.5s (3 pose frames @ 6fps) for high SNR on slow dollies

let proc = Process()
proc.executableURL = URL(fileURLWithPath: ffmpegPath)
proc.arguments = [
    "-nostdin",
    "-loglevel", "error",
    "-threads", "1",
    "-i", videoPath,
    "-an", "-sn",
    "-vf", "fps=\(fps),scale=\(W):\(H)",
    "-f", "rawvideo",
    "-pix_fmt", "rgb24",
    "-"
]
let outPipe = Pipe()
proc.standardInput = FileHandle.nullDevice
proc.standardOutput = outPipe
proc.standardError = FileHandle.nullDevice

do {
    try proc.run()
} catch {
    fputs("Failed to launch ffmpeg: \(error)\n", stderr)
    exit(2)
}

let fh = outPipe.fileHandleForReading
func readExact(_ count: Int) -> Data? {
    var buf = Data()
    buf.reserveCapacity(count)
    while buf.count < count {
        let chunk = fh.readData(ofLength: count - buf.count)
        if chunk.isEmpty { break }
        buf.append(chunk)
    }
    return buf.count == count ? buf : nil
}

let tStart = Date()

var frameIdx = 0
var poseFrameIdx = 0
var shotId = 1
var shotCutTimes: [Double] = []

var prevCutLuma: [Float]? = nil
var anchorBgLuma: [Float]? = nil
var anchorBgPoseIdx: Int = 0
var anchorBgBoxes: [RectF] = []

var cumBgTx = 0.0
var cumBgTy = 0.0
var cumBgScale = 0.0
var shotBgPath: [Int: Double] = [1: 0.0]
var shotBgZoom: [Int: Double] = [1: 0.0]

var faceTracks: [FaceTrack] = []
var nextFaceId = 1
var poseTracks: [PoseTrack] = []
var nextPoseId = 1

while let frameData = readExact(frameBytes) {
    autoreleasepool {
        let timeSec = Double(frameIdx) / fps
        let isPoseFrame = (frameIdx % poseStride == 0)

        // Shot-cut luma check (cheap 160x90 on every frame, or 320x180 on pose frames)
        let smallLuma = makeLuma(rgb: frameData, w: W, h: H, sw: 160, sh: 90)
        var isCut = false
        if let prev = prevCutLuma {
            if frameLumaMad(prev, smallLuma) > 32.0 {
                isCut = true
                shotId += 1
                shotCutTimes.append(r2(timeSec))
                cumBgTx = 0.0
                cumBgTy = 0.0
                cumBgScale = 0.0
                anchorBgLuma = nil
                anchorBgBoxes = []
                shotBgPath[shotId] = 0.0
                shotBgZoom[shotId] = 0.0
            }
        }
        prevCutLuma = smallLuma

        guard let cg = makeCGImage(rgb: frameData, w: W, h: H) else {
            frameIdx += 1
            return
        }

        // --- 1) FACE LANDMARKS @ 12 fps ---
        let faces = detectFaces(cg, w: W, h: H)
        var usedFaceTracks = Set<Int>()
        var matchedFaces = Set<Int>()
        var facePairs: [(fi: Int, ti: Int, score: Double)] = []
        if !isCut {
            for (fi, f) in faces.enumerated() {
                for (ti, tr) in faceTracks.enumerated() {
                    if tr.shotId != shotId || (frameIdx - tr.lastFrame) > 5 { continue }
                    let ov = iou(f.box, tr.lastBox)
                    let cd = hypot(f.box.cx - tr.lastBox.cx, f.box.cy - tr.lastBox.cy)
                    if ov >= 0.15 || cd < 0.10 {
                        facePairs.append((fi, ti, ov * 2.0 - cd))
                    }
                }
            }
            facePairs.sort { $0.score > $1.score }
            for p in facePairs {
                if matchedFaces.contains(p.fi) || usedFaceTracks.contains(p.ti) { continue }
                matchedFaces.insert(p.fi)
                usedFaceTracks.insert(p.ti)
                let f = faces[p.fi]
                let tr = faceTracks[p.ti]
                tr.samples.append(FaceSample(
                    frameIdx: frameIdx, timeSec: timeSec, box: f.box,
                    leftEAR: f.leftEye?.ear, rightEAR: f.rightEye?.ear,
                    usedEAR: f.usedEAR, eyeWidthPx: f.bestEyeWidthPx, yaw: f.yaw
                ))
                tr.lastFrame = frameIdx
                tr.lastBox = f.box
            }
        }
        for (fi, f) in faces.enumerated() where !matchedFaces.contains(fi) {
            let s = FaceSample(
                frameIdx: frameIdx, timeSec: timeSec, box: f.box,
                leftEAR: f.leftEye?.ear, rightEAR: f.rightEye?.ear,
                usedEAR: f.usedEAR, eyeWidthPx: f.bestEyeWidthPx, yaw: f.yaw
            )
            faceTracks.append(FaceTrack(id: nextFaceId, shotId: shotId, sample: s))
            nextFaceId += 1
        }

        // --- 2) BODY POSE @ 6 fps + SUBPIXEL BG AFFINE ---
        if isPoseFrame {
            let poses = detectBodyPoses(cg)
            let curBoxes = poses.map { $0.box }
            let needBgUpdate = (anchorBgLuma == nil) || (poseFrameIdx - anchorBgPoseIdx >= bgStridePoseFrames)
            if needBgUpdate {
                let bgLuma = makeLuma(rgb: frameData, w: W, h: H, sw: bgW, sh: bgH)
                if let prevAnchor = anchorBgLuma {
                    let excl = anchorBgBoxes + curBoxes
                    let m = estimateBgAffine(prev: prevAnchor, curr: bgLuma, w: bgW, h: bgH, excludeBoxes: excl)
                    cumBgTx += m.tx
                    cumBgTy += m.ty
                    cumBgScale += m.ds
                    shotBgPath[shotId] = (shotBgPath[shotId] ?? 0.0) + hypot(m.tx, m.ty)
                    shotBgZoom[shotId] = (shotBgZoom[shotId] ?? 0.0) + abs(m.ds)
                }
                anchorBgLuma = bgLuma
                anchorBgPoseIdx = poseFrameIdx
                anchorBgBoxes = curBoxes
            }

            var usedPoseTracks = Set<Int>()
            var matchedPoses = Set<Int>()
            var posePairs: [(pi: Int, ti: Int, score: Double)] = []
            if !isCut {
                for (pi, p) in poses.enumerated() {
                    for (ti, tr) in poseTracks.enumerated() {
                        if tr.shotId != shotId || (poseFrameIdx - tr.lastPoseFrame) > 3 { continue }
                        let ov = iou(p.box, tr.lastBox)
                        let hd = hypot(p.hip.x - tr.lastHip.x, p.hip.y - tr.lastHip.y)
                        if ov >= 0.15 || hd < 0.12 {
                            posePairs.append((pi, ti, ov * 2.0 - hd))
                        }
                    }
                }
                posePairs.sort { $0.score > $1.score }
                for pair in posePairs {
                    if matchedPoses.contains(pair.pi) || usedPoseTracks.contains(pair.ti) { continue }
                    matchedPoses.insert(pair.pi)
                    usedPoseTracks.insert(pair.ti)
                    let p = poses[pair.pi]
                    let tr = poseTracks[pair.ti]
                    tr.samples.append(PoseSample(
                        poseFrameIdx: poseFrameIdx, timeSec: timeSec,
                        box: p.box, hip: p.hip,
                        bgCumTx: cumBgTx, bgCumTy: cumBgTy, bgCumScale: cumBgScale,
                        bodyHeight: p.bodyHeight, torsoHeight: p.torsoHeight,
                        legJoints: p.legJoints
                    ))
                    tr.lastPoseFrame = poseFrameIdx
                    tr.lastBox = p.box
                    tr.lastHip = p.hip
                }
            }
            for (pi, p) in poses.enumerated() where !matchedPoses.contains(pi) {
                let s = PoseSample(
                    poseFrameIdx: poseFrameIdx, timeSec: timeSec,
                    box: p.box, hip: p.hip,
                    bgCumTx: cumBgTx, bgCumTy: cumBgTy, bgCumScale: cumBgScale,
                    bodyHeight: p.bodyHeight, torsoHeight: p.torsoHeight,
                    legJoints: p.legJoints
                )
                poseTracks.append(PoseTrack(id: nextPoseId, shotId: shotId, sample: s))
                nextPoseId += 1
            }
            poseFrameIdx += 1
        }

        frameIdx += 1
    }
}

proc.waitUntilExit()
let elapsed = Date().timeIntervalSince(tStart)
let durSec = Double(frameIdx) / fps

// --- Summarize Face / Blink results ---
var faceSummaries: [[String: Any]] = []
var maxBlinksAnyFace = 0
var maxBurst1sAnyFace = 0
var maxBurst1_5sAnyFace = 0
var maxBpmAnyFace = 0.0
var minGapAnyFace = 99.0

let sortedFaceTracks = faceTracks
    .filter { $0.samples.count >= 10 }
    .sorted { $0.samples.count > $1.samples.count }

for tr in sortedFaceTracks.prefix(8) {
    let m = analyzeBlinks(track: tr, fps: fps)
    if m.validSamples < 10 { continue }
    maxBlinksAnyFace = max(maxBlinksAnyFace, m.blinks.count)
    maxBurst1sAnyFace = max(maxBurst1sAnyFace, m.maxBlinksIn1s)
    maxBurst1_5sAnyFace = max(maxBurst1_5sAnyFace, m.maxBlinksIn1_5s)
    maxBpmAnyFace = max(maxBpmAnyFace, m.blinksPerMin)
    if m.minGapSec < minGapAnyFace { minGapAnyFace = m.minGapSec }

    var item: [String: Any] = [
        "id": tr.id,
        "shot": tr.shotId,
        "seenSec": r2(m.seenSec),
        "validFrames": m.validSamples,
        "medBoxH": r3(m.medBoxH),
        "medEyePx": r2(m.medEyePx),
        "baseEAR": r3(m.baseEAR),
        "minEAR": r3(m.minEAR),
        "blinks": m.blinks.count,
        "blinksPerMin": r2(m.blinksPerMin),
        "maxIn1s": m.maxBlinksIn1s,
        "maxIn1_5s": m.maxBlinksIn1_5s,
        "maxIn2s": m.maxBlinksIn2s,
        "minGapSec": m.minGapSec >= 90 ? -1 : r2(m.minGapSec),
        "blinkTimes": m.blinks.map { r2($0.peakSec) }
    ]
    if debugMode {
        item["earTrace"] = m.earTrace
    }
    faceSummaries.append(item)
}

// --- Summarize Body / Treadmill results ---
var poseSummaries: [[String: Any]] = []
var treadmillAlerts: [[String: Any]] = []

let analyzedPoses = poseTracks
    .compactMap { analyzeTreadmill(track: $0, poseFps: poseFps) }
    .sorted { $0.legMotionPerSec > $1.legMotionPerSec }

for pm in analyzedPoses.prefix(10) {
    // Unified duration-invariant treadmill heuristic (AVISO, #218 v2 seated-sailor + #249 v2 frontal-advance FP filters):
    // Sustained leg stepping (side or front view) on static background with negligible world/depth advance.
    // Excludes frontal camera-tracking walk ONLY when real forward advance + scale growth + zoom tracking all concur.
    let frontalTrackingAdvance = pm.scaleChangeRel >= 0.15
        && pm.bgZoomOverTrack >= 0.015
        && pm.effectiveAdvancePerSec >= 0.015
    let alert = pm.seenSec >= 2.5
        && pm.legSteps >= 10
        && pm.medBodyH >= 0.28
        && pm.ankleMotionPerSec >= 0.05
        && pm.legMotionPerSec >= 0.065
        && pm.stepRatePerSec >= 0.65
        && pm.bgShiftPerSec < 0.015
        && pm.bgZoomOverTrack < 0.030
        && pm.effectiveAdvancePerSec < 0.025
        && pm.legToAdvWorldRatio >= 3.2
        && !frontalTrackingAdvance

    let item: [String: Any] = [
        "id": pm.trackId,
        "shot": pm.shotId,
        "seenSec": r2(pm.seenSec),
        "samples": pm.samples,
        "legSteps": pm.legSteps,
        "medBodyH": r3(pm.medBodyH),
        "legMotionRaw": r4(pm.legMotionRaw),
        "legMotionNorm": r3(pm.legMotionNorm),
        "legMotionPerSec": r3(pm.legMotionPerSec),
        "ankleMotionPerSec": r3(pm.ankleMotionPerSec),
        "ankleSwingX": r3(pm.ankleSwingX),
        "ankleSwingY": r3(pm.ankleSwingY),
        "stepSwitchesX": pm.stepSwitchesX,
        "stepSwitchesY": pm.stepSwitchesY,
        "stepRatePerSec": r2(pm.stepRatePerSec),
        "hipTransImgNorm": r3(pm.hipTransImgNorm),
        "bgShiftOverTrackNorm": r3(pm.bgShiftOverTrackNorm),
        "bgShiftPerSec": r4(pm.bgShiftPerSec),
        "bgZoomOverTrack": r3(pm.bgZoomOverTrack),
        "hipTransWorldNorm": r3(pm.hipTransWorldNorm),
        "scaleChangeRel": r3(pm.scaleChangeRel),
        "effectiveAdvanceNorm": r3(pm.effectiveAdvanceNorm),
        "effectiveAdvancePerSec": r4(pm.effectiveAdvancePerSec),
        "legToAdvWorldRatio": r2(pm.legToAdvWorldRatio),
        "alert": alert
    ]
    poseSummaries.append(item)
    if alert {
        treadmillAlerts.append(item)
    }
}

let blinkFlag = (maxBurst1sAnyFace >= 3) || (maxBlinksAnyFace >= 8 && maxBpmAnyFace >= 55.0)
let treadmillFlag = !treadmillAlerts.isEmpty

let shotBgOut: [String: [String: Double]] = Dictionary(uniqueKeysWithValues: shotBgPath.keys.sorted().map { sid in
    (String(sid), ["path": r3(shotBgPath[sid] ?? 0), "zoom": r3(shotBgZoom[sid] ?? 0)])
})

let result: [String: Any] = [
    "file": (videoPath as NSString).lastPathComponent,
    "fps": fps,
    "poseFps": poseFps,
    "frames": frameIdx,
    "durSec": r2(durSec),
    "elapsedSec": r2(elapsed),
    "shots": shotId,
    "shotCuts": shotCutTimes,
    "shotBg": shotBgOut,
    "blinkSummary": [
        "flag": blinkFlag,
        "maxBlinks": maxBlinksAnyFace,
        "maxIn1s": maxBurst1sAnyFace,
        "maxIn1_5s": maxBurst1_5sAnyFace,
        "maxBpm": r2(maxBpmAnyFace),
        "minGapSec": minGapAnyFace >= 90 ? -1 : r2(minGapAnyFace),
        "faces": faceSummaries
    ],
    "treadmillSummary": [
        "flag": treadmillFlag,
        "alertCount": treadmillAlerts.count,
        "persons": poseSummaries
    ]
]

if let jsonData = try? JSONSerialization.data(withJSONObject: result, options: []),
   let jsonStr = String(data: jsonData, encoding: .utf8) {
    print(jsonStr)
}

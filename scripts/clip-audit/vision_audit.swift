import Foundation
import Vision
import CoreGraphics
import Accelerate

// Lightweight per-clip Vision human motion analyzer
// Usage: vision_audit <ffmpeg_path> <video_path> [fps=5] [w=640] [h=360]
// Outputs one JSON line to stdout.

struct PointF {
    var x: Double // normalized [0,1] image coords, origin top-left
    var y: Double
}

struct RectF {
    var x: Double
    var y: Double
    var w: Double
    var h: Double
    var area: Double { w * h }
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

struct PersonDet {
    var box: RectF
    var joints: [String: (PointF, Double)] // name -> (pt, conf)
    var source: String // "pose" or "rect" or "both"
}

struct TrackStep {
    var frameIdx: Int
    var box: RectF
    var jointDispMed: Double? // normalized by height, bg-affine-compensated
    var jointDispP90: Double?
    var jointDispMaxLimb: Double? // wrists/elbows/head max, bg-affine-compensated
    var relPoseP90: Double? // joint displacement relative to person torso anchor (invariant to boat/camera sway!)
    var relLimbMax: Double? // head/arm displacement relative to torso anchor
    var numMatchedJoints: Int
    var pixMad: Double // 0..255 abs diff inside core box after bg affine warp
    var pixP90: Double
    var pixFracChanged: Double // fraction of pixels with abs diff > 8
}

class Track {
    var id: Int
    var lastFrame: Int
    var lastBox: RectF
    var lastJoints: [String: (PointF, Double)]
    var steps: [TrackStep] = []
    var seenFrames: Int = 1
    var boxHeights: [Double] = []

    init(id: Int, frameIdx: Int, det: PersonDet) {
        self.id = id
        self.lastFrame = frameIdx
        self.lastBox = det.box
        self.lastJoints = det.joints
        self.boxHeights.append(det.box.h)
    }
}

struct AffineModel {
    var tx: Double // in pixels of bgW x bgH
    var ty: Double
    var scale: Double // around center (bgW/2, bgH/2)
    var bgPointsUsed: Int
    var bgMad: Double // residual MAD of background patches
    var camMotionPx: Double // in normalized fraction of width
}

// Convert RGB24 buffer to luminance Float array of size w*h
func rgbToLuma(_ rgb: UnsafePointer<UInt8>, w: Int, h: Int) -> [Float] {
    var out = [Float](repeating: 0, count: w * h)
    for i in 0..<(w * h) {
        let r = Float(rgb[i * 3])
        let g = Float(rgb[i * 3 + 1])
        let b = Float(rgb[i * 3 + 2])
        out[i] = 0.299 * r + 0.587 * g + 0.114 * b
    }
    return out
}

func downsample2x(_ src: [Float], w: Int, h: Int) -> ([Float], Int, Int) {
    let nw = w / 2
    let nh = h / 2
    var dst = [Float](repeating: 0, count: nw * nh)
    for y in 0..<nh {
        let sy = y * 2
        for x in 0..<nw {
            let sx = x * 2
            dst[y * nw + x] = 0.25 * (src[sy * w + sx] + src[sy * w + sx + 1] + src[(sy + 1) * w + sx] + src[(sy + 1) * w + sx + 1])
        }
    }
    return (dst, nw, nh)
}

@inline(__always)
func sampleBilinear(_ img: [Float], w: Int, h: Int, x: Double, y: Double) -> Float {
    let cx = max(0.0, min(Double(w - 1) - 1e-4, x))
    let cy = max(0.0, min(Double(h - 1) - 1e-4, y))
    let x0 = Int(cx)
    let y0 = Int(cy)
    let fx = Float(cx - Double(x0))
    let fy = Float(cy - Double(y0))
    let v00 = img[y0 * w + x0]
    let v10 = img[y0 * w + x0 + 1]
    let v01 = img[(y0 + 1) * w + x0]
    let v11 = img[(y0 + 1) * w + x0 + 1]
    let top = v00 + fx * (v10 - v00)
    let bot = v01 + fx * (v11 - v01)
    return top + fy * (bot - top)
}

func isInAnyMask(_ x: Int, _ y: Int, w: Int, h: Int, boxes: [RectF], pad: Double) -> Bool {
    let nx = (Double(x) + 0.5) / Double(w)
    let ny = (Double(y) + 0.5) / Double(h)
    for b in boxes {
        if nx >= b.x - pad && nx <= b.x + b.w + pad && ny >= b.y - pad && ny <= b.y + b.h + pad {
            return true
        }
    }
    return false
}

// Estimate background similarity transform (tx, ty, s) mapping prev -> curr outside person boxes
func estimateBackgroundAffine(prev: [Float], curr: [Float], w: Int, h: Int, excludeBoxes: [RectF]) -> AffineModel {
    let patchR = 4 // 9x9 patch
    let searchR = 8 // +-8 px search in 160x90 (~5% of frame width per 0.2s)
    let step = 10
    struct FlowSample {
        var x: Double
        var y: Double
        var u: Double
        var v: Double
        var tex: Double
    }
    var candidates: [FlowSample] = []

    for py in stride(from: patchR + searchR, to: h - patchR - searchR, by: step) {
        for px in stride(from: patchR + searchR, to: w - patchR - searchR, by: step) {
            if isInAnyMask(px, py, w: w, h: h, boxes: excludeBoxes, pad: 0.04) { continue }
            // Check patch texture (sum abs gradient)
            var tex: Float = 0
            for dy in -patchR...patchR {
                let row = (py + dy) * w
                for dx in -patchR..<patchR {
                    tex += abs(prev[row + px + dx + 1] - prev[row + px + dx])
                }
            }
            if tex < 180 { continue } // skip flat sky/wall
            candidates.append(FlowSample(x: Double(px), y: Double(py), u: 0, v: 0, tex: Double(tex)))
        }
    }

    // Fallback: relax mask pad if almost all frame is covered by people
    if candidates.count < 6 {
        for py in stride(from: patchR + searchR, to: h - patchR - searchR, by: step) {
            for px in stride(from: patchR + searchR, to: w - patchR - searchR, by: step) {
                if isInAnyMask(px, py, w: w, h: h, boxes: excludeBoxes, pad: 0.0) { continue }
                var tex: Float = 0
                for dy in -patchR...patchR {
                    let row = (py + dy) * w
                    for dx in -patchR..<patchR {
                        tex += abs(prev[row + px + dx + 1] - prev[row + px + dx])
                    }
                }
                if tex < 120 { continue }
                candidates.append(FlowSample(x: Double(px), y: Double(py), u: 0, v: 0, tex: Double(tex)))
            }
        }
    }

    // Keep top 48 textured patches distributed across space
    candidates.sort { $0.tex > $1.tex }
    let chosen = Array(candidates.prefix(48))
    if chosen.count < 4 {
        return AffineModel(tx: 0, ty: 0, scale: 1.0, bgPointsUsed: 0, bgMad: -1, camMotionPx: 0)
    }

    var flows: [(x: Double, y: Double, u: Double, v: Double, sad: Double)] = []
    for c in chosen {
        let px = Int(c.x)
        let py = Int(c.y)
        var bestSad: Float = 1e12
        var bestDx = 0
        var bestDy = 0
        for sdy in -searchR...searchR {
            for sdx in -searchR...searchR {
                var sad: Float = 0
                for dy in -patchR...patchR {
                    let r1 = (py + dy) * w
                    let r2 = (py + dy + sdy) * w
                    for dx in -patchR...patchR {
                        sad += abs(prev[r1 + px + dx] - curr[r2 + px + dx + sdx])
                    }
                }
                if sad < bestSad {
                    bestSad = sad
                    bestDx = sdx
                    bestDy = sdy
                }
            }
        }
        // Reject terrible matches (likely occluded or strong smoke/waves)
        let meanSad = Double(bestSad) / Double((2 * patchR + 1) * (2 * patchR + 1))
        if meanSad < 30.0 {
            flows.append((c.x, c.y, Double(bestDx), Double(bestDy), meanSad))
        }
    }

    if flows.count < 4 {
        return AffineModel(tx: 0, ty: 0, scale: 1.0, bgPointsUsed: flows.count, bgMad: -1, camMotionPx: 0)
    }

    let cx = Double(w) * 0.5
    let cy = Double(h) * 0.5

    // Initial robust estimate with medians
    let us = flows.map { $0.u }.sorted()
    let vs = flows.map { $0.v }.sorted()
    var tx = us[us.count / 2]
    var ty = vs[vs.count / 2]
    var s = 1.0

    // IRLS for 3-param similarity (tx, ty, ds = s-1):
    // u_i = tx + ds * rx_i, v_i = ty + ds * ry_i
    for _ in 0..<5 {
        var wsum = 0.0, swx = 0.0, swy = 0.0, swu = 0.0, swv = 0.0
        var swrr = 0.0, swru = 0.0
        let ds = s - 1.0
        for f in flows {
            let rx = f.x - cx
            let ry = f.y - cy
            let errX = f.u - (tx + ds * rx)
            let errY = f.v - (ty + ds * ry)
            let err = hypot(errX, errY)
            let wt = 1.0 / max(0.5, err) // L1-like robust weight
            wsum += wt
            swx += wt * rx
            swy += wt * ry
            swu += wt * f.u
            swv += wt * f.v
            swrr += wt * (rx * rx + ry * ry)
            swru += wt * (rx * f.u + ry * f.v)
        }
        // Solve 3x3 normal equations simply via centered coords:
        let mx = swx / wsum
        let my = swy / wsum
        let mu = swu / wsum
        let mv = swv / wsum
        var num = 0.0
        var den = 0.0
        for f in flows {
            let rx = f.x - cx
            let ry = f.y - cy
            let err = hypot(f.u - (tx + (s - 1.0) * rx), f.v - (ty + (s - 1.0) * ry))
            let wt = 1.0 / max(0.5, err)
            let drx = rx - mx
            let dry = ry - my
            num += wt * (drx * (f.u - mu) + dry * (f.v - mv))
            den += wt * (drx * drx + dry * dry)
        }
        let newDs = den > 1e-6 ? max(-0.12, min(0.12, num / den)) : 0.0
        let newTx = mu - newDs * mx
        let newTy = mv - newDs * my
        tx = newTx; ty = newTy; s = 1.0 + newDs
    }

    // Compute residual MAD of background pixels outside person boxes
    var resSum = 0.0
    var resCnt = 0
    for y in stride(from: 6, to: h - 6, by: 2) {
        for x in stride(from: 6, to: w - 6, by: 2) {
            if isInAnyMask(x, y, w: w, h: h, boxes: excludeBoxes, pad: 0.04) { continue }
            let px = (Double(x) - cx - tx) / s + cx
            let py = (Double(y) - cy - ty) / s + cy
            if px < 0 || py < 0 || px >= Double(w - 1) || py >= Double(h - 1) { continue }
            let pv = sampleBilinear(prev, w: w, h: h, x: px, y: py)
            resSum += Double(abs(curr[y * w + x] - pv))
            resCnt += 1
        }
    }
    let bgMad = resCnt > 0 ? resSum / Double(resCnt) : -1
    let camMotionNorm = (hypot(tx, ty) + abs(s - 1.0) * Double(w) * 0.35) / Double(w)
    return AffineModel(tx: tx, ty: ty, scale: s, bgPointsUsed: flows.count, bgMad: bgMad, camMotionPx: camMotionNorm)
}

func makeCGImage(rgb: Data, w: Int, h: Int) -> CGImage? {
    let cs = CGColorSpaceCreateDeviceRGB()
    let info = CGBitmapInfo(rawValue: CGImageAlphaInfo.none.rawValue)
    guard let provider = CGDataProvider(data: rgb as CFData) else { return nil }
    return CGImage(width: w, height: h, bitsPerComponent: 8, bitsPerPixel: 24, bytesPerRow: w * 3, space: cs, bitmapInfo: info, provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
}

let trackedJoints: [VNHumanBodyPoseObservation.JointName] = [
    .nose, .leftEye, .rightEye, .leftEar, .rightEar,
    .neck, .leftShoulder, .rightShoulder,
    .leftElbow, .rightElbow, .leftWrist, .rightWrist,
    .root, .leftHip, .rightHip, .leftKnee, .rightKnee, .leftAnkle, .rightAnkle
]
let limbJointNames: Set<String> = Set([
    VNHumanBodyPoseObservation.JointName.nose,
    .leftEye, .rightEye, .leftEar, .rightEar,
    .leftElbow, .rightElbow, .leftWrist, .rightWrist
].map { $0.rawValue.rawValue })
let anchorJointNames: Set<String> = Set([
    VNHumanBodyPoseObservation.JointName.neck,
    .leftShoulder, .rightShoulder, .root, .leftHip, .rightHip
].map { $0.rawValue.rawValue })

func detectPeople(_ cgImg: CGImage) -> [PersonDet] {
    let poseReq = VNDetectHumanBodyPoseRequest()
    let rectReq = VNDetectHumanRectanglesRequest()
    rectReq.upperBodyOnly = false
    let handler = VNImageRequestHandler(cgImage: cgImg, options: [:])
    try? handler.perform([poseReq, rectReq])

    var dets: [PersonDet] = []

    if let poses = poseReq.results {
        for p in poses {
            guard let pts = try? p.recognizedPoints(.all) else { continue }
            var jmap: [String: (PointF, Double)] = [:]
            var minX = 1.0, minY = 1.0, maxX = 0.0, maxY = 0.0
            var confCnt = 0
            for jn in trackedJoints {
                if let pt = pts[jn], pt.confidence >= 0.20 {
                    let x = Double(pt.location.x)
                    let y = 1.0 - Double(pt.location.y) // flip Y to top-left
                    let name = jn.rawValue.rawValue
                    jmap[name] = (PointF(x: x, y: y), Double(pt.confidence))
                    if pt.confidence >= 0.30 {
                        minX = min(minX, x); maxX = max(maxX, x)
                        minY = min(minY, y); maxY = max(maxY, y)
                        confCnt += 1
                    }
                }
            }
            if confCnt < 3 { continue }
            let bw = max(0.04, maxX - minX)
            let bh = max(0.06, maxY - minY)
            // Expand slightly around joints to cover head/shoulders/torso
            let box = RectF(
                x: max(0.0, minX - bw * 0.18),
                y: max(0.0, minY - bh * 0.15),
                w: min(1.0, bw * 1.36),
                h: min(1.0, bh * 1.25)
            )
            dets.append(PersonDet(box: box, joints: jmap, source: "pose"))
        }
    }

    if let rects = rectReq.results {
        for r in rects {
            let b = r.boundingBox
            let box = RectF(x: Double(b.minX), y: 1.0 - Double(b.maxY), w: Double(b.width), h: Double(b.height))
            if box.w < 0.03 || box.h < 0.06 { continue }
            // Merge into matching pose if IoU >= 0.25 or pose center inside rect
            var matchedIdx: Int? = nil
            var bestScore = 0.0
            for i in 0..<dets.count {
                if dets[i].source == "rect" { continue }
                let ov = iou(box, dets[i].box)
                let inside = dets[i].box.cx >= box.x && dets[i].box.cx <= box.x + box.w && dets[i].box.cy >= box.y && dets[i].box.cy <= box.y + box.h
                if (ov >= 0.20 || inside) && ov + (inside ? 0.2 : 0) > bestScore {
                    bestScore = ov + (inside ? 0.2 : 0)
                    matchedIdx = i
                }
            }
            if let mi = matchedIdx {
                // Blend/expand box to human rect (usually tighter & fuller than pose)
                dets[mi].box = box
                dets[mi].source = "both"
            } else {
                dets.append(PersonDet(box: box, joints: [:], source: "rect"))
            }
        }
    }
    return dets
}

func percentile(_ arr: [Double], _ p: Double) -> Double {
    guard !arr.isEmpty else { return 0.0 }
    let s = arr.sorted()
    let idx = min(s.count - 1, max(0, Int(Double(s.count - 1) * p)))
    return s[idx]
}

// --- MAIN ---
let args = CommandLine.arguments
if args.count < 3 {
    fputs("Usage: vision_audit <ffmpeg> <video> [fps=5] [w=640] [h=360]\n", stderr)
    exit(1)
}
let ffmpegPath = args[1]
let videoPath = args[2]
let fps = args.count > 3 ? (Double(args[3]) ?? 5.0) : 5.0
let W = args.count > 4 ? (Int(args[4]) ?? 640) : 640
let H = args.count > 5 ? (Int(args[5]) ?? 360) : 360
let frameBytes = W * H * 3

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
    fputs("Failed to run ffmpeg: \(error)\n", stderr)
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

var prevLuma320: [Float]? = nil
var prevLuma160: [Float]? = nil
var prevBoxes: [RectF] = []
var tracks: [Track] = []
var nextTrackId = 1
var frameIdx = 0
var camMotions: [Double] = []
var bgMads: [Double] = []
var rawDetCounts: [Int] = []
var scales: [Double] = []

let l320W = W / 2
let l320H = H / 2
let l160W = W / 4
let l160H = H / 4

let tStart = Date()

while let frameData = readExact(frameBytes) {
    autoreleasepool {
        guard let cg = makeCGImage(rgb: frameData, w: W, h: H) else { return }
        let dets = detectPeople(cg)
        rawDetCounts.append(dets.count)

        let lumaFull = frameData.withUnsafeBytes { ptr -> [Float] in
            rgbToLuma(ptr.bindMemory(to: UInt8.self).baseAddress!, w: W, h: H)
        }
        let (l320, _, _) = downsample2x(lumaFull, w: W, h: H)
        let (l160, _, _) = downsample2x(l320, w: l320W, h: l320H)

        var aff = AffineModel(tx: 0, ty: 0, scale: 1.0, bgPointsUsed: 0, bgMad: -1, camMotionPx: 0)
        if let p160 = prevLuma160, let p320 = prevLuma320 {
            let excl = prevBoxes + dets.map { $0.box }
            aff = estimateBackgroundAffine(prev: p160, curr: l160, w: l160W, h: l160H, excludeBoxes: excl)
            camMotions.append(aff.camMotionPx)
            scales.append(abs(aff.scale - 1.0))
            if aff.bgMad >= 0 { bgMads.append(aff.bgMad) }

            // Match detections to active tracks (seen within last 3 frames)
            var usedTracks = Set<Int>()
            var matchedDets = Set<Int>()

            var pairs: [(di: Int, ti: Int, score: Double)] = []
            for (di, d) in dets.enumerated() {
                for (ti, tr) in tracks.enumerated() {
                    if frameIdx - tr.lastFrame > 3 { continue }
                    let ov = iou(d.box, tr.lastBox)
                    let cd = hypot(d.box.cx - tr.lastBox.cx, d.box.cy - tr.lastBox.cy)
                    if ov >= 0.15 || cd < 0.12 {
                        pairs.append((di, ti, ov * 2.0 - cd))
                    }
                }
            }
            pairs.sort { $0.score > $1.score }

            for p in pairs {
                if matchedDets.contains(p.di) || usedTracks.contains(p.ti) { continue }
                matchedDets.insert(p.di)
                usedTracks.insert(p.ti)
                let d = dets[p.di]
                let tr = tracks[p.ti]
                let gap = Double(frameIdx - tr.lastFrame) // normalize if skipped a frame

                // 1) Keypoint displacement after bg affine prediction + torso-relative displacement
                var jDisps: [Double] = []
                var limbDisps: [Double] = []
                var relDisps: [Double] = []
                var relLimbDisps: [Double] = []
                if gap == 1.0 {
                    let hNorm = max(0.08, 0.5 * (d.box.h + tr.lastBox.h))
                    // Compute matched anchor centroid in prev & curr for camera/sway-invariant relative pose
                    var prevAx = 0.0, prevAy = 0.0, currAx = 0.0, currAy = 0.0, aCnt = 0
                    for (name, (ptCurr, confCurr)) in d.joints where confCurr >= 0.30 && anchorJointNames.contains(name) {
                        if let (ptPrev, confPrev) = tr.lastJoints[name], confPrev >= 0.30 {
                            prevAx += ptPrev.x; prevAy += ptPrev.y
                            currAx += ptCurr.x; currAy += ptCurr.y
                            aCnt += 1
                        }
                    }
                    let hasAnchor = aCnt >= 2
                    if hasAnchor {
                        prevAx /= Double(aCnt); prevAy /= Double(aCnt)
                        currAx /= Double(aCnt); currAy /= Double(aCnt)
                    }
                    for (name, (ptCurr, confCurr)) in d.joints {
                        if confCurr < 0.30 { continue }
                        guard let (ptPrev, confPrev) = tr.lastJoints[name], confPrev >= 0.30 else { continue }
                        let rx = ptPrev.x - 0.5
                        let ry = ptPrev.y - 0.5
                        let predX = 0.5 + aff.scale * rx + aff.tx / Double(l160W)
                        let predY = 0.5 + aff.scale * ry + aff.ty / Double(l160H)
                        let dist = hypot(ptCurr.x - predX, ptCurr.y - predY) / hNorm
                        jDisps.append(dist)
                        if limbJointNames.contains(name) {
                            limbDisps.append(dist)
                        }
                        if hasAnchor {
                            let rPrevX = ptPrev.x - prevAx
                            let rPrevY = ptPrev.y - prevAy
                            let rCurrX = ptCurr.x - currAx
                            let rCurrY = ptCurr.y - currAy
                            let rDist = hypot(rCurrX - rPrevX, rCurrY - rPrevY) / hNorm
                            relDisps.append(rDist)
                            if limbJointNames.contains(name) {
                                relLimbDisps.append(rDist)
                            }
                        }
                    }
                }

                // 2) Inner-person pixel residual in 320x180 after inverse bg affine warp
                var diffs: [Double] = []
                var changed = 0
                if gap == 1.0 {
                    let b = d.box
                    // Shrink box slightly so outer edge background doesn't leak in
                    let bx0 = max(1, Int((b.x + b.w * 0.12) * Double(l320W)))
                    let bx1 = min(l320W - 2, Int((b.x + b.w * 0.88) * Double(l320W)))
                    let by0 = max(1, Int((b.y + b.h * 0.05) * Double(l320H)))
                    let by1 = min(l320H - 2, Int((b.y + b.h * 0.90) * Double(l320H)))
                    let cx320 = Double(l320W) * 0.5
                    let cy320 = Double(l320H) * 0.5
                    let tx320 = aff.tx * 2.0
                    let ty320 = aff.ty * 2.0
                    if bx1 > bx0 + 2 && by1 > by0 + 2 {
                        diffs.reserveCapacity(((bx1 - bx0) / 2 + 1) * ((by1 - by0) / 2 + 1))
                        for y in stride(from: by0, to: by1, by: 2) {
                            for x in stride(from: bx0, to: bx1, by: 2) {
                                let px = (Double(x) - cx320 - tx320) / aff.scale + cx320
                                let py = (Double(y) - cy320 - ty320) / aff.scale + cy320
                                if px < 0 || py < 0 || px >= Double(l320W - 1) || py >= Double(l320H - 1) { continue }
                                let pv = sampleBilinear(p320, w: l320W, h: l320H, x: px, y: py)
                                let df = Double(abs(l320[y * l320W + x] - pv))
                                diffs.append(df)
                                if df > 8.0 { changed += 1 }
                            }
                        }
                    }
                }

                if gap == 1.0 && !diffs.isEmpty {
                    let mad = diffs.reduce(0.0, +) / Double(diffs.count)
                    let p90 = percentile(diffs, 0.90)
                    let frac = Double(changed) / Double(diffs.count)
                    let jMed = jDisps.isEmpty ? nil : percentile(jDisps, 0.50)
                    let jP90 = jDisps.isEmpty ? nil : percentile(jDisps, 0.90)
                    let jLimb = limbDisps.isEmpty ? nil : limbDisps.max()
                    let rP90 = relDisps.isEmpty ? nil : percentile(relDisps, 0.90)
                    let rLimb = relLimbDisps.isEmpty ? nil : relLimbDisps.max()
                    tr.steps.append(TrackStep(
                        frameIdx: frameIdx, box: d.box,
                        jointDispMed: jMed, jointDispP90: jP90, jointDispMaxLimb: jLimb,
                        relPoseP90: rP90, relLimbMax: rLimb,
                        numMatchedJoints: jDisps.count,
                        pixMad: mad, pixP90: p90, pixFracChanged: frac
                    ))
                }

                tr.lastFrame = frameIdx
                tr.lastBox = d.box
                tr.lastJoints = d.joints
                tr.seenFrames += 1
                tr.boxHeights.append(d.box.h)
            }

            // Create new tracks for unmatched detections
            for (di, d) in dets.enumerated() where !matchedDets.contains(di) {
                tracks.append(Track(id: nextTrackId, frameIdx: frameIdx, det: d))
                nextTrackId += 1
            }
        } else {
            for d in dets {
                tracks.append(Track(id: nextTrackId, frameIdx: frameIdx, det: d))
                nextTrackId += 1
            }
        }

        prevLuma320 = l320
        prevLuma160 = l160
        prevBoxes = dets.map { $0.box }
        frameIdx += 1
    }
}

proc.waitUntilExit()
let elapsed = Date().timeIntervalSince(tStart)
let durSec = Double(frameIdx) / fps

// Filter valid tracks (present for at least ~1.0 sec)
let minFrames = max(3, Int(fps * 1.0))
let validTracks = tracks.filter { $0.seenFrames >= minFrames && !$0.steps.isEmpty }
    .sorted { ($0.seenFrames * 100 + Int(percentile($0.boxHeights, 0.5) * 100)) > ($1.seenFrames * 100 + Int(percentile($1.boxHeights, 0.5) * 100)) }

// Keep up to top 10 persistent tracks
let topTracks = Array(validTracks.prefix(10))

let camMed = percentile(camMotions, 0.50)
let camP90 = percentile(camMotions, 0.90)
let bgMadMed = percentile(bgMads, 0.50)
let scaleMed = percentile(scales, 0.50)
let camaraFija = camP90 < 0.008 && scaleMed < 0.003 && bgMadMed < 4.5

var personJsonList: [[String: Any]] = []
for tr in topTracks {
    let jMeds = tr.steps.compactMap { $0.jointDispMed }
    let jP90s = tr.steps.compactMap { $0.jointDispP90 }
    let jLimbs = tr.steps.compactMap { $0.jointDispMaxLimb }
    let rP90s = tr.steps.compactMap { $0.relPoseP90 }
    let rLimbs = tr.steps.compactMap { $0.relLimbMax }
    let pMads = tr.steps.map { $0.pixMad }
    let pP90s = tr.steps.map { $0.pixP90 }
    let pFracs = tr.steps.map { $0.pixFracChanged }
    let medCx = percentile(tr.steps.map { $0.box.cx }, 0.50)
    let medCy = percentile(tr.steps.map { $0.box.cy }, 0.50)
    let medW = percentile(tr.steps.map { $0.box.w }, 0.50)

    // Per-step compact tuple: [frameIdx, jMed, jP90, jLimb, rP90, rLimb, pixMad, pixP90, pixFrac]
    let stepCompact: [[Any]] = tr.steps.map { s in
        [
            s.frameIdx,
            round((s.jointDispMed ?? -1) * 10000) / 10000,
            round((s.jointDispP90 ?? -1) * 10000) / 10000,
            round((s.jointDispMaxLimb ?? -1) * 10000) / 10000,
            round((s.relPoseP90 ?? -1) * 10000) / 10000,
            round((s.relLimbMax ?? -1) * 10000) / 10000,
            round(s.pixMad * 100) / 100,
            round(s.pixP90 * 100) / 100,
            round(s.pixFracChanged * 1000) / 1000
        ]
    }

    var bestStreak = 0
    var curStreak = 0
    for s in tr.steps {
        let jQuiet = (s.jointDispP90 == nil) || (s.jointDispP90! < 0.015)
        let rQuiet = (s.relPoseP90 == nil) || (s.relPoseP90! < 0.012)
        let pQuiet = s.pixMad < 4.0 && s.pixP90 < 10.0
        if jQuiet && rQuiet && pQuiet {
            curStreak += 1
            bestStreak = max(bestStreak, curStreak)
        } else {
            curStreak = 0
        }
    }

    personJsonList.append([
        "id": tr.id,
        "seenSec": round((Double(tr.seenFrames) / fps) * 100) / 100,
        "steps": tr.steps.count,
        "medCx": round(medCx * 1000) / 1000,
        "medCy": round(medCy * 1000) / 1000,
        "medW": round(medW * 1000) / 1000,
        "medHeight": round(percentile(tr.boxHeights, 0.50) * 1000) / 1000,
        "jointMed": jMeds.isEmpty ? -1 : round(percentile(jMeds, 0.50) * 10000) / 10000,
        "jointP90": jP90s.isEmpty ? -1 : round(percentile(jP90s, 0.90) * 10000) / 10000,
        "jointP50ofP90": jP90s.isEmpty ? -1 : round(percentile(jP90s, 0.50) * 10000) / 10000,
        "limbMed": jLimbs.isEmpty ? -1 : round(percentile(jLimbs, 0.50) * 10000) / 10000,
        "limbP90": jLimbs.isEmpty ? -1 : round(percentile(jLimbs, 0.90) * 10000) / 10000,
        "relPoseMed": rP90s.isEmpty ? -1 : round(percentile(rP90s, 0.50) * 10000) / 10000,
        "relPoseP90": rP90s.isEmpty ? -1 : round(percentile(rP90s, 0.90) * 10000) / 10000,
        "relLimbMed": rLimbs.isEmpty ? -1 : round(percentile(rLimbs, 0.50) * 10000) / 10000,
        "relLimbP90": rLimbs.isEmpty ? -1 : round(percentile(rLimbs, 0.90) * 10000) / 10000,
        "pixMadMed": round(percentile(pMads, 0.50) * 100) / 100,
        "pixMadP90": round(percentile(pMads, 0.90) * 100) / 100,
        "pixP90Med": round(percentile(pP90s, 0.50) * 100) / 100,
        "pixFracMed": round(percentile(pFracs, 0.50) * 1000) / 1000,
        "quietStreakSecProv": round((Double(bestStreak) / fps) * 100) / 100,
        "hasJoints": !jMeds.isEmpty,
        "stepData": stepCompact
    ])
}

let result: [String: Any] = [
    "file": (videoPath as NSString).lastPathComponent,
    "fps": fps,
    "frames": frameIdx,
    "durSec": round(durSec * 100) / 100,
    "elapsedSec": round(elapsed * 100) / 100,
    "camMotionMed": round(camMed * 100000) / 100000,
    "camMotionP90": round(camP90 * 100000) / 100000,
    "scaleMed": round(scaleMed * 100000) / 100000,
    "bgMadMed": round(bgMadMed * 100) / 100,
    "camaraFija": camaraFija,
    "maxRawDets": rawDetCounts.max() ?? 0,
    "medRawDets": Double(rawDetCounts.isEmpty ? 0 : rawDetCounts.sorted()[rawDetCounts.count / 2]),
    "numTracks": topTracks.count,
    "persons": personJsonList
]

if let jsonData = try? JSONSerialization.data(withJSONObject: result, options: []),
   let jsonStr = String(data: jsonData, encoding: .utf8) {
    print(jsonStr)
}

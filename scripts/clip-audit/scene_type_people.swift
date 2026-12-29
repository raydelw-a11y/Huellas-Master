import Foundation
import Vision
import ImageIO
import CoreGraphics
import AVFoundation

struct ClipSpec: Codable {
    let label: String
    let group: String?
    let path: String
}

struct FramePeopleMetrics: Codable {
    let timeSec: Double
    let humanUpperCount: Int
    let humanUpperMaxConf: Float
    let humanUpperMaxArea: Double
    let humanFullCount: Int
    let humanFullMaxConf: Float
    let humanFullMaxArea: Double
    let faceCount: Int
    let faceMaxConf: Float
    let faceMaxArea: Double
}

struct ClipPeopleResult: Codable {
    let label: String
    let group: String?
    let file: String
    let durationSec: Double?
    let framesSampled: Int
    let framesWithHumanUpper: Int
    let framesWithHumanFull: Int
    let framesWithFace: Int
    let maxHumanUpperConf: Float
    let maxHumanUpperArea: Double
    let maxHumanFullConf: Float
    let maxHumanFullArea: Double
    let maxFaceConf: Float
    let maxFaceArea: Double
    let elapsedMs: Double
    let frames: [FramePeopleMetrics]?
    let error: String?
}

struct TimelineShotSummary: Codable {
    let file: String
    let durationSec: Double
    let stepSec: Double
    let framesSampled: Int
    let framesWithPeople: Int
    let framePeopleRatio: Double
    let shotsDetected: Int
    let shotsWithPeople: Int
    let shotPeopleRatio: Double
    let shotCutDistThreshold: Float
    let elapsedMs: Double
}

let defaultFFmpeg = "ffmpeg"

func videoDuration(_ path: String) -> Double? {
    let asset = AVURLAsset(url: URL(fileURLWithPath: path))
    let s = CMTimeGetSeconds(asset.duration)
    return (s.isFinite && s > 0) ? s : nil
}

func extractFrame(ffmpeg: String, videoPath: String, timeSec: Double, outPath: String) -> Bool {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: ffmpeg)
    proc.arguments = [
        "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
        "-threads", "1",
        "-ss", String(format: "%.3f", max(0.0, timeSec)),
        "-i", videoPath,
        "-frames:v", "1",
        "-vf", "scale='min(960,iw)':-2",
        "-q:v", "2",
        outPath
    ]
    proc.standardInput = FileHandle.nullDevice
    proc.standardOutput = FileHandle.nullDevice
    proc.standardError = FileHandle.nullDevice
    do {
        try proc.run()
        proc.waitUntilExit()
        guard proc.terminationStatus == 0,
              let attrs = try? FileManager.default.attributesOfItem(atPath: outPath),
              let sz = attrs[.size] as? NSNumber, sz.intValue > 500 else { return false }
        return true
    } catch {
        return false
    }
}

func extractTimelineFrames(ffmpeg: String, videoPath: String, stepSec: Double, outDir: String) -> [String] {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: ffmpeg)
    let fpsExpr = String(format: "fps=1/%.3f,scale='min(960,iw)':-2", stepSec)
    proc.arguments = [
        "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
        "-threads", "1",
        "-i", videoPath,
        "-vf", fpsExpr,
        "-q:v", "2",
        "\(outDir)/f_%04d.jpg"
    ]
    proc.standardInput = FileHandle.nullDevice
    proc.standardOutput = FileHandle.nullDevice
    proc.standardError = FileHandle.nullDevice
    do {
        try proc.run()
        proc.waitUntilExit()
        guard proc.terminationStatus == 0 else { return [] }
        let items = (try? FileManager.default.contentsOfDirectory(atPath: outDir)) ?? []
        return items.filter { $0.hasPrefix("f_") && $0.hasSuffix(".jpg") }.sorted().map { "\(outDir)/\($0)" }
    } catch {
        return []
    }
}

func loadCGImage(_ path: String) -> CGImage? {
    guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil) else { return nil }
    return CGImageSourceCreateImageAtIndex(src, 0, nil)
}

func analyzeImage(_ cgImage: CGImage, includeFeaturePrint: Bool = false) throws -> (FramePeopleMetrics, VNFeaturePrintObservation?) {
    let upperReq = VNDetectHumanRectanglesRequest()
    upperReq.upperBodyOnly = true
    let fullReq = VNDetectHumanRectanglesRequest()
    fullReq.upperBodyOnly = false
    let faceReq = VNDetectFaceRectanglesRequest()

    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    try handler.perform([upperReq, fullReq, faceReq])

    var fp: VNFeaturePrintObservation? = nil
    if includeFeaturePrint {
        let r = VNGenerateImageFeaturePrintRequest()
        try handler.perform([r])
        fp = r.results?.first as? VNFeaturePrintObservation
    }

    let uppers = upperReq.results ?? []
    let fulls = fullReq.results ?? []
    let faces = faceReq.results ?? []

    func stats(_ obs: [VNDetectedObjectObservation]) -> (Int, Float, Double) {
        var maxC: Float = 0
        var maxA: Double = 0
        for o in obs {
            if o.confidence > maxC { maxC = o.confidence }
            let a = Double(o.boundingBox.width * o.boundingBox.height)
            if a > maxA { maxA = a }
        }
        return (obs.count, maxC, (maxA * 10000).rounded() / 10000)
    }

    let u = stats(uppers)
    let f = stats(fulls)
    let fa = stats(faces)

    let metrics = FramePeopleMetrics(
        timeSec: 0,
        humanUpperCount: u.0,
        humanUpperMaxConf: u.1,
        humanUpperMaxArea: u.2,
        humanFullCount: f.0,
        humanFullMaxConf: f.1,
        humanFullMaxArea: f.2,
        faceCount: fa.0,
        faceMaxConf: fa.1,
        faceMaxArea: fa.2
    )
    return (metrics, fp)
}

func analyzeClip(spec: ClipSpec, ffmpeg: String, tmpDir: String, includeFrames: Bool) -> ClipPeopleResult {
    let t0 = CFAbsoluteTimeGetCurrent()
    let dur = videoDuration(spec.path)
    let times: [Double]
    if let d = dur {
        times = [d * 0.15, d * 0.50, d * 0.85].map { max(0.0, min(d - 0.1, ($0 * 100).rounded() / 100)) }
    } else {
        times = [0.5, 2.0, 3.5]
    }

    var frameMetrics: [FramePeopleMetrics] = []
    var fUpper = 0, fFull = 0, fFace = 0
    var maxUC: Float = 0, maxFC: Float = 0, maxFaC: Float = 0
    var maxUA: Double = 0, maxFA: Double = 0, maxFaA: Double = 0

    for t in times {
        let outImg = "\(tmpDir)/st_\(UUID().uuidString).jpg"
        defer { try? FileManager.default.removeItem(atPath: outImg) }
        guard extractFrame(ffmpeg: ffmpeg, videoPath: spec.path, timeSec: t, outPath: outImg),
              let cg = loadCGImage(outImg) else { continue }
        do {
            let (m0, _) = try analyzeImage(cg)
            let m = FramePeopleMetrics(
                timeSec: t,
                humanUpperCount: m0.humanUpperCount,
                humanUpperMaxConf: m0.humanUpperMaxConf,
                humanUpperMaxArea: m0.humanUpperMaxArea,
                humanFullCount: m0.humanFullCount,
                humanFullMaxConf: m0.humanFullMaxConf,
                humanFullMaxArea: m0.humanFullMaxArea,
                faceCount: m0.faceCount,
                faceMaxConf: m0.faceMaxConf,
                faceMaxArea: m0.faceMaxArea
            )
            frameMetrics.append(m)
            if m.humanUpperCount > 0 { fUpper += 1 }
            if m.humanFullCount > 0 { fFull += 1 }
            if m.faceCount > 0 { fFace += 1 }
            maxUC = max(maxUC, m.humanUpperMaxConf)
            maxUA = max(maxUA, m.humanUpperMaxArea)
            maxFC = max(maxFC, m.humanFullMaxConf)
            maxFA = max(maxFA, m.humanFullMaxArea)
            maxFaC = max(maxFaC, m.faceMaxConf)
            maxFaA = max(maxFaA, m.faceMaxArea)
        } catch {
            continue
        }
    }

    let ms = (CFAbsoluteTimeGetCurrent() - t0) * 1000.0
    return ClipPeopleResult(
        label: spec.label,
        group: spec.group,
        file: URL(fileURLWithPath: spec.path).lastPathComponent,
        durationSec: dur.map { ($0 * 100).rounded() / 100 },
        framesSampled: frameMetrics.count,
        framesWithHumanUpper: fUpper,
        framesWithHumanFull: fFull,
        framesWithFace: fFace,
        maxHumanUpperConf: maxUC,
        maxHumanUpperArea: maxUA,
        maxHumanFullConf: maxFC,
        maxHumanFullArea: maxFA,
        maxFaceConf: maxFaC,
        maxFaceArea: maxFaA,
        elapsedMs: (ms * 10).rounded() / 10,
        frames: includeFrames ? frameMetrics : nil,
        error: frameMetrics.isEmpty ? "no_frames_analyzed" : nil
    )
}

func analyzeTimeline(videoPath: String, stepSec: Double, cutThreshold: Float, ffmpeg: String, tmpDir: String) -> TimelineShotSummary {
    let t0 = CFAbsoluteTimeGetCurrent()
    let dur = videoDuration(videoPath) ?? 0
    let subDir = "\(tmpDir)/tl_\(UUID().uuidString)"
    try? FileManager.default.createDirectory(atPath: subDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: subDir) }

    let files = extractTimelineFrames(ffmpeg: ffmpeg, videoPath: videoPath, stepSec: stepSec, outDir: subDir)
    var framesWithPeople = 0
    var shots: [[Bool]] = []
    var prevFP: VNFeaturePrintObservation? = nil

    for f in files {
        guard let cg = loadCGImage(f) else { continue }
        guard let (m, fp) = try? analyzeImage(cg, includeFeaturePrint: true) else { continue }
        // Person detected in frame if face (conf >= 0.5, area >= 0.001) OR human upper/full (conf >= 0.60, area >= 0.008)
        let hasPerson = (m.faceCount > 0 && m.faceMaxConf >= 0.50 && m.faceMaxArea >= 0.001)
            || (m.humanUpperCount > 0 && m.humanUpperMaxConf >= 0.60 && m.humanUpperMaxArea >= 0.008)
            || (m.humanFullCount > 0 && m.humanFullMaxConf >= 0.60 && m.humanFullMaxArea >= 0.008)
        if hasPerson { framesWithPeople += 1 }

        var isNewShot = shots.isEmpty
        if let p = prevFP, let cur = fp {
            var d: Float = 0
            if (try? p.computeDistance(&d, to: cur)) != nil, d >= cutThreshold {
                isNewShot = true
            }
        }
        if isNewShot {
            shots.append([hasPerson])
        } else {
            shots[shots.count - 1].append(hasPerson)
        }
        prevFP = fp
    }

    let shotsWithPeople = shots.filter { $0.contains(true) }.count
    let totalFrames = files.count
    let ms = (CFAbsoluteTimeGetCurrent() - t0) * 1000.0
    return TimelineShotSummary(
        file: URL(fileURLWithPath: videoPath).lastPathComponent,
        durationSec: (dur * 100).rounded() / 100,
        stepSec: stepSec,
        framesSampled: totalFrames,
        framesWithPeople: framesWithPeople,
        framePeopleRatio: totalFrames > 0 ? ((Double(framesWithPeople) / Double(totalFrames)) * 1000).rounded() / 1000 : 0,
        shotsDetected: shots.count,
        shotsWithPeople: shotsWithPeople,
        shotPeopleRatio: shots.count > 0 ? ((Double(shotsWithPeople) / Double(shots.count)) * 1000).rounded() / 1000 : 0,
        shotCutDistThreshold: cutThreshold,
        elapsedMs: (ms * 10).rounded() / 10
    )
}

func usage() -> Never {
    fputs("""
    Usage:
      scene_type_people --clip <video> [--frames] [--ffmpeg <path>]
      scene_type_people --batch <clips.json> [--frames] [--ffmpeg <path>]
      scene_type_people --timeline <video> [--step 1.0] [--cut-dist 0.55] [--ffmpeg <path>]
    """, stderr)
    exit(2)
}

var args = Array(CommandLine.arguments.dropFirst())
var ffmpegPath = defaultFFmpeg
var batchPath: String? = nil
var clipPath: String? = nil
var timelinePath: String? = nil
var stepSec: Double = 1.0
var cutDist: Float = 0.55
var includeFrames = false

var i = 0
while i < args.count {
    switch args[i] {
    case "--ffmpeg": i += 1; if i < args.count { ffmpegPath = args[i] }
    case "--batch": i += 1; if i < args.count { batchPath = args[i] }
    case "--clip": i += 1; if i < args.count { clipPath = args[i] }
    case "--timeline": i += 1; if i < args.count { timelinePath = args[i] }
    case "--step": i += 1; if i < args.count, let v = Double(args[i]) { stepSec = v }
    case "--cut-dist": i += 1; if i < args.count, let v = Float(args[i]) { cutDist = v }
    case "--frames": includeFrames = true
    default: usage()
    }
    i += 1
}

let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("scene_people_\(ProcessInfo.processInfo.processIdentifier)").path
try? FileManager.default.createDirectory(atPath: tmpDir, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(atPath: tmpDir) }

let enc = JSONEncoder()
enc.outputFormatting = [.prettyPrinted, .sortedKeys]

if let tl = timelinePath {
    let res = analyzeTimeline(videoPath: tl, stepSec: stepSec, cutThreshold: cutDist, ffmpeg: ffmpegPath, tmpDir: tmpDir)
    let data = try enc.encode(res)
    print(String(data: data, encoding: .utf8)!)
} else if let bp = batchPath {
    let data = try Data(contentsOf: URL(fileURLWithPath: bp))
    let specs = try JSONDecoder().decode([ClipSpec].self, from: data)
    let results = specs.map { analyzeClip(spec: $0, ffmpeg: ffmpegPath, tmpDir: tmpDir, includeFrames: includeFrames) }
    let out = try enc.encode(results)
    print(String(data: out, encoding: .utf8)!)
} else if let cp = clipPath {
    let res = analyzeClip(spec: ClipSpec(label: "clip", group: nil, path: cp), ffmpeg: ffmpegPath, tmpDir: tmpDir, includeFrames: includeFrames)
    let out = try enc.encode(res)
    print(String(data: out, encoding: .utf8)!)
} else {
    usage()
}

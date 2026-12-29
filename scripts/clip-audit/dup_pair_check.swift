import Foundation
import Vision
import ImageIO
import CoreGraphics
import AVFoundation

struct PairSpec: Codable {
    let label: String
    let pathA: String
    let timeA: Double?
    let pathB: String
    let timeB: Double?
}

struct PairResult: Codable {
    let label: String
    let pathA: String
    let timeA: Double?
    let pathB: String
    let timeB: Double?
    let distance: Float?
    let revision: Int
    let elapsedMs: Double
    let error: String?
}

let defaultFFmpeg = "ffmpeg"

func videoDuration(_ path: String) -> Double? {
    let asset = AVURLAsset(url: URL(fileURLWithPath: path))
    let seconds = CMTimeGetSeconds(asset.duration)
    if seconds.isFinite && seconds > 0 { return seconds }
    return nil
}

func isImageFile(_ path: String) -> Bool {
    let ext = URL(fileURLWithPath: path).pathExtension.lowercased()
    return ["jpg", "jpeg", "png", "webp", "heic", "tif", "tiff"].contains(ext)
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
        if proc.terminationStatus != 0 { return false }
        if let attrs = try? FileManager.default.attributesOfItem(atPath: outPath),
           let size = attrs[.size] as? NSNumber, size.intValue > 500 {
            return true
        }
        return false
    } catch {
        return false
    }
}

func loadCGImage(_ path: String) -> CGImage? {
    let url = URL(fileURLWithPath: path)
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
    return CGImageSourceCreateImageAtIndex(src, 0, nil)
}

final class FeaturePrintCache {
    private var cache: [String: (VNFeaturePrintObservation, Int)] = [:]
    let ffmpeg: String
    let tmpDir: String

    init(ffmpeg: String, tmpDir: String) {
        self.ffmpeg = ffmpeg
        self.tmpDir = tmpDir
    }

    func featurePrint(path: String, timeSec: Double?, clampToDuration: Bool) throws -> (VNFeaturePrintObservation, Int) {
        var effectiveT = timeSec ?? 2.0
        if !isImageFile(path) && clampToDuration {
            if let dur = videoDuration(path), effectiveT >= dur - 0.15 {
                effectiveT = max(0.0, dur * 0.5)
            }
        }
        let key = isImageFile(path) ? path : "\(path)@\(String(format: "%.3f", effectiveT))"
        if let hit = cache[key] { return hit }

        let imgPath: String
        var tempCreated = false
        if isImageFile(path) {
            imgPath = path
        } else {
            imgPath = "\(tmpDir)/fp_\(UUID().uuidString).jpg"
            tempCreated = true
            let ok = extractFrame(ffmpeg: ffmpeg, videoPath: path, timeSec: effectiveT, outPath: imgPath)
            if !ok {
                throw NSError(domain: "dup_pair_check", code: 1, userInfo: [NSLocalizedDescriptionKey: "ffmpeg_extract_failed at t=\(effectiveT) for \(URL(fileURLWithPath: path).lastPathComponent)"])
            }
        }
        defer {
            if tempCreated { try? FileManager.default.removeItem(atPath: imgPath) }
        }

        guard let cgImage = loadCGImage(imgPath) else {
            throw NSError(domain: "dup_pair_check", code: 2, userInfo: [NSLocalizedDescriptionKey: "cgimage_load_failed"])
        }
        let req = VNGenerateImageFeaturePrintRequest()
        let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
        try handler.perform([req])
        guard let obs = req.results?.first as? VNFeaturePrintObservation else {
            throw NSError(domain: "dup_pair_check", code: 3, userInfo: [NSLocalizedDescriptionKey: "no_featureprint_observation"])
        }
        let val = (obs, req.revision)
        cache[key] = val
        return val
    }
}

func usage() -> Never {
    fputs("""
    Usage:
      dup_pair_check --pair <pathA> <pathB> [--t 2.0] [--tA 2.0] [--tB 2.0] [--no-clamp] [--ffmpeg <path>]
      dup_pair_check --batch <pairs.json> [--no-clamp] [--ffmpeg <path>]
    """, stderr)
    exit(2)
}

var args = Array(CommandLine.arguments.dropFirst())
var ffmpegPath = defaultFFmpeg
var batchPath: String? = nil
var pairA: String? = nil
var pairB: String? = nil
var tDefault: Double = 2.0
var tA: Double? = nil
var tB: Double? = nil
var clampToDuration = true

var i = 0
while i < args.count {
    switch args[i] {
    case "--ffmpeg":
        i += 1; if i < args.count { ffmpegPath = args[i] }
    case "--batch":
        i += 1; if i < args.count { batchPath = args[i] }
    case "--pair":
        if i + 2 < args.count { pairA = args[i+1]; pairB = args[i+2]; i += 2 } else { usage() }
    case "--t":
        i += 1; if i < args.count, let v = Double(args[i]) { tDefault = v }
    case "--tA":
        i += 1; if i < args.count, let v = Double(args[i]) { tA = v }
    case "--tB":
        i += 1; if i < args.count, let v = Double(args[i]) { tB = v }
    case "--no-clamp":
        clampToDuration = false
    default:
        usage()
    }
    i += 1
}

let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("dup_pair_\(ProcessInfo.processInfo.processIdentifier)").path
try? FileManager.default.createDirectory(atPath: tmpDir, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(atPath: tmpDir) }

let specs: [PairSpec]
if let bp = batchPath {
    let data = try Data(contentsOf: URL(fileURLWithPath: bp))
    specs = try JSONDecoder().decode([PairSpec].self, from: data)
} else if let a = pairA, let b = pairB {
    specs = [PairSpec(label: "pair", pathA: a, timeA: tA ?? tDefault, pathB: b, timeB: tB ?? tDefault)]
} else {
    usage()
}

let cache = FeaturePrintCache(ffmpeg: ffmpegPath, tmpDir: tmpDir)
var results: [PairResult] = []

for spec in specs {
    let t0 = CFAbsoluteTimeGetCurrent()
    do {
        let (fpA, revA) = try cache.featurePrint(path: spec.pathA, timeSec: spec.timeA ?? tDefault, clampToDuration: clampToDuration)
        let (fpB, _) = try cache.featurePrint(path: spec.pathB, timeSec: spec.timeB ?? tDefault, clampToDuration: clampToDuration)
        var dist: Float = -1
        try fpA.computeDistance(&dist, to: fpB)
        let ms = (CFAbsoluteTimeGetCurrent() - t0) * 1000.0
        results.append(PairResult(
            label: spec.label,
            pathA: URL(fileURLWithPath: spec.pathA).lastPathComponent,
            timeA: spec.timeA ?? tDefault,
            pathB: URL(fileURLWithPath: spec.pathB).lastPathComponent,
            timeB: spec.timeB ?? tDefault,
            distance: dist,
            revision: revA,
            elapsedMs: (ms * 10).rounded() / 10,
            error: nil
        ))
    } catch {
        let ms = (CFAbsoluteTimeGetCurrent() - t0) * 1000.0
        results.append(PairResult(
            label: spec.label,
            pathA: URL(fileURLWithPath: spec.pathA).lastPathComponent,
            timeA: spec.timeA ?? tDefault,
            pathB: URL(fileURLWithPath: spec.pathB).lastPathComponent,
            timeB: spec.timeB ?? tDefault,
            distance: nil,
            revision: 0,
            elapsedMs: (ms * 10).rounded() / 10,
            error: error.localizedDescription
        ))
    }
}

let enc = JSONEncoder()
enc.outputFormatting = [.prettyPrinted, .sortedKeys]
let outData = try enc.encode(results)
if let s = String(data: outData, encoding: .utf8) {
    print(s)
}

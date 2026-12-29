import Foundation
import AVFoundation
import Vision
import CoreGraphics
import ImageIO
import AppKit

// ocr_check.swift (v3) — Apple Vision (VNRecognizeTextRequest, accurate, en+es) + NSSpellChecker
// Prototipo local (0 créditos, arm64) para cubrir 4 familias reales de fallos de texto/rótulos:
//   1. Mutación / derretimiento de texto en video IA (f0 vs mid/f127/f128/t7s/último + colapso jeroglíficos)
//   2. Erratas persistentes de nombres propios históricos / símbolos modernos anacrónicos ($, =)
//   3. Texto de borde de película (Vision3, 250D, Kodak, o texto aislado tocando el 8 % exterior)
//   4. Tamaño mínimo de rótulos (capH >= 2.2 % de la altura) en videos verticales

struct OCRBox: Codable {
    var text: String
    var conf: Double
    var x: Double      // normalized [0,1], top-left origin
    var y: Double
    var w: Double
    var h: Double
    var capH: Double   // median height of uppercase/digit chars (or h if none)
    var source: String // "full" | "tile2x2"
}

struct FrameOCR: Codable {
    var label: String
    var frameIdx: Int
    var timeSec: Double
    var isCutFromF0: Bool
    var histDistFromF0: Double
    var gibberishRate: Double
    var wordCount: Int
    var boxes: [OCRBox]
}

struct MutationFinding: Codable {
    var frameLabel: String
    var f0Text: String
    var laterText: String
    var persistCount: Int
    var editDist: Int
    var normDist: Double
    var kind: String // "persistent_mutation" | "punct_glyph_mutation" | "hieroglyph_gibberish" | "melt_collapse"
}

struct ModernSymbolFinding: Codable {
    var frameLabel: String
    var symbol: String
    var text: String
    var conf: Double
    var source: String
    var x: Double
    var y: Double
}

struct TypoFinding: Codable {
    var frameLabel: String
    var found: String
    var expected: String
    var persistCount: Int
    var editDist: Int
    var context: String
    var conf: Double
}

struct BorderFinding: Codable {
    var frameLabel: String
    var reason: String // "film_keyword:..." | "edge_isolated"
    var text: String
    var conf: Double
    var x: Double
    var y: Double
    var w: Double
    var h: Double
    var edge: String
}

struct VerticalTextStat: Codable {
    var frameLabel: String
    var timeSec: Double
    var text: String
    var x: Double
    var y: Double
    var w: Double
    var hPct: Double
    var capHPct: Double
    var conf: Double
}

struct ClipReport: Codable {
    var file: String
    var path: String
    var width: Int
    var height: Int
    var durationSec: Double
    var fps: Double
    var isVertical: Bool
    var elapsedMs: Int
    var framesSampled: Int
    var totalF0Chars: Int
    var earlyValidWords: Int
    var mutationRate: Double
    var maxGibberishRate: Double
    var minRetentionRatio: Double
    var mutations: [MutationFinding]
    var modernSymbols: [ModernSymbolFinding]
    var typos: [TypoFinding]
    var borderFindings: [BorderFinding]
    var verticalMinOverlayCapHPct: Double?
    var verticalMedianOverlayCapHPct: Double?
    var verticalCoverMaxCapHPct: Double?
    var verticalSmallHardCount: Int
    var verticalSmallWarnCount: Int
    var verticalSmallLabels: [VerticalTextStat]
    var verticalAllLabels: [VerticalTextStat]?
    var status: String // "OK" | "WARN" | "FAIL"
    var reasons: [String]
    var frames: [FrameOCR]?
}

// MARK: - String & Spellcheck Utilities

let cyrillicHomoglyphs: [Character: Character] = [
    "А": "A", "В": "B", "Е": "E", "К": "K", "М": "M", "Н": "H", "О": "O", "Р": "P", "С": "C", "Т": "T", "Х": "X",
    "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "х": "x", "к": "k", "п": "n", "т": "m", "у": "y", "ı": "i"
]

func normalizeHomoglyphs(_ s: String) -> String {
    var out = ""
    out.reserveCapacity(s.count)
    for ch in s {
        if let mapped = cyrillicHomoglyphs[ch] {
            out.append(mapped)
        } else {
            out.append(ch)
        }
    }
    return out
}

func hasUnmappableForeignScript(_ s: String) -> Bool {
    // Only flag genuinely non-homoglyph foreign characters (e.g. Polish ł, non-lookalike Cyrillic like ь, ж, д, ш)
    let suspicious: Set<Character> = ["ł", "Ł", "đ", "Đ", "ø", "Ø", "ß", "þ", "Þ", "ð", "Ð"]
    for ch in s {
        if cyrillicHomoglyphs[ch] != nil { continue }
        if suspicious.contains(ch) { return true }
        for sc in ch.unicodeScalars {
            if (sc.value >= 0x0400 && sc.value <= 0x04FF) || (sc.value >= 0x0370 && sc.value <= 0x03FF) {
                return true
            }
        }
    }
    return false
}

func levenshtein(_ aStr: String, _ bStr: String) -> Int {
    let a = Array(aStr)
    let b = Array(bStr)
    let m = a.count
    let n = b.count
    if m == 0 { return n }
    if n == 0 { return m }
    var prev = Array(0...n)
    var curr = [Int](repeating: 0, count: n + 1)
    for i in 1...m {
        curr[0] = i
        for j in 1...n {
            let cost = (a[i - 1] == b[j - 1]) ? 0 : 1
            curr[j] = min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
        }
        swap(&prev, &curr)
    }
    return prev[n]
}

func tokenizeWords(_ s: String) -> [String] {
    var out: [String] = []
    var cur = ""
    for ch in s {
        if ch.isLetter || ch.isNumber || ch == "'" || ch == "-" || ch == "’" {
            cur.append(ch)
        } else {
            if !cur.isEmpty {
                out.append(cur)
                cur = ""
            }
        }
    }
    if !cur.isEmpty { out.append(cur) }
    return out
}

func cleanAlphaNum(_ s: String) -> String {
    return String(normalizeHomoglyphs(s).lowercased().filter { $0.isLetter || $0.isNumber })
}

final class WordValidator {
    private let checker = NSSpellChecker.shared
    private var cache: [String: Bool] = [:]
    private let extraValidLower: Set<String>

    init(glossary: [String]) {
        var valid: Set<String> = [
            "jago", "vega", "nassau", "bonny", "rackam", "rackham", "woodes", "rogers",
            "fulford", "calico", "tryals", "accompt", "accompts", "sustain'd", "sustained",
            "embrac'd", "embraced", "entituled", "admiralty", "vice-admiralty", "great-britain",
            "britain", "brittain", "jamaica", "bahamas", "providence", "kingston", "london",
            "bristol", "sloop", "anno", "esq", "capt", "majesty's", "majesty", "his", "excellency",
            "proclamation", "pirates", "piracy", "piracies", "felonies", "robberies", "privateering",
            "sovereign", "parliament", "eleventh", "perpetual", "jurisdiction", "governor",
            "nicholas", "lawes", "george", "william", "mary", "anne", "ann", "john", "charles",
            "dolphin", "endeavour", "spanish", "town", "royal", "port", "krakatoa", "titanic",
            "sumatra", "batavia", "sunda", "huellas", "humanidad", "outline", "draft", "scene",
            "world", "enemy", "officers", "chief", "company", "crown", "stealing", "shipping",
            "losses", "court", "sealed", "commission", "august", "september", "october", "november",
            "spinsters", "register", "commissioners", "chancellor", "territories", "viz"
        ]
        for g in glossary {
            for t in tokenizeWords(g) {
                valid.insert(t.lowercased())
            }
        }
        self.extraValidLower = valid
    }

    private func isDictValid(_ w: String) -> Bool {
        if w.isEmpty { return true }
        let rEn = checker.checkSpelling(of: w, startingAt: 0, language: "en_US", wrap: false, inSpellDocumentWithTag: 0, wordCount: nil)
        if rEn.location == NSNotFound { return true }
        let rEs = checker.checkSpelling(of: w, startingAt: 0, language: "es", wrap: false, inSpellDocumentWithTag: 0, wordCount: nil)
        if rEs.location == NSNotFound { return true }
        return false
    }

    func isValid(_ rawWord: String, allowArchaicLongS: Bool = true) -> Bool {
        if hasUnmappableForeignScript(rawWord) { return false }
        let norm = normalizeHomoglyphs(rawWord)
        let trimmed = norm.trimmingCharacters(in: CharacterSet(charactersIn: "'-’"))
        if trimmed.count < 2 { return true }
        if trimmed.allSatisfy({ $0.isNumber || $0 == "-" || $0 == "/" }) { return true }
        if trimmed.range(of: #"^[IVXLCDM]+$"#, options: .regularExpression) != nil { return true }

        let hasL = trimmed.contains(where: { $0.isLetter })
        let hasD = trimmed.contains(where: { $0.isNumber })
        if hasL && hasD {
            if trimmed.range(of: #"^\d+(st|nd|rd|th|s)$"#, options: [.regularExpression, .caseInsensitive]) != nil {
                return true
            }
            return false
        }

        let key = "\(trimmed.lowercased())|\(allowArchaicLongS)"
        if let cached = cache[key] { return cached }

        let low = trimmed.lowercased()
        if extraValidLower.contains(low) {
            cache[key] = true
            return true
        }
        if trimmed.contains("-") {
            let parts = trimmed.split(separator: "-").map(String.init)
            if parts.count >= 2 && parts.allSatisfy({ isValid($0, allowArchaicLongS: allowArchaicLongS) }) {
                cache[key] = true
                return true
            }
        }
        if isDictValid(trimmed) || isDictValid(low) {
            cache[key] = true
            return true
        }
        if allowArchaicLongS && (low.contains("f") || low.contains("l")) {
            let fToS = low.replacingOccurrences(of: "f", with: "s")
            if fToS != low && (extraValidLower.contains(fToS) || isDictValid(fToS)) {
                cache[key] = true
                return true
            }
            if low.hasPrefix("l") {
                let lToS = "s" + low.dropFirst()
                if extraValidLower.contains(lToS) || isDictValid(lToS) {
                    cache[key] = true
                    return true
                }
            }
        }
        cache[key] = false
        return false
    }
}

// MARK: - Color Histogram for True Scene Cut Detection

func rgbHistogram64(_ cgImage: CGImage) -> [Double]? {
    let tw = 64, th = 36
    var buf = [UInt8](repeating: 0, count: tw * th * 4)
    let cs = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: &buf, width: tw, height: th, bitsPerComponent: 8,
        bytesPerRow: tw * 4, space: cs,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { return nil }
    ctx.interpolationQuality = .low
    ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: tw, height: th))
    var hist = [Double](repeating: 0, count: 64)
    let n = Double(tw * th)
    for i in 0..<(tw * th) {
        let r = Int(buf[i * 4]) >> 6
        let g = Int(buf[i * 4 + 1]) >> 6
        let b = Int(buf[i * 4 + 2]) >> 6
        hist[(r << 4) | (g << 2) | b] += 1.0
    }
    for i in 0..<64 { hist[i] /= n }
    return hist
}

func histL1Distance(_ a: [Double]?, _ b: [Double]?) -> Double {
    guard let a = a, let b = b, a.count == b.count else { return 0.0 }
    var sum = 0.0
    for i in 0..<a.count { sum += abs(a[i] - b[i]) }
    return sum
}

func downscaleIfNeeded(_ img: CGImage, maxDim: Int = 1920) -> CGImage {
    let w = img.width
    let h = img.height
    let maxSide = max(w, h)
    if maxSide <= maxDim { return img }
    let scale = Double(maxDim) / Double(maxSide)
    let nw = max(2, Int((Double(w) * scale).rounded()) & ~1)
    let nh = max(2, Int((Double(h) * scale).rounded()) & ~1)
    let cs = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: nil, width: nw, height: nh, bitsPerComponent: 8,
        bytesPerRow: 0, space: cs,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { return img }
    ctx.interpolationQuality = .high
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: nw, height: nh))
    return ctx.makeImage() ?? img
}

// MARK: - Vision OCR

func runVisionOCR(on cgImage: CGImage, source: String = "full", offsetX: Double = 0.0, offsetY: Double = 0.0, scaleX: Double = 1.0, scaleY: Double = 1.0, languageCorrection: Bool = false) -> [OCRBox] {
    var results: [OCRBox] = []
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["en-US", "es-ES"]
    request.usesLanguageCorrection = languageCorrection
    request.minimumTextHeight = 0.008

    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    do {
        try handler.perform([request])
        guard let obs = request.results else { return [] }
        for o in obs {
            guard let top = o.topCandidates(1).first else { continue }
            let bb = o.boundingBox
            let lx = Double(bb.origin.x)
            let ly = Double(1.0 - bb.origin.y - bb.size.height)
            let lw = Double(bb.size.width)
            let lh = Double(bb.size.height)
            let str = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
            if str.isEmpty { continue }

            var charHeights: [Double] = []
            var idx = str.startIndex
            var sampled = 0
            while idx < str.endIndex && sampled < 24 {
                let nextIdx = str.index(after: idx)
                let ch = str[idx]
                if (ch.isASCII && ch.isUppercase) || ch.isNumber {
                    if let rectObs = try? top.boundingBox(for: idx..<nextIdx) {
                        let chH = Double(rectObs.boundingBox.size.height)
                        if chH > 0.002 && chH <= lh * 1.25 {
                            charHeights.append(chH)
                            sampled += 1
                        }
                    }
                }
                idx = nextIdx
            }
            let localCapH = charHeights.isEmpty ? lh : charHeights.sorted()[charHeights.count / 2]

            let gx = offsetX + lx * scaleX
            let gy = offsetY + ly * scaleY
            let gw = lw * scaleX
            let gh = lh * scaleY
            let gCapH = localCapH * scaleY

            results.append(OCRBox(
                text: str,
                conf: Double(top.confidence),
                x: (gx * 10000).rounded() / 10000,
                y: (gy * 10000).rounded() / 10000,
                w: (gw * 10000).rounded() / 10000,
                h: (gh * 10000).rounded() / 10000,
                capH: (gCapH * 10000).rounded() / 10000,
                source: source
            ))
        }
    } catch {
        fputs("Vision OCR error: \(error)\n", stderr)
    }
    return results.sorted { ($0.y, $0.x) < ($1.y, $1.x) }
}

func runTile2x2OCR(on img: CGImage, languageCorrection: Bool = false) -> [OCRBox] {
    // Generic 2x2 overlapping tiles (55% x 55%) to resolve small angled desk books/ledgers
    let w = Double(img.width), h = Double(img.height)
    let specs: [(Double, Double, Double, Double)] = [
        (0.0,  0.0,  0.55, 0.55),
        (0.45, 0.0,  0.55, 0.55),
        (0.0,  0.45, 0.55, 0.55),
        (0.45, 0.45, 0.55, 0.55),
    ]
    var out: [OCRBox] = []
    for (ox, oy, sw, sh) in specs {
        let rect = CGRect(x: Int(ox * w), y: Int(oy * h), width: Int(sw * w), height: Int(sh * h))
        if let crop = img.cropping(to: rect) {
            out.append(contentsOf: runVisionOCR(on: crop, source: "tile2x2", offsetX: ox, offsetY: oy, scaleX: sw, scaleY: sh, languageCorrection: languageCorrection))
        }
    }
    return out
}

// MARK: - FFmpeg Fallback (always -threads 1 before -i)

func extractFrameFFmpeg(ffmpegPath: String, videoPath: String, timeSec: Double) -> CGImage? {
    let tmp = FileManager.default.temporaryDirectory
        .appendingPathComponent("ocr_f_\(UUID().uuidString).png")
    defer { try? FileManager.default.removeItem(at: tmp) }
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: ffmpegPath)
    proc.arguments = [
        "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
        "-threads", "1",
        "-ss", String(format: "%.4f", max(0.0, timeSec)),
        "-i", videoPath,
        "-frames:v", "1",
        "-vf", "scale='min(1920,iw)':-2",
        tmp.path
    ]
    proc.standardInput = FileHandle.nullDevice
    proc.standardOutput = FileHandle.nullDevice
    proc.standardError = FileHandle.nullDevice
    do {
        try proc.run()
        proc.waitUntilExit()
        guard proc.terminationStatus == 0,
              let src = CGImageSourceCreateWithURL(tmp as CFURL, nil),
              let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else { return nil }
        return img
    } catch {
        return nil
    }
}

// MARK: - Rules

let defaultHistoricalGlossary: [String] = [
    "St. Jago de la Vega", "St. Jago", "Spanish Town", "Jamaica", "Nassau",
    "New Providence", "Bahamas", "Port Royal", "Kingston", "Great Britain",
    "Great-Britain", "Woodes Rogers", "Anne Bonny", "Mary Read", "John Rackam",
    "John Rackham", "Calico Jack", "Charles Town", "London", "Admiralty",
    "Proclamation", "Pirates", "Piracy", "Governor", "Draft Outline", "Outline",
    "Titanic", "Krakatoa", "Empire State", "Sumatra", "Batavia", "Sunda"
]

let filmEdgeKeywords: [String] = [
    "kodak", "vision3", "vision 3", "250d", "500t", "50d", "200t",
    "eastman", "arriflex", "safety film", "eterna", "25 2k", "edgecode", "keycode"
]

func checkFilmEdgeText(frames: [FrameOCR], isVertical: Bool) -> [BorderFinding] {
    var findings: [BorderFinding] = []
    if isVertical { return findings }

    var edgeIsolatedCounts: [String: (Int, BorderFinding)] = [:]

    for frame in frames {
        let fullBoxes = frame.boxes.filter { $0.source == "full" }
        var interiorChars = 0
        for b in fullBoxes {
            let cx = b.x + b.w * 0.5
            let cy = b.y + b.h * 0.5
            if cx > 0.12 && cx < 0.88 && cy > 0.12 && cy < 0.88 && b.conf >= 0.45 {
                interiorChars += cleanAlphaNum(b.text).count
            }
        }

        for b in fullBoxes {
            let low = normalizeHomoglyphs(b.text).lowercased()
            let cleaned = cleanAlphaNum(b.text)
            let touchesTop = b.y < 0.08
            let touchesBot = (b.y + b.h) > 0.92
            let touchesLeft = b.x < 0.08
            let touchesRight = (b.x + b.w) > 0.92
            let touchesEdge = touchesTop || touchesBot || touchesLeft || touchesRight
            var edgeName = ""
            if touchesTop { edgeName += "top" }
            if touchesBot { edgeName += (edgeName.isEmpty ? "" : "+") + "bottom" }
            if touchesLeft { edgeName += (edgeName.isEmpty ? "" : "+") + "left" }
            if touchesRight { edgeName += (edgeName.isEmpty ? "" : "+") + "right" }

            var matchedKw: String? = nil
            for kw in filmEdgeKeywords {
                if low.contains(kw) { matchedKw = kw; break }
            }
            if matchedKw == nil && touchesEdge && cleaned.count >= 4 {
                for tok in tokenizeWords(low) where tok.count >= 4 {
                    for kw in ["kodak", "vision3", "250d", "500t", "eastman"] {
                        if abs(tok.count - kw.count) <= 1 && levenshtein(tok, kw) <= 1 {
                            matchedKw = kw; break
                        }
                    }
                    if matchedKw != nil { break }
                }
            }
            if let kw = matchedKw {
                findings.append(BorderFinding(
                    frameLabel: frame.label,
                    reason: "film_keyword:\(kw)",
                    text: b.text,
                    conf: b.conf,
                    x: b.x, y: b.y, w: b.w, h: b.h,
                    edge: edgeName.isEmpty ? "interior" : edgeName
                ))
                continue
            }

            let whollyInBorder = ((b.y + b.h) <= 0.085) || (b.y >= 0.915) || ((b.x + b.w) <= 0.085) || (b.x >= 0.915)
            if whollyInBorder && interiorChars < 20 && b.conf >= 0.50 && cleaned.count >= 3 {
                let key = "\(edgeName):\(cleaned.prefix(8))"
                let bf = BorderFinding(
                    frameLabel: frame.label,
                    reason: "edge_isolated",
                    text: b.text,
                    conf: b.conf,
                    x: b.x, y: b.y, w: b.w, h: b.h,
                    edge: edgeName
                )
                if let prev = edgeIsolatedCounts[key] {
                    edgeIsolatedCounts[key] = (prev.0 + 1, prev.1)
                } else {
                    edgeIsolatedCounts[key] = (1, bf)
                }
            }
        }
    }

    for (_, (cnt, bf)) in edgeIsolatedCounts where cnt >= 2 {
        findings.append(bf)
    }
    return findings
}

func checkModernSymbols(frames: [FrameOCR], isVertical: Bool) -> [ModernSymbolFinding] {
    var findings: [ModernSymbolFinding] = []
    if isVertical { return findings }

    for frame in frames {
        for b in frame.boxes where b.conf >= 0.30 {
            let txt = b.text
            let hasDigit = txt.contains(where: { $0.isNumber })
            // Require digit context for $ and = to prevent decorative flourish false positives
            if txt.contains("$") && hasDigit {
                findings.append(ModernSymbolFinding(
                    frameLabel: frame.label, symbol: "$", text: txt,
                    conf: b.conf, source: b.source, x: b.x, y: b.y
                ))
            }
            if txt.contains("=") && hasDigit {
                findings.append(ModernSymbolFinding(
                    frameLabel: frame.label, symbol: "=", text: txt,
                    conf: b.conf, source: b.source, x: b.x, y: b.y
                ))
            }
            for sym in ["@", "™", "©", "®", "€"] {
                if txt.contains(sym) && b.conf >= 0.60 {
                    findings.append(ModernSymbolFinding(
                        frameLabel: frame.label, symbol: sym, text: txt,
                        conf: b.conf, source: b.source, x: b.x, y: b.y
                    ))
                }
            }
        }
    }
    return findings
}

func checkGlossaryTypos(frames: [FrameOCR], glossary: [String], validator: WordValidator, totalF0Chars: Int, isVertical: Bool) -> [TypoFinding] {
    if isVertical { return [] }
    let multiWord = glossary.filter { $0.contains(" ") }
    let singleWord = glossary.filter { !$0.contains(" ") && $0.count >= 6 }
    let glossaryExactLower = Set(glossary.map { $0.lowercased() })
    let glossaryWordLower = Set(glossary.flatMap { tokenizeWords($0).map { $0.lowercased() } })

    // Track which glossary terms already appeared EXACTLY & correctly in the clip
    var exactTermsPresent: Set<String> = []
    var exactInEarlyFrames: Set<String> = []
    for (idx, frame) in frames.enumerated() {
        for b in frame.boxes where b.source == "full" && b.conf >= 0.45 {
            let normLow = normalizeHomoglyphs(b.text).lowercased()
            for entry in glossary {
                if normLow.contains(entry.lowercased()) {
                    exactTermsPresent.insert(entry.lowercased())
                    if idx <= 2 { exactInEarlyFrames.insert(entry.lowercased()) }
                }
            }
        }
    }

    struct HitAgg {
        var firstFrame: String
        var found: String
        var expected: String
        var editDist: Int
        var context: String
        var maxConf: Double
        var framesSeen: Set<String>
        var strongArtifact: Bool
        var mutatedFromClean: Bool
    }
    var aggs: [String: HitAgg] = [:]

    func addHit(key: String, frameLabel: String, found: String, expected: String, dist: Int, ctx: String, conf: Double, strong: Bool, mutClean: Bool) {
        if var cur = aggs[key] {
            cur.framesSeen.insert(frameLabel)
            cur.maxConf = max(cur.maxConf, conf)
            cur.strongArtifact = cur.strongArtifact || strong
            cur.mutatedFromClean = cur.mutatedFromClean || mutClean
            aggs[key] = cur
        } else {
            aggs[key] = HitAgg(firstFrame: frameLabel, found: found, expected: expected, editDist: dist, context: ctx, maxConf: conf, framesSeen: [frameLabel], strongArtifact: strong, mutatedFromClean: mutClean)
        }
    }

    for (fIdx, frame) in frames.enumerated() {
        for b in frame.boxes where b.source == "full" && b.conf >= 0.45 {
            let rawNorm = normalizeHomoglyphs(b.text)
            let tokens = tokenizeWords(rawNorm)

            // 1. Multi-word phrase check (e.g. "St. Jogo de la Vega" vs "St. Jago de la Vega")
            for entry in multiWord {
                let entryTokens = tokenizeWords(entry)
                let k = entryTokens.count
                if k < 2 || tokens.count < k { continue }
                let entryNorm = entryTokens.joined(separator: " ").lowercased()
                for start in 0...(tokens.count - k) {
                    let slice = Array(tokens[start..<(start + k)])
                    let candNorm = slice.joined(separator: " ").lowercased()
                    if candNorm == entryNorm || glossaryExactLower.contains(candNorm) { continue }
                    if slice.allSatisfy({ glossaryWordLower.contains($0.lowercased()) }) { continue }
                    let dist = levenshtein(candNorm, entryNorm)
                    let exactTokens = zip(slice, entryTokens).filter { $0.lowercased() == $1.lowercased() }.count
                    if dist >= 1 && dist <= 2 && exactTokens >= max(1, k - 1) && entryNorm.count >= 7 {
                        var hasInvalidDiff = false
                        for (ct, et) in zip(slice, entryTokens) where ct.lowercased() != et.lowercased() {
                            if !validator.isValid(ct, allowArchaicLongS: true) { hasInvalidDiff = true }
                        }
                        if hasInvalidDiff {
                            let foundStr = slice.joined(separator: " ")
                            let mutClean = (fIdx >= 1) && exactInEarlyFrames.contains(entry.lowercased())
                            // On very dense archival scans (>400 chars), skip static broken-ink misreads if the term already appears cleanly in the scan
                            if totalF0Chars >= 400 && !mutClean { continue }
                            addHit(key: "mw:\(foundStr.lowercased())->\(entryNorm)", frameLabel: frame.label, found: foundStr, expected: entry, dist: dist, ctx: b.text, conf: b.conf, strong: false, mutClean: mutClean)
                        }
                    }
                }
            }

            // 2. Single-word proper noun / key term check (len >= 6)
            for tok in tokens where tok.count >= 6 {
                let tLow = tok.lowercased()
                if glossaryWordLower.contains(tLow) || validator.isValid(tok, allowArchaicLongS: true) { continue }
                for gw in singleWord {
                    let gLow = gw.lowercased()
                    if abs(tLow.count - gLow.count) <= 1 {
                        let dist = levenshtein(tLow, gLow)
                        if dist == 1 && (tLow + "s" != gLow) && (gLow + "s" != tLow) {
                            let mutClean = (fIdx >= 1) && exactInEarlyFrames.contains(gLow)
                            if totalF0Chars >= 400 && !mutClean { continue }
                            addHit(key: "sw:\(tLow)->\(gLow)", frameLabel: frame.label, found: tok, expected: gw, dist: 1, ctx: b.text, conf: b.conf, strong: false, mutClean: mutClean)
                        }
                    }
                }
            }

            // 3. Digit-inside-word or genuinely unmappable foreign script char inside English word
            for rawTok in tokenizeWords(b.text) where rawTok.count >= 4 {
                let normTok = normalizeHomoglyphs(rawTok)
                let hasL = normTok.contains(where: { $0.isLetter })
                let hasD = normTok.contains(where: { $0.isNumber })
                let isOrdinal = normTok.range(of: #"^\d+(st|nd|rd|th|s)$"#, options: [.regularExpression, .caseInsensitive]) != nil
                let isArchive = normTok.range(of: #"^[A-Z]{1,3}\d+$"#, options: .regularExpression) != nil
                if hasL && hasD && !isOrdinal && !isArchive && normTok.filter({ $0.isLetter }).count >= 3 && b.conf >= 0.50 {
                    addHit(key: "dig:\(normTok.lowercased())", frameLabel: frame.label, found: rawTok, expected: "<mixed-digit-in-word>", dist: 1, ctx: b.text, conf: b.conf, strong: true, mutClean: false)
                }
                if hasUnmappableForeignScript(rawTok) && b.conf >= 0.50 {
                    addHit(key: "scr:\(rawTok.lowercased())", frameLabel: frame.label, found: rawTok, expected: "<corrupted-glyph>", dist: 1, ctx: b.text, conf: b.conf, strong: true, mutClean: false)
                }
            }
        }
    }

    var out: [TypoFinding] = []
    for (_, h) in aggs {
        if h.framesSeen.count >= 2 || h.strongArtifact {
            out.append(TypoFinding(
                frameLabel: h.firstFrame,
                found: h.found,
                expected: h.expected,
                persistCount: h.framesSeen.count,
                editDist: h.editDist,
                context: h.context,
                conf: h.maxConf
            ))
        }
    }
    return out.sorted { ($0.persistCount, $0.found) > ($1.persistCount, $1.found) }
}

func computeGibberishRate(boxes: [OCRBox], validator: WordValidator) -> (rate: Double, wordCount: Int) {
    let full = boxes.filter { $0.source == "full" && $0.conf >= 0.45 }
    var total = 0
    var invalid = 0
    for b in full {
        for tok in tokenizeWords(b.text) {
            let letters = normalizeHomoglyphs(tok).filter { $0.isLetter }.count
            if letters < 4 { continue }
            total += 1
            if !validator.isValid(tok, allowArchaicLongS: true) {
                invalid += 1
            }
        }
    }
    if total == 0 { return (0.0, 0) }
    return (Double(invalid) / Double(total), total)
}

func checkTextMutations(frames: [FrameOCR], validator: WordValidator, isVertical: Bool) -> (findings: [MutationFinding], totalF0Chars: Int, earlyValidWords: Int, mutRate: Double, minRetention: Double, maxGibberish: Double) {
    if isVertical || frames.count < 2 {
        return ([], 0, 0, 0.0, 1.0, 0.0)
    }

    let validFrames = frames.filter { !$0.isCutFromF0 }
    if validFrames.isEmpty { return ([], 0, 0, 0.0, 1.0, 0.0) }

    let f0 = validFrames[0]
    let f0Full = f0.boxes.filter { $0.source == "full" && $0.conf >= 0.45 }
    let totalF0Chars = f0Full.reduce(0) { $0 + cleanAlphaNum($1.text).count }

    var findings: [MutationFinding] = []
    var minRetention = 1.0
    var maxGibberish = 0.0

    var zeroBoxDropCount = 0
    for f in validFrames {
        if f.wordCount >= 6 && f.gibberishRate > maxGibberish {
            maxGibberish = f.gibberishRate
        }
        if f.label != "f0" && totalF0Chars >= 50 {
            let fChars = f.boxes.filter { $0.source == "full" && $0.conf >= 0.45 }.reduce(0) { $0 + cleanAlphaNum($1.text).count }
            let ret = Double(fChars) / Double(totalF0Chars)
            if ret < minRetention { minRetention = ret }
            if fChars == 0 { zeroBoxDropCount += 1 }
        }
    }

    if maxGibberish >= 0.55 {
        if let worst = validFrames.filter({ $0.wordCount >= 6 }).max(by: { $0.gibberishRate < $1.gibberishRate }) {
            findings.append(MutationFinding(
                frameLabel: worst.label,
                f0Text: "words=\(worst.wordCount)",
                laterText: String(format: "gibberish=%.0f%%", worst.gibberishRate * 100),
                persistCount: validFrames.filter { $0.wordCount >= 6 && $0.gibberishRate >= 0.55 }.count,
                editDist: worst.wordCount,
                normDist: (worst.gibberishRate * 1000).rounded() / 1000,
                kind: "hieroglyph_gibberish"
            ))
        }
    }

    if zeroBoxDropCount >= 2 && totalF0Chars >= 50 {
        findings.append(MutationFinding(
            frameLabel: "f127/f128",
            f0Text: "f0_chars=\(totalF0Chars)",
            laterText: "dropped_to_0_in_\(zeroBoxDropCount)_frames",
            persistCount: zeroBoxDropCount,
            editDist: totalF0Chars,
            normDist: 1.0,
            kind: "melt_collapse"
        ))
    }

    // Collect per-frame normalized lowercase token sets for prior-occurrence check
    let frameTokenSets: [Set<String>] = validFrames.map { f in
        Set(f.boxes.filter { $0.source == "full" }.flatMap { tokenizeWords(normalizeHomoglyphs($0.text)).map { $0.lowercased() } })
    }

    var reportedAnchorWords: Set<String> = []
    var allEarlyValidWordSet: Set<String> = []
    let maxEarlyIdx = min(3, validFrames.count - 1)
    let lastTokensLower = frameTokenSets.last ?? []

    for eIdx in 0..<maxEarlyIdx {
        let earlyF = validFrames[eIdx]
        let laterFrames = Array(validFrames[(eIdx + 1)...])
        if laterFrames.isEmpty { continue }

        // Union of all tokens seen in frames 0...eIdx (so we NEVER flag OCR oscillation back to an earlier reading!)
        var priorOrEarlyTokens: Set<String> = []
        for pIdx in 0...eIdx { priorOrEarlyTokens.formUnion(frameTokenSets[pIdx]) }

        let earlyInteriorBoxes = earlyF.boxes.filter { b in
            let cx = b.x + b.w * 0.5
            let cy = b.y + b.h * 0.5
            return b.source == "full" && b.conf >= 0.50 &&
                   cx >= 0.08 && cx <= 0.92 && cy >= 0.06 && cy <= 0.94
        }

        for b0 in earlyInteriorBoxes {
            let b0cx = b0.x + b0.w * 0.5
            let b0cy = b0.y + b0.h * 0.5
            for w0Raw in tokenizeWords(normalizeHomoglyphs(b0.text)) {
                let w0Low = w0Raw.lowercased()
                if w0Raw.count < 4 || !w0Raw.allSatisfy({ $0.isLetter || $0 == "'" || $0 == "-" }) { continue }
                if !validator.isValid(w0Raw, allowArchaicLongS: false) { continue }
                allEarlyValidWordSet.insert(w0Low)
                if reportedAnchorWords.contains(w0Low) { continue }
                if lastTokensLower.contains(w0Low) { continue }

                var mutHits: [(label: String, word: String, dist: Int, norm: Double)] = []
                for lf in laterFrames {
                    let lfBoxes = lf.boxes.filter { $0.source == "full" }
                    let lfWords = lfBoxes.flatMap { lb in tokenizeWords(normalizeHomoglyphs(lb.text)).map { ($0, lb) } }
                    let intactHere = lfWords.contains { (wL, bL) in
                        wL.lowercased() == w0Low &&
                        abs((bL.x + bL.w * 0.5) - b0cx) <= 0.28 &&
                        abs((bL.y + bL.h * 0.5) - b0cy) <= 0.24
                    }
                    if intactHere { continue }

                    var best: (String, Int, Double)? = nil
                    for (wL, bL) in lfWords {
                        let dx = abs((bL.x + bL.w * 0.5) - b0cx)
                        let dy = abs((bL.y + bL.h * 0.5) - b0cy)
                        if dx > 0.28 || dy > 0.24 { continue }
                        let wLLow = wL.lowercased()
                        if wLLow == w0Low { continue }
                        // If this exact spelling already appeared in f0..earlyF, it's OCR oscillation, NOT IA mutation!
                        if priorOrEarlyTokens.contains(wLLow) { continue }
                        let maxLen = max(w0Low.count, wLLow.count)
                        if maxLen < 4 { continue }
                        if validator.isValid(wL, allowArchaicLongS: true) { continue }
                        let dist = levenshtein(w0Low, wLLow)
                        let norm = Double(dist) / Double(maxLen)
                        if dist >= 1 && dist <= 3 && norm <= 0.45 {
                            if best == nil || dist < best!.1 { best = (wL, dist, norm) }
                        }
                    }
                    if let b = best {
                        mutHits.append((lf.label, b.0, b.1, b.2))
                    }
                }

                if mutHits.count >= 2 {
                    reportedAnchorWords.insert(w0Low)
                    let lastHit = mutHits.last!
                    findings.append(MutationFinding(
                        frameLabel: "\(mutHits.first!.label)..\(lastHit.label)",
                        f0Text: w0Raw,
                        laterText: lastHit.word,
                        persistCount: mutHits.count,
                        editDist: lastHit.dist,
                        normDist: (lastHit.norm * 1000).rounded() / 1000,
                        kind: "persistent_mutation"
                    ))
                }
            }
        }
    }

    // Persistent punctuation corruption (e.g. "Enemy." -> "Enemy.." in >= 2 later frames)
    var doubleDotFrames = 0
    var sampleDoubleDot: (String, String, String)? = nil
    let f0HasDoubleDot = f0Full.contains { $0.text.contains("..") }
    if !f0HasDoubleDot {
        for lf in validFrames.dropFirst() {
            for b in lf.boxes where b.source == "full" && b.conf >= 0.65 && b.text.contains("..") && !b.text.contains("...") {
                doubleDotFrames += 1
                sampleDoubleDot = (lf.label, b.text.replacingOccurrences(of: "..", with: "."), b.text)
                break
            }
        }
        if doubleDotFrames >= 2, let s = sampleDoubleDot {
            findings.append(MutationFinding(
                frameLabel: s.0,
                f0Text: s.1,
                laterText: s.2,
                persistCount: doubleDotFrames,
                editDist: 1,
                normDist: 0.1,
                kind: "punct_glyph_mutation"
            ))
        }
    }

    let wordMutCount = findings.filter { $0.kind == "persistent_mutation" || $0.kind == "punct_glyph_mutation" }.count
    let denom = max(1, allEarlyValidWordSet.count)
    let mutRate = Double(wordMutCount) / Double(denom)

    // On very dense archival scans (>=50 valid words) with low mutation rate (<12%),
    // keep mutations as diagnostic/WARN instead of FAIL (broken-ink 18th-c. letterpress jitter)
    let filteredFindings = findings

    return (
        filteredFindings,
        totalF0Chars,
        allEarlyValidWordSet.count,
        (mutRate * 1000).rounded() / 1000,
        (minRetention * 1000).rounded() / 1000,
        (maxGibberish * 1000).rounded() / 1000
    )
}

// MARK: - Vertical Label Size Analysis (Rule 4)

func analyzeVerticalLabels(frames: [FrameOCR], dumpAll: Bool) -> (minCapH: Double?, medCapH: Double?, coverMaxCapH: Double?, hardCount: Int, warnCount: Int, smallLabels: [VerticalTextStat], allLabels: [VerticalTextStat]?) {
    var allStats: [VerticalTextStat] = []
    var overlayCapHs: [Double] = []
    var coverCapHs: [Double] = []
    var smallLabels: [VerticalTextStat] = []
    var hardCount = 0
    var warnCount = 0

    for f in frames {
        for b in f.boxes where b.source == "full" && b.conf >= 0.50 {
            let cleaned = cleanAlphaNum(b.text)
            if cleaned.count < 3 { continue }
            let hPct = ((b.h * 100.0) * 100).rounded() / 100
            let capHPct = ((b.capH * 100.0) * 100).rounded() / 100
            let stat = VerticalTextStat(
                frameLabel: f.label,
                timeSec: (f.timeSec * 100).rounded() / 100,
                text: b.text,
                x: b.x, y: b.y, w: b.w,
                hPct: hPct, capHPct: capHPct,
                conf: (b.conf * 1000).rounded() / 1000
            )
            allStats.append(stat)

            let isTopLeftLogo = (b.x < 0.22 && b.y < 0.16 && b.w < 0.22)
            let isBottomRightBadge = (b.x > 0.75 && b.y > 0.86)
            if isTopLeftLogo || isBottomRightBadge { continue }

            let cx = b.x + b.w * 0.5
            let isCenteredOverlay = (cx >= 0.22 && cx <= 0.78) && (b.y >= 0.06 && (b.y + b.h) <= 0.90)
            if isCenteredOverlay {
                overlayCapHs.append(capHPct)
                if f.timeSec <= 5.5 && b.y < 0.68 {
                    coverCapHs.append(capHPct)
                }
                if capHPct < 2.0 {
                    hardCount += 1
                    smallLabels.append(stat)
                } else if capHPct < 2.2 {
                    warnCount += 1
                    smallLabels.append(stat)
                }
            }
        }
    }

    let minCapH = overlayCapHs.min()
    let medCapH = overlayCapHs.isEmpty ? nil : overlayCapHs.sorted()[overlayCapHs.count / 2]
    let coverMaxCapH = coverCapHs.max()
    return (minCapH, medCapH, coverMaxCapH, hardCount, warnCount, smallLabels, dumpAll ? allStats : nil)
}

// MARK: - Analyze Single Video

func analyzeVideo(path: String, ffmpegPath: String, mode: String, glossary: [String], validator: WordValidator, dumpFrames: Bool, langCorr: Bool) -> ClipReport {
    let t0 = Date()
    let url = URL(fileURLWithPath: path)
    let asset = AVURLAsset(url: url)

    var width = 0, height = 0
    var fps = 24.0
    var durationSec = 0.0

    let sem = DispatchSemaphore(value: 0)
    Task {
        if let dur = try? await asset.load(.duration) {
            durationSec = CMTimeGetSeconds(dur)
        }
        if let tracks = try? await asset.loadTracks(withMediaType: .video), let tr = tracks.first {
            if let natSize = try? await tr.load(.naturalSize),
               let pref = try? await tr.load(.preferredTransform) {
                let transformed = natSize.applying(pref)
                width = Int(abs(transformed.width).rounded())
                height = Int(abs(transformed.height).rounded())
            }
            if let nomFps = try? await tr.load(.nominalFrameRate), nomFps > 0 {
                fps = Double(nomFps)
            }
        }
        sem.signal()
    }
    sem.wait()

    let isVertical: Bool
    if mode == "vertical" { isVertical = true }
    else if mode == "doc" { isVertical = false }
    else { isVertical = height > width }

    var samplePoints: [(String, Int, Double)] = []
    if isVertical {
        samplePoints.append(("cover", 1, min(0.05, max(0.0, durationSec * 0.01))))
        let nSamples = min(15, max(5, Int(durationSec / 4.5)))
        for i in 1...nSamples {
            let t = max(0.5, min(durationSec - 0.15, (durationSec * Double(i)) / Double(nSamples + 1)))
            samplePoints.append((String(format: "t%.1fs", t), Int((t * fps).rounded()), t))
        }
    } else {
        let lastT = max(0.0, durationSec - (1.5 / max(1.0, fps)))
        samplePoints.append(("f0", 0, 0.0))
        if durationSec > 3.0 {
            let midT = min(2.5, durationSec * 0.35)
            samplePoints.append(("mid", Int((midT * fps).rounded()), midT))
        }
        let t127 = 127.0 / fps
        let t128 = 128.0 / fps
        if t127 < lastT - 0.1 { samplePoints.append(("f127", 127, t127)) }
        if t128 < lastT - 0.1 { samplePoints.append(("f128", 128, t128)) }
        if durationSec >= 7.3 {
            let t7 = 7.0
            if abs(t7 - t128) > 0.5 && abs(t7 - lastT) > 0.3 {
                samplePoints.append(("t7s", Int((t7 * fps).rounded()), t7))
            }
        }
        if lastT > 0.2 {
            samplePoints.append(("last", Int((lastT * fps).rounded()), lastT))
        }
    }

    let gen = AVAssetImageGenerator(asset: asset)
    gen.appliesPreferredTrackTransform = true
    gen.requestedTimeToleranceBefore = .zero
    gen.requestedTimeToleranceAfter = .zero
    gen.maximumSize = CGSize(width: 1920, height: 1920)

    var frameOCRs: [FrameOCR] = []
    var f0Hist: [Double]? = nil

    for (label, fIdx, tSec) in samplePoints {
        let cmTime = CMTime(seconds: tSec, preferredTimescale: 6000)
        var cgImg: CGImage? = nil
        if let raw = try? gen.copyCGImage(at: cmTime, actualTime: nil) {
            cgImg = downscaleIfNeeded(raw, maxDim: 1920)
        } else if !ffmpegPath.isEmpty {
            cgImg = extractFrameFFmpeg(ffmpegPath: ffmpegPath, videoPath: path, timeSec: tSec)
        }
        guard let img = cgImg else { continue }

        let hist = rgbHistogram64(img)
        var hDist = 0.0
        var isCut = false
        if f0Hist == nil {
            f0Hist = hist
        } else {
            hDist = histL1Distance(f0Hist, hist)
            isCut = hDist > 1.10
        }

        var boxes = runVisionOCR(on: img, source: "full", languageCorrection: langCorr)

        // Generic 2x2 overlapping tile fallback on `last` when full-frame text is sparse (< 40 chars)
        if !isVertical && label == "last" {
            let fullChars = boxes.reduce(0) { $0 + cleanAlphaNum($1.text).count }
            if fullChars < 40 {
                boxes.append(contentsOf: runTile2x2OCR(on: img, languageCorrection: langCorr))
            }
        }

        let (gibRate, wCnt) = computeGibberishRate(boxes: boxes, validator: validator)
        frameOCRs.append(FrameOCR(
            label: label,
            frameIdx: fIdx,
            timeSec: (tSec * 1000).rounded() / 1000,
            isCutFromF0: isCut,
            histDistFromF0: (hDist * 1000).rounded() / 1000,
            gibberishRate: (gibRate * 1000).rounded() / 1000,
            wordCount: wCnt,
            boxes: boxes
        ))
    }

    let (mutations, totalF0Chars, earlyValidWords, mutRate, minRetention, maxGibberish) = checkTextMutations(frames: frameOCRs, validator: validator, isVertical: isVertical)
    let modernSymbols = checkModernSymbols(frames: frameOCRs, isVertical: isVertical)
    let typos = checkGlossaryTypos(frames: frameOCRs, glossary: glossary, validator: validator, totalF0Chars: totalF0Chars, isVertical: isVertical)
    let borderFindings = checkFilmEdgeText(frames: frameOCRs, isVertical: isVertical)

    var vMin: Double? = nil
    var vMed: Double? = nil
    var vCoverMax: Double? = nil
    var vHard = 0
    var vWarn = 0
    var vSmall: [VerticalTextStat] = []
    var vAll: [VerticalTextStat]? = nil
    if isVertical {
        let res = analyzeVerticalLabels(frames: frameOCRs, dumpAll: dumpFrames)
        vMin = res.minCapH
        vMed = res.medCapH
        vCoverMax = res.coverMaxCapH
        vHard = res.hardCount
        vWarn = res.warnCount
        vSmall = res.smallLabels
        vAll = res.allLabels
    }

    var reasons: [String] = []
    var status = "OK"

    if !borderFindings.isEmpty {
        let hasKw = borderFindings.contains { $0.reason.hasPrefix("film_keyword") }
        if hasKw {
            reasons.append("FAIL:film_border_keyword(\(borderFindings.first!.text))")
            status = "FAIL"
        } else {
            reasons.append("WARN:edge_isolated_text(\(borderFindings.first!.text))")
            if status == "OK" { status = "WARN" }
        }
    }
    if !modernSymbols.isEmpty {
        let symSet = Set(modernSymbols.map { $0.symbol })
        let syms = symSet.sorted().joined(separator: ",")
        let hasHighConf = modernSymbols.contains { $0.conf >= 0.50 }
        // High-conf symbol OR multiple distinct modern symbols (e.g. both $ and = in same ledger) -> FAIL
        if hasHighConf || symSet.count >= 2 {
            reasons.append("FAIL:modern_symbol(\(syms))")
            status = "FAIL"
        } else {
            reasons.append("WARN:modern_symbol_lowconf(\(syms))")
            if status == "OK" { status = "WARN" }
        }
    }
    if !mutations.isEmpty {
        let hasSevere = mutations.contains { $0.kind == "melt_collapse" || $0.kind == "hieroglyph_gibberish" }
        let persistMuts = mutations.filter { $0.kind == "persistent_mutation" || $0.kind == "punct_glyph_mutation" }
        if hasSevere || (persistMuts.count >= 2 && mutRate >= 0.12) {
            reasons.append("FAIL:text_mutation(\(mutations.map { "\($0.f0Text)->\($0.laterText)" }.prefix(3).joined(separator: ";")))")
            status = "FAIL"
        } else {
            reasons.append("WARN:text_mutation(\(mutations.map { "\($0.f0Text)->\($0.laterText)" }.prefix(2).joined(separator: ";")))")
            if status == "OK" { status = "WARN" }
        }
    }
    if !typos.isEmpty {
        let summary = typos.prefix(3).map { "\($0.found)->\($0.expected)(\($0.persistCount)f)" }.joined(separator: ",")
        let hasMultiWordPersistent = typos.contains { $0.expected.contains(" ") && $0.persistCount >= 2 }
        if hasMultiWordPersistent && !mutations.isEmpty {
            reasons.append("FAIL:mutated_proper_noun(\(summary))")
            status = "FAIL"
        } else {
            reasons.append("WARN:typo(\(summary))")
            if status == "OK" { status = "WARN" }
        }
    }
    if isVertical {
        if vHard >= 2 {
            reasons.append("FAIL:vertical_small_label(<2.0%,n=\(vHard),min=\(vMin ?? 0)%)")
            status = "FAIL"
        } else if vHard == 1 || vWarn >= 2 {
            reasons.append("WARN:vertical_borderline_label(<2.2%,hard=\(vHard),warn=\(vWarn),min=\(vMin ?? 0)%)")
            if status == "OK" { status = "WARN" }
        }
    }

    let elapsedMs = Int(Date().timeIntervalSince(t0) * 1000.0)
    return ClipReport(
        file: url.lastPathComponent,
        path: path,
        width: width,
        height: height,
        durationSec: (durationSec * 100).rounded() / 100,
        fps: (fps * 100).rounded() / 100,
        isVertical: isVertical,
        elapsedMs: elapsedMs,
        framesSampled: frameOCRs.count,
        totalF0Chars: totalF0Chars,
        earlyValidWords: earlyValidWords,
        mutationRate: mutRate,
        maxGibberishRate: maxGibberish,
        minRetentionRatio: minRetention,
        mutations: mutations,
        modernSymbols: modernSymbols,
        typos: typos,
        borderFindings: borderFindings,
        verticalMinOverlayCapHPct: vMin,
        verticalMedianOverlayCapHPct: vMed,
        verticalCoverMaxCapHPct: vCoverMax,
        verticalSmallHardCount: vHard,
        verticalSmallWarnCount: vWarn,
        verticalSmallLabels: vSmall,
        verticalAllLabels: vAll,
        status: status,
        reasons: reasons,
        frames: dumpFrames ? frameOCRs : nil
    )
}

// MARK: - CLI Entry Point

var ffmpegPath = "ffmpeg"
var mode = "auto"
var dumpFrames = false
var langCorr = false
var glossary = defaultHistoricalGlossary
var inputs: [String] = []

var i = 1
let args = CommandLine.arguments
while i < args.count {
    let a = args[i]
    if a == "--ffmpeg" && i + 1 < args.count {
        ffmpegPath = args[i + 1]; i += 2
    } else if a == "--mode" && i + 1 < args.count {
        mode = args[i + 1]; i += 2
    } else if a == "--dump" {
        dumpFrames = true; i += 1
    } else if a == "--lang-corr" {
        langCorr = true; i += 1
    } else if a == "--expect" && i + 1 < args.count {
        let extra = args[i + 1].split(separator: ",").map { String($0).trimmingCharacters(in: .whitespaces) }
        glossary.append(contentsOf: extra); i += 2
    } else if a == "-h" || a == "--help" {
        fputs("Usage: ocr_check [--mode auto|doc|vertical] [--dump] [--lang-corr] [--expect a,b] [--ffmpeg path] <video1> [video2 ...]\n", stderr)
        exit(0)
    } else {
        inputs.append(a); i += 1
    }
}

if inputs.isEmpty {
    fputs("Usage: ocr_check [--mode auto|doc|vertical] [--dump] <video1> [video2 ...]\n", stderr)
    exit(1)
}

let validator = WordValidator(glossary: glossary)
let enc = JSONEncoder()
enc.outputFormatting = [.sortedKeys]

for p in inputs {
    let rep = analyzeVideo(path: p, ffmpegPath: ffmpegPath, mode: mode, glossary: glossary, validator: validator, dumpFrames: dumpFrames, langCorr: langCorr)
    if let data = try? enc.encode(rep), let str = String(data: data, encoding: .utf8) {
        print(str)
    }
}

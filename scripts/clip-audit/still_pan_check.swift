// Detector local 0 créditos: "foto fija con paneo o zoom" (still image con Ken Burns / IA congelada)
// Compara pasos de 1 s (t -> t+1) usando búsqueda gruesa->fina de cámara (escala + traslación)
// con suavizado 3x3 solo en la alineación (evita mínimos locales en texto/bordes finos) e interpolación
// bilineal exacta al medir el residual real interno (mad, p95, p99, fracGt10, maxBlkMad).
// Uso: still_pan_check <ffmpeg> <video>
import Foundation

guard CommandLine.arguments.count >= 3 else {
  fputs("Uso: still_pan_check <ffmpeg> <video> [--start-sec S] [--duration-sec D]\n", stderr)
  exit(2)
}
let ffmpeg = CommandLine.arguments[1]
let video = CommandLine.arguments[2]
var startSec: Double? = nil
var durationSec: Double? = nil
var ai = 3
while ai < CommandLine.arguments.count {
  let flag = CommandLine.arguments[ai]
  if flag == "--start-sec" && ai + 1 < CommandLine.arguments.count {
    startSec = Double(CommandLine.arguments[ai + 1]); ai += 2
  } else if flag == "--duration-sec" && ai + 1 < CommandLine.arguments.count {
    durationSec = Double(CommandLine.arguments[ai + 1]); ai += 2
  } else {
    ai += 1
  }
}
let W = 320, H = 180
let FS = W * H

let proc = Process()
proc.executableURL = URL(fileURLWithPath: ffmpeg)
var ffArgs = ["-hide_banner", "-nostdin", "-v", "error", "-threads", "1", "-i", video]
if let s = startSec, s.isFinite && s > 0 { ffArgs.append(contentsOf: ["-ss", String(format: "%.3f", s)]) }
if let d = durationSec, d.isFinite && d > 0 { ffArgs.append(contentsOf: ["-t", String(format: "%.3f", d)]) }
ffArgs.append(contentsOf: ["-an", "-vf", "fps=1,scale=\(W):\(H):flags=area,format=gray", "-f", "rawvideo", "-"])
proc.arguments = ffArgs
let pipe = Pipe()
proc.standardInput = FileHandle.nullDevice
proc.standardOutput = pipe
proc.standardError = FileHandle.nullDevice
do { try proc.run() } catch {
  print("{\"error\":\"spawn\"}")
  exit(0)
}
let data = pipe.fileHandleForReading.readDataToEndOfFile()
proc.waitUntilExit()

let nFrames = data.count / FS
guard nFrames >= 3 else {
  print("{\"error\":\"few_frames\",\"n\":\(nFrames)}")
  exit(0)
}
let bytes = [UInt8](data)

// Copia suavizada 3x3 solo para guiar el optimizador (texto fino sobre papel no atrapa mínimos falsos)
var blur = [Float](repeating: 0, count: nFrames * FS)
for f in 0..<nFrames {
  let o = f * FS
  for y in 1..<(H - 1) {
    for x in 1..<(W - 1) {
      let i = o + y * W + x
      let s = Float(bytes[i - W - 1]) + Float(bytes[i - W]) + Float(bytes[i - W + 1])
            + Float(bytes[i - 1])     + Float(bytes[i])     + Float(bytes[i + 1])
            + Float(bytes[i + W - 1]) + Float(bytes[i + W]) + Float(bytes[i + W + 1])
      blur[i] = s / 9.0
    }
  }
}

@inline(__always)
func sampleRaw(_ off: Int, _ fx: Double, _ fy: Double) -> Double {
  let x0 = Int(floor(fx)), y0 = Int(floor(fy))
  let dx = fx - Double(x0), dy = fy - Double(y0)
  let p00 = Double(bytes[off + y0 * W + x0]), p10 = Double(bytes[off + y0 * W + x0 + 1])
  let p01 = Double(bytes[off + (y0 + 1) * W + x0]), p11 = Double(bytes[off + (y0 + 1) * W + x0 + 1])
  return (p00 + (p10 - p00) * dx) + ((p01 + (p11 - p01) * dx) - (p00 + (p10 - p00) * dx)) * dy
}

@inline(__always)
func sampleBlur(_ off: Int, _ fx: Double, _ fy: Double) -> Double {
  let x0 = Int(floor(fx)), y0 = Int(floor(fy))
  let dx = fx - Double(x0), dy = fy - Double(y0)
  let p00 = Double(blur[off + y0 * W + x0]), p10 = Double(blur[off + y0 * W + x0 + 1])
  let p01 = Double(blur[off + (y0 + 1) * W + x0]), p11 = Double(blur[off + (y0 + 1) * W + x0 + 1])
  return (p00 + (p10 - p00) * dx) + ((p01 + (p11 - p01) * dx) - (p00 + (p10 - p00) * dx)) * dy
}

let cx = Double(W) * 0.5, cy = Double(H) * 0.5

func score(_ oA: Int, _ oB: Int, _ invS: Double, _ tx: Double, _ ty: Double, _ st: Int, _ useBlur: Bool) -> Double {
  var sum = 0.0; var cnt = 0
  let maxX = Double(W - 4), maxY = Double(H - 4)
  var y = 18
  while y < H - 18 {
    let fy = cy + (Double(y) - cy) * invS + ty
    if fy >= 3.0 && fy < maxY {
      let rowB = oB + y * W
      var x = 18
      while x < W - 18 {
        let fx = cx + (Double(x) - cx) * invS + tx
        if fx >= 3.0 && fx < maxX {
          let va = useBlur ? sampleBlur(oA, fx, fy) : sampleRaw(oA, fx, fy)
          let vb = useBlur ? Double(blur[rowB + x]) : Double(bytes[rowB + x])
          sum += abs(vb - va)
          cnt += 1
        }
        x += st
      }
    }
    y += st
  }
  return cnt >= 100 ? sum / Double(cnt) : 999.0
}

// Residual por par de 1 s (inicio, cuarto, mitad, tres cuartos, final)
struct PairOut {
  var madZero: Double
  var mad: Double
  var p95: Double
  var p99: Double
  var f8: Double
  var maxBlk: Double
  var p90Blk: Double
  var zoomPct: Double
  var panPx: Double
  var grad: Double
  var relMad: Double
  var relMaxBlk: Double
  var nonEdgeGt12: Double
}

func alignStep(_ idxA: Int, _ idxB: Int) -> PairOut {
  let oA = idxA * FS, oB = idxB * FS
  var bestS = 1.0, bestTx = 0.0, bestTy = 0.0
  var bestE = score(oA, oB, 1.0, 0.0, 0.0, 10, true)

  // Paso de 1 s: Ken Burns típico tiene escala 0.96..1.04 y paneo ±12 px
  var s = 0.94
  while s <= 1.06 {
    var ty = -10.0
    while ty <= 10.0 {
      var tx = -16.0
      while tx <= 16.0 {
        let e = score(oA, oB, s, tx, ty, 14, true)
        if e < bestE { bestE = e; bestS = s; bestTx = tx; bestTy = ty }
        tx += 4.0
      }
      ty += 4.0
    }
    s += 0.015
  }

  // Descenso fino sobre raw (subpíxel exacto)
  bestE = score(oA, oB, bestS, bestTx, bestTy, 6, false)
  let sched: [(Double, Double, Int)] = [(0.008, 2.0, 6), (0.003, 0.7, 5), (0.001, 0.25, 4), (0.0004, 0.1, 4)]
  for (dS, dT, st) in sched {
    var imp = true, r = 0
    while imp && r < 4 {
      imp = false; r += 1
      for ns in [bestS - dS, bestS + dS] {
        let e = score(oA, oB, ns, bestTx, bestTy, st, false)
        if e + 0.001 < bestE { bestE = e; bestS = ns; imp = true }
      }
      for nt in [bestTx - dT, bestTx + dT] {
        let e = score(oA, oB, bestS, nt, bestTy, st, false)
        if e + 0.001 < bestE { bestE = e; bestTx = nt; imp = true }
      }
      for nt in [bestTy - dT, bestTy + dT] {
        let e = score(oA, oB, bestS, bestTx, nt, st, false)
        if e + 0.001 < bestE { bestE = e; bestTy = nt; imp = true }
      }
    }
  }

  let madZero = score(oA, oB, 1.0, 0.0, 0.0, 4, false)
  let gx = 16, gy = 9, bw = W / gx, bh = H / gy
  var pA = [Float](), pB = [Float](), bk = [Int](), gr = [Float]()
  pA.reserveCapacity(12000); pB.reserveCapacity(12000); bk.reserveCapacity(12000); gr.reserveCapacity(12000)
  var sumA = 0.0, sumB = 0.0, sumG = 0.0, cnt = 0
  let maxX = Double(W - 4), maxY = Double(H - 4)
  var y = 12
  while y < H - 12 {
    let fy = cy + (Double(y) - cy) * bestS + bestTy
    if fy >= 4.0 && fy < maxY {
      let rowB = oB + y * W
      var x = 12
      while x < W - 12 {
        let fx = cx + (Double(x) - cx) * bestS + bestTx
        if fx >= 4.0 && fx < maxX {
          let a = sampleRaw(oA, fx, fy)
          let b = Double(bytes[rowB + x])
          let gB = abs(Double(bytes[rowB + x + 1]) - Double(bytes[rowB + x - 1]))
                 + abs(Double(bytes[rowB + x + W]) - Double(bytes[rowB + x - W]))
          pA.append(Float(a)); pB.append(Float(b)); bk.append((y / bh) * gx + (x / bw)); gr.append(Float(gB))
          sumA += a; sumB += b; sumG += gB; cnt += 1
        }
        x += 2
      }
    }
    y += 2
  }
  guard cnt > 500 else { return PairOut(madZero: 999, mad: 999, p95: 999, p99: 999, f8: 1, maxBlk: 999, p90Blk: 999, zoomPct: 0, panPx: 0, grad: 1, relMad: 999, relMaxBlk: 999, nonEdgeGt12: 1) }
  let shift = (sumB - sumA) / Double(cnt)
  let meanG = max(2.0, sumG / Double(cnt))
  var diffs = [Double](); diffs.reserveCapacity(cnt)
  var bSum = [Double](repeating: 0, count: gx * gy), bCnt = [Int](repeating: 0, count: gx * gy)
  var sumAbs = 0.0, gt8 = 0, neGt12 = 0
  for i in 0..<cnt {
    let r = abs(Double(pB[i]) - (Double(pA[i]) + shift))
    diffs.append(r); sumAbs += r; if r > 8 { gt8 += 1 }
    // Píxel que cambia mucho MÁS de lo que explica el gradiente local (invariante a bordes de texto fino!)
    if r > 12.0 && r > Double(gr[i]) * 0.7 + 8.0 { neGt12 += 1 }
    let k = bk[i]; if k >= 0 && k < gx * gy { bSum[k] += r; bCnt[k] += 1 }
  }
  diffs.sort()
  var bMads = [Double]()
  for k in 0..<(gx * gy) where bCnt[k] > 20 { bMads.append(bSum[k] / Double(bCnt[k])) }
  bMads.sort()
  let mad = sumAbs / Double(cnt)
  let maxBlk = bMads.last ?? 0
  return PairOut(madZero: madZero,
                 mad: mad,
                 p95: diffs[Int(Double(diffs.count - 1) * 0.95)],
                 p99: diffs[Int(Double(diffs.count - 1) * 0.99)],
                 f8: Double(gt8) / Double(cnt),
                 maxBlk: maxBlk,
                 p90Blk: bMads.isEmpty ? 0 : bMads[Int(Double(bMads.count - 1) * 0.90)],
                 zoomPct: abs(1.0 / bestS - 1.0) * 100.0,
                 panPx: hypot(bestTx, bestTy),
                 grad: meanG,
                 relMad: mad / meanG,
                 relMaxBlk: maxBlk / meanG,
                 nonEdgeGt12: Double(neGt12) / Double(cnt))
}

// 4 intervalos de 1 s repartidos por todo el clip (detecta foto fija aunque tenga un corte o tramo móvil)
let idxs = Array(Set([0, max(0, (nFrames - 2) / 3), max(0, ((nFrames - 2) * 2) / 3), max(0, nFrames - 2)])).sorted()
var outs = [PairOut]()
for i in idxs where i + 1 < nFrames { outs.append(alignStep(i, i + 1)) }
let medZero = outs.map(\.madZero).sorted()[outs.count / 2]
let medMad = outs.map(\.mad).sorted()[outs.count / 2]
let maxMad = outs.map(\.mad).max()!
let medP95 = outs.map(\.p95).sorted()[outs.count / 2]
let medP99 = outs.map(\.p99).sorted()[outs.count / 2]
let maxBlk = outs.map(\.maxBlk).max()!
let medMaxBlk = outs.map(\.maxBlk).sorted()[outs.count / 2]
let medRelMad = outs.map(\.relMad).sorted()[outs.count / 2]
let maxRelBlk = outs.map(\.relMaxBlk).max()!
let maxNe = outs.map(\.nonEdgeGt12).max()!
let totZoom = outs.map(\.zoomPct).reduce(0, +)
let totPan = outs.map(\.panPx).reduce(0, +)

print(String(format: "{\"n\":%d,\"mad0\":%.2f,\"mad\":%.2f,\"maxMad\":%.2f,\"p95\":%.2f,\"p99\":%.2f,\"medMaxBlk\":%.2f,\"maxBlk\":%.2f,\"relMad\":%.3f,\"relBlk\":%.3f,\"ne12\":%.4f,\"zoom\":%.2f,\"pan\":%.2f}",
             nFrames, medZero, medMad, maxMad, medP95, medP99, medMaxBlk, maxBlk, medRelMad, maxRelBlk, maxNe, totZoom, totPan))

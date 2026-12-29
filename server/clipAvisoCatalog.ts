/**
 * Catálogo local AVISO de Video Auditor (631ae4c5, 12/29/2026).
 *
 * REGLA ESTRICTA: todas las comprobaciones de este módulo son SOLO `AVISO` (`severity: 'aviso'`, `blocking: false`).
 * Nunca rechazan, borran ni rehacen un clip por sí solas hasta superar examen ciego independiente.
 * NO incluye `clone_extras_check` (FeaturePrint rev=2 descartado: no separa clips buenos de malos).
 */

export type AvisoFamily =
  | 'audio_v2'
  | 'still_pan'
  | 'dup_pair'
  | 'ocr'
  | 'motion_face'
  | 'frozen_people'
  | 'scene_type_people'
  | 'edge_mirror'
  | 'prompt_hygiene';

export interface ClipAvisoFinding {
  id: string;
  family: AvisoFamily;
  code: string;
  severity: 'aviso';
  blocking: false;
  level: 'soft' | 'strong';
  message: string;
  suggestion: string;
  detail?: Record<string, unknown>;
}

export interface AvisoEvaluationResult {
  blocking: false;
  severity: 'aviso';
  avisos: ClipAvisoFinding[];
}

function makeAviso(
  family: AvisoFamily,
  code: string,
  level: 'soft' | 'strong',
  message: string,
  suggestion: string,
  detail?: Record<string, unknown>
): ClipAvisoFinding {
  return {
    id: `${family}:${code}`,
    family,
    code,
    severity: 'aviso',
    blocking: false,
    level,
    message,
    suggestion,
    ...(detail ? { detail } : {}),
  };
}

// ---------------------------------------------------------------------------
// 1. Audio v2.1 (medida-sonido-v2.mjs — 20/27 malos, 0/30 FP no naturales)
// ---------------------------------------------------------------------------

export interface AudioV2Metrics {
  durSec: number;
  rmsDb: number;
  effRmsDb: number;
  peakDb: number;
  clipSamples: number;
  subTiltDb: number;
  subSustainedRatio: number;
  maxPromDb: number;
  maxPromHz: number;
  maxPromAt: number;
  maxStreak18Sec: number;
  tonal16Sec: number;
  tonal20Sec: number;
  shortBurstCount: number;
  burstTimes: number[];
  lowMaxPromDb: number;
  lowMaxPromHz: number;
  lowStreak16Sec: number;
  lowTonal16Sec: number;
  maxImpPromDb: number;
  impulseCount: number;
  periodicPairs: number;
  impulseTimes: number[];
  sighCount: number;
  sighDurSec: number;
  brDynDb: number;
  speechModRatio: number;
  spur3938Ratio: number;
}

const AUDIO_NATURAL_CAVEAT =
  'Solo aviso (5/7 controles naturales de V36 también avisan): oír el clip antes de descartar o reemplazar solo el audio.';

export function classifyAudioV2Reasons(m: AudioV2Metrics): string[] {
  const reasons: string[] = [];
  if (m.maxPromHz >= 500 && m.maxPromHz <= 2000 && m.maxStreak18Sec >= 0.5 && m.tonal20Sec >= 0.8) {
    reasons.push(`whistle_sustained(${m.maxPromDb}dB@${m.maxPromHz}Hz,${m.maxStreak18Sec}s)`);
  }
  if (m.shortBurstCount >= 4 && m.maxPromDb >= 22 && m.maxPromHz >= 480 && m.maxPromHz <= 2000) {
    reasons.push(`tonal_bursts(${m.shortBurstCount}x,${m.maxPromDb}dB@${m.maxPromHz}Hz)`);
  }
  if (m.lowMaxPromHz >= 95 && ((m.lowMaxPromDb >= 28 && m.lowTonal16Sec >= 3.0) || (m.lowMaxPromDb >= 25 && m.lowTonal16Sec >= 5.0))) {
    reasons.push(`low_tonal(${m.lowTonal16Sec}s,${m.lowMaxPromDb}dB@${m.lowMaxPromHz}Hz)`);
  }
  if ((m.impulseCount >= 12 && m.periodicPairs >= 4) || (m.impulseCount >= 8 && m.maxImpPromDb >= 35) || m.impulseCount >= 20) {
    reasons.push(`impulses(${m.impulseCount}x,per=${m.periodicPairs},max=${m.maxImpPromDb}dB)`);
  }
  if (m.subTiltDb >= 31.5 && m.rmsDb >= -30 && m.subSustainedRatio >= 0.7) {
    reasons.push(`sub_wind_motor(tilt=${m.subTiltDb}dB,sust=${m.subSustainedRatio},rms=${m.rmsDb})`);
  }
  if (m.sighCount >= 1 && m.rmsDb <= -38 && m.brDynDb >= 18.0) {
    reasons.push(`sigh_swell(${m.sighCount}x,${m.sighDurSec}s,dyn=${m.brDynDb}dB)`);
  }
  if (m.spur3938Ratio >= 0.45 && m.rmsDb <= -52) {
    reasons.push(`cloned_bed_3938Hz(ratio=${m.spur3938Ratio})`);
  }
  return reasons;
}

export function evaluateAudioV2Avisos(m: AudioV2Metrics | null | undefined): ClipAvisoFinding[] {
  if (!m) return [];
  const reasons = classifyAudioV2Reasons(m);
  if (!reasons.length) return [];
  return reasons.map((r) => {
    const code = r.split('(')[0] || 'audio_anomaly';
    return makeAviso(
      'audio_v2',
      code,
      code === 'whistle_sustained' || code === 'cloned_bed_3938Hz' ? 'strong' : 'soft',
      `Audio sospechoso detectado: ${r}.`,
      AUDIO_NATURAL_CAVEAT,
      { reason: r, maxPromDb: m.maxPromDb, maxPromHz: m.maxPromHz, rmsDb: m.rmsDb }
    );
  });
}

// ---------------------------------------------------------------------------
// 2. Foto fija / escena congelada (still_pan_check.swift + ventana final #235)
// ---------------------------------------------------------------------------

export interface StillPanMetrics {
  n: number;
  mad0?: number;
  mad?: number;
  maxMad?: number;
  p95?: number;
  p99?: number;
  medMaxBlk: number;
  maxBlk: number;
  relMad?: number;
  relBlk?: number;
  ne12: number;
  zoom?: number;
  pan?: number;
  error?: string;
}

export function evaluateStillPanAvisos(
  full: StillPanMetrics | null | undefined,
  finalWindow?: StillPanMetrics | null | undefined,
  opts: { isStaticBroll?: boolean; isArchivalPlate?: boolean } = {}
): ClipAvisoFinding[] {
  if (opts.isStaticBroll || opts.isArchivalPlate) return [];
  const avisos: ClipAvisoFinding[] = [];
  if (full && !full.error && full.ne12 < 0.035 && full.maxBlk < 25.0) {
    avisos.push(
      makeAviso(
        'still_pan',
        'full_clip_still',
        'strong',
        `Posible foto fija con paneo/zoom o escena congelada (clip entero: ne12=${full.ne12.toFixed(4)}, maxBlk=${full.maxBlk.toFixed(2)}).`,
        'Comprobar si el clip es una imagen fija con Ken Burns accidental o personajes inmóviles; excluir solo placas/documentos intencionales.',
        { scope: 'full', ne12: full.ne12, maxBlk: full.maxBlk, medMaxBlk: full.medMaxBlk, zoom: full.zoom ?? 0 }
      )
    );
  }
  // Ventana final (últimos ~3.5–5.0 s): detecta portales congelados (#217) y congelaciones finales (#235).
  if (finalWindow && !finalWindow.error && finalWindow.ne12 < 0.035 && finalWindow.medMaxBlk < 25.0) {
    avisos.push(
      makeAviso(
        'still_pan',
        'final_window_still',
        'soft',
        `Posible congelación en la ventana final del clip (ne12=${finalWindow.ne12.toFixed(4)}, medMaxBlk=${finalWindow.medMaxBlk.toFixed(2)}).`,
        'Revisar los últimos 3.5–5.0 s del clip para confirmar que la acción o la cámara no se queden congeladas.',
        { scope: 'final_window', ne12: finalWindow.ne12, medMaxBlk: finalWindow.medMaxBlk, maxBlk: finalWindow.maxBlk }
      )
    );
  }
  return avisos;
}

// ---------------------------------------------------------------------------
// 3. Pares casi duplicados (dup_pair_check.swift, ventana deslizante ±4 #237/#240)
// ---------------------------------------------------------------------------

export interface DupClipRef {
  clipNumber: number;
  path: string;
  timeSec?: number;
}

export interface DupPairSpec {
  label: string;
  clipA: number;
  clipB: number;
  pathA: string;
  timeA?: number;
  pathB: string;
  timeB?: number;
}

export interface DupPairMetricResult {
  label: string;
  clipA?: number;
  clipB?: number;
  pathA: string;
  pathB: string;
  distance: number | null;
  revision?: number;
  error?: string | null;
}

export const DUP_PAIR_WINDOW_RADIUS = 4;
export const DUP_PAIR_STRONG_DIST = 0.45;
export const DUP_PAIR_SOFT_DIST = 0.65;

/** Genera pares únicos dentro de una ventana deslizante ±radius por número de clip. */
export function buildSlidingWindowPairs(
  clips: DupClipRef[],
  radius = DUP_PAIR_WINDOW_RADIUS,
  timeSec = 2.0
): DupPairSpec[] {
  const sorted = clips
    .filter((c) => Number.isFinite(c.clipNumber) && c.path)
    .slice()
    .sort((a, b) => a.clipNumber - b.clipNumber);
  const out: DupPairSpec[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const a = sorted[i];
      const b = sorted[j];
      const delta = Math.abs(b.clipNumber - a.clipNumber);
      if (delta === 0) continue;
      if (delta > radius) break;
      const key = `${a.clipNumber}-${b.clipNumber}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        label: key,
        clipA: a.clipNumber,
        clipB: b.clipNumber,
        pathA: a.path,
        timeA: a.timeSec ?? timeSec,
        pathB: b.path,
        timeB: b.timeSec ?? timeSec,
      });
    }
  }
  return out;
}

export function evaluateDupPairAvisos(
  pairs: DupPairMetricResult[] | null | undefined,
  opts: { radius?: number } = {}
): ClipAvisoFinding[] {
  if (!Array.isArray(pairs) || !pairs.length) return [];
  const radius = opts.radius ?? DUP_PAIR_WINDOW_RADIUS;
  const avisos: ClipAvisoFinding[] = [];
  for (const p of pairs) {
    if (p.error || p.distance == null || !Number.isFinite(p.distance)) continue;
    if (p.clipA != null && p.clipB != null && Math.abs(p.clipA - p.clipB) > radius) continue;
    if (p.distance < DUP_PAIR_STRONG_DIST) {
      avisos.push(
        makeAviso(
          'dup_pair',
          `near_duplicate_${p.label}`,
          'strong',
          `Clips muy parecidos (${p.label}, distancia visual ${p.distance.toFixed(4)} < ${DUP_PAIR_STRONG_DIST}).`,
          'Verificar encuadre y contenido; cambiar plano o ángulo si se sienten repetidos. No aplica para saltos intra-escena.',
          { label: p.label, clipA: p.clipA, clipB: p.clipB, distance: p.distance, revision: p.revision }
        )
      );
    } else if (p.distance <= DUP_PAIR_SOFT_DIST) {
      avisos.push(
        makeAviso(
          'dup_pair',
          `similar_pair_${p.label}`,
          'soft',
          `Posible repetición visual cercana (${p.label}, distancia ${p.distance.toFixed(4)} en banda suave ${DUP_PAIR_STRONG_DIST}–${DUP_PAIR_SOFT_DIST}).`,
          'Comparar ambos clips lado a lado (ventana ±4); normal en planos distintos suele superar 0.69.',
          { label: p.label, clipA: p.clipA, clipB: p.clipB, distance: p.distance, revision: p.revision }
        )
      );
    }
  }
  return avisos;
}

// ---------------------------------------------------------------------------
// 4. OCR v3 (ocr_check.swift + adendas #206 v3, #176, #206/#216/#240)
// ---------------------------------------------------------------------------

export interface OcrBox {
  text: string;
  conf: number;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  capH?: number;
  source?: string;
}

export interface OcrFrame {
  label: string;
  frameIdx?: number;
  timeSec?: number;
  isCutFromF0?: boolean;
  boxes: OcrBox[];
}

export interface OcrReport {
  file?: string;
  status: string;
  reasons?: string[];
  totalF0Chars: number;
  mutations?: Array<{ frameLabel: string; f0Text: string; laterText: string; kind: string }>;
  modernSymbols?: Array<{ frameLabel: string; symbol: string; text: string; conf: number }>;
  typos?: Array<{ frameLabel: string; found: string; expected: string; persistCount: number }>;
  borderFindings?: Array<{ frameLabel: string; reason: string; text: string; conf: number }>;
  verticalSmallHardCount?: number;
  verticalSmallWarnCount?: number;
  frames?: OcrFrame[] | null;
}

const DOC_OBJECT_PROMPT_RE =
  /\b(document|documents|parchment|ledger|manifest|broadsheet|proclamation|letter|letters|book|page|pages|folio|scroll|newspaper|gazette|warrant|edict|manuscript|carta|documento|libro|proclama|pergamino|expediente)\b/i;
const WRITING_ACTION_RE = /\b(writ\w*|quill|pen\s+moving|signing|inscrib\w*|escrib\w*|firmand\w*|pluma\s+escrib)\b/i;
const CLOSEUP_HINT_RE = /\b(close[- ]?up|macro|insert|primer\s+plano|acercamiento|detail\s+shot|overhead|top[- ]?down)\b/i;

function normOcrLine(text: string): string {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isValidOcrLine(norm: string): boolean {
  const letters = norm.replace(/[^a-z]/g, '');
  return letters.length >= 3;
}

export interface OcrLineGrowthHit {
  frameLabel: string;
  kind: 'duplicate_line_growth' | 'new_line_appeared';
  line: string;
  f0Count: number;
  laterCount: number;
}

/** Adenda #206 v3: compara frecuencia por línea normalizada y aparición de líneas nuevas entre f0 y frames posteriores. */
export function detectOcrLineGrowth(
  frames: OcrFrame[] | null | undefined,
  opts: { allowWriting?: boolean } = {}
): OcrLineGrowthHit[] {
  if (!Array.isArray(frames) || frames.length < 2 || opts.allowWriting) return [];
  const f0 = frames.find((f) => f.label === 'f0') || frames[0];
  const f0Counts = new Map<string, number>();
  for (const b of f0.boxes || []) {
    if ((b.conf ?? 0) < 0.5) continue;
    const n = normOcrLine(b.text);
    if (!isValidOcrLine(n)) continue;
    f0Counts.set(n, (f0Counts.get(n) || 0) + 1);
  }
  const hits: OcrLineGrowthHit[] = [];
  const reported = new Set<string>();
  for (const fr of frames) {
    if (fr === f0 || fr.isCutFromF0) continue;
    const counts = new Map<string, number>();
    for (const b of fr.boxes || []) {
      if ((b.conf ?? 0) < 0.55) continue;
      const n = normOcrLine(b.text);
      if (!isValidOcrLine(n)) continue;
      counts.set(n, (counts.get(n) || 0) + 1);
    }
    for (const [line, laterCount] of counts.entries()) {
      const f0Count = f0Counts.get(line) || 0;
      if (f0Count >= 1 && laterCount >= 2 && laterCount > f0Count) {
        const key = `dup:${line}`;
        if (!reported.has(key)) {
          reported.add(key);
          hits.push({ frameLabel: fr.label, kind: 'duplicate_line_growth', line, f0Count, laterCount });
        }
      } else if (f0Count === 0 && f0Counts.size >= 1) {
        // Avoid noisy single-frame OCR flicker on completely unrelated text; require >= 1 word match or multi-word valid line.
        const words = line.split(' ').filter((w) => w.length >= 3);
        if (words.length >= 2) {
          const key = `new:${line}`;
          if (!reported.has(key)) {
            reported.add(key);
            hits.push({ frameLabel: fr.label, kind: 'new_line_appeared', line, f0Count: 0, laterCount });
          }
        }
      }
    }
  }
  return hits;
}

const CONTRADICTION_PAIRS: Array<[RegExp, RegExp, string]> = [
  [/\bfull\s+pardon\b/i, /\benemies\b/i, 'full pardon vs enemies'],
  [/\bpardon(?:ed)?\b/i, /\b(condemned|guilty|enemies|executed)\b/i, 'pardon vs condemned/guilty/enemies'],
  [/\binnocent\b/i, /\b(guilty|convicted)\b/i, 'innocent vs guilty/convicted'],
  [/\bacquitted\b/i, /\b(guilty|convicted|hanged)\b/i, 'acquitted vs guilty/convicted'],
];

/** Adenda #176: cruce simple de polaridad entre texto OCR visible y narración del segmento. */
export function detectOcrNarrationContradiction(
  frames: OcrFrame[] | null | undefined,
  narration: string | undefined
): Array<{ rule: string; ocrSample: string }> {
  const narr = String(narration || '').trim();
  if (!narr || !Array.isArray(frames) || !frames.length) return [];
  const allOcrText = frames
    .flatMap((f) => f.boxes || [])
    .filter((b) => (b.conf ?? 0) >= 0.45)
    .map((b) => b.text)
    .join(' ');
  if (!allOcrText) return [];
  const hits: Array<{ rule: string; ocrSample: string }> = [];
  for (const [reA, reB, rule] of CONTRADICTION_PAIRS) {
    if ((reA.test(narr) && reB.test(allOcrText)) || (reB.test(narr) && reA.test(allOcrText))) {
      hits.push({ rule, ocrSample: allOcrText.slice(0, 140) });
    }
  }
  return hits;
}

export function evaluateOcrAvisos(
  report: OcrReport | null | undefined,
  opts: { imagePrompt?: string; videoPrompt?: string; narration?: string } = {}
): ClipAvisoFinding[] {
  if (!report) return [];
  const avisos: ClipAvisoFinding[] = [];
  const promptText = `${String(opts.imagePrompt || '')} ${String(opts.videoPrompt || '')}`;
  if (Array.isArray(report.reasons) && report.reasons.length > 0) {
    for (const r of report.reasons) {
      const strong = r.startsWith('FAIL:');
      avisos.push(
        makeAviso(
          'ocr',
          r.split('(')[0].replace(/^(FAIL|WARN):/, '') || 'ocr_issue',
          strong ? 'strong' : 'soft',
          `OCR detectó posible fallo de texto: ${r}.`,
          'Revisar los fotogramas de texto (f0 vs intermedios/finales) antes de aprobar.',
          { rawReason: r, status: report.status }
        )
      );
    }
  }

  // Adenda #206 v3: duplicación o aparición de líneas válidas sin pluma escribiendo.
  const lineGrowth = detectOcrLineGrowth(report.frames, { allowWriting: WRITING_ACTION_RE.test(promptText) });
  for (const hit of lineGrowth) {
    avisos.push(
      makeAviso(
        'ocr',
        hit.kind,
        'soft',
        hit.kind === 'duplicate_line_growth'
          ? `Línea OCR duplicada en ${hit.frameLabel}: «${hit.line}» (${hit.f0Count}→${hit.laterCount}) sin escritura pedida.`
          : `Línea OCR nueva apareció en ${hit.frameLabel}: «${hit.line}» sin escritura pedida.`,
        'Revisar si apareció o se duplicó texto mágicamente sobre el documento (#206 v3).',
        { ...hit }
      )
    );
  }

  // Adenda #176: texto OCR que contradice la narración.
  const contradictions = detectOcrNarrationContradiction(report.frames, opts.narration);
  for (const c of contradictions) {
    avisos.push(
      makeAviso(
        'ocr',
        'narration_text_contradiction',
        'strong',
        `Posible contradicción entre el texto en pantalla y la narración (${c.rule}).`,
        'Comprobar si el documento/encabezado dice lo contrario de lo que narra la voz (#176).',
        { ...c }
      )
    );
  }

  // Adenda #206/#216/#240: documento en primer plano completamente en blanco.
  if (
    report.totalF0Chars === 0 &&
    DOC_OBJECT_PROMPT_RE.test(promptText) &&
    CLOSEUP_HINT_RE.test(promptText)
  ) {
    avisos.push(
      makeAviso(
        'ocr',
        'blank_document_f0',
        'soft',
        'El prompt pide un documento en primer plano, pero OCR no detectó caracteres en f0 (posible hoja en blanco).',
        'Comprobar visualmente que cartas, libros, edictos o proclamas tengan escritura histórica visible (#206/#216/#240).',
        { totalF0Chars: report.totalF0Chars }
      )
    );
  }
  return avisos;
}

// ---------------------------------------------------------------------------
// 5. Parpadeo excesivo y caminar en el sitio (motion_face_check.swift + #218 v2)
// ---------------------------------------------------------------------------

export interface MotionFacePerson {
  id?: number;
  shot?: number;
  seenSec: number;
  legSteps: number;
  medBodyH: number;
  legMotionPerSec: number;
  ankleMotionPerSec: number;
  scaleChangeRel?: number;
  stepRatePerSec: number;
  bgShiftPerSec: number;
  bgZoomOverTrack: number;
  effectiveAdvancePerSec: number;
  legToAdvWorldRatio: number;
  alert?: boolean;
}

export interface MotionFaceReport {
  file?: string;
  blinkSummary?: {
    flag?: boolean;
    maxBlinks: number;
    maxIn1s: number;
    maxBpm: number;
  };
  treadmillSummary?: {
    flag?: boolean;
    persons?: MotionFacePerson[];
  };
}

export function isTreadmillPersonAlert(pm: MotionFacePerson): boolean {
  const frontalTrackingAdvance =
    (pm.scaleChangeRel ?? 0) >= 0.15 &&
    pm.bgZoomOverTrack >= 0.015 &&
    pm.effectiveAdvancePerSec >= 0.015;
  return (
    pm.seenSec >= 2.5 &&
    pm.legSteps >= 10 &&
    pm.medBodyH >= 0.28 &&
    pm.ankleMotionPerSec >= 0.05 &&
    pm.legMotionPerSec >= 0.065 &&
    pm.stepRatePerSec >= 0.65 &&
    pm.bgShiftPerSec < 0.015 &&
    pm.bgZoomOverTrack < 0.03 &&
    pm.effectiveAdvancePerSec < 0.025 &&
    pm.legToAdvWorldRatio >= 3.2 &&
    !frontalTrackingAdvance
  );
}

export function evaluateMotionFaceAvisos(report: MotionFaceReport | null | undefined): ClipAvisoFinding[] {
  if (!report) return [];
  const avisos: ClipAvisoFinding[] = [];
  const bs = report.blinkSummary;
  if (bs && (bs.maxIn1s >= 3 || (bs.maxBlinks >= 8 && bs.maxBpm >= 55.0))) {
    avisos.push(
      makeAviso(
        'motion_face',
        'excessive_blink',
        'strong',
        `Posible parpadeo excesivo o temblor de párpados (maxIn1s=${bs.maxIn1s}, blinks=${bs.maxBlinks}, bpm=${bs.maxBpm}).`,
        'Revisar el rostro a 12 fps en los picos de parpadeo (#62 v4).',
        { maxIn1s: bs.maxIn1s, maxBlinks: bs.maxBlinks, maxBpm: bs.maxBpm }
      )
    );
  }
  const persons = report.treadmillSummary?.persons || [];
  const hits = persons.filter((pm) => isTreadmillPersonAlert(pm));
  for (const pm of hits) {
    avisos.push(
      makeAviso(
        'motion_face',
        'treadmill_walk',
        'strong',
        `Posible caminata en el sitio / cinta de correr (pasos=${pm.legSteps}, bodyH=${pm.medBodyH.toFixed(2)}, tobillo=${pm.ankleMotionPerSec.toFixed(3)}/s, avance=${pm.effectiveAdvancePerSec.toFixed(4)}/s).`,
        'Revisar si la persona mueve las piernas sin avanzar sobre el suelo (#68 v2, #142 v2, #218 v2).',
        {
          id: pm.id,
          seenSec: pm.seenSec,
          legSteps: pm.legSteps,
          medBodyH: pm.medBodyH,
          ankleMotionPerSec: pm.ankleMotionPerSec,
          effectiveAdvancePerSec: pm.effectiveAdvancePerSec,
        }
      )
    );
  }
  return avisos;
}

// ---------------------------------------------------------------------------
// 5b. Personas congeladas / estatuas (vision_audit.swift — inmoviles-vision-spec.md)
// ---------------------------------------------------------------------------

/** Per-step tuple from vision_audit.swift: [frameIdx, jMed, jP90, jLimb, rP90, rLimb, pixMad, pixP90, pixFrac] */
export type FrozenPeopleStepTuple = [number, number, number, number, number, number, number, number, number];

export interface FrozenPeoplePerson {
  id?: number;
  seenSec: number;
  medCx: number;
  medCy: number;
  medW: number;
  medHeight: number;
  jointMed?: number;
  relPoseMed?: number;
  stepData?: FrozenPeopleStepTuple[];
}

export interface FrozenPeopleReport {
  file?: string;
  fps?: number;
  persons?: FrozenPeoplePerson[];
}

function boxIoU(a: FrozenPeoplePerson, b: FrozenPeoplePerson): number {
  const ax1 = a.medCx - a.medW * 0.5;
  const ay1 = a.medCy - a.medHeight * 0.5;
  const ax2 = a.medCx + a.medW * 0.5;
  const ay2 = a.medCy + a.medHeight * 0.5;
  const bx1 = b.medCx - b.medW * 0.5;
  const by1 = b.medCy - b.medHeight * 0.5;
  const bx2 = b.medCx + b.medW * 0.5;
  const by2 = b.medCy + b.medHeight * 0.5;
  const x1 = Math.max(ax1, bx1);
  const y1 = Math.max(ay1, by1);
  const x2 = Math.min(ax2, bx2);
  const y2 = Math.min(ay2, by2);
  if (x2 <= x1 || y2 <= y1) return 0;
  const inter = (x2 - x1) * (y2 - y1);
  const uni = Math.max(0, a.medW * a.medHeight) + Math.max(0, b.medW * b.medHeight) - inter;
  return uni > 0 ? inter / uni : 0;
}

function medianNum(vals: number[]): number {
  if (!vals.length) return -1;
  const s = [...vals].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) * 0.5;
}

function movingMed3(arr: number[]): number[] {
  return arr.map((_, i) => {
    const win: number[] = [];
    if (i > 0 && arr[i - 1] >= 0) win.push(arr[i - 1]);
    if (arr[i] >= 0) win.push(arr[i]);
    if (i + 1 < arr.length && arr[i + 1] >= 0) win.push(arr[i + 1]);
    return win.length ? medianNum(win) : -1;
  });
}

/**
 * Exact 4-decimal parity rule from `inmoviles-vision-spec.md` (validated out-of-sample on 60 clips V31+V35+V74):
 * `filtP >= 2 && longestQuietStreakSec >= 5.0 && 0 <= jMed <= 0.0028 && 0 <= rMed <= 0.0048`.
 */
export function evaluateFrozenPeopleAvisos(
  report: FrozenPeopleReport | null | undefined,
  opts: { isStaticBroll?: boolean; isArchivalPlate?: boolean } = {}
): ClipAvisoFinding[] {
  if (!report || opts.isStaticBroll || opts.isArchivalPlate) return [];
  const fps = Number(report.fps) > 0 ? Number(report.fps) : 5;
  const candidates = (report.persons || [])
    .filter((p) => p && Number(p.medHeight) >= 0.3 && Array.isArray(p.stepData) && p.stepData.length > 0)
    .slice()
    .sort((a, b) => b.seenSec - a.seenSec || b.medHeight - a.medHeight);

  const kept: FrozenPeoplePerson[] = [];
  for (const p of candidates) {
    if (kept.some((k) => boxIoU(p, k) >= 0.35)) continue;
    kept.push(p);
  }
  if (kept.length < 2) return [];

  const byFrame = new Map<number, { jP90: number[]; rP90: number[]; pixMad: number[]; pixP90: number[] }>();
  for (const p of kept) {
    for (const s of p.stepData || []) {
      const f = Number(s[0]);
      if (!Number.isFinite(f)) continue;
      let bucket = byFrame.get(f);
      if (!bucket) {
        bucket = { jP90: [], rP90: [], pixMad: [], pixP90: [] };
        byFrame.set(f, bucket);
      }
      if (Number(s[2]) >= 0) bucket.jP90.push(Number(s[2]));
      if (Number(s[4]) >= 0) bucket.rP90.push(Number(s[4]));
      if (Number.isFinite(Number(s[6]))) bucket.pixMad.push(Number(s[6]));
      if (Number.isFinite(Number(s[7]))) bucket.pixP90.push(Number(s[7]));
    }
  }
  const frames = [...byFrame.keys()].sort((a, b) => a - b);
  if (!frames.length) return [];

  const rawJ = frames.map((f) => medianNum(byFrame.get(f)!.jP90));
  const rawR = frames.map((f) => medianNum(byFrame.get(f)!.rP90));
  const rawMad = frames.map((f) => medianNum(byFrame.get(f)!.pixMad));
  const rawP90 = frames.map((f) => medianNum(byFrame.get(f)!.pixP90));
  const smJ = movingMed3(rawJ);
  const smR = movingMed3(rawR);

  let longestFrames = 0;
  let curStart = -1;
  let prevQuiet = -1;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const hasPose = smJ[i] >= 0 && smR[i] >= 0;
    const isQuiet = hasPose ? smR[i] < 0.012 && smJ[i] < 0.015 : rawMad[i] >= 0 && rawMad[i] < 3.0 && rawP90[i] >= 0 && rawP90[i] < 8.0;
    if (isQuiet) {
      if (prevQuiet >= 0 && f - prevQuiet <= 3) {
        longestFrames = Math.max(longestFrames, f - curStart + 1);
      } else {
        curStart = f;
        longestFrames = Math.max(longestFrames, 1);
      }
      prevQuiet = f;
    }
  }
  const longestQuietStreakSec = Number((longestFrames / fps).toFixed(2));
  const validJMeds = kept.map((p) => Number(p.jointMed ?? -1)).filter((v) => v >= 0);
  const validRMeds = kept.map((p) => Number(p.relPoseMed ?? -1)).filter((v) => v >= 0);
  if (!validJMeds.length || !validRMeds.length) return [];
  const jMed = Math.min(...validJMeds);
  const rMed = Math.min(...validRMeds);

  if (longestQuietStreakSec >= 5.0 && jMed >= 0 && jMed <= 0.0028 && rMed >= 0 && rMed <= 0.0048) {
    return [
      makeAviso(
        'frozen_people',
        'frozen_people_statues',
        'strong',
        `Posibles personas congeladas como estatuas (${kept.length} personas, racha quieta ${longestQuietStreakSec.toFixed(1)} s, jMed=${jMed.toFixed(4)}, rMed=${rMed.toFixed(4)}).`,
        'Revisar el clip para confirmar si las personas en primer plano se mueven de forma natural o quedaron inmóviles.',
        { filtP: kept.length, longestQuietStreakSec, jMed, rMed }
      ),
    ];
  }
  return [];
}
// ---------------------------------------------------------------------------

export interface SceneFramePeopleMetric {
  timeSec: number;
  humanUpperCount: number;
  humanUpperMaxConf: number;
  humanUpperMaxArea: number;
  faceCount: number;
  faceMaxConf: number;
  faceMaxArea: number;
}

export interface SceneTypePeopleReport {
  file?: string;
  framesSampled: number;
  frames?: SceneFramePeopleMetric[] | null;
  shotPeopleRatio?: number;
  error?: string | null;
}

export function frameHasConfirmedPerson(m: SceneFramePeopleMetric): boolean {
  return (
    (m.humanUpperCount > 0 && m.humanUpperMaxConf >= 0.65 && m.humanUpperMaxArea >= 0.015) ||
    (m.faceCount > 0 && m.faceMaxConf >= 0.6 && m.faceMaxArea >= 0.0015)
  );
}

export function evaluateSceneTypePeopleAvisos(
  report: SceneTypePeopleReport | null | undefined,
  opts: {
    sceneType?: 'personas' | 'objetos' | string;
    isTrailerOrDyk?: boolean;
    cameraFixed?: boolean;
    allowMidAppearance?: boolean;
  } = {}
): ClipAvisoFinding[] {
  if (!report || report.error) return [];
  const avisos: ClipAvisoFinding[] = [];
  const frames = report.frames || [];
  if (frames.length > 0) {
    const withPeople = frames.filter((f) => frameHasConfirmedPerson(f)).length;
    const st = String(opts.sceneType || '').toLowerCase();
    if (st === 'personas' && withPeople === 0) {
      avisos.push(
        makeAviso(
          'scene_type_people',
          'missing_expected_people',
          'soft',
          `La escena está marcada como «personas», pero 0/${frames.length} fotogramas mostraron persona confirmada.`,
          'Comprobar si el clip quedó sin gente o si hay que recalcular sceneType.',
          { sceneType: st, withPeople, framesSampled: frames.length }
        )
      );
    } else if (st === 'objetos' && withPeople >= 2) {
      avisos.push(
        makeAviso(
          'scene_type_people',
          'unexpected_people_in_objects',
          'strong',
          `La escena está marcada como «objetos», pero ${withPeople}/${frames.length} fotogramas contienen personas (#104).`,
          'Recalcular sceneType o revisar si aparecieron personas no deseadas.',
          { sceneType: st, withPeople, framesSampled: frames.length }
        )
      );
    }
    // Adenda #267: aparición de persona extra entre 15% y 85% con cámara fija.
    if (
      frames.length >= 2 &&
      opts.cameraFixed !== false &&
      opts.allowMidAppearance !== true
    ) {
      const first = frames[0];
      const last = frames[frames.length - 1];
      const faceDelta = last.faceCount - first.faceCount;
      const upperDelta = last.humanUpperCount - first.humanUpperCount;
      if ((first.faceCount >= 1 && faceDelta >= 1) || (first.humanUpperCount >= 1 && upperDelta >= 1)) {
        avisos.push(
          makeAviso(
            'scene_type_people',
            'mid_clip_person_appearance',
            'soft',
            `Posible aparición de persona extra a mitad del clip (caras: ${first.faceCount}→${last.faceCount}, cuerpos: ${first.humanUpperCount}→${last.humanUpperCount}).`,
            'Revisar entre 40% y 85% del clip si se materializó alguien nuevo sin giro ni apertura de cámara (#267).',
            {
              faceCounts: frames.map((f) => f.faceCount),
              humanUpperCounts: frames.map((f) => f.humanUpperCount),
              times: frames.map((f) => f.timeSec),
            }
          )
        );
      }
    }
  }
  if (opts.isTrailerOrDyk && typeof report.shotPeopleRatio === 'number' && report.shotPeopleRatio < 0.1) {
    avisos.push(
      makeAviso(
        'scene_type_people',
        'short_low_people_ratio',
        'soft',
        `Proporción muy baja de planos con personas en tráiler/DYK (${(report.shotPeopleRatio * 100).toFixed(1)}% < 10%).`,
        'Considerar añadir planos humanos para evitar un ritmo puramente de objetos/fondos.',
        { shotPeopleRatio: report.shotPeopleRatio }
      )
    );
  }
  return avisos;
}

// ---------------------------------------------------------------------------
// 7. Bordes espejo laterales (edge_mirror_check.mjs — 6/6 TP, 0/18 FP)
// ---------------------------------------------------------------------------

export interface EdgeMirrorPeak {
  side: 'left' | 'right';
  seamX: number;
  seamPct: number;
  stripWidthPx: number;
  corrI: number;
  corrGxAnti: number;
  score: number;
  bandsStrong: number;
}

export interface EdgeMirrorReport {
  file?: string;
  framesAnalyzed?: number;
  flaggedFrames: number;
  mirrorDetected: boolean;
  peakFrameTimeSec?: number | null;
  peak?: EdgeMirrorPeak | null;
  error?: string;
}

export function evaluateEdgeMirrorAvisos(report: EdgeMirrorReport | null | undefined): ClipAvisoFinding[] {
  if (!report || report.error) return [];
  const p = report.peak;
  const hit =
    report.mirrorDetected ||
    (p != null && p.score >= 0.55 && p.corrGxAnti >= 0.6 && p.bandsStrong >= 2);
  if (!hit) return [];
  return [
    makeAviso(
      'edge_mirror',
      'lateral_mirror_padding',
      'strong',
      `Posible borde espejo artificial en el lateral ${p?.side || '?'} (score=${p?.score ?? '?'}, corrGxAnti=${p?.corrGxAnti ?? '?'}, bandas=${p?.bandsStrong ?? '?'}).`,
      'Revisar los primeros 1.6 s en los bordes izquierdo/derecho para descartar relleno reflejado.',
      { peakFrameTimeSec: report.peakFrameTimeSec ?? null, peak: p ?? null }
    ),
  ];
}

// ---------------------------------------------------------------------------
// 8. Higiene preventiva de prompts (0 créditos, antes de generar)
// ---------------------------------------------------------------------------

export interface PromptHygieneInput {
  imagePrompt?: string;
  videoPrompt?: string;
  narration?: string;
  expectedCharacterNames?: string[];
  isStaticBroll?: boolean;
  sceneType?: string;
}

const BLANK_WORDS_RE =
  /\b(blank|unlettered|unwritten|no\s+text|zero\s+readable\s+text|without\s+text|empty\s+page|empty\s+parchment|unmarked)\b/i;
const DOC_NOUN_RE =
  /\b(document|documents|parchment|ledger|manifest|broadsheet|proclamation|letter|letters|book|page|pages|folio|scroll|newspaper|gazette|warrant|edict|manuscript|carta|documento|libro|proclama|pergamino|expediente)\b/i;
const QUILL_WRITE_RE = /\b(writ\w*\s+with\s+(a\s+)?(quill|pen)|quill\s+(scratch\w*|mov\w*|writ\w*)|signing\s+with\s+(a\s+)?quill)\b/i;
const GENERIC_DUO_RE = /\b(two|2)\s+(women|men|pirates|sailors|soldiers|prisoners|guards)\b/i;
const ROPE_SCARF_RE =
  /\b(coil|coiling|uncoil|tie|tying|knot|knotting|haul\w*|halyard|adjust\w*[^.,;\n]{0,30}scarf|bandana[^.,;\n]{0,30}ends|pull\w*[^.,;\n]{0,20}rope)\b/i;
const PLURAL_PEOPLE_RE =
  /\b([2-9]|two|three|four|five|six|seven|eight|several|group|crew|judges|guards|prisoners|sailors|men|women)\b/i;
const NEGATED_PEOPLE_CLAUSE_RE =
  /\b(?:no|zero|without)\s+(?:visible\s+|other\s+|live\s+|extra\s+)?(?:people|persons|humans?|men|women|guards|sailors|crew|judges|prisoners|figures?|extras?)\b/gi;
const DIVERSITY_MARKERS_RE =
  /\b(distinct|different|varied|diverse|unique|distinctive|differing|individual|one\s+[^.,;\n]{0,40}\banother|each\s+(?:wearing|with|has|differs))\b/i;
const FILM_KEYWORD_RE = /\b(kodak|vision3|250d|500t|eastman)\b/i;
const RAIN_SHEET_RE = /\b(rain-drenched|rain\s+sheeting\s+down)\b/i;
const IRON_SHOT_FLIES_RE = /\biron\s+shot\s+flies\b/i;
const SEAGULL_RE = /\b(seagulls?|gulls?)\b/i;
const BOOK_ACTION_RE = /\b(open|opens|opening|close|closes|closing|turn|turns|turning|flip|flips|flipping)\s+(?:the\s+|a\s+)?(book|page|pages|ledger)\b/i;
const CHAIR_RISE_RE = /\b(stand(?:s|ing)?\s+up|get(?:s|ting)?\s+up)\b[^.\n]{0,40}\bchair\b/i;
const BOAT_RAIL_JUMP_RE = /\b(jump|jumps|jumping|step|steps|stepping|climb|climbs|climbing)\s+(?:over|down|off)\s+(?:the\s+)?(boat|gunwale|rail|bulwark|skiff)\b/i;
const PULLBACK_RE = /\b(pull(?:s|ing)?[- ]?back|zoom(?:s|ing)?\s+out|doll(?:y|ies|ying)\s+back|camera\s+retreats)\b/i;
const WOOD_STRUCT_RE = /\b(wood|wooden|timber|beam|post|scaffold|gallows|pier|dock|jetty|railing|deck|ship)\b/i;
const CANNON_FLASH_RE = /\b(cannon(?:s)?\s+(?:fire|firing|blast|flash)|gunfire|muzzle\s+flash|broadside\s+flash)\b/i;
const CANNON_VISIBLE_RE = /\b(gunports?|cannon\s+muzzles?|muzzles?|iron\s+cannons?|visible\s+cannons?|troneras?|bocas?\s+de\s+cañ[oó]n)\b/i;
const FLAG_RE = /\b(flag|flags|ensign|pennant|banner|bandera)\b/i;
const WIDE_SHOT_RE = /\b(wide\s+shot|long\s+shot|establishing\s+shot|distant|far\s+away|aerial|plano\s+general|lejano)\b/i;

export function evaluatePromptHygieneAvisos(input: PromptHygieneInput): ClipAvisoFinding[] {
  const img = String(input.imagePrompt || '');
  const vid = String(input.videoPrompt || '');
  const text = `${img}\n${vid}`.trim();
  const narration = String(input.narration || '');
  const isStatic = Boolean(input.isStaticBroll);
  if (!text) return [];
  const avisos: ClipAvisoFinding[] = [];

  // 1. Blank documents ban (#61, #177 v4, #206, #216)
  if (BLANK_WORDS_RE.test(text) && DOC_NOUN_RE.test(text)) {
    avisos.push(
      makeAviso(
        'prompt_hygiene',
        'blank_document_ban',
        'strong',
        'El prompt pide un documento combinado con palabras de hoja en blanco («blank», «no text», «empty page»…).',
        'Describir escritura histórica visible (tinta sepia, párrafos manuscritos, encabezado legible) en lugar de dejar el papel en blanco (#61, #177 v4, #206, #216).'
      )
    );
  }

  // 2. Writing with quill (#41, #134, #216, #242 v4)
  if (!isStatic && QUILL_WRITE_RE.test(vid || text)) {
    avisos.push(
      makeAviso(
        'prompt_hygiene',
        'quill_writing_risk',
        'soft',
        'Pedir escribir con pluma en video suele deformar manos, tinta y letras (#41, #134, #216, #242 v4).',
        'Mostrar la mano sosteniendo la pluma quieta o moviéndose suavemente sobre texto ya escrito sin crear letras nuevas.'
      )
    );
  }

  // 3. Unnamed recurring characters (#218)
  const expectedNames = (input.expectedCharacterNames || []).map((n) => String(n || '').trim()).filter((n) => n.length >= 3);
  if (expectedNames.length > 0 && narration) {
    const mentionedInNarr = expectedNames.filter((n) => new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(narration));
    if (mentionedInNarr.length > 0) {
      const missingInPrompt = mentionedInNarr.filter((n) => !new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text));
      if (missingInPrompt.length > 0 || GENERIC_DUO_RE.test(text)) {
        avisos.push(
          makeAviso(
            'prompt_hygiene',
            'unnamed_recurring_characters',
            'soft',
            `La narración nombra protagonistas recurrentes (${mentionedInNarr.join(', ')}) pero el prompt omite su nombre/@Ref o usa genérico (#218).`,
            `Incluir explícitamente las @Referencias/nombres exactos (${missingInPrompt.length ? missingInPrompt.join(', ') : mentionedInNarr.join(', ')}).`,
            { mentionedInNarr, missingInPrompt }
          )
        );
      }
    }
  } else if (GENERIC_DUO_RE.test(text) && !/@[A-Za-z0-9_]+/.test(text)) {
    avisos.push(
      makeAviso(
        'prompt_hygiene',
        'generic_recurring_duo',
        'soft',
        'El prompt usa un genérico de 2 personas sin @Referencias explícitas (#218).',
        'Si corresponden a protagonistas recurrentes del documental, añadir sus @Referencias y nombres.'
      )
    );
  }

  // 4. Ropes / halyards / scarves (#29..#227 — 12 cases)
  if (!isStatic && ROPE_SCARF_RE.test(vid || text)) {
    avisos.push(
      makeAviso(
        'prompt_hygiene',
        'active_rope_scarf',
        'soft',
        'Acciones activas con sogas, drizas o pañuelos finos suelen atravesar dedos o duplicarse (12 casos V36).',
        'Usar cabos ya adujados/fijos en su sitio y pañuelos ya atados, sin pedir anudar ni halar cuerdas en primer plano.'
      )
    );
  }

  // 5. Cloned extras (#74, #131, #234, #239, #248, #249, #252, #255 — 8+ cases)
  const cleanedForExtras = text.replace(NEGATED_PEOPLE_CLAUSE_RE, ' ');
  if (PLURAL_PEOPLE_RE.test(cleanedForExtras) && !DIVERSITY_MARKERS_RE.test(cleanedForExtras)) {
    avisos.push(
      makeAviso(
        'prompt_hygiene',
        'cloned_extras_risk',
        'soft',
        'El prompt pide 2 o más personas/extras sin marcadores explícitos de diversidad (riesgo de clones, 8+ casos en V36).',
        'Describir edad, tono de piel, barba/pelo, sombrero y color/tipo de ropa distintos para cada persona o grupo.'
      )
    );
  }

  // 6. Film border keywords (#348)
  if (FILM_KEYWORD_RE.test(text)) {
    avisos.push(
      makeAviso(
        'prompt_hygiene',
        'film_border_keywords',
        'strong',
        'El prompt contiene nombres de película («Kodak», «Vision3», «250D», «500T», «Eastman») que generan texto impreso en los bordes (#348).',
        'Quitar esas palabras y describir solo textura cinematográfica natural sin marcas de película.'
      )
    );
  }

  // 7. Rain waterfall risk
  if (!isStatic && RAIN_SHEET_RE.test(text)) {
    avisos.push(
      makeAviso(
        'prompt_hygiene',
        'rain_waterfall_risk',
        'soft',
        '«rain-drenched» / «rain sheeting down» puede generar cascadas de agua artificiales en interiores o techos.',
        'Describir lluvia fina moderada o gotas puntuales sobre superficies exteriores.'
      )
    );
  }

  // 8. Flying cannonball/iron shot (#4 v9)
  if (!isStatic && IRON_SHOT_FLIES_RE.test(text)) {
    avisos.push(
      makeAviso(
        'prompt_hygiene',
        'flying_iron_shot',
        'strong',
        '«iron shot flies» hizo volar un cañón entero en el aire en V36 #4 v9.',
        'Describir el impacto invisible (astillas, sacudida repentina y caída pesada) sin pedir proyectiles volando.'
      )
    );
  }

  // 9. Seagulls in wide shots (#150)
  if (!isStatic && SEAGULL_RE.test(text)) {
    avisos.push(
      makeAviso(
        'prompt_hygiene',
        'seagulls_audio_visual_risk',
        'soft',
        'Gaviotas volando suelen producir trinos robóticos en el audio o trayectorias irreales (#150).',
        'Omitir gaviotas o mantenerlas muy lejanas sin audio de aves.'
      )
    );
  }

  // 10. Book/page physics (#104 v2, #253)
  if (!isStatic && BOOK_ACTION_RE.test(vid || text)) {
    avisos.push(
      makeAviso(
        'prompt_hygiene',
        'book_physics_risk',
        'soft',
        'Abrir, cerrar o pasar páginas de un libro suele romper la física o crear páginas en blanco (#104 v2, #253).',
        'Dejar el libro ya abierto o ya cerrado y quieto sobre una superficie amplia con texto histórico escrito.'
      )
    );
  }

  // 11. Chair / boat-rail clipping (#248, #254)
  if (!isStatic && (CHAIR_RISE_RE.test(vid || text) || BOAT_RAIL_JUMP_RE.test(vid || text))) {
    avisos.push(
      makeAviso(
        'prompt_hygiene',
        'solid_clip_risk',
        'soft',
        'Levantarse de una silla o saltar/bajar bordas de bote suele hacer que las piernas atraviesen la madera (#248, #254).',
        'Arrancar la toma con la persona ya de pie en espacio despejado.'
      )
    );
  }

  // 12. Pull-back over wood structures (#258)
  if (!isStatic && PULLBACK_RE.test(vid || text) && WOOD_STRUCT_RE.test(text)) {
    avisos.push(
      makeAviso(
        'prompt_hygiene',
        'wood_pullback_risk',
        'soft',
        'Hacer pull-back / zoom out sobre estructuras de madera suele inventar vigas o postes que no existían (#258).',
        'Usar cámara fija o push-in muy suave sobre estructuras de madera.'
      )
    );
  }

  // 13. Cannon flashes must show gunports/muzzles (#4 v12)
  if (!isStatic && CANNON_FLASH_RE.test(vid || text) && !CANNON_VISIBLE_RE.test(text)) {
    avisos.push(
      makeAviso(
        'prompt_hygiene',
        'cannon_muzzle_required',
        'soft',
        'Se piden fogonazos/disparos de cañón sin mostrar explícitamente troneras ni bocas de cañón (#4 v12).',
        'Declarar bocas de cañón y troneras visibles en el casco desde la imagen inicial para alinear el origen exacto del fogonazo.'
      )
    );
  }

  // 14. Flags in wide shots (#148 v3)
  if (FLAG_RE.test(text) && WIDE_SHOT_RE.test(text)) {
    avisos.push(
      makeAviso(
        'prompt_hygiene',
        'distant_flag_crop_hint',
        'soft',
        'Bandera mencionada en plano general/lejano: revisar recorte ampliado del barco en Paso 1 antes de animar (#148 v3).',
        'Verificar el diseño histórico de la bandera frente al año exacto de la escena con zoom.'
      )
    );
  }

  return avisos;
}

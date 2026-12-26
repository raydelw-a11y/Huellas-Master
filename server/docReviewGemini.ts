// The whole documentary checked by Gemini before it is exported (12/24/2026), part 2: the light copy of the montage
// (720p, with its voice, music, texts and logo, as it would be exported) is cut into pieces of 5 minutes at most, at
// cuts between clips, and each piece goes to Gemini web in a tab and a chat of its own with what the voice says in it,
// its clips and the texts that must be on screen. Gemini describes what it sees minute by minute and lists problems in
// fixed lines; turning its minute into a clip number is done here, never asked of it. Every finding is a suspicion with
// the picture of that second, for the user to confirm. Nothing is changed in the documentary.
//
// The orders go through the extension's own queue like the video analyses of Etapa 1 (a new tab each, Gemini's full
// time for a video), with the files attached from the Mac's disk like the production's clip reviews.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { channelReviewRule, hasSlogan, officialSloganOnCard, type SloganLang } from '../src/utils/officialSlogan';
import type { ReviewFinding, ReviewSeverity, ReviewClipIn, RunPriority } from './docReview';
import { runLow, mediaSeconds, isBrandReviewClip, reviewTimeline } from './docReview';
import { guessLang } from './shortReviewFields';

/** Gemini web takes videos of 5 minutes at most on an account without a subscription: never longer. */
export const CHUNK_MAX_SEC = 300;
/** A last piece shorter than this joins the one before when the two still fit. */
/** Tabs at once (each one uploads a piece of ~70 MB). */
export const GEMINI_PARALLEL = 2;
/** The extension gives a video order this long (stage 975 in gemini-content.js); the server waits a little more. */
export const CHUNK_ORDER_TIMEOUT_MS = 24 * 60 * 1000;
/** The stage number of Etapa 1's video analyses: a new tab and Gemini's whole time for a video. */
export const DOC_REVIEW_GEMINI_STAGE = 975;
export const DOC_REVIEW_COMMAND_PREFIX = 'docrev-';

/** A stretch of the light copy: the gancho, or one clip of the documentary. */
export interface CopySegment {
  /** seconds on the light copy (the exported video's own clock) */
  copyStart: number;
  copyEnd: number;
  /** seconds on the editor's timeline (what the editor's «go to» buttons take); the gancho has none */
  docStart: number | null;
  clipNumber: number | null;
  kind: 'gancho' | 'clip' | 'marca';
  /** what the stretch is made of (file, cut, speed): a piece made of the same stretches keeps its answer */
  sig?: string;
}

export interface ReviewChunk {
  index: number;
  copyStart: number;
  copyEnd: number;
  segments: CopySegment[];
}

/**
 * Pieces of at most `maxSec`, cut where a clip ends and as even as the clips allow (a clip longer than that is a piece
 * of its own). Filling each piece to the brim left a last piece of a few seconds (the first 10 minutes of the Video 33,
 * 12/24/2026: 293 s, 296 s and 8 s): now it tries n pieces with each cut at the clip end nearest n-ths of the length,
 * and one more piece while any comes out too long (there 197 s, 200 s and 200 s).
 */
export function planChunks(segments: CopySegment[], maxSec = CHUNK_MAX_SEC): ReviewChunk[] {
  const segs = segments.filter((s) => s.copyEnd > s.copyStart);
  if (!segs.length) return [];
  const start = segs[0].copyStart;
  const total = segs[segs.length - 1].copyEnd - start;
  for (let n = Math.max(1, Math.ceil(total / maxSec)); n <= segs.length; n++) {
    const chunks: ReviewChunk[] = [];
    let i = 0;
    let fits = true;
    for (let k = 1; k <= n && i < segs.length; k++) {
      let j = i;
      if (k === n) j = segs.length - 1;
      else {
        const target = start + (total * k) / n;
        while (
          j + 1 < segs.length &&
          Math.abs(segs[j + 1].copyEnd - target) <= Math.abs(segs[j].copyEnd - target) &&
          segs[j + 1].copyEnd - segs[i].copyStart <= maxSec
        )
          j++;
      }
      const piece = segs.slice(i, j + 1);
      if (piece.length > 1 && piece[piece.length - 1].copyEnd - piece[0].copyStart > maxSec) {
        fits = false;
        break;
      }
      chunks.push({ index: chunks.length, copyStart: piece[0].copyStart, copyEnd: piece[piece.length - 1].copyEnd, segments: piece });
      i = j + 1;
    }
    if (fits && i >= segs.length) return chunks;
  }
  // (one piece per clip always fits)
  return segs.map((s, index) => ({ index, copyStart: s.copyStart, copyEnd: s.copyEnd, segments: [s] }));
}

/** The piece's place for a second of the light copy: which clip, and the second on the editor's timeline. */
export function locateOnCopy(segments: CopySegment[], copySec: number): { clipNumber: number | null; docSec: number | null; gancho: boolean } {
  const s = segments.find((x) => copySec >= x.copyStart - 0.05 && copySec < x.copyEnd + 0.05) || null;
  if (!s) return { clipNumber: null, docSec: null, gancho: false };
  return {
    clipNumber: s.clipNumber,
    docSec: s.docStart === null ? null : Math.round((s.docStart + Math.max(0, copySec - s.copyStart)) * 100) / 100,
    gancho: s.kind === 'gancho',
  };
}

/** Gemini answers in whole seconds and the clip times of its question are rounded («4:05» for a clip that starts at
 * 4:05.3), so a whole second given this close before a cut is the clip that starts at that cut (Video 33's 27 answers
 * of 12/24/2026: 8 fell on the clip before, and the clip Gemini itself named was always the one after the cut). */
export const CUT_SNAP_SEC = 0.55;

/** The second of the light copy for a time Gemini gave in a piece (t, in seconds of the piece): a whole second just
 * before a cut, or on it, moves to just after it, so the clip and the picture are the ones the finding speaks of
 * (locateOnCopy gives the twentieth of a second after a cut to the clip before it). */
export function findingCopySec(segments: CopySegment[], pieceStart: number, t: number, pieceEnd: number): number {
  const raw = pieceStart + Math.max(0, t);
  const whole = Math.abs(t - Math.round(t)) < 1e-6;
  const cut = whole ? segments.find((s) => s.copyStart >= raw - 0.05 && s.copyStart - raw <= CUT_SNAP_SEC && s.copyStart < pieceEnd - 0.05) : undefined;
  return Math.min(pieceEnd - 0.05, cut ? cut.copyStart + 0.3 : raw);
}

const clock = (sec: number) => {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const oneLine = (v: unknown, max = 220) => {
  const t = String(v || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

export interface ChunkContext {
  index: number;
  count: number;
  title: string;
  /** seconds of the light copy where the piece starts and ends */
  copyStart: number;
  copyEnd: number;
  /** what the voice says, in seconds of the PIECE */
  voice: Array<{ t0: number; t1: number; text: string }>;
  /** the clips, in seconds of the PIECE: what each scene asked for */
  clips: Array<{ t0: number; t1: number; label: string; asks: string }>;
  /** texts that must be read on screen, in seconds of the PIECE */
  screenTexts: Array<{ t0: number; t1: number; text: string }>;
  /** the language of the video's voice (absent or '' = not known), for the channel's slogan */
  lang?: SloganLang | '';
}

/** The language a video is in, by what its voice says ('' = not clear): the Titanic is a Spanish documentary whose
 * English version was reviewed, so the documentary's own language is not enough. */
export const voiceLang = (voice: Array<{ text: string }>): SloganLang | '' => guessLang(voice.flatMap((v) => String(v.text || '').split(/\s+/)));

/** Where the piece is cut out of the documentary: the voice, the music or a text cut off at a piece's own start or
 * end is only that cut (Video 33's test of 12/24/2026: «it ends abruptly mid-sentence» at the end of its piece). */
function pieceEdgeLine(c: ChunkContext): string[] {
  if (c.count <= 1) return [];
  if (c.index === 0) return ['El documental sigue después de este trozo: que la voz, la música o un texto queden cortados justo al final del trozo es solo el corte del trozo, no un fallo.'];
  if (c.index >= c.count - 1) return ['Este trozo empieza a mitad del documental y llega hasta su final: que la voz, la música o un texto empiecen cortados justo al principio del trozo es solo el corte del trozo, no un fallo.'];
  return ['Este trozo empieza y termina a mitad del documental: que la voz, la música o un texto empiecen o acaben cortados justo al principio o al final del trozo es solo el corte del trozo, no un fallo.'];
}

/** The question for one piece. Gemini describes with its minute and lists problems in lines that are read back here. */
export function chunkPrompt(c: ChunkContext): string {
  const len = Math.max(1, Math.round(c.copyEnd - c.copyStart));
  const lines: string[] = [
    `Revisa este trozo de un documental histórico ya montado (trozo ${c.index + 1} de ${c.count}, del ${clock(c.copyStart)} al ${clock(c.copyEnd)} del video${c.title ? ` «${oneLine(c.title, 90)}»` : ''}; dura ${clock(len)}).`,
    'El video adjunto es una copia ligera en 720p con su voz, su música, sus textos en pantalla y su logo: no juzgues la nitidez ni la compresión.',
    'Los tiempos de abajo y los de tu respuesta son del TROZO: empiezan en 0:00.',
    ...pieceEdgeLine(c),
    'Busca: que la imagen cuente lo que dice la voz; personajes que cambian de cara, de ropa o de edad entre un clip y otro; ropa, objetos, edificios o barcos fuera de época; manos, caras o cuerpos deformes; textos en pantalla mal escritos o que no coinciden con lo que dice la voz; cortes bruscos, imagen en negro o congelada; música que tapa la voz, silencios raros o cortes de sonido; fechas, cifras o nombres que no cuadran entre la voz y la pantalla.',
    channelReviewRule(c.lang || ''),
    'No digas que algo está bien sin describirlo: describe lo que ves y lo que oyes con su minuto.',
    'Responde exactamente en este formato:',
    'DESCRIPCIÓN',
    'una línea cada 15 o 20 segundos: «m:ss — lo que se ve y lo que se oye»',
    'HALLAZGOS',
    'una línea por problema, con este formato exacto: «HALLAZGO | m:ss | tipo | gravedad | lo que se ve o se oye | lo que debería ser»',
    'tipo: imagen-voz, personaje, época, cuerpo, texto, corte, sonido, dato u otro. gravedad: grave (hay que arreglarlo), aviso (que lo decida el usuario) o nota.',
    'Si no encuentras ningún problema, escribe una sola línea: «HALLAZGO | ninguno».',
    'Termina con la línea: FIN DEL INFORME',
  ];
  if (c.voice.length) {
    lines.push('LO QUE DICE LA VOZ (tiempos del trozo):');
    for (const v of c.voice) lines.push(`${clock(v.t0)}–${clock(v.t1)} ${oneLine(v.text, 400)}`);
  }
  if (c.clips.length) {
    lines.push('LOS CLIPS (tiempos del trozo) y lo que pedía cada escena:');
    for (const k of c.clips) lines.push(`${clock(k.t0)}–${clock(k.t1)} ${k.label}${k.asks ? `: ${oneLine(k.asks, 260)}` : ''}`);
  }
  if (c.screenTexts.length) {
    lines.push('TEXTOS QUE DEBEN LEERSE EN PANTALLA (tiempos del trozo):');
    for (const s of c.screenTexts) lines.push(`${clock(s.t0)}–${clock(s.t1)} «${oneLine(s.text, 200)}»`);
  }
  return lines.join('\n');
}

export interface ParsedChunkAnswer {
  /** the answer ends with its closing line */
  complete: boolean;
  /** Gemini said there was nothing */
  none: boolean;
  description: Array<{ t: number; text: string }>;
  findings: Array<{ t: number; type: string; severity: ReviewSeverity; sees: string; should: string }>;
}

/** The first «m:ss» of a field (Gemini sometimes writes a range, «0:40–0:45», or «00:42.5»). */
const toSec = (mmss: string): number => {
  const m = String(mmss).trim().match(/^\D{0,3}(\d{1,2}):(\d{2})(?:[.,](\d+))?/);
  if (!m) return NaN;
  return Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(`0.${m[3]}`) : 0);
};

/** Gemini's answer read back: its description and its problem lines (anything else in it is ignored). */
export function parseChunkAnswer(text: string): ParsedChunkAnswer {
  const out: ParsedChunkAnswer = { complete: /FIN DEL INFORME/i.test(text || ''), none: false, description: [], findings: [] };
  // (Gemini sometimes wraps words in bold and lines in list marks)
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\*+/g, '').replace(/^[\s_>\-•·]+|_+$/g, '').trim());
  let section: '' | 'desc' | 'find' = '';
  for (const l of lines) {
    if (/^DESCRIPCI[ÓO]N\b/i.test(l)) {
      section = 'desc';
      continue;
    }
    if (/^HALLAZGOS\b/i.test(l)) {
      section = 'find';
      continue;
    }
    const f = l.match(/^HALLAZGO\s*\|\s*(.+)$/i);
    if (f) {
      const parts = f[1].split('|').map((p) => p.replace(/\*+/g, '').trim());
      if (/^ningun[oa]?\b/i.test(parts[0] || '')) {
        out.none = true;
        continue;
      }
      const t = toSec(parts[0]);
      if (!Number.isFinite(t)) continue;
      const sevRaw = (parts[2] || '').toLowerCase();
      const severity: ReviewSeverity = /grave/.test(sevRaw) ? 'grave' : /nota|info/.test(sevRaw) ? 'info' : 'aviso';
      out.findings.push({ t, type: (parts[1] || 'otro').toLowerCase().slice(0, 30), severity, sees: oneLine(parts[3], 400), should: oneLine(parts.slice(4).join(' | '), 400) });
      continue;
    }
    if (section === 'desc') {
      const d = l.match(/^(\d{1,2}:\d{2})\s*[—–\-:]\s*(.+)$/);
      if (d) out.description.push({ t: toSec(d[1]), text: oneLine(d[2], 400) });
    }
  }
  return out;
}

/** Gemini's own short failure replies (the list remote-stage-result uses in server.ts, 12/19/2026). */
export function isGeminiShortFailure(text: string): boolean {
  const t = String(text || '').trim();
  return (
    t.length < 400 &&
    /encountering an error|something went wrong|algo sali[oó] mal|se produjo un error|try something else|having a hard time (?:fulfilling|completing)|no se ha podido generar contenido|^\s*(?:gemini said\s*)?no puedo ayudarte con eso\.?\s*$|(?:i'm|i am) (?:just|only) a language model|solo soy un modelo de lenguaje|^\s*(?:gemini said\s*)?(?:you stopped this response|(?:has )?detuviste esta respuesta|has detenido esta respuesta)\.?\s*$/i.test(t)
  );
}

/** Gemini's own words for its usage limit (or a refusal that is not an answer). */
export function isGeminiLimitText(text: string): boolean {
  const t = String(text || '');
  return t.length < 1500 && /demasiadas solicitudes|too many requests|\(1155\)|has alcanzado (?:el|tu) l[ií]mite|reached your limit|usage limit|quota/i.test(t);
}

/**
 * The whole documentary at once, as text (12/24/2026): no video longer than 5 minutes goes to Gemini, so what joins the
 * pieces is read instead: what Gemini saw in each one, minute by minute, and the whole script. It looks for what only
 * shows across pieces (a person who changes, a date or a number that contradicts an earlier one, a repeated scene).
 * Times are the light copy's, from its first second.
 */
export function wholeTextPrompt(o: { title: string; pieces: Array<{ copyStart: number; description: Array<{ t: number; text: string }> }>; voice: Array<{ t0: number; t1: number; text: string }> }): string {
  const lines: string[] = [
    `Revisa la continuidad de un documental histórico ya montado${o.title ? ` («${oneLine(o.title, 90)}»)` : ''}. No tienes el video: tienes lo que se ve minuto a minuto (descrito al ver cada trozo de 5 minutos) y todo lo que dice la voz.`,
    'Busca solo lo que se ve al juntar los trozos: personajes que cambian de cara, ropa o edad de un trozo a otro; fechas, cifras, nombres o lugares que se contradicen; escenas o frases repetidas; saltos en el orden de los hechos; cosas que la voz anuncia y nunca se ven.',
    channelReviewRule(voiceLang(o.voice)),
    'Los tiempos son del video entero (m:ss desde el principio).',
    'Responde con una línea por problema, con este formato exacto: «HALLAZGO | m:ss | tipo | gravedad | lo que pasa | lo que debería ser». tipo: personaje, dato, repetición, orden, imagen-voz u otro. gravedad: grave, aviso o nota.',
    'Si no hay ningún problema, escribe una sola línea: «HALLAZGO | ninguno». Termina con la línea: FIN DEL INFORME',
    'LO QUE SE VE (por trozos):',
  ];
  o.pieces.forEach((p, i) => {
    lines.push(`Trozo ${i + 1}:`);
    for (const d of p.description) lines.push(`${clock(p.copyStart + d.t)} — ${oneLine(d.text, 300)}`);
  });
  lines.push('LO QUE DICE LA VOZ:');
  for (const v of o.voice) lines.push(`${clock(v.t0)} ${oneLine(v.text, 400)}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- cutting the copy
// (12/24/2026) Re-encoding a 5-minute piece took 10 min 52 s in the background with a production running, so the
// pieces are cut without re-encoding (a second or two). Such a cut starts at the key frame at or before the second
// asked, so a piece may start a little before its planned second: the second it really starts at is measured (the
// piece comes out longer by that much) and Gemini's seconds are counted from there. It does not have to start on a
// clip: on Video 33's Rumble export each clip does start with a key frame, but 0.10-0.12 s after the second the map
// gives, so asking the map's second landed on the clip in only 95 of 244 cuts. Only a cut that cannot be used is
// re-encoded, with the video chip, or by software after it.

/** Asked this much after the planned second, a cut lands on the clip's own key frame when that key frame is up to
 * this much late (instead of the one before it, 0.4 s further back in the exporter's video). */
export const KEY_FRAME_SLACK_SEC = 0.1;
/** The farthest a key frame of the exporter's video sits before any second (one every 12 frames, 0.4 s; the scene cuts
 * the video chip adds only bring them closer): a cut that starts farther back than this is not used. */
export const KEY_FRAME_GAP_MAX_SEC = 0.5;

/** ffmpeg's arguments for one piece cut out of the light copy without re-encoding (a second or two). */
export function pieceCopyArgs(copy: string, out: string, from: number, seconds: number): string[] {
  return [
    '-hide_banner', '-nostdin', '-y',
    '-ss', (Math.max(0, from) + KEY_FRAME_SLACK_SEC).toFixed(3),
    '-i', copy,
    '-t', Math.max(1, seconds).toFixed(3),
    '-map', '0:v:0', '-map', '0:a:0?',
    '-c', 'copy', '-avoid_negative_ts', 'make_zero',
    '-movflags', '+faststart', '-f', 'mp4', out,
  ];
}

/** Where a piece cut without re-encoding really starts on the copy's clock, or null when it cannot be used: it starts
 * at the key frame at or before the second asked (the planned second plus the slack) and ends where asked (or at the
 * copy's end, for the last piece), so it comes out longer by exactly that much: a piece of 200 s asked at 61.42 that
 * lasts 200.42 s starts at 61.10. */
export function copiedPieceStart(from: number, askedSec: number, gotSec: number, copySec = Infinity): number | null {
  if (!(gotSec > 0)) return null;
  const asked = Math.max(0, from) + KEY_FRAME_SLACK_SEC;
  const start = Math.min(asked + askedSec, copySec > 0 ? copySec : Infinity) - gotSec;
  // (shorter than asked: something of it is missing; or starting farther back than any key frame of the exporter's video)
  if (start > asked + 0.12 || asked - start > KEY_FRAME_SLACK_SEC + KEY_FRAME_GAP_MAX_SEC) return null;
  return Math.max(0, start);
}

/** ffmpeg's arguments for one piece re-encoded with the Mac's video chip (when the cut without re-encoding does not fit). */
export function pieceChipArgs(copy: string, out: string, from: number, seconds: number): string[] {
  return [
    '-hide_banner', '-nostdin', '-y',
    '-ss', Math.max(0, from).toFixed(3),
    '-i', copy,
    '-t', Math.max(1, seconds).toFixed(3),
    '-map', '0:v:0', '-map', '0:a:0?',
    '-c:v', 'h264_videotoolbox', '-b:v', '2M', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k', '-ac', '1',
    '-movflags', '+faststart', '-f', 'mp4', out,
  ];
}

/** ffmpeg's arguments for one piece of the light copy re-encoded by software, when the video chip fails. */
export function chunkCutArgs(copy: string, out: string, from: number, seconds: number): string[] {
  return [
    '-hide_banner', '-nostdin', '-y',
    '-ss', Math.max(0, from).toFixed(3),
    '-i', copy,
    '-t', Math.max(1, seconds).toFixed(3),
    '-map', '0:v:0', '-map', '0:a:0?',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-maxrate', '2000k', '-bufsize', '4000k', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k', '-ac', '1',
    '-movflags', '+faststart', '-f', 'mp4', out,
  ];
}

/** One picture of the light copy at that second, small, for the list. */
export function frameArgs(copy: string, out: string, at: number): string[] {
  return ['-hide_banner', '-nostdin', '-y', '-ss', Math.max(0, at).toFixed(2), '-i', copy, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', out];
}

// ---------------------------------------------------------------- the run
export interface GeminiReviewDeps {
  storeDir: string;
  ffmpegPath: () => string;
  /** puts an order in the extension's queue (pendingGeminiCommands in server.ts) */
  enqueueOrder: (cmd: Record<string, any>) => void;
  dropOrder: (commandId: string) => void;
  /** why Gemini cannot take this now ('' = free): a production using it */
  busyReason?: () => string;
  /** true while the Mac has nothing else heavy (no export, no production, a low load): that piece is then cut at
   * utility priority instead of the background (asked again before every piece) */
  utilityOk?: () => boolean;
  /** a long text question to Gemini web (server/geminiLongAsks.ts), for the pass over the whole documentary */
  askText?: (prompt: string, title: string, isStopped: () => boolean) => Promise<{ ok: boolean; text?: string; error?: string; limit?: boolean }>;
  log?: (line: string) => void;
  now?: () => number;
}

export interface GeminiChunkResult {
  index: number;
  copyStart: number;
  copyEnd: number;
  status: 'pending' | 'cutting' | 'asking' | 'done' | 'failed';
  error?: string;
  /** what the piece is made of: a piece that has not changed is not asked again */
  fingerprint: string;
  answer?: string;
  description?: Array<{ t: number; text: string }>;
  complete?: boolean;
  tookMs?: number;
  /** how long cutting it took, and how: 'copia' (without re-encoding), 'chip' (video chip) or 'software' */
  cutMs?: number;
  cutHow?: 'copia' | 'chip' | 'software';
  /** seconds the piece really starts from its planned start (a cut without re-encoding starts at the key frame before
   * it, so usually a few tenths before): Gemini's seconds are the piece's own, counted from there */
  pieceShift?: number;
}

export interface GeminiReviewState {
  id: string;
  docId: string;
  title: string;
  copyFile: string;
  startedAt: number;
  endedAt: number;
  status: 'running' | 'done' | 'failed' | 'cancelled' | 'limit';
  error: string;
  chunks: GeminiChunkResult[];
  /** the pass over the whole documentary, as text, once every piece was answered */
  whole?: { status: 'asking' | 'done' | 'failed'; fingerprint: string; answer?: string; error?: string };
  findings: Array<ReviewFinding & { chunk: number; copySec: number; frame: string; type: string; should: string }>;
}

export interface GeminiReviewInput {
  docId: string;
  title: string;
  copyFile: string;
  segments: CopySegment[];
  /** what the voice says, in seconds of the light copy */
  voice: Array<{ t0: number; t1: number; text: string }>;
  /** what each clip's scene asked for, by clip number */
  clipAsks: Record<string, string>;
  /** texts on screen, in seconds of the light copy */
  screenTexts: Array<{ t0: number; t1: number; text: string }>;
  /** how long the light copy lasts (the last piece ends with it, not where it was asked) */
  copySec?: number;
  /** pieces whose answer is kept from the last review when their fingerprint is the same */
  reuse?: GeminiReviewState | null;
}

/** What a piece is made of, without its place: the same clips and words give the same fingerprint. */
export function chunkFingerprint(ctx: ChunkContext, segments: CopySegment[]): string {
  const h = crypto.createHash('sha1');
  h.update(
    JSON.stringify({
      v: ctx.voice.map((x) => [Math.round((x.t1 - x.t0) * 10), x.text]),
      c: ctx.clips.map((x) => [Math.round((x.t1 - x.t0) * 10), x.label, x.asks]),
      s: ctx.screenTexts.map((x) => [Math.round(x.t0 * 10), x.text]),
      f: segments.map((x) => x.sig || ''),
      // (a piece with the channel's slogan is asked again: until 12/25/2026 the question did not give the official one)
      ...([...ctx.voice, ...ctx.screenTexts].some((x) => hasSlogan(x.text)) || hasSlogan(ctx.voice.map((x) => x.text).join(' ')) ? { e: 1 } : {}),
    })
  );
  return h.digest('hex').slice(0, 16);
}

/** The piece's own share of the voice, clips and texts, in seconds of the piece. */
export function chunkContext(input: GeminiReviewInput, chunk: ReviewChunk, count: number): ChunkContext {
  const a = chunk.copyStart;
  const b = chunk.copyEnd;
  const inside = <T extends { t0: number; t1: number }>(list: T[]) =>
    list.filter((x) => x.t1 > a + 0.2 && x.t0 < b - 0.2).map((x) => ({ ...x, t0: Math.max(0, x.t0 - a), t1: Math.min(b - a, x.t1 - a) }));
  return {
    index: chunk.index,
    count,
    title: input.title,
    copyStart: a,
    copyEnd: b,
    voice: inside(input.voice),
    screenTexts: inside(input.screenTexts),
    lang: voiceLang(input.voice),
    clips: chunk.segments.map((s) => ({
      t0: s.copyStart - a,
      t1: s.copyEnd - a,
      label: s.kind === 'gancho' ? 'Gancho de apertura' : s.kind === 'marca' ? (s.clipNumber === 0 ? 'Intro del canal' : 'Outro del canal') : `Clip ${s.clipNumber}`,
      asks: s.kind === 'clip' ? input.clipAsks[String(s.clipNumber)] || '' : '',
    })),
  };
}

export function createGeminiDocReview(deps: GeminiReviewDeps) {
  const now = deps.now || Date.now;
  const log = deps.log || ((l: string) => console.log(l));
  const root = path.join(deps.storeDir, 'doc-review');
  const stateFile = (docId: string) => path.join(root, `${docId.replace(/[^a-zA-Z0-9_-]/g, '')}.gemini.json`);
  const workDir = (id: string) => path.join(root, 'trozos', id);
  const framesDir = (docId: string) => path.join(root, 'fotogramas', docId.replace(/[^a-zA-Z0-9_-]/g, ''));
  let current: (GeminiReviewState & { cancelled?: boolean }) | null = null;
  // the run in progress, until its last order is answered or dropped (a second one never starts before)
  let runningDocId = '';
  type AskOutcome = { ok: boolean; text?: string; error?: string; limit?: boolean; silent?: boolean };
  const waiting = new Map<string, { resolve: (r: AskOutcome) => void; timer: NodeJS.Timeout }>();
  /** Every order still waiting for Gemini is dropped and answered now (a stop, a limit). */
  const abortInFlight = (why: string) => {
    for (const [id, w] of waiting) {
      clearTimeout(w.timer);
      try {
        deps.dropOrder(id);
      } catch {}
      w.resolve({ ok: false, error: why });
    }
    waiting.clear();
  };
  // the pieces are cut one at a time (ffmpeg is heavy work on this Mac), while Gemini answers in parallel
  let cutQueue: Promise<unknown> = Promise.resolve();
  const oneCutAtATime = <T,>(job: () => Promise<T>): Promise<T> => {
    const run = cutQueue.then(job, job);
    cutQueue = run.catch(() => undefined);
    return run;
  };

  const save = (st: GeminiReviewState) => {
    try {
      fs.mkdirSync(root, { recursive: true });
      const f = stateFile(st.docId);
      const tmp = `${f}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(st));
      fs.renameSync(tmp, f);
    } catch {}
  };
  const last = (docId: string): GeminiReviewState | null => {
    try {
      return JSON.parse(fs.readFileSync(stateFile(docId), 'utf8'));
    } catch {
      return null;
    }
  };

  const ask = (prompt: string, file: string): Promise<AskOutcome> => {
    const commandId = `${DOC_REVIEW_COMMAND_PREFIX}${now()}-${crypto.randomBytes(3).toString('hex')}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiting.delete(commandId);
        deps.dropOrder(commandId);
        resolve({ ok: false, silent: true, error: `Gemini no contestó en ${Math.round(CHUNK_ORDER_TIMEOUT_MS / 60000)} minutos.` });
      }, CHUNK_ORDER_TIMEOUT_MS);
      waiting.set(commandId, { resolve, timer });
      deps.enqueueOrder({
        commandId,
        remoteCommandId: commandId,
        docId: '',
        action: 'SEND_PROMPT',
        // (the extension puts it in one line, with « | » where the lines were: a line break in Gemini's box sends)
        prompt,
        stageNumber: DOC_REVIEW_GEMINI_STAGE,
        taskType: 'DOC_REVIEW',
        attachPaths: [file],
        enableHighModel: true,
        enableArgonLow: false,
        enableCarbonLow: false,
        preferredModel: 'HELIUM',
        thinkingLevel: 'HIGH',
        enableDeepResearch: false,
        enableCreateImage: false,
        skipModelSwitch: false,
        autoSubmit: true,
        focusTab: false,
        videoName: '',
        deepResearchVideoName: '',
        geminiChatUrl: '',
        geminiDeepResearchChatUrl: '',
        notebookName: '',
        standaloneNewChat: true,
        noNotebook: true,
        parallelNewTab: true,
        remoteStage: true,
        createdAt: now(),
      });
    });
  };

  /** remote-stage-result: true when the answer was one of these pieces (nothing else is done with it). */
  const handleRemoteResult = (body: any): boolean => {
    const id = String(body?.remoteCommandId || '');
    if (!id.startsWith(DOC_REVIEW_COMMAND_PREFIX)) return false;
    const w = waiting.get(id);
    if (!w) return true;
    if (body?.isPartialContinuation) return true;
    waiting.delete(id);
    clearTimeout(w.timer);
    try {
      deps.dropOrder(id);
    } catch {}
    const text = String(body?.text || '');
    if (body?.failed === true) w.resolve({ ok: false, error: String(body?.error || 'La extensión no pudo terminar el pedido.').slice(0, 300) });
    else if (body?.rateLimited === true || isGeminiLimitText(text)) w.resolve({ ok: false, limit: true, error: 'Gemini dice que hay demasiadas solicitudes.' });
    else if (text.trim().length < 40 || isGeminiShortFailure(text)) w.resolve({ ok: false, error: `Gemini contestó sin informe${text.trim() ? `: «${text.trim().slice(0, 120)}»` : '.'}` });
    else w.resolve({ ok: true, text });
    return true;
  };

  const run = async (st: GeminiReviewState & { cancelled?: boolean }, input: GeminiReviewInput, chunks: ReviewChunk[], contexts: ChunkContext[]) => {
    const ffmpeg = deps.ffmpegPath();
    const work = workDir(st.id);
    fs.mkdirSync(work, { recursive: true });
    fs.mkdirSync(framesDir(st.docId), { recursive: true });
    const stopped = () => Boolean(st.cancelled) || st.status === 'limit';
    let next = 0;
    const worker = async () => {
      while (!stopped()) {
        const i = next++;
        if (i >= chunks.length) return;
        const r = st.chunks[i];
        if (r.status === 'done') continue;
        // (a production that uses Gemini goes first: the review waits for it, an hour at most)
        for (let w = 0; deps.busyReason?.() && !stopped() && w < 720; w++) await new Promise((res) => setTimeout(res, 5000));
        if (stopped()) return;
        const stillBusy = deps.busyReason?.() || '';
        if (stillBusy) {
          st.status = 'failed';
          st.error = `Gemini sigue ocupado (${stillBusy}): la revisión se paró. Pídela otra vez cuando termine (los trozos ya revisados se guardan).`;
          save(st);
          return;
        }
        const t0 = now();
        r.status = 'cutting';
        save(st);
        const piece = path.join(work, `trozo_${String(i + 1).padStart(2, '0')}.mp4`);
        const from = chunks[i].copyStart;
        const len = chunks[i].copyEnd - chunks[i].copyStart;
        // (utility priority only while the Mac has nothing else heavy, asked again before each try)
        const priority = (): RunPriority => (deps.utilityOk?.() ? 'utility' : 'background');
        const made = () => fs.existsSync(piece) && fs.statSync(piece).size >= 20_000;
        const cutStart = now();
        // (where the piece really starts and how long it lasts: a cut without re-encoding starts at its key frame)
        let pieceStart = from;
        let pieceLen = len;
        const cut = await oneCutAtATime(async (): Promise<{ code: number; how: GeminiChunkResult['cutHow'] }> => {
          if (stopped()) return { code: 130, how: undefined };
          const copied = await runLow(ffmpeg, pieceCopyArgs(input.copyFile, piece, from, len), 5 * 60 * 1000, stopped, priority());
          if (copied.code === 0 && made()) {
            const got = await mediaSeconds(ffmpeg, piece, stopped);
            const start = copiedPieceStart(from, len, got, input.copySec);
            if (start !== null) {
              pieceStart = start;
              pieceLen = got;
              return { code: 0, how: 'copia' };
            }
          }
          if (stopped()) return { code: 130, how: undefined };
          const chip = await runLow(ffmpeg, pieceChipArgs(input.copyFile, piece, from, len), 15 * 60 * 1000, stopped, priority());
          if (chip.code === 0 && made()) return { code: 0, how: 'chip' };
          if (stopped()) return { code: 130, how: undefined };
          const soft = await runLow(ffmpeg, chunkCutArgs(input.copyFile, piece, from, len), 15 * 60 * 1000, stopped, priority());
          return { code: soft.code, how: 'software' };
        });
        if (stopped()) return;
        r.cutMs = now() - cutStart;
        r.cutHow = cut.how;
        r.pieceShift = Math.round((pieceStart - from) * 1000) / 1000;
        if (cut.code !== 0 || !fs.existsSync(piece) || fs.statSync(piece).size < 20_000) {
          r.status = 'failed';
          r.error = 'No se pudo cortar el trozo de la copia ligera.';
          save(st);
          continue;
        }
        log(`[Revisión] ${st.docId}: trozo ${i + 1} cortado (${cut.how === 'copia' ? 'sin recodificar' : cut.how === 'chip' ? 'con el chip de video' : 'por software'}) en ${Math.round(r.cutMs / 1000)} s`);
        r.status = 'asking';
        save(st);
        // (the voice, the clips and the texts in seconds of the piece as it was really cut)
        const context = r.pieceShift ? chunkContext(input, { ...chunks[i], copyStart: pieceStart, copyEnd: pieceStart + pieceLen }, chunks.length) : contexts[i];
        let out = await ask(chunkPrompt(context), piece);
        // one more time when Gemini answered without its closing line or failed by itself (never after a limit or
        // a silence: the extension does not tell the limit of this kind of order, so a silence may be it)
        if (!stopped() && !out.limit && !out.silent && (!out.ok || !parseChunkAnswer(out.text || '').complete)) {
          const again = await ask(chunkPrompt(context), piece);
          if (again.ok || again.limit) out = again;
        }
        try {
          fs.rmSync(piece, { force: true });
        } catch {}
        if (out.limit || out.silent) {
          st.status = 'limit';
          st.error = out.limit
            ? 'Gemini dice que hay demasiadas solicitudes: la revisión se paró. Vuelve a pedirla más tarde (los trozos ya revisados se guardan).'
            : `Gemini no contestó al trozo ${i + 1} en ${Math.round(CHUNK_ORDER_TIMEOUT_MS / 60000)} minutos: la revisión se paró por si es su límite de solicitudes. Vuelve a pedirla más tarde (los trozos ya revisados se guardan).`;
          r.status = 'failed';
          r.error = out.error;
          save(st);
          log(`[Revisión] ${st.docId}: ⛔ ${out.limit ? 'Gemini con límite de solicitudes' : 'Gemini sin contestar'} en el trozo ${i + 1}; parada`);
          // (no more orders: the other pieces asked at this moment are dropped too)
          abortInFlight('Parada: Gemini con límite de solicitudes.');
          return;
        }
        if (!out.ok) {
          r.status = 'failed';
          r.error = out.error;
          save(st);
          continue;
        }
        const parsed = parseChunkAnswer(out.text || '');
        r.status = 'done';
        r.answer = String(out.text || '').slice(0, 30_000);
        r.description = parsed.description;
        r.complete = parsed.complete;
        r.tookMs = now() - t0;
        save(st);
      }
    };
    await Promise.all(Array.from({ length: Math.min(GEMINI_PARALLEL, chunks.length) }, () => worker()));
    // every piece answered: the whole documentary once more, as text (kept while no piece changes)
    const allDone = st.chunks.length > 1 && st.chunks.every((c) => c.status === 'done' && c.answer);
    if (allDone && deps.askText && !stopped()) {
      const wholeFp = crypto.createHash('sha1').update(st.chunks.map((c) => c.fingerprint).join('|')).digest('hex').slice(0, 16);
      const kept = input.reuse?.whole || last(st.docId)?.whole;
      if (kept && kept.fingerprint === wholeFp && kept.status === 'done' && kept.answer) st.whole = kept;
      else {
        st.whole = { status: 'asking', fingerprint: wholeFp };
        save(st);
        const out = await deps.askText(
          wholeTextPrompt({
            title: input.title,
            pieces: st.chunks.map((c) => ({ copyStart: c.copyStart, description: parseChunkAnswer(c.answer || '').description })),
            voice: input.voice,
          }),
          `Revisión del documental entero: ${input.title || st.docId}`,
          stopped
        );
        st.whole = out.ok && out.text ? { status: 'done', fingerprint: wholeFp, answer: out.text.slice(0, 40_000) } : { status: 'failed', fingerprint: wholeFp, error: out.error || 'sin respuesta' };
        if (out.limit) {
          st.status = 'limit';
          st.error = 'Gemini dice que hay demasiadas solicitudes: la pasada por el documental entero no se hizo (los trozos sí están revisados).';
        }
        save(st);
      }
    }
    // the findings of every piece answered (this run's and the ones kept), with the picture of that second
    st.findings = [];
    for (let i = 0; i < chunks.length; i++) {
      const r = st.chunks[i];
      if (r.status !== 'done' || !r.answer) continue;
      const parsed = parseChunkAnswer(r.answer);
      for (const f of parsed.findings) {
        const copySec = findingCopySec(input.segments, chunks[i].copyStart + (r.pieceShift || 0), f.t, chunks[i].copyEnd);
        const where = locateOnCopy(input.segments, copySec);
        const frameName = `t${Math.round(copySec * 10)}.jpg`;
        const frameFile = path.join(framesDir(st.docId), frameName);
        if (!fs.existsSync(frameFile) && !st.cancelled) await runLow(ffmpeg, frameArgs(input.copyFile, frameFile, copySec), 60_000);
        st.findings.push({
          // (the same while the piece does not change: its answer is kept, and so is the user's mark)
          id: `gemini-${r.fingerprint}-${Math.round(f.t * 10)}-${f.type}`,
          severity: f.severity,
          kind: 'gemini',
          type: f.type,
          clipNumber: where.clipNumber ?? undefined,
          atSec: where.docSec ?? undefined,
          copySec: Math.round(copySec * 10) / 10,
          title: `${where.gancho ? 'Gancho' : where.clipNumber ? `Clip ${where.clipNumber}` : clock(copySec)}: ${f.sees}`.slice(0, 300),
          detail: f.should ? `Debería: ${f.should}` : '',
          should: f.should,
          chunk: i,
          frame: fs.existsSync(frameFile) ? frameName : '',
        });
      }
    }
    // ...and of the pass over the whole documentary (its times are the copy's own)
    if (st.whole?.status === 'done' && st.whole.answer) {
      const parsed = parseChunkAnswer(st.whole.answer);
      for (const f of parsed.findings) {
        const copySec = findingCopySec(input.segments, 0, f.t, Infinity);
        const where = locateOnCopy(input.segments, copySec);
        const frameName = `t${Math.round(copySec * 10)}.jpg`;
        const frameFile = path.join(framesDir(st.docId), frameName);
        if (!fs.existsSync(frameFile) && !st.cancelled && copySec < (input.segments[input.segments.length - 1]?.copyEnd ?? 0)) {
          await runLow(ffmpeg, frameArgs(input.copyFile, frameFile, copySec), 60_000);
        }
        st.findings.push({
          id: `gemini-entero-${st.whole.fingerprint}-${Math.round(f.t * 10)}-${f.type}`,
          severity: f.severity,
          kind: 'gemini',
          type: f.type,
          clipNumber: where.clipNumber ?? undefined,
          atSec: where.docSec ?? undefined,
          copySec: Math.round(copySec * 10) / 10,
          title: `Documental entero · ${where.gancho ? 'Gancho' : where.clipNumber ? `Clip ${where.clipNumber}` : clock(copySec)}: ${f.sees}`.slice(0, 300),
          detail: f.should ? `Debería: ${f.should}` : '',
          should: f.should,
          chunk: -1,
          frame: fs.existsSync(frameFile) ? frameName : '',
        });
      }
    }
    if (st.status === 'running') {
      const failed = st.chunks.filter((c) => c.status !== 'done').length;
      st.status = st.cancelled ? 'cancelled' : failed === st.chunks.length ? 'failed' : 'done';
      if (failed && !st.error) st.error = `${failed} de ${st.chunks.length} trozos sin revisar.`;
    }
    st.endedAt = now();
    save(st);
    try {
      fs.rmSync(work, { recursive: true, force: true });
    } catch {}
    log(`[Revisión] ${st.docId}: Gemini ${st.status}: ${st.findings.length} hallazgos en ${st.chunks.filter((c) => c.status === 'done').length}/${st.chunks.length} trozos (${Math.round((st.endedAt - st.startedAt) / 60000)} min)`);
  };

  const start = (input: GeminiReviewInput): { ok: true; id: string; chunks: number } | { ok: false; status: number; error: string } => {
    if (runningDocId) return { ok: false, status: 409, error: 'Ya hay una revisión con Gemini en marcha: van de una en una.' };
    const busy = deps.busyReason?.() || '';
    if (busy) return { ok: false, status: 409, error: `Gemini está ocupado (${busy}): pide la revisión cuando termine.` };
    let st0: fs.Stats | null = null;
    try {
      st0 = fs.statSync(input.copyFile);
    } catch {}
    if (!st0 || st0.size < 100_000) return { ok: false, status: 409, error: 'No está la copia ligera del montaje: hazla primero.' };
    const chunks = planChunks(input.segments);
    if (!chunks.length) return { ok: false, status: 400, error: 'El montaje no tiene tramos que revisar.' };
    const contexts = chunks.map((c) => chunkContext(input, c, chunks.length));
    const reuse = input.reuse || last(input.docId);
    const st: GeminiReviewState = {
      id: `${now()}-${crypto.randomBytes(3).toString('hex')}`,
      docId: input.docId,
      title: input.title,
      copyFile: input.copyFile,
      startedAt: now(),
      endedAt: 0,
      status: 'running',
      error: '',
      findings: [],
      chunks: chunks.map((c, i) => {
        // a piece made of the same clips, words and texts keeps its answer
        const fp = chunkFingerprint(contexts[i], c.segments);
        const kept = reuse?.chunks?.find((x) => x.fingerprint === fp && x.status === 'done' && x.answer);
        return kept
          ? { ...kept, index: i, copyStart: c.copyStart, copyEnd: c.copyEnd }
          : { index: i, copyStart: c.copyStart, copyEnd: c.copyEnd, status: 'pending', fingerprint: fp };
      }),
    };
    current = st;
    runningDocId = input.docId;
    save(st);
    log(`[Revisión] ${input.docId}: Gemini, ${chunks.length} trozos (${st.chunks.filter((c) => c.status === 'done').length} ya revisados)`);
    void run(st, input, chunks, contexts)
      .catch((e) => {
        st.status = 'failed';
        st.error = String(e?.message || e).slice(0, 300);
        st.endedAt = now();
        save(st);
      })
      .finally(() => {
        runningDocId = '';
      });
    return { ok: true, id: st.id, chunks: chunks.length };
  };

  return {
    start,
    handleRemoteResult,
    // (the run in memory while it lasts: its pieces move on even after a limit stopped it, until the last one ends)
    status: (docId: string) => (current && current.docId === docId && runningDocId === docId ? current : last(docId)),
    /** the light copy of that documentary is being cut into pieces or pictures (also after a limit stopped the run) */
    isRunning: (docId: string) => Boolean(docId) && runningDocId === docId,
    /** the documentary being reviewed ('' = none): a viral clip or trailer review waits for it (server/shortReview.ts) */
    runningDoc: (): string => runningDocId,
    framePath: (docId: string, name: string): string => {
      if (!/^t\d{1,6}\.jpg$/.test(name)) return '';
      const f = path.join(framesDir(docId), name);
      return fs.existsSync(f) ? f : '';
    },
    cancel: () => {
      if (!current || !runningDocId) return false;
      current.cancelled = true;
      abortInFlight('Cancelada.');
      return true;
    },
  };
}

export type GeminiDocReview = ReturnType<typeof createGeminiDocReview>;

// ---------------------------------------------------------------- what the light copy is made of
export interface CopyInfo {
  docId: string;
  at: number;
  copyFile: string;
  /** seconds of the light copy (0 = unknown) */
  copySec: number;
  hookSec: number;
  segments: CopySegment[];
  /** what the voice says, in seconds of the light copy (the subtitles the export used) */
  voice: Array<{ t0: number; t1: number; text: string }>;
  /** the documentary's graphics (dates, quotes, names…), in seconds of the light copy */
  screenTexts: Array<{ t0: number; t1: number; text: string }>;
}

interface TimeRange {
  start: number;
  end: number;
}

const normRanges = (list: unknown): TimeRange[] =>
  (Array.isArray(list) ? list : [])
    .map((r: any) => ({ start: Number(r?.start), end: Number(r?.end) }))
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start + 0.05)
    .sort((a, b) => a.start - b.start);

const hiddenBefore = (sec: number, ranges: TimeRange[]) => {
  let hidden = 0;
  for (const r of ranges) {
    if (sec >= r.end) hidden += r.end - r.start;
    else if (sec > r.start) hidden += sec - r.start;
  }
  return hidden;
};
const insideHidden = (a: number, b: number, ranges: TimeRange[]) => ranges.some((r) => r.start <= a + 0.05 && r.end >= b - 0.05);

/** Subtitle cues of an .srt (times in seconds). */
export function parseSrt(srt: string): Array<{ t0: number; t1: number; text: string }> {
  const out: Array<{ t0: number; t1: number; text: string }> = [];
  const line = /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/;
  for (const block of String(srt || '').replace(/\r/g, '').trim().split(/\n\s*\n+/)) {
    const lines = block.split('\n');
    const k = lines.findIndex((l) => line.test(l));
    if (k < 0) continue;
    const m = line.exec(lines[k])!;
    const sec = (h: string, mi: string, se: string, ms: string) => Number(h) * 3600 + Number(mi) * 60 + Number(se) + Number(ms.padEnd(3, '0')) / 1000;
    const text = lines.slice(k + 1).join(' ').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (text) out.push({ t0: sec(m[1], m[2], m[3], m[4]), t1: sec(m[5], m[6], m[7], m[8]), text });
  }
  return out;
}

/** The words a documentary graphic puts on screen (whatever its kind). */
export function graphicScreenText(g: any): string {
  const parts: string[] = [];
  for (const k of ['line1', 'line2', 'quote', 'source', 'label', 'startLabel', 'name', 'role', 'oldText', 'newText', 'text']) {
    const v = g?.[k];
    // (as it is painted: a slogan always with its official words)
    if (typeof v === 'string' && v.trim()) parts.push(officialSloganOnCard(v.trim()));
  }
  if (Array.isArray(g?.places)) for (const p of g.places) if (typeof p === 'string' && p.trim()) parts.push(p.trim());
  return parts.join(' · ').replace(/\s+/g, ' ').slice(0, 300);
}

/**
 * The light copy's map, from the request the editor sent to make it: the gancho in front, then every clip that is
 * not left out (an Intro or Outro switched off keeps its place on the editor's clock, but not in the video).
 * `finalSrt` is the subtitles on the copy's clock, as the exporter wrote them for the finished video.
 */
export function copyInfoFromExport(o: { docId: string; body: any; hookSec: number; finalSrt: string; copyFile: string; copySec: number; at: number }): CopyInfo {
  const hookSec = Math.max(0, Number(o.hookSec) || 0);
  const ranges = normRanges(o.body?.hiddenBrandRanges);
  const toCopy = (sec: number) => hookSec + sec - hiddenBefore(sec, ranges);
  const clips: ReviewClipIn[] = Array.isArray(o.body?.clips) ? o.body.clips : [];
  const tl = reviewTimeline(clips);
  const segments: CopySegment[] = [];
  if (hookSec > 0) segments.push({ copyStart: 0, copyEnd: hookSec, docStart: null, clipNumber: null, kind: 'gancho', sig: 'gancho' });
  clips.forEach((c, i) => {
    const t = tl[i];
    if (!t || !(t.end > t.start) || insideHidden(t.start, t.end, ranges)) return;
    const n = Number(c.clipNumber);
    segments.push({
      copyStart: Math.round(toCopy(t.start) * 1000) / 1000,
      copyEnd: Math.round(toCopy(t.end) * 1000) / 1000,
      docStart: t.start,
      clipNumber: Number.isFinite(n) ? n : null,
      kind: isBrandReviewClip(c) ? 'marca' : 'clip',
      sig: [c.fileName || '', Number(c.trimStart) || 0, Number(c.trimEnd) || 0, Number(c.speed) || 1, Math.round(t.dur * 100)].join('|'),
    });
  });
  const graphics: any[] = Array.isArray(o.body?.overlays?.docGraphics) ? o.body.overlays.docGraphics : [];
  const screenTexts = graphics
    .map((g) => {
      const a = Number(g?.startSec);
      const b = a + Math.max(0.5, Number(g?.durationSec) || 0);
      const text = graphicScreenText(g);
      if (!text || !Number.isFinite(a) || insideHidden(a, b, ranges)) return null;
      return { t0: Math.round(toCopy(a) * 100) / 100, t1: Math.round(toCopy(b) * 100) / 100, text };
    })
    .filter(Boolean)
    .sort((x: any, y: any) => x.t0 - y.t0) as Array<{ t0: number; t1: number; text: string }>;
  return { docId: o.docId, at: o.at, copyFile: o.copyFile, copySec: Math.max(0, Number(o.copySec) || 0), hookSec, segments, voice: parseSrt(o.finalSrt), screenTexts };
}

const copyInfoFile = (storeDir: string, docId: string) => path.join(storeDir, 'doc-review', `${String(docId || '').replace(/[^a-zA-Z0-9_-]/g, '') || 'sin-id'}.copia.json`);

export function saveCopyInfo(storeDir: string, info: CopyInfo): void {
  const f = copyInfoFile(storeDir, info.docId);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(info));
  fs.renameSync(tmp, f);
}

/** The light copy's map, when its file is still there. */
export function readCopyInfo(storeDir: string, docId: string): CopyInfo | null {
  try {
    const info: CopyInfo = JSON.parse(fs.readFileSync(copyInfoFile(storeDir, docId), 'utf8'));
    return info && info.copyFile && fs.existsSync(info.copyFile) ? info : null;
  } catch {
    return null;
  }
}

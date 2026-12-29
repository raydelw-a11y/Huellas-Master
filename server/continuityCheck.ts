/**
 * Automatic continuity comparison helpers (before and after animating each clip),
 * isolated from `server/geminiProduction.ts` (plan 12/29/2026, `etapa6-diagnostico-ref-cache.md` Bloque C).
 *
 * Ready to be wired into `geminiProduction.ts` in ~10 lines by Huellas Master:
 * - `buildReferenceStrip`: merges 1–4 canonical sheets into one horizontal JPEG strip.
 * - `selectPreAnimateAttachments` / `selectVideoReviewAttachments`: enforce Gemini web's strict <= 4 attachment cap.
 * - `computeContinuityPreAnimateFingerprint`: extends `computePreAnimateFingerprint` with `refSig` (stat-only).
 * - `buildContinuityPreAnimatePrompt`: compares face/exact age/build/ship/place/object + hands-vs-rigging at 0 cr.
 * - `buildContinuityVideoReviewPrompt`: compares 0–2 s, 3–5 s, 6–7 s + wind/flag physics, preserving VEREDICTO at(-2).
 */
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildPreAnimateImagePrompt,
  computePreAnimateFingerprint,
  type PreAnimateFingerprintInput,
  type PreAnimateImagePromptOptions,
} from './clipReviewTools';

export const MAX_CONTINUITY_ATTACHMENTS = 4;
export const MAX_STRIP_REFS = 4;

export interface ContinuityRefItem {
  tag: string;
  category?: 'persona' | 'barco' | 'lugar' | 'objeto';
  filePath: string;
}

export interface BuildStripResult {
  ok: boolean;
  outJpgPath?: string;
  includedTags: string[];
  skippedTags: string[];
  sizeBytes?: number;
  error?: string;
}

function isReadableFile(filePath: string): fs.Stats | null {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) return null;
    if (typeof (st as any).blocks === 'number' && (st as any).blocks === 0) return null;
    return st;
  } catch {
    return null;
  }
}

function resolveFfmpeg(preferred?: string): string {
  if (preferred) return preferred;
  const local = path.resolve(process.cwd(), 'node_modules', 'ffmpeg-static', 'ffmpeg');
  for (const c of [local, '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg']) {
    try {
      if (fs.statSync(c).isFile()) {
        fs.accessSync(c, fs.constants.X_OK);
        return c;
      }
    } catch {}
  }
  return 'ffmpeg';
}

/** Lightweight stat-only signature for reference files (never hashes full images or wakes iCloud stubs). */
export function computeRefFilesStatSig(refPaths: string[] | undefined): string {
  if (!Array.isArray(refPaths) || refPaths.length === 0) return '';
  const parts: string[] = [];
  for (const p of refPaths) {
    const st = isReadableFile(p);
    if (!st) {
      parts.push(`missing:${path.basename(String(p || ''))}`);
    } else {
      parts.push(`${path.basename(p)}:${st.size}:${Math.floor(st.mtimeMs)}`);
    }
  }
  return parts.length ? crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16) : '';
}

/**
 * Extends `computePreAnimateFingerprint` with `refSig` derived strictly from `fileStatSig`
 * so editing or regenerating a canonical sheet invalidates cached pre-animate warnings.
 */
export function computeContinuityPreAnimateFingerprint(
  input: PreAnimateFingerprintInput & { refPaths?: string[] }
): string {
  const base = computePreAnimateFingerprint(input);
  if (!base) return '';
  const refSig = computeRefFilesStatSig(input.refPaths);
  if (!refSig) return base;
  return crypto.createHash('sha1').update(`${base}|ref:${refSig}`).digest('hex');
}

/**
 * Builds a single horizontal JPEG strip (`640×360` per panel) of 1–4 canonical reference sheets
 * using FFmpeg under background priority (`taskpolicy -b`, `-threads 2`). Atomic write on success.
 */
export async function buildReferenceStrip(opts: {
  refs: ContinuityRefItem[];
  outJpgPath: string;
  panelW?: number;
  panelH?: number;
  ffmpegBin?: string;
  builder?: (validRefs: ContinuityRefItem[], outJpgPath: string) => Promise<boolean>;
}): Promise<BuildStripResult> {
  const panelW = Math.max(160, Math.round(opts.panelW || 640));
  const panelH = Math.max(90, Math.round(opts.panelH || 360));
  const included: ContinuityRefItem[] = [];
  const skippedTags: string[] = [];

  for (const r of opts.refs || []) {
    if (included.length >= MAX_STRIP_REFS) {
      skippedTags.push(r.tag);
      continue;
    }
    if (r?.filePath && isReadableFile(r.filePath)) {
      included.push(r);
    } else {
      skippedTags.push(r?.tag || 'unknown');
    }
  }

  if (included.length === 0) {
    return {
      ok: false,
      includedTags: [],
      skippedTags,
      error: 'No hay fichas legibles en disco (o solo había stubs de iCloud) para armar la tira.',
    };
  }

  const outDir = path.dirname(opts.outJpgPath);
  fs.mkdirSync(outDir, { recursive: true });
  const tmpOut = `${opts.outJpgPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp.jpg`;

  try {
    if (opts.builder) {
      const ok = await opts.builder(included, tmpOut);
      if (!ok || !isReadableFile(tmpOut)) {
        return { ok: false, includedTags: [], skippedTags, error: 'Falló el armado de la tira de referencias.' };
      }
    } else {
      const ff = resolveFfmpeg(opts.ffmpegBin);
      const useTp = process.platform === 'darwin' && fs.existsSync('/usr/sbin/taskpolicy');
      const inputs = included.flatMap((r) => ['-i', r.filePath]);
      const scaled = included
        .map(
          (_r, i) =>
            `[${i}:v]scale=${panelW}:${panelH}:force_original_aspect_ratio=decrease,pad=${panelW}:${panelH}:(ow-iw)/2:(oh-ih)/2:color=0x1e293b,setsar=1[p${i}]`
        )
        .join(';');
      const filter =
        included.length === 1
          ? scaled.replace('[p0]', '[strip]')
          : `${scaled};${included.map((_r, i) => `[p${i}]`).join('')}hstack=inputs=${included.length}[strip]`;
      const args = [
        '-hide_banner',
        '-nostdin',
        '-v',
        'error',
        '-y',
        '-threads',
        '2',
        ...inputs,
        '-filter_complex',
        filter,
        '-map',
        '[strip]',
        '-frames:v',
        '1',
        '-q:v',
        '3',
        tmpOut,
      ];
      const ok = await new Promise<boolean>((resolve) => {
        execFile(useTp ? '/usr/sbin/taskpolicy' : ff, useTp ? ['-b', ff, ...args] : args, { timeout: 30_000 }, (err) => {
          resolve(!err && Boolean(isReadableFile(tmpOut)));
        });
      });
      if (!ok) {
        return { ok: false, includedTags: [], skippedTags, error: 'FFmpeg no pudo armar la tira horizontal de referencias.' };
      }
    }

    fs.renameSync(tmpOut, opts.outJpgPath);
    const finalStat = isReadableFile(opts.outJpgPath);
    return {
      ok: true,
      outJpgPath: opts.outJpgPath,
      includedTags: included.map((r) => r.tag),
      skippedTags,
      sizeBytes: finalStat?.size || 0,
    };
  } finally {
    try {
      if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
    } catch {}
  }
}

/**
 * Selects pre-animation attachments strictly capped at <= 4 (`MAX_CONTINUITY_ATTACHMENTS`).
 * Using `refStripPath` collapses up to 4 sheets into 1 attachment so `prevClipLastFrame` never gets crowded out.
 */
export function selectPreAnimateAttachments(opts: {
  initialImagePath: string;
  prevClipLastFramePath?: string;
  refStripPath?: string;
  rawRefPaths?: string[];
  sharesSubjectWithPrev?: boolean;
}): { paths: string[]; roles: Array<'initial' | 'prev' | 'ref_strip' | 'ref'> } {
  const paths: string[] = [];
  const roles: Array<'initial' | 'prev' | 'ref_strip' | 'ref'> = [];

  if (opts.initialImagePath && isReadableFile(opts.initialImagePath)) {
    paths.push(opts.initialImagePath);
    roles.push('initial');
  }

  const hasStrip = Boolean(opts.refStripPath && isReadableFile(opts.refStripPath));
  if (hasStrip && opts.refStripPath) {
    if (opts.prevClipLastFramePath && isReadableFile(opts.prevClipLastFramePath) && paths.length < MAX_CONTINUITY_ATTACHMENTS - 1) {
      paths.push(opts.prevClipLastFramePath);
      roles.push('prev');
    }
    if (paths.length < MAX_CONTINUITY_ATTACHMENTS) {
      paths.push(opts.refStripPath);
      roles.push('ref_strip');
    }
  } else {
    const validRefs = (opts.rawRefPaths || []).filter((p) => p && isReadableFile(p));
    const hasPrev = Boolean(opts.prevClipLastFramePath && isReadableFile(opts.prevClipLastFramePath));
    // Priority: initial + up to 2 refs + prev (or 3 refs when scene cuts / sharesSubjectWithPrev === false)
    const refCap = hasPrev && opts.sharesSubjectWithPrev !== false ? 2 : 3;
    for (const rp of validRefs.slice(0, refCap)) {
      if (paths.length >= MAX_CONTINUITY_ATTACHMENTS) break;
      paths.push(rp);
      roles.push('ref');
    }
    if (hasPrev && opts.prevClipLastFramePath && paths.length < MAX_CONTINUITY_ATTACHMENTS) {
      paths.push(opts.prevClipLastFramePath);
      roles.push('prev');
    }
  }

  return { paths: paths.slice(0, MAX_CONTINUITY_ATTACHMENTS), roles: roles.slice(0, MAX_CONTINUITY_ATTACHMENTS) };
}

/**
 * Selects post-animation video review attachments strictly capped at <= 4 (`MAX_CONTINUITY_ATTACHMENTS`).
 * Order: `[video, initialImage?, contactSheet?, refStrip?]`.
 */
export function selectVideoReviewAttachments(opts: {
  videoPath: string;
  initialImagePath?: string;
  contactSheetPath?: string;
  refStripPath?: string;
}): { paths: string[]; roles: Array<'video' | 'initial' | 'contact_sheet' | 'ref_strip'>; omittedInitial: boolean } {
  const paths: string[] = [];
  const roles: Array<'video' | 'initial' | 'contact_sheet' | 'ref_strip'> = [];
  let omittedInitial = false;

  if (opts.videoPath && isReadableFile(opts.videoPath)) {
    paths.push(opts.videoPath);
    roles.push('video');
  }
  const hasSheet = Boolean(opts.contactSheetPath && isReadableFile(opts.contactSheetPath));
  const hasStrip = Boolean(opts.refStripPath && isReadableFile(opts.refStripPath));
  const hasInit = Boolean(opts.initialImagePath && isReadableFile(opts.initialImagePath));

  // Video + contactSheet + refStrip + initial = 4 exact! All fit without dropping anything.
  if (hasInit && opts.initialImagePath && paths.length < MAX_CONTINUITY_ATTACHMENTS) {
    paths.push(opts.initialImagePath);
    roles.push('initial');
  } else if (hasInit) {
    omittedInitial = true;
  }
  if (hasSheet && opts.contactSheetPath && paths.length < MAX_CONTINUITY_ATTACHMENTS) {
    paths.push(opts.contactSheetPath);
    roles.push('contact_sheet');
  }
  if (hasStrip && opts.refStripPath && paths.length < MAX_CONTINUITY_ATTACHMENTS) {
    paths.push(opts.refStripPath);
    roles.push('ref_strip');
  }

  return { paths, roles, omittedInitial };
}

function formatRefLegend(refs: Array<{ tag: string; category?: string }>): string {
  return refs
    .map((r, i) => `panel ${i + 1}: ${r.tag.replace(/^@/, '')}${r.category ? ` (${r.category})` : ''}`)
    .join('; ');
}

/**
 * Extends `buildPreAnimateImagePrompt` (0 cr, BEFORE animating) with continuity checks against
 * the attached reference strip: exact apparent age, face/build, ships, places, objects, and
 * hands/objects not crossing ropes/rigging. Keeps all 7 points and `LUZ_VELA`/`RESUMEN`/`VEREDICTO`.
 */
export function buildContinuityPreAnimatePrompt(
  opts: PreAnimateImagePromptOptions & { refs?: Array<{ tag: string; category?: string }> }
): string {
  const base = buildPreAnimateImagePrompt(opts);
  const refs = (opts.refs || []).filter((r) => r && r.tag);
  if (refs.length === 0) return base;

  const refBlock = [
    '',
    `CONTINUIDAD CONTRA FICHAS CANÓNICAS (${formatRefLegend(refs)}):`,
    '- PERSONAS: compara SOLO cara, **edad aparente exacta** vs la ficha (no envejecida ni rejuvenecida), tono de piel, pelo/peluca/barba y complexión cuando el rostro es visible. Una hoja de 6 vistas = UNA sola persona. La ropa, el sombrero, el lugar y la luz mandan el prompt, NO la ficha. NO marques fallo si el personaje está de espaldas, muy lejos, a contraluz o solo salen sus manos.',
    '- BARCOS: comprueba tipo de barco, n.º de mástiles, tipo de velas, color de casco/velas, gobierno (caña de timón vs rueda) y bandera exacta de la fecha.',
    '- LUGARES/OBJETOS: comprueba arquitectura, luz y número exacto de piezas recurrentes.',
    '- MANOS Y CUERDAS: comprueba que manos u objetos sostenidos NO se crucen ni se fundan con cuerdas o jarcia antes de animar.',
    'Si falla claramente la identidad facial/edad, el barco o el cruce de manos con cuerdas, el VEREDICTO es ❌.',
  ].join('\n');

  const marker = '\nTermina exactamente con estas líneas';
  const at = base.indexOf(marker);
  if (at >= 0) {
    return `${base.slice(0, at)}${refBlock}${base.slice(at)}`;
  }
  return `${base}\n${refBlock}`;
}

/**
 * Post-animation continuity video review prompt (comparing 0–2 s, 3–5 s and 6–7 s against the
 * attached reference strip). Keeps `VEREDICTO:` as the second-to-last line (`at(-2)`).
 */
export function buildContinuityVideoReviewPrompt(opts: {
  sceneRequest: string;
  seconds: number;
  refs?: Array<{ tag: string; category?: string }>;
  localNotes?: string[];
  omittedInitial?: boolean;
}): string {
  const secs = Math.max(1, Math.round(opts.seconds || 8));
  const refs = (opts.refs || []).filter((r) => r && r.tag);
  const refLine = refs.length
    ? `Tira de fichas adjunta (${formatRefLegend(refs)}).`
    : 'Sin tira de fichas adjunta.';

  return [
    `Revisa este clip (${secs} s) de un documental histórico en los tres tramos: 0–2 s, 3–5 s y 6–7 s.`,
    refLine,
    opts.omittedInitial ? 'No se adjuntó la imagen inicial aparte: usa t=0 s / casilla 1 para decidir CAUSA: imagen.' : '',
    opts.localNotes?.length ? `Avisos automáticos locales: ${opts.localNotes.join(' ')}` : '',
    opts.sceneRequest ? `Escena pedida: «${opts.sceneRequest}»` : '',
    'Comprueba:',
    '1) IDENTIDAD Y CONTINUIDAD (0–2 s, 3–5 s, 6–7 s): si hay personas visibles con ficha, ¿conservan cara, edad aparente exacta, tono de piel, pelo/barba y complexión de su ficha en los tres tramos? (6 vistas = 1 sola persona; la ropa manda el prompt, NO la ficha; sin fallo si va de espaldas, lejos, a contraluz o solo manos). Cero clones.',
    '2) BARCOS, LUGARES Y OBJETOS: si hay ficha, ¿se mantienen tipo de barco, mástiles, velas, casco, bandera y número exacto de piezas/arquitectura sin mutar ni deslizarse?',
    '3) FÍSICA DE VIENTO Y MANOS: si hay banderas, gallardetes, velas o humo, ¿acompañan todos la misma dirección del viento? (nunca una bandera a izquierda y otra a derecha). Objetos en mano sin levitar, sin gestos modernos (ej. pulgar arriba).',
    '4) LUZ Y ANACRONISMOS: coherencia de día/noche (sin velas encendidas de día con ventana luminosa ni objetos modernos).',
    'Termina exactamente con estas cuatro líneas, en este orden:',
    'ARREGLO: instrucción concreta si es ❌ o ⚠️; si es ✅ escribe «ninguno».',
    'RESUMEN: una frase clara con el resultado.',
    'VEREDICTO: ✅ si está bien, ⚠️ si hay duda menor, ❌ si hay que rehacer.',
    'CAUSA: imagen si el fallo ya estaba en t=0 s, video si aparece con el movimiento, ninguna si no hay fallo.',
  ]
    .filter(Boolean)
    .join('\n');
}

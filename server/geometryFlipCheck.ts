/**
 * 3D topology / rigid-geometry flip check (0 cr, advisory-only `AVISO` mode).
 *
 * Validated by Video Auditor on Raydel's 12/30/2026 03:44 PM defect (`FE-003 v5 seg 19`:
 * «baranda que cambia de sitio al moverse la cámara»):
 * - Builds a compact ~90 KB 3-panel horizontal JPG strip (`START 0.3 s | MID 52 % | END -0.6 s`)
 *   under `taskpolicy -c utility` (< 0.5 s).
 * - Sends the strip to Gemini web (`HELIUM MEDIUM`, through the global 5 s spacer) with a blind
 *   3D-topology prompt comparing interior/exterior sides across rigid structures (railings, decks,
 *   walls, bridges, docks, corridors, windows).
 * - Advisory-only (`mode: 'warn-only'`, `blocked: false`): never hard-blocks or overrides verdicts.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const GEOMETRY_FLIP_MIN_SECONDS = 1.5;
export const GEOMETRY_FLIP_MAX_SECONDS = 25;

export interface GeometryFlipTimestamps {
  startSec: number;
  midSec: number;
  endSec: number;
}

export interface GeometryFlipStripResult {
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  stripPath?: string;
  timestamps?: GeometryFlipTimestamps;
  error?: string;
}

export type GeometryFlipVerdict = 'ok' | 'aviso' | 'fallo' | 'unknown';

export interface GeometryFlipParsed {
  ok: boolean;
  mode: 'warn-only';
  blocked: false;
  flagged: boolean;
  verdict: GeometryFlipVerdict;
  detail: string;
  warnings: string[];
  rawText: string;
}

const CAMERA_MOTION_RE =
  /\b(?:pan(?:s|ning)?|orbit(?:s|ing)?|track(?:s|ing)?|dolly|travelling|traveling|sweep(?:s|ing)?|rotat(?:e|es|ing)|arc(?:s|ing)?|camera\s+(?:mov(?:e|es|ing)|glid(?:e|es|ing)|turn(?:s|ing)?|shift(?:s|ing)?|circl(?:e|es|ing)|pan(?:s|ning)?|orbit(?:s|ing)?)|gira(?:ndo)?|mueve|movi[eé]ndose|recorre|desplaza|paneo|[oó]rbita|c[aá]mara\s+(?:se\s+mueve|gira|rodea|avanza|retrocede))\b/i;

const RIGID_STRUCTURE_RE =
  /\b(?:railing|railings|baranda|barandas|barandilla|balustrade|borda|gunwale|deck|cubierta|balcony|balc[oó]n|wall|walls|muro|muros|pared|paredes|bridge|puente|dock|muelle|pier|corridor|pasillo|stairs|staircase|escalera|escaleras|ship|ships|barco|barcos|vessel|parapet|cliff|window|ventana|facade|fachada|shipboard|stern|bow|proa|popa|porch|terrace|terraza|hallway|alley|callej[oó]n|archway|arco)\b/i;

/**
 * Decides whether a single-shot clip warrants the 3-panel 3D topology check:
 * - `force === true` -> always check
 * - `cameraTurn === true` -> check (camera orbits/turns around subject)
 * - Otherwise requires BOTH camera motion and rigid architectural/ship structures in the prompt text.
 */
export function shouldCheckGeometryFlip(
  text?: string,
  opts?: { cameraTurn?: boolean; force?: boolean }
): boolean {
  if (opts?.force === true) return true;
  if (opts?.cameraTurn === true) return true;
  const s = String(text || '').trim();
  if (!s) return false;
  return CAMERA_MOTION_RE.test(s) && RIGID_STRUCTURE_RE.test(s);
}

/**
 * Computes strictly increasing `[START 0.3 s, MID 52 %, END max(0.5, dur - 0.6)]` timestamps.
 * Returns `null` if the clip is shorter than `GEOMETRY_FLIP_MIN_SECONDS` (1.5 s) or longer than
 * `GEOMETRY_FLIP_MAX_SECONDS` (25 s — multi-scene edited videos are not single shots).
 */
export function computeGeometryFlipTimestamps(
  durationSec: number,
  opts?: { maxSeconds?: number }
): GeometryFlipTimestamps | null {
  const maxSec = opts?.maxSeconds ?? GEOMETRY_FLIP_MAX_SECONDS;
  if (!Number.isFinite(durationSec) || durationSec < GEOMETRY_FLIP_MIN_SECONDS || durationSec > maxSec) {
    return null;
  }
  const startSec = 0.3;
  const midSec = Number((durationSec * 0.52).toFixed(2));
  const endSec = Number(Math.max(0.5, durationSec - 0.6).toFixed(2));
  if (!(startSec < midSec && midSec < endSec)) return null;
  return { startSec, midSec, endSec };
}

/**
 * Safe ffmpeg argument list for the 3-panel horizontal strip (`START | MID | END`).
 * Uses `-protocol_whitelist file -f mov` on each input and preserves orientation:
 * - Vertical (9:16): 360x640 per panel -> 1080x640 strip (~90 KB, identical to validated prototype).
 * - Horizontal (16:9): 640x360 per panel -> 1920x360 strip.
 */
export function buildGeometryFlipStripArgs(
  inputPath: string,
  outJpgPath: string,
  durationSec: number,
  opts?: { maxSeconds?: number }
): { args: string[]; timestamps: GeometryFlipTimestamps } | null {
  const timestamps = computeGeometryFlipTimestamps(durationSec, opts);
  if (!timestamps) return null;
  const safeInput = ['-protocol_whitelist', 'file', '-f', 'mov'];
  const panelFilter =
    "scale='if(gte(iw,ih),640,360)':'if(gte(iw,ih),360,640)':force_original_aspect_ratio=decrease," +
    "pad='if(gte(iw,ih),640,360)':'if(gte(iw,ih),360,640)':(ow-iw)/2:(oh-ih)/2,setsar=1";
  const filterComplex =
    `[0:v]${panelFilter}[a];` +
    `[1:v]${panelFilter}[b];` +
    `[2:v]${panelFilter}[c];` +
    `[a][b][c]hstack=inputs=3[out]`;

  const args = [
    '-hide_banner',
    '-nostdin',
    '-y',
    '-threads',
    '1',
    '-ss',
    timestamps.startSec.toFixed(2),
    ...safeInput,
    '-i',
    inputPath,
    '-ss',
    timestamps.midSec.toFixed(2),
    ...safeInput,
    '-i',
    inputPath,
    '-ss',
    timestamps.endSec.toFixed(2),
    ...safeInput,
    '-i',
    inputPath,
    '-filter_complex',
    filterComplex,
    '-map',
    '[out]',
    '-frames:v',
    '1',
    '-q:v',
    '3',
    outJpgPath,
  ];
  return { args, timestamps };
}

/**
 * Generates the 3-panel JPG strip under `taskpolicy -c utility` (macOS) with process-group cleanup.
 * Never throws.
 */
export function createGeometryFlipStrip(
  ffmpegBin: string,
  videoPath: string,
  outJpgPath: string,
  durationSec: number,
  opts?: { timeoutMs?: number; shouldStop?: () => boolean; maxSeconds?: number }
): Promise<GeometryFlipStripResult> {
  const absIn = videoPath ? path.resolve(videoPath) : '';
  const absOut = outJpgPath ? path.resolve(outJpgPath) : '';
  if (!absIn || !fs.existsSync(absIn)) {
    return Promise.resolve({ ok: false, skipped: true, reason: 'missing_video', error: 'No se encontró el archivo de video.' });
  }
  const built = buildGeometryFlipStripArgs(absIn, absOut, durationSec, { maxSeconds: opts?.maxSeconds });
  if (!built) {
    return Promise.resolve({
      ok: false,
      skipped: true,
      reason: 'duration_out_of_range',
      error: `Duración fuera de rango para tira de topología (${Number.isFinite(durationSec) ? durationSec.toFixed(1) : '?'} s).`,
    });
  }

  const useTp = process.platform === 'darwin' && fs.existsSync('/usr/sbin/taskpolicy');
  const cmd = useTp ? '/usr/sbin/taskpolicy' : ffmpegBin;
  const cmdArgs = useTp ? ['-c', 'utility', ffmpegBin, ...built.args] : built.args;
  const timeoutMs = Math.max(5_000, opts?.timeoutMs ?? 25_000);

  return new Promise((resolve) => {
    let settled = false;
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(cmd, cmdArgs, {
        stdio: ['ignore', 'ignore', 'ignore'],
        detached: process.platform !== 'win32',
      });
    } catch (err: any) {
      resolve({ ok: false, error: `No se pudo lanzar ffmpeg: ${String(err?.message || err).slice(0, 120)}` });
      return;
    }

    const killGroup = () => {
      try {
        if (proc.pid && process.platform !== 'win32') {
          process.kill(-proc.pid, 'SIGKILL');
        } else {
          proc.kill('SIGKILL');
        }
      } catch {
        try {
          proc.kill('SIGKILL');
        } catch {}
      }
    };

    const finish = (res: GeometryFlipStripResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(stopPoll);
      resolve(res);
    };

    const timer = setTimeout(() => {
      killGroup();
      finish({ ok: false, error: `Tiempo agotado creando tira de topología (${Math.round(timeoutMs / 1000)} s).` });
    }, timeoutMs);

    const stopPoll = setInterval(() => {
      if (!opts?.shouldStop?.()) return;
      killGroup();
      finish({ ok: false, skipped: true, reason: 'cancelled', error: 'Cancelado.' });
    }, 300);

    proc.on('error', (err) => {
      finish({ ok: false, error: `Error de ffmpeg: ${String(err?.message || err).slice(0, 120)}` });
    });

    proc.on('close', (code) => {
      if (code !== 0) {
        finish({ ok: false, error: `ffmpeg salió con código ${code ?? '?'}.` });
        return;
      }
      try {
        const st = fs.statSync(absOut);
        if (!st.isFile() || st.size < 2048) {
          finish({ ok: false, error: 'La tira de topología quedó vacía.' });
          return;
        }
      } catch {
        finish({ ok: false, error: 'No se encontró la tira de topología generada.' });
        return;
      }
      finish({ ok: true, stripPath: absOut, timestamps: built.timestamps });
    });
  });
}

/**
 * Blind 3D-topology audit prompt for Gemini web (`HELIUM MEDIUM`).
 */
export function buildGeometryFlipPrompt(opts?: { clipLabel?: string; timestamps?: GeometryFlipTimestamps }): string {
  const tsLine = opts?.timestamps
    ? `PANEL 1 (IZQUIERDA) = inicio (${opts.timestamps.startSec.toFixed(1)} s), PANEL 2 (CENTRO) = medio (${opts.timestamps.midSec.toFixed(1)} s), PANEL 3 (DERECHA) = fin (${opts.timestamps.endSec.toFixed(1)} s).`
    : 'PANEL 1 (IZQUIERDA) = inicio, PANEL 2 (CENTRO) = medio, PANEL 3 (DERECHA) = fin.';
  const label = opts?.clipLabel ? ` del clip «${String(opts.clipLabel).replace(/\s+/g, ' ').trim().slice(0, 80)}»` : '';

  return [
    `Revisa la imagen adjunta: es una tira horizontal de 3 fotogramas consecutivos${label} de UNA MISMA TOMA continua.`,
    tsLine,
    'Tu única tarea es comprobar si la topología 3D de las estructuras rígidas (barandas, bordas de barco, cubiertas, paredes, muros, puentes, muelles, escaleras, pasillos, ventanas) es físicamente coherente entre los 3 paneles:',
    '1) Identifica en cada panel qué lado de la baranda, muro o borda tiene el exterior/agua/vacío y qué lado tiene el interior/cubierta/suelo/personas.',
    '2) Marca FALLO si ocurre una inversión topológica o transformación arquitectónica imposible: por ejemplo, si en el PANEL 1 el agua/vacío está a la izquierda y la cubierta/personas a la derecha, pero en el PANEL 2 o 3 el agua salta al lado derecho y la cubierta al izquierdo respecto a la misma baranda/chimenea; o si una baranda interior se convierte imposiblemente en el borde exterior del barco; o si un puntal/apoyo pasa del suelo al vacío sobre el mar.',
    '3) Marca OK si el movimiento de cámara (paneo, avance u órbita) cambia el ángulo de forma físicamente posible SIN invertir qué lado es interior y qué lado es exterior ni deformar estructuras rígidas.',
    '4) Marca AVISO solo si hay una ambigüedad menor de perspectiva que merezca revisión humana.',
    'Termina exactamente con estas dos líneas al final de tu respuesta (sin texto después):',
    'TOPOLOGIA: OK | AVISO | FALLO',
    'DETALLE: una sola frase concreta indicando qué lado tenía el agua/exterior y qué lado la cubierta/interior en cada panel si hay fallo o aviso, o «sin inversión topológica» si está OK.',
  ].join('\n');
}

/**
 * Parses Gemini web's 3D-topology answer into an advisory-only (`warn-only`) structured result.
 */
export function parseGeometryFlipAnswer(rawText: string): GeometryFlipParsed {
  const clean = String(rawText || '');
  const lines = clean
    .replace(/[*`]+/g, '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^[\s>|\-•·]+/, '').trim())
    .filter(Boolean);

  const seenVerdicts = new Set<Exclude<GeometryFlipVerdict, 'unknown'>>();
  let sawInvalidTopologia = false;
  let detail = '';

  for (const line of lines) {
    const mTop = line.match(/^TOPOLOG[IÍ]A\s*[:|]\s*(.+)$/i);
    if (mTop) {
      const val = mTop[1].trim().toUpperCase();
      // Require a single unambiguous verdict token (reject literal template echoes like "OK | AVISO | FALLO")
      if (/^(?:FALLO|FAIL)\.?$/.test(val)) seenVerdicts.add('fallo');
      else if (/^(?:AVISO|WARN(?:ING)?)\.?$/.test(val)) seenVerdicts.add('aviso');
      else if (/^(?:OK|PASS)\.?$/.test(val)) seenVerdicts.add('ok');
      else sawInvalidTopologia = true;
      continue;
    }
    const mDet = line.match(/^DETALLE\s*[:|]\s*(.+)$/i);
    if (mDet) {
      detail = mDet[1].replace(/\s+/g, ' ').trim().slice(0, 320);
    }
  }

  const verdict: GeometryFlipVerdict =
    !sawInvalidTopologia && seenVerdicts.size === 1 ? [...seenVerdicts][0] : 'unknown';

  const flagged = verdict === 'fallo' || verdict === 'aviso';
  const warnings: string[] = [];
  if (verdict === 'fallo') {
    warnings.push(
      `AVISO (topología 3D): posible inversión de geometría rígida al moverse la cámara${detail ? ` (${detail})` : ''}.`
    );
  } else if (verdict === 'aviso') {
    warnings.push(
      `AVISO (topología 3D): posible anomalía de perspectiva en estructura rígida${detail ? ` (${detail})` : ''}.`
    );
  } else if (verdict === 'unknown') {
    warnings.push(
      'AVISO (geometría sin comprobar): Gemini devolvió una respuesta de topología 3D indeterminada o incompleta.'
    );
  }

  return {
    ok: verdict !== 'unknown',
    mode: 'warn-only',
    blocked: false,
    flagged,
    verdict,
    detail,
    warnings,
    rawText: clean.slice(0, 4000),
  };
}

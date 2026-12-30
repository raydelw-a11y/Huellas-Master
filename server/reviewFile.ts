// A finished MP4 of a documentary, given to Gemini's review by hand (12/23/2026): which file may be reviewed, the light
// copy that is sent instead of it, and the question. The route and the turn with Gemini are in geminiProduction.ts.
//
// The clips of the production are reviewed as they are saved. A clip made elsewhere (a 4K montage) had to be uploaded to
// Gemini by hand. This only gives a verdict: nothing is written in the documentary's folder, no scene is linked to the
// file, and nothing is deleted but its own temporary copy.
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { isPortalClip, portalPlatesOf } from './portalClip';
import { agreeOnPeople, turnReviewNote } from './turnScenes';
import { cameraTurnOf } from '../src/utils/cameraTurns';
import { appendContinuityAddendumToPrompt } from './refCacheWiring';

/** What Gemini is given: never more than this. */
export const REVIEW_COPY_MAX_BYTES = 40 * 1000 * 1000;
/** One scene, not a whole documentary (a scene is 8-15 s; a hook block may reach a minute). */
export const REVIEW_MAX_SECONDS = 90;
/** The source file: a minute of 4K is under 1 GB. */
export const REVIEW_SOURCE_MAX_BYTES = 4 * 1000 * 1000 * 1000;

export interface ReviewFileCheck {
  ok: boolean;
  /** the file to open: the name the disk gives it */
  file: string;
  status: number;
  why: string;
}

const isInside = (child: string, parent: string) => child !== parent && child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

/**
 * May this file be reviewed? Only a real .mp4 inside THIS documentary's folder. `root` is the folder the server itself
 * found for the documentary (already kept inside 0YouTube), never one the caller names. No link anywhere between the
 * folder and the file, no «..», nothing decoded: the path is judged as it came and the file is opened by the name the
 * disk gives it.
 */
export function checkReviewFile(root: string, asked: unknown): ReviewFileCheck {
  const no = (status: number, why: string): ReviewFileCheck => ({ ok: false, file: '', status, why });
  try {
    if (typeof asked !== 'string' || !asked.trim()) return no(400, 'Falta el archivo.');
    if (asked.includes('\0')) return no(400, 'Esa ruta no es válida.');
    if (!path.isAbsolute(asked)) return no(400, 'Hace falta la ruta completa del archivo.');
    if (asked.split('/').some((part) => part === '..' || part === '.')) return no(400, 'Esa ruta no es válida.');
    if (!/\.mp4$/i.test(asked)) return no(400, 'Solo se revisan archivos .mp4.');
    if (!root || !path.isAbsolute(root)) return no(404, 'No se encontró la carpeta del documental en esta Mac.');
    const outside = 'El archivo no existe o no está en la carpeta de ese documental.';

    let realRoot = '';
    try {
      realRoot = fs.realpathSync.native(root);
    } catch {
      return no(404, 'No se encontró la carpeta del documental en esta Mac.');
    }
    // (a folder that holds several documentaries is not the folder of one)
    if (!fs.existsSync(path.join(realRoot, '05_Clips_Video'))) return no(404, 'La carpeta de ese documental no tiene 05_Clips_Video.');
    let real = '';
    try {
      real = fs.realpathSync.native(asked);
    } catch {
      // the same answer for a file that is not there and for one that is somewhere else: nobody learns what the disk holds
      return no(403, outside);
    }
    const nfc = (p: string) => p.normalize('NFC');
    if (!isInside(nfc(real), nfc(realRoot))) return no(403, outside);
    if (!/\.mp4$/i.test(real)) return no(400, 'Solo se revisan archivos .mp4.');
    // no link on the way, not even one that comes back inside: the path as asked is the documentary's folder (as the
    // server names it, or as the disk does) and the rest exactly as the disk has it. Accents may be written in two ways
    // and capitals differ from the disk's: compared as the disk compares them.
    const fold = (p: string) => nfc(p).toLowerCase();
    const tail = nfc(real).slice(nfc(realRoot).length);
    if (![root, realRoot].some((r) => fold(path.normalize(asked)) === fold(path.resolve(r) + tail))) return no(403, 'La ruta pasa por un enlace: usa la ruta real del archivo.');
    if (fs.lstatSync(asked).isSymbolicLink()) return no(403, 'La ruta pasa por un enlace: usa la ruta real del archivo.');

    const st = fs.lstatSync(real);
    if (!st.isFile()) return no(400, 'Eso no es un archivo de video.');
    // a second name of a file that may live anywhere else on the disk
    if (st.nlink > 1) return no(403, 'Ese archivo tiene otro nombre en el disco: copia el video a la carpeta del documental.');
    if (st.size < 20_000) return no(400, 'El archivo está vacío o a medias.');
    if (st.size > REVIEW_SOURCE_MAX_BYTES) return no(413, 'El archivo es demasiado grande para revisarlo como una escena.');
    // iCloud took the content away and left the name
    if (st.blocks === 0) return no(409, 'El video está en iCloud sin descargar: ábrelo una vez en el Finder y vuelve a pedirlo.');
    const head = Buffer.alloc(12);
    const fd = fs.openSync(real, 'r');
    try {
      fs.readSync(fd, head, 0, 12, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (head.toString('latin1', 4, 8) !== 'ftyp') return no(400, 'Eso no es un MP4 de verdad.');
    return { ok: true, file: real, status: 200, why: '' };
  } catch {
    return no(500, 'No se pudo comprobar el archivo.');
  }
}

// ---------------------------------------------------------------- the light copy
/**
 * The input is opened as an MP4 whatever is inside, and only from the disk: a text file named .mp4 can be a list that
 * makes ffmpeg open other files.
 */
const SAFE_INPUT = ['-protocol_whitelist', 'file', '-f', 'mov'];

/** ffmpeg's arguments for the copy: 1080p at most, 30 fps at most, no sound, under the size limit for its length. */
export function lightCopyArgs(input: string, out: string, seconds: number): string[] {
  const s = Math.min(REVIEW_MAX_SECONDS, Math.max(1, Number(seconds) || 10));
  // 85 % of the limit shared out over the length: the peaks and the container fit in the rest
  const kbps = Math.min(8000, Math.floor((REVIEW_COPY_MAX_BYTES * 8 * 0.85) / 1000 / s));
  return [
    '-hide_banner', '-nostdin', '-y',
    ...SAFE_INPUT, '-i', input,
    // the length its header says and no more: a file that holds hours under an 8 s header is not converted whole
    '-t', (s + 1).toFixed(2),
    '-map', '0:v:0', '-an', '-sn', '-dn', '-map_metadata', '-1',
    // never enlarged; standing videos keep their shape
    '-vf', "scale='if(gte(iw,ih),min(1920,iw),-2)':'if(gte(iw,ih),-2,min(1920,ih))',scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1",
    '-fpsmax', '30',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-maxrate', `${kbps}k`, '-bufsize', `${kbps}k`,
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-f', 'mp4', out,
  ];
}

const TASKPOLICY = '/usr/sbin/taskpolicy';

/** ffmpeg at the Mac's background priority, stopped at once when asked. Never throws. */
export function runInBackground(
  bin: string,
  args: string[],
  timeoutMs: number,
  shouldStop?: () => boolean
): Promise<{ code: number; stderr: string; stopped: boolean }> {
  return new Promise((resolve) => {
    const low = process.platform === 'darwin' && fs.existsSync(TASKPOLICY);
    const proc = low
      ? spawn(TASKPOLICY, ['-b', bin, ...args], { stdio: ['ignore', 'ignore', 'pipe'] })
      : spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let settled = false;
    const end = (code: number, stopped: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearInterval(stopTimer);
      resolve({ code, stderr, stopped });
    };
    const kill = () => {
      try {
        proc.kill('SIGKILL');
      } catch {}
    };
    const killTimer = setTimeout(() => {
      kill();
      end(124, false);
    }, timeoutMs);
    const stopTimer = setInterval(() => {
      if (!shouldStop?.()) return;
      kill();
      end(130, true);
    }, 500);
    // the beginning is what is read (the length, the first cut)
    proc.stderr?.on('data', (d) => {
      if (stderr.length < 200_000) stderr += String(d);
    });
    proc.on('error', () => end(127, false));
    proc.on('close', (code) => end(code ?? 1, false));
  });
}

/** Length of an MP4 in seconds, read from its header (0 = it could not be read). */
export async function mp4Seconds(ffmpeg: string, file: string): Promise<number> {
  const r = await runInBackground(ffmpeg, ['-hide_banner', '-nostdin', ...SAFE_INPUT, '-i', file], 60_000);
  const m = r.stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
}

// ---------------------------------------------------------------- the question
/** Is the verdict there, written the way parseReview reads it? Any other wording would be read as a ⚠️ or a ❌. */
export function hasVerdict(text: string): boolean {
  return /VEREDICTO[*_\s]*:[*_\s]*(✅|⚠|❌)/.test(String(text || ''));
}

const plain = (raw: unknown) => String(raw || '').replace(/@/g, '').replace(/\s+/g, ' ').trim();

/** What the scene asks for, in words, or '' when it has no prompt to compare with. `clean` is the production's own. */
export function sceneRequestOf(clip: any, clean: (raw: string) => string): string {
  if (isPortalClip(clip)) {
    const { a, b } = portalPlatesOf(clip);
    if (!a && !b) return '';
    const note = plain(clip?.vfxNote);
    return [
      a ? `Lugar de salida: «${plain(a)}»` : '',
      b ? `Lugar de llegada: «${plain(b)}»` : '',
      note ? `Movimiento pedido: «${note}»` : '',
    ]
      .filter(Boolean)
      .join(' ');
  }
  const turn = cameraTurnOf(clip);
  // (the page adds «no people present» to a video prompt that names nobody it knows: the other prompts of the scene tell)
  const [asked] = agreeOnPeople([clip?.videoPrompt, clip?.imagePrompt, clip?.endImagePrompt].map((t) => String(t || '')).filter((t, i) => t || i === 0));
  const body = plain(clean(asked || clip?.imagePrompt || '')).replace(/\s+(?:fix the name )?to Clip_?\d+[\w-]*$/i, '');
  return body ? `${turn ? `${turnReviewNote(turn)} ` : ''}Prompt de la escena: «${body}»` : '';
}

/** The same check as the production's clips, for a file of any length and without its initial image. */
export function fileReviewPrompt(o: {
  request: string;
  portal: boolean;
  turn?: boolean;
  seconds: number;
  frameTimes: number[];
  contactSheet?: boolean;
  localNotes?: string[];
  continuityRefs?: Array<{ tag: string; category?: string }>;
}): string {
  const secs = Math.max(1, Math.round(o.seconds));
  const useSheet = Boolean(o.contactSheet || o.frameTimes.length >= 9);
  const attachDesc = o.frameTimes.length
    ? useSheet
      ? ` y 1 hoja de contacto 4×4 (${o.frameTimes.length} fotogramas de izquierda a derecha y de arriba abajo en los segundos ${o.frameTimes.map((t) => t.toFixed(1)).join(', ')})`
      : ` y ${o.frameTimes.length} fotogramas sacados del video en los segundos ${o.frameTimes.map((t) => t.toFixed(1)).join(', ')}`
    : '';
  const hasStrip = Boolean(o.continuityRefs && o.continuityRefs.length > 0);
  const stripDesc = hasStrip ? ' y 1 tira de fichas de referencia' : '';
  const basePrompt = [
    `Revisa el video adjunto (una sola escena de ${secs} segundos, ya montada, para un documental histórico) contra lo que pide su escena.`,
    `Adjuntos, en este orden: el video${attachDesc}${stripDesc}. Es una copia ligera en 1080p sin sonido: no juzgues la nitidez ni la falta de audio.`,
    o.portal
      ? 'La escena es una transición «portal»: la cámara atraviesa un cristal, un espejo, un ojo, el agua o una cerradura y sale en otro lugar. El cambio de un lugar al otro en ese momento es lo que se busca, no un fallo. Juzga que el paso sea limpio (sin salto, sin cortes en negro, sin bordes ni costuras a la vista) y que cada lugar sea estable antes y después: dentro de un mismo lugar, cualquier objeto o persona que aparezca, desaparezca, cambie de forma o se duplique es un fallo ❌.'
      : o.turn
      ? 'Primero compara el PRIMER fotograma con el ÚLTIMO solo en el sujeto, su ropa y lo que lleva: si algo de eso aparece, desaparece, cambia de forma o se duplica, es un fallo ❌ (salvo el cambio físico que la escena pida expresamente, el cual debe mantenerse hasta el final sin deshacerse). El fondo y su gente cambian porque la cámara gira alrededor del sujeto: eso es lo que se busca.'
      : 'Primero, para cada toma (un corte de cámara empieza una toma nueva), escribe la lista de objetos y personas del PRIMER fotograma y la del ÚLTIMO, aplicando física irreversible y persistencia de daño: si la escena pide que algo se rompa, caiga, arda o dispare, ese cambio ES deseado pero DEBE permanecer roto/caído hasta el último fotograma (regenerarse intacto es ❌); cualquier objeto que aparezca o desaparezca sin causa física (p. ej. un objeto en la mano que se esfuma), se deforme o se duplique es ❌.',
    `Después escribe una línea que empiece por «Personas:» con cuántas personas se ven al principio, cuántas al final y cuántas pide la escena. Cuéntalas de una en una en los fotogramas: ${
      o.turn ? 'si alguien aparece junto al sujeto sin que la escena lo pida, o alguien aparece o desaparece de golpe en medio del cuadro' : 'si alguien desaparece o aparece sin que la escena lo pida'
    }, si hay personajes congelados como maniquíes cuando la escena pide acción viva, o si hay gemelos/clones con la misma cara, barba o ropa repetida entre personajes distintos, el VEREDICTO es ❌.`,
    ...(o.localNotes && o.localNotes.length ? [`Avisos automáticos locales: ${o.localNotes.join(' ')}`] : []),
    o.request,
    `1) Describe segundo a segundo, del 0 al ${secs}, lo que se ve.`,
    '2) Escribe una sola línea que empiece por «Objetos:» con cada objeto y persona importante y si en algún momento aparece, desaparece, cambia de forma, se regenera tras romperse, se deforma o se duplica. Fíjate sobre todo en las manos y en los objetos que alguien maneja.',
    '3) Comprueba que la acción, el movimiento vivo de las personas, el encuadre, la coherencia de luz/hora del día en ambos sentidos (sin luz de día entrando por ventana en escena nocturna de velas; y, solo como aviso por ahora, señala si aparece vela, farol, lámpara de aceite o antorcha encendida como luz de ambiente para alumbrar con llama, brasa o halo cálido en escena diurna/soleada/de ventana luminosa — vela/lámpara apagada o «unlit», fuego que pertenece a la acción como forja, hoguera, cañonazo, incendio o barco ardiendo, noche explícita o interior sin ventanas como calabozo, bodega o sótano = OK), el realismo físico e histórico (sin bolas de fuego/explosiones modernas irreales ni cielo/horizonte pegado al barco o sujeto) y la época coinciden con lo que pide la escena.',
    'Termina con estas cuatro líneas exactas, en este orden y al final de todo:',
    'ARREGLO: si el veredicto es ❌ o ⚠️, una instrucción concreta y breve de qué corregir al rehacer; si es ✅, escribe «ninguno».',
    'RESUMEN: una frase con lo más importante.',
    'VEREDICTO: ✅ si está bien, ⚠️ si hay un detalle menor que el usuario debe decidir, ❌ si hay que rehacerlo.',
    'CAUSA: imagen si el fallo ya se ve en el primer fotograma, video si aparece con el movimiento, ninguna si no hay fallo.',
  ].join('\n');
  return hasStrip ? appendContinuityAddendumToPrompt(basePrompt, o.continuityRefs || []) : basePrompt;
}

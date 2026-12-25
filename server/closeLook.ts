// The second look at a camera turn (12/25/2026): what is far away and the feet of who walks, enlarged, in a question of
// their own. Two white sailing boats, a motorboat with its wake and legs that crossed were in takes that Gemini and the
// user had already accepted: in the frames of the ordinary review they are a few pixels wide.
//
// It only looks while the file «lupa-encendida» is in the folder of the productions, and its question may be corrected
// without a restart in «pregunta-lupa.txt» of that same folder. Without that file, or with one that cannot be used, the
// text below is asked.
import fs from 'fs';
import path from 'path';

export const CLOSE_LOOK_ON = 'lupa-encendida';
export const CLOSE_LOOK_FILE = 'pregunta-lupa.txt';
/** The first year in which a far white hull, a chimney or a wire may be right. */
export const MODERN_FROM = 1850;

/**
 * The question. {ADJUNTOS}: what each file is; {EPOCA}: «hacia el año 1720» or «en la época de la escena»; {EJEMPLOS}: what
 * is wrong before MODERN_FROM, or nothing; {DONDE}: «cada una». A line that begins with [PIES] is only asked of who walks.
 * The last three lines, which the program reads, are always added by it.
 */
export const CLOSE_LOOK_QUESTION = [
  'Mira de cerca estas AMPLIACIONES de un clip de un documental histórico en el que la cámara gira alrededor de una persona. Son trozos del video agrandados: que se vean borrosos no es un fallo.',
  'Adjuntos, en este orden: {ADJUNTOS}.',
  'Escribe una sola línea que empiece por «FONDO:» con TODO lo que se ve lejos en {DONDE}, cosa por cosa: cada barco o vela (el color del casco y de las velas, si deja estela), cada casa, muro, poste, cable, luz o camino, y lo que hay pegado a las paredes. Es ❌ si algo de eso no existía {EPOCA}{EJEMPLOS}. Di qué es y dónde está.',
  // (what the user saw and nobody else had: «se le cruzan los pies al caminar»)
  '[PIES] Escribe otra sola línea que empiece por «PIES:». Sigue los dos pies fotograma a fotograma y di, paso a paso, qué pie avanza y dónde cae. Es ❌ si, visto de frente o de espaldas, el pie que avanza pasa por detrás o por delante de la otra pierna y cae al otro lado de ella; si las dos piernas se funden en una o se cambian de lado; si el pie de delante no es cada vez el otro; si aparece un tercer pie; o si la persona avanza deslizándose sin dar el paso. Que la otra pierna o la ropa tape un pie un momento no es un fallo.',
  'No juzgues nada más: ni la cámara, ni la luz, ni la calidad, ni la ropa.',
].join('\n');

/** The question as it is now in the folder of the productions, or the one of the program. */
export function closeLookQuestion(dir: string): string {
  try {
    const text = fs.readFileSync(path.join(dir, CLOSE_LOOK_FILE), 'utf8').replace(/\r/g, '').trim();
    if (text.length <= 8000 && text.includes('{ADJUNTOS}') && text.includes('«FONDO:»')) return text;
  } catch {}
  return CLOSE_LOOK_QUESTION;
}

const fill = (text: string, year: number, where: string, files = '') =>
  text
    .replace(/\{ADJUNTOS\}/g, files)
    .replace(/\{DONDE\}/g, where)
    .replace(/\{EPOCA\}/g, year > 0 ? `hacia el año ${year}` : 'en la época de la escena')
    .replace(/\{EJEMPLOS\}/g, year > 0 && year < MODERN_FROM ? ': un velero o una lancha de casco blanco, una estela de motor, una casa moderna, un poste, un cable, un foco, un enchufe, una antena, un avión' : '');

/** Its line about what is far away, for the question about the pictures of the scene. */
export const farQuestion = (year: number, where: string, question = CLOSE_LOOK_QUESTION): string =>
  fill(question.split('\n').find((l) => l.includes('«FONDO:»')) || '', year, where);

/**
 * The whole question, without its last three lines. `farAt`: the second of each moment, with its two halves in two files;
 * `feet`: how many files there are with the steps.
 */
export function closeLookLines(o: { farAt: number[]; feet: number; year: number; question?: string }): string {
  const far = o.farAt.length * 2;
  const at = o.farAt.map((t) => t.toFixed(1));
  const files = `1 a ${far} = lo que hay lejos (el horizonte, las paredes y el cielo) en ${
    at.length > 1 ? `los segundos ${at.slice(0, -1).join(', ')} y ${at[at.length - 1]}` : `el segundo ${at[0]}`
  }, dos imágenes por momento: primero la mitad izquierda del cuadro y luego la derecha${
    o.feet
      ? `; ${o.feet > 1 ? `${far + 1} a ${far + o.feet}` : far + 1} = los pies de quien camina en todo el clip, fotograma a fotograma, que se leen de izquierda a derecha y de arriba abajo`
      : ''
  }`;
  return fill(
    (o.question || CLOSE_LOOK_QUESTION)
      .split('\n')
      .filter((l) => o.feet || !l.startsWith('[PIES]'))
      .map((l) => l.replace(/^\[PIES\]\s*/, ''))
      .join('\n'),
    o.year,
    'cada una',
    files
  );
}

export interface Pieces {
  /** of a clip, two files for each moment: the left half of the frame and the right one */
  far: Array<{ t: number; file: string }>;
  feet: string[];
}

/**
 * Pieces of a picture, or of a clip of so many `seconds`, seen from closer. What is far away: of a picture, the left half of
 * the frame above and the right one below; of a clip, the two halves of four moments, each in a file of its own. With `feet`,
 * all the steps of who walks, twelve times a second, 48 in each file.
 */
export async function enlargedPieces(
  ffmpeg: string,
  file: string,
  outDir: string,
  stem: string,
  o: { seconds?: number; feet?: boolean },
  runFile: (bin: string, args: string[], timeoutMs?: number) => Promise<{ code: number; stderr: string }>
): Promise<Pieces> {
  const got: Pieces = { far: [], feet: [] };
  const there = (f: string) => fs.existsSync(f) && fs.statSync(f).size > 2000;
  const make = async (from: string[], filter: string, outs: string[], frames = 1) => {
    const maps = outs.flatMap((f, i) => ['-map', `[o${i}]`, '-frames:v', String(frames), '-q:v', '3', f]);
    return (await runFile(ffmpeg, ['-hide_banner', '-nostdin', '-y', '-threads', '2', ...from, '-i', file, '-filter_complex', filter, ...maps], 120000)).code === 0;
  };
  // the sky, the horizon and the walls: from the top to a little under the middle of the frame
  const left = '[0:v]crop=iw:ih*0.6:0:ih*0.04,split[a][b];[a]crop=iw/2:ih:0:0,scale=1440:-2:flags=lanczos';
  const right = '[b]crop=iw/2:ih:iw/2:0,scale=1440:-2:flags=lanczos';
  try {
    fs.mkdirSync(outDir, { recursive: true });
    const { seconds } = o;
    if (!seconds) {
      const f = path.join(outDir, `${stem}_lejos.jpg`);
      fs.rmSync(f, { force: true });
      if ((await make([], `${left}[l];${right}[r];[l][r]vstack[o0]`, [f])) && there(f)) got.far.push({ t: 0, file: f });
      return got;
    }
    for (const [i, k] of [0.08, 0.36, 0.64, 0.95].entries()) {
      const pair = ['izq', 'der'].map((side) => path.join(outDir, `${stem}_lejos${i}_${side}.jpg`));
      for (const f of pair) fs.rmSync(f, { force: true });
      const ok = await make(['-ss', (k * seconds).toFixed(2)], `${left}[o0];${right}[o1]`, pair);
      if (ok && pair.every(there)) got.far.push(...pair.map((f) => ({ t: k * seconds, file: f })));
      else for (const f of pair) fs.rmSync(f, { force: true });
    }
    if (o.feet) {
      // (a full turn lasts longer than two files hold at that pace: its steps are seen a little less often)
      const rate = Math.min(12, 96 / seconds);
      const files = Array.from({ length: Math.max(1, Math.ceil((seconds * rate) / 48 - 0.05)) }, (_, i) => path.join(outDir, `${stem}_pies${i + 1}.jpg`));
      for (const f of files) fs.rmSync(f, { force: true });
      const steps = `[0:v]fps=${rate.toFixed(3)},crop=iw*0.36:ih*0.34:iw*0.32:ih*0.66,scale=320:-2,tile=8x6:padding=4[o0]`;
      if (await make([], steps, [path.join(outDir, `${stem}_pies%d.jpg`)], files.length)) got.feet.push(...files.filter(there));
    }
  } catch {}
  return got;
}

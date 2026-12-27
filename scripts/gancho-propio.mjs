#!/usr/bin/env node
// Gancho con un video propio, hecho fuera de la app (el «mural» del Video 36 y los que vengan).
//
//   node scripts/gancho-propio.mjs <id del documental> <pedido.json> [--probar] [--reemplazar] [--datos <carpeta data>]
//
// El pedido (las rutas pueden ser relativas a su carpeta):
// {
//   "video": "Mural.mp4",               16:9; su sonido (si lo tiene) son los efectos, SIN la voz ni la música
//   "sonidoDelVideo": 1,                 0–1 (0 = mudo)
//   "voz": "voz.wav", "vozEmpiezaEn": 0.8,
//   "frases": [ { "desde": 0, "hasta": 3.2, "texto": "There is a page…" } ],   segundos dentro de la voz
//   "cancion": "musica.mp3",             sin ella suena la música provisional de la app
//   "musica": { "fromSec": 0, "volume": 1, "fadeInSec": 1, "fadeOutSec": 4 },
//   "subtitulosEnElVideo": true,         el video ya lleva sus frases escritas: la app no las escribe encima
//   "logoConBorde": true                 borde oscuro suave en el logo del canal durante el gancho (fondos claros)
// }
//
// Corta la voz en frases (así salen en el texto de los subtítulos y en los otros idiomas), copia todo a la carpeta del
// gancho y lo guarda con POST /api/hook-block/save. No toca los datos del documental. Si ya hay un gancho, se para:
// con --reemplazar guarda antes una copia de la carpeta. --probar lo comprueba todo sin escribir nada. Si algo falla a
// medias, deja la carpeta como estaba.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function isExecutableFile(p) {
  if (!p) return false;
  try {
    return fs.statSync(p).isFile() && (fs.accessSync(p, fs.constants.X_OK), true);
  } catch {
    return false;
  }
}

export function resolveFfmpegBin(candidates, envOverride = '', warn = (m) => console.warn(m)) {
  const override = String(envOverride || '').trim();
  if (override) {
    if (isExecutableFile(override)) return override;
    warn(`[gancho-propio] FFMPEG="${override}" no existe o no es ejecutable; buscando otra copia válida.`);
  }
  for (const c of candidates) {
    if (isExecutableFile(c)) return c;
  }
  return '';
}

const SCRIPT_FFMPEG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'ffmpeg-static', 'ffmpeg');
const CWD_FFMPEG = path.resolve(process.cwd(), 'node_modules', 'ffmpeg-static', 'ffmpeg');
const FFMPEG = resolveFfmpegBin([SCRIPT_FFMPEG, CWD_FFMPEG, '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'], process.env.FFMPEG) || 'ffmpeg';
const OWN_CLIP = 9001;
const MAX_SEC = 75;

export function wavOf(pcm, rate = 24000) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** Un trozo de la toma (24 kHz, mono, 16 bits) entre dos segundos. */
export const cutVoice = (take, from, to) => take.subarray(Math.round(from * 1000) * 48, Math.min(take.length - (take.length % 2), Math.round(to * 1000) * 48));

/** Comprueba el pedido y dice qué gancho sale de él. `durSec` es lo que dura el video y `voiceSec`, la toma de voz. */
export function planOwnHook(order, durSec, voiceSec = Infinity) {
  const bad = [];
  const n = (v, fb) => (Number.isFinite(Number(v)) ? Number(v) : fb);
  const total = Math.floor(durSec * 30) / 30;
  if (!(total > 3)) bad.push('el video dura menos de 3 segundos');
  if (total > MAX_SEC) bad.push(`el video dura ${total.toFixed(1)} s y un gancho no puede pasar de ${MAX_SEC}`);
  const start = Math.max(0, n(order.vozEmpiezaEn, 0));
  const lines = (Array.isArray(order.frases) ? order.frases : []).map((f, i) => {
    const from = n(f.desde, NaN), to = n(f.hasta, NaN), text = String(f.texto || '').replace(/\s+/g, ' ').trim();
    if (!text || !(to > from)) bad.push(`la frase ${i + 1} no tiene texto o sus segundos están mal`);
    if (from < 0 || to > voiceSec + 0.05) bad.push(`la frase ${i + 1} se sale de la toma de voz`);
    if (start + to > total + 0.05) bad.push(`la frase ${i + 1} acaba después del video`);
    return { from, to, text, startSec: start + from };
  });
  for (let i = 1; i < lines.length; i++) if (lines[i].from < lines[i - 1].to - 0.001) bad.push(`las frases ${i} y ${i + 1} se pisan`);
  if (lines.length === 0) bad.push('no hay frases de voz');
  if (!order.voz) bad.push('falta el archivo de voz');
  const m = order.musica || {};
  const hook = (keys) => ({
    version: 1,
    video: [{ id: 'v-propio', type: 'clip', clip: OWN_CLIP, fromSec: 0, durSec: total, speed: 1, volume: n(order.sonidoDelVideo, 1), act: 2 }],
    audio: [
      ...lines.map((l, i) => ({ id: `a-voz-${i + 1}`, kind: 'voice', startSec: l.startSec, volume: 1, text: l.text, voiceKey: keys[i], durSec: Number((l.to - l.from).toFixed(3)) })),
      { id: 'a-musica', kind: 'music', startSec: 0, volume: n(m.volume, 1), durSec: total, fromSec: n(m.fromSec, 0), fadeInSec: n(m.fadeInSec, 1), fadeOutSec: n(m.fadeOutSec, 4) },
    ],
    words: [],
    editedByHand: true,
    ...(order.subtitulosEnElVideo ? { captionsOff: true } : {}),
    ...(order.logoConBorde ? { logoEdge: true } : {}),
  });
  return { bad, total, lines, hook };
}

/** La carpeta data del servidor: la de la copia principal del repositorio, también si esto corre en un worktree. */
export function mainDataDir() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  try {
    const git = execFileSync('git', ['-C', here, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    if (path.basename(git) === '.git') return path.join(path.dirname(git), 'data');
  } catch {}
  return path.join(here, '..', 'data');
}

const SONG_EXTS = ['.mp3', '.m4a', '.wav'];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const args = process.argv.slice(2);
  const known = ['--probar', '--reemplazar', '--datos'];
  const strange = args.filter((a) => a.startsWith('--') && !known.includes(a));
  const flag = (f) => args.includes(f);
  const dataAt = args.indexOf('--datos');
  const [docId, orderFile, ...extra] = args.filter((a, i) => !a.startsWith('--') && (dataAt < 0 || i !== dataAt + 1));
  if (strange.length || extra.length || !docId || !/^[a-zA-Z0-9_-]+$/.test(docId) || !orderFile || (dataAt >= 0 && !args[dataAt + 1])) {
    if (strange.length || extra.length) console.error(`No entiendo: ${[...strange, ...extra].join(' ')}`);
    console.error('Uso: node scripts/gancho-propio.mjs <id del documental> <pedido.json> [--probar] [--reemplazar] [--datos <carpeta data>]');
    process.exit(3);
  }

  // Todo se comprueba antes de escribir nada
  const base = path.dirname(path.resolve(orderFile));
  const order = JSON.parse(fs.readFileSync(orderFile, 'utf8'));
  const at = (f) => (f ? path.resolve(base, f) : '');
  for (const k of ['video', 'voz']) if (!order[k]) throw new Error(`Falta «${k}» en el pedido.`);
  for (const k of ['video', 'voz', 'cancion']) if (order[k] && !fs.existsSync(at(order[k]))) throw new Error(`No está el archivo de «${k}»: ${at(order[k])}`);
  const songExt = order.cancion ? path.extname(order.cancion).toLowerCase() : '';
  if (order.cancion && !SONG_EXTS.includes(songExt)) throw new Error('La canción tiene que ser .mp3, .m4a o .wav');
  const probe = (() => { try { execFileSync(FFMPEG, ['-hide_banner', '-i', at(order.video)], { stdio: 'pipe' }); return ''; } catch (e) { return String(e.stderr || ''); } })();
  const d = probe.match(/Duration: (\d+):(\d+):([\d.]+)/);
  const size = probe.match(/Video:.*?(\d{3,5})x(\d{3,5})/);
  const durSec = d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0;
  // (la toma entera se convierte una sola vez y se corta en milisegundos justos: frases seguidas la rehacen sin costuras)
  const take = execFileSync(FFMPEG, ['-v', 'error', '-i', at(order.voz), '-ac', '1', '-ar', '24000', '-f', 's16le', '-'], { maxBuffer: 64 * 1024 * 1024 });
  const plan = planOwnHook(order, durSec, take.length / 48000);
  if (!size) plan.bad.push('no se lee la imagen del video');
  else if (Math.abs(Number(size[1]) / Number(size[2]) - 16 / 9) > 0.01) plan.bad.push(`el video es de ${size[1]}x${size[2]} y tiene que ser 16:9`);
  if (plan.bad.length) throw new Error(`El pedido no vale:\n  - ${plan.bad.join('\n  - ')}`);
  console.log(`Video ${size[1]}x${size[2]}, ${plan.total.toFixed(2)} s, ${plan.lines.length} frases, ${order.cancion ? 'canción propia' : 'música provisional'}`);

  const api = process.env.HUELLAS_API || 'http://localhost:4200';
  const ask = (q = '') => fetch(`${api}/api/hook-block?docId=${encodeURIComponent(docId)}${q}`).then((r) => r.json());
  const dataDir = path.resolve(dataAt >= 0 ? args[dataAt + 1] : mainDataDir());
  const dir = path.join(dataDir, 'hook-blocks', docId);
  const had = fs.existsSync(path.join(dir, 'gancho.json'));
  const seen = await ask();
  if (!seen?.ok) throw new Error(`El servidor no conoce ese documental: ${seen?.error || 'sin respuesta'}`);
  if (Boolean(seen.hook) !== had) throw new Error(`El servidor ${seen.hook ? 'tiene' : 'no tiene'} un gancho y en ${dir} ${had ? 'sí' : 'no'} lo hay: esa no es la carpeta que usa el servidor (--datos).`);
  if (had && !flag('--reemplazar') && !flag('--probar')) throw new Error(`Este documental ya tiene un gancho en ${dir}. Con --reemplazar se guarda una copia y se cambia.`);

  const voice = plan.lines.map((l) => cutVoice(take, l.from, l.to));
  const keys = voice.map((pcm, i) => `propia_${String(i + 1).padStart(2, '0')}_${crypto.createHash('sha1').update(pcm).digest('hex').slice(0, 10)}`);
  const hook = plan.hook(keys);
  if (flag('--probar')) {
    for (const p of hook.audio) if (p.kind === 'voice') console.log(`  ${p.startSec.toFixed(2)}–${(p.startSec + p.durSec).toFixed(2)}  ${p.text}`);
    console.log(`Prueba: no se ha escrito nada. Iría a ${dir}${had ? ' (ya hay un gancho: haría falta --reemplazar)' : ''}`);
    return;
  }

  // (con «_» delante, para que nadie lo tome por el gancho de otro documental; también si solo había una canción)
  const keep = fs.existsSync(dir) ? path.join(dataDir, 'hook-blocks', `_antes-${docId}-${Date.now()}`) : '';
  if (keep) {
    fs.cpSync(dir, keep, { recursive: true, preserveTimestamps: true });
    console.log(`Copia de lo que había: ${keep}`);
  }
  const written = [];
  const put = (name, write) => {
    const to = path.join(dir, name);
    const tmp = `${to}.copiando`;
    written.push(to, tmp);
    write(tmp);
    fs.renameSync(tmp, to);
  };
  try {
    fs.mkdirSync(path.join(dir, 'voz'), { recursive: true });
    put(`propio_${OWN_CLIP}.mp4`, (tmp) => fs.copyFileSync(at(order.video), tmp));
    voice.forEach((pcm, i) => put(path.join('voz', `${keys[i]}.wav`), (tmp) => fs.writeFileSync(tmp, wavOf(pcm))));
    // (la canción anterior se quita siempre: sin una nueva tiene que sonar la provisional, no la del gancho de antes)
    // (se copia antes de quitar nada: el pedido puede nombrar la misma canción que ya estaba en la carpeta)
    if (order.cancion) put(`musica${songExt}`, (tmp) => fs.copyFileSync(at(order.cancion), tmp));
    for (const e of SONG_EXTS) if (!order.cancion || e !== songExt) fs.rmSync(path.join(dir, `musica${e}`), { force: true });
    // El servidor tiene que ver este mismo archivo antes de cambiarle el gancho
    const st = fs.statSync(path.join(dir, `propio_${OWN_CLIP}.mp4`));
    const scene = ((await ask('&scenes=1'))?.scenes || []).find((s) => s.clip === OWN_CLIP);
    if (!scene || scene.v !== `${Math.round(st.mtimeMs)}-${st.size}`) throw new Error('El servidor no ve el video propio: o usa otra carpeta de datos, o su versión todavía no admite videos propios.');
    const saved = await fetch(`${api}/api/hook-block/save`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ docId, hook }) }).then((r) => r.json());
    if (!saved?.ok) throw new Error(`El servidor no guardó el gancho: ${saved?.error || 'sin respuesta'}`);
    if (!(Math.abs(Number(saved.durationSec) - plan.total) < 0.05)) throw new Error(`El servidor le da ${saved.durationSec} s en vez de ${plan.total.toFixed(2)}.`);
    console.log(`Guardado: ${saved.durationSec} s.`);
    console.log('Si el editor de este documental está abierto en alguna página, recárgala ya, antes de tocar nada: conserva el gancho anterior y podría volver a guardarlo.');
  } catch (e) {
    // Como estaba: la copia de antes, o sin lo que se acababa de poner
    if (keep) {
      // (se cambian de nombre, sin volver a copiar: con el disco lleno también funciona)
      const failed = path.join(dataDir, 'hook-blocks', `_fallido-${docId}-${Date.now()}`);
      fs.renameSync(dir, failed);
      fs.renameSync(keep, dir);
      fs.rmSync(failed, { recursive: true, force: true });
    } else {
      for (const f of [...written, path.join(dir, 'gancho.json')]) fs.rmSync(f, { force: true });
    }
    throw new Error(`${e?.message || e}\nTodo ha quedado como estaba.`);
  }

  // La copia pequeña de la vista previa: la página deja de pedirla a los 2–3 minutos, así que se espera aquí
  const until = Date.now() + Number(process.env.ESPERA_COPIA_MS || 12 * 60000);
  let ready = false;
  while (!ready && Date.now() < until) {
    const p = (await ask().catch(() => null))?.proxies;
    ready = Boolean(p && p.total > 0 && p.ready >= p.total);
    if (!ready) await wait(Math.min(5000, Math.max(50, until - Date.now())));
  }
  console.log(ready ? 'La vista previa está lista.' : 'La copia pequeña de la vista previa todavía se está haciendo.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(String(e?.message || e)); process.exit(1); });
}

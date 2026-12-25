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
//   "subtitulosEnElVideo": true          el video ya lleva sus frases escritas: la app no las escribe encima
// }
//
// Corta la voz en frases (así salen en el texto de los subtítulos y en los otros idiomas), copia todo a la carpeta del
// gancho y lo guarda con POST /api/hook-block/save. No toca los datos del documental. Si ya hay un gancho, se para:
// con --reemplazar guarda antes una copia de la carpeta. --probar lo comprueba todo sin escribir nada.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FFMPEG = process.env.FFMPEG || '/usr/local/bin/ffmpeg';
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

/** Comprueba el pedido y dice qué gancho sale de él. `durSec` es lo que dura el video. */
export function planOwnHook(order, durSec) {
  const bad = [];
  const n = (v, fb) => (Number.isFinite(Number(v)) ? Number(v) : fb);
  const total = Math.floor(durSec * 30) / 30;
  if (!(total > 3)) bad.push('el video dura menos de 3 segundos');
  if (total > MAX_SEC) bad.push(`el video dura ${total.toFixed(1)} s y un gancho no puede pasar de ${MAX_SEC}`);
  const start = n(order.vozEmpiezaEn, 0);
  const lines = (Array.isArray(order.frases) ? order.frases : []).map((f, i) => {
    const from = n(f.desde, NaN), to = n(f.hasta, NaN), text = String(f.texto || '').replace(/\s+/g, ' ').trim();
    if (!text || !(to > from)) bad.push(`la frase ${i + 1} no tiene texto o sus segundos están mal`);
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
  });
  return { bad, total, lines, hook };
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (f) => args.includes(f);
  const dataAt = args.indexOf('--datos');
  const [docId, orderFile] = args.filter((a, i) => !a.startsWith('--') && (dataAt < 0 || i !== dataAt + 1));
  if (!docId || !/^[a-zA-Z0-9_-]+$/.test(docId) || !orderFile) {
    console.error('Uso: node scripts/gancho-propio.mjs <id del documental> <pedido.json> [--probar] [--reemplazar]');
    process.exit(3);
  }
  const base = path.dirname(path.resolve(orderFile));
  const order = JSON.parse(fs.readFileSync(orderFile, 'utf8'));
  const at = (f) => (f ? path.resolve(base, f) : '');
  for (const k of ['video', 'voz', 'cancion']) if (order[k] && !fs.existsSync(at(order[k]))) throw new Error(`No está el archivo de «${k}»: ${at(order[k])}`);
  if (!order.video) throw new Error('Falta «video» en el pedido.');
  const probe = (() => { try { execFileSync(FFMPEG, ['-hide_banner', '-i', at(order.video)], { stdio: 'pipe' }); return ''; } catch (e) { return String(e.stderr || ''); } })();
  const d = probe.match(/Duration: (\d+):(\d+):([\d.]+)/);
  const size = probe.match(/Video:.*?(\d{3,5})x(\d{3,5})/);
  const durSec = d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0;
  const plan = planOwnHook(order, durSec);
  if (size && Math.abs(Number(size[1]) / Number(size[2]) - 16 / 9) > 0.01) plan.bad.push(`el video es de ${size[1]}x${size[2]} y tiene que ser 16:9`);
  if (plan.bad.length) throw new Error(`El pedido no vale:\n  - ${plan.bad.join('\n  - ')}`);
  console.log(`Video ${size ? `${size[1]}x${size[2]}` : '?'}, ${plan.total.toFixed(2)} s, ${plan.lines.length} frases, ${order.cancion ? 'canción propia' : 'música provisional'}`);

  const dataDir = path.resolve(dataAt >= 0 ? args[dataAt + 1] : path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data'));
  const dir = path.join(dataDir, 'hook-blocks', docId);
  const had = fs.existsSync(path.join(dir, 'gancho.json'));
  if (had && !flag('--reemplazar') && !flag('--probar')) throw new Error(`Este documental ya tiene un gancho en ${dir}. Con --reemplazar se guarda una copia y se cambia.`);
  const api = process.env.HUELLAS_API || 'http://localhost:4200';
  const seen = await fetch(`${api}/api/hook-block?docId=${encodeURIComponent(docId)}`).then((r) => r.json());
  if (!seen?.ok) throw new Error(`El servidor no conoce ese documental: ${seen?.error || 'sin respuesta'}`);

  // La voz, en frases
  // (la toma entera se convierte una sola vez y se corta en milisegundos justos: frases seguidas la rehacen sin costuras)
  const take = execFileSync(FFMPEG, ['-v', 'error', '-i', at(order.voz), '-ac', '1', '-ar', '24000', '-f', 's16le', '-'], { maxBuffer: 64 * 1024 * 1024 });
  const voice = plan.lines.map((l) => cutVoice(take, l.from, l.to));
  const keys = voice.map((pcm, i) => `propia_${String(i + 1).padStart(2, '0')}_${crypto.createHash('sha1').update(pcm).digest('hex').slice(0, 10)}`);
  const hook = plan.hook(keys);
  if (flag('--probar')) {
    for (const p of hook.audio) if (p.kind === 'voice') console.log(`  ${p.startSec.toFixed(2)}–${(p.startSec + p.durSec).toFixed(2)}  ${p.text}`);
    console.log(`Prueba: no se ha escrito nada. Iría a ${dir}${had ? ' (ya hay un gancho: haría falta --reemplazar)' : ''}`);
    return;
  }
  if (had) {
    const keep = `${dir}.antes-${Date.now()}`;
    fs.cpSync(dir, keep, { recursive: true });
    console.log(`Copia del gancho anterior: ${keep}`);
  }
  fs.mkdirSync(path.join(dir, 'voz'), { recursive: true });
  const put = (from, name) => {
    const tmp = path.join(dir, `${name}.copiando`);
    fs.copyFileSync(from, tmp);
    fs.renameSync(tmp, path.join(dir, name));
  };
  put(at(order.video), `propio_${OWN_CLIP}.mp4`);
  voice.forEach((pcm, i) => fs.writeFileSync(path.join(dir, 'voz', `${keys[i]}.wav`), wavOf(pcm)));
  if (order.cancion) {
    const ext = path.extname(order.cancion).toLowerCase();
    if (!['.mp3', '.m4a', '.wav'].includes(ext)) throw new Error('La canción tiene que ser .mp3, .m4a o .wav');
    for (const e of ['.mp3', '.m4a', '.wav']) fs.rmSync(path.join(dir, `musica${e}`), { force: true });
    put(at(order.cancion), `musica${ext}`);
  }
  const saved = await fetch(`${api}/api/hook-block/save`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ docId, hook }) }).then((r) => r.json());
  if (!saved?.ok) throw new Error(`El servidor no guardó el gancho: ${saved?.error || 'sin respuesta'}`);
  if (!(Math.abs(Number(saved.durationSec) - plan.total) < 0.05)) {
    throw new Error(`Guardado, pero el servidor le da ${saved.durationSec} s en vez de ${plan.total.toFixed(2)}: ese servidor todavía no admite videos propios.`);
  }
  console.log(`Guardado: ${saved.durationSec} s. Copias pequeñas para la vista previa: ${saved.proxies?.ready ?? 0} de ${saved.proxies?.total ?? 0} (se hacen solas).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(String(e?.message || e)); process.exit(1); });
}

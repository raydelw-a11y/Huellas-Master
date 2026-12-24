// Puts together the clip of a «portal» scene (CINEMA_DIRECTION_V2) from its two still plates: the camera goes through the
// opening of plate A and comes out in plate B. The same montage the automatic production makes (server/portalClip.ts),
// for a scene whose plates were made by hand.
//
//   npx tsx scripts/portal-clip.ts --a <Placa A> --b <Placa B> --out <clip.mp4> [--type GLASS_PASS] [--seconds 8] [--vertical] [--draft]
//   npx tsx scripts/portal-clip.ts --a <Placa A> --b <Placa B> --sheet <hoja.jpg> [--type GLASS_PASS] [--seconds 8] [--vertical]
//
// --type: GLASS_PASS | MIRROR_PASS | EYE_PORTAL | WATER_BREACH | KEYHOLE_PASS (without it, a plain opening).
// --sheet: twelve moments of the clip in one picture, in seconds, to judge it before making it.
// --draft: a small, quick version of the clip, only to look at.
// Save the clip in the documentary's 05_Clips_Video as «NN_Portal_Local_<words>.mp4» (NN = the scene number) and the
// page takes it as that scene's clip. It runs in background priority and takes a few minutes.
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { portalRendererPath, renderPortalClip } from '../server/portalClip';

function arg(name: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? String(process.argv[i + 1] || '') : '';
}
const has = (name: string) => process.argv.includes(`--${name}`);

function ffmpegBin(): string {
  const local = path.join(process.cwd(), 'node_modules', 'ffmpeg-static', 'ffmpeg');
  for (const c of [local, '/usr/local/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg']) if (fs.existsSync(c)) return c;
  return 'ffmpeg';
}

async function main() {
  const plateA = arg('a');
  const plateB = arg('b');
  const out = arg('out');
  const sheet = arg('sheet');
  if (!plateA || !plateB || (!out && !sheet)) {
    console.error('Uso: npx tsx scripts/portal-clip.ts --a <Placa A> --b <Placa B> (--out <clip.mp4> [--draft] | --sheet <hoja.jpg>) [--type TIPO] [--seconds 8] [--vertical]');
    process.exit(2);
  }
  const options = {
    plateA: path.resolve(plateA),
    plateB: path.resolve(plateB),
    portalType: arg('type'),
    durationSec: Number(arg('seconds')) || 8,
    aspect: has('vertical') ? ('9:16' as const) : ('16:9' as const),
  };
  const target = path.resolve(sheet || out);
  if (fs.existsSync(target)) {
    console.error(`Ya existe ${target}: bórralo o elige otro nombre.`);
    process.exit(2);
  }
  if (sheet) {
    const order = [process.execPath, portalRendererPath(), JSON.stringify({ ...options, sheet: target, ffmpeg: ffmpegBin() })];
    if (process.platform === 'darwin') order.unshift('/usr/sbin/taskpolicy', '-b');
    const r = spawnSync(order[0], order.slice(1), { stdio: 'inherit' });
    process.exit(r.status ?? 1);
  }
  const t0 = Date.now();
  const made = await renderPortalClip(ffmpegBin(), { ...options, out: target }, { draft: has('draft') });
  if (!made.ok || !made.file || !made.info) {
    console.error(`No se pudo montar el portal: ${made.error || 'no terminó'}`);
    process.exit(1);
  }
  const mb = (fs.statSync(made.file).size / 1024 / 1024).toFixed(1);
  console.log(`Portal montado en ${Math.round((Date.now() - t0) / 1000)} s: ${made.file} (${mb} MB, ${made.info.durationSec} s, ${made.info.opening}, se cruza en el segundo ${made.info.crossAt}).`);
}

main().catch((e) => {
  console.error(String(e?.stack || e).slice(0, 600));
  process.exit(1);
});

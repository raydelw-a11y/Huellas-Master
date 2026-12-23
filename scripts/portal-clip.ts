// Puts together the clip of a «portal» scene (CINEMA_DIRECTION_V2) from its two still plates, with ffmpeg.
// The same montage the automatic production makes (server/portalClip.ts), for a scene whose plates were made by hand.
//
//   npx tsx scripts/portal-clip.ts --a <Placa A> --b <Placa B> --out <clip.mp4> [--type GLASS_PASS] [--seconds 8] [--vertical] [--plan]
//
// --type: GLASS_PASS | MIRROR_PASS | EYE_PORTAL | WATER_BREACH | KEYHOLE_PASS (without it, a plain crossing).
// --plan: prints the ffmpeg order and makes nothing.
// Save the clip in the documentary's 05_Clips_Video as «NN_Portal_Local_<words>.mp4» (NN = the scene number) and the
// page takes it as that scene's clip. It is heavy for a minute or two: on this Mac run it with /usr/sbin/taskpolicy -b.
import fs from 'fs';
import path from 'path';
import { planPortalClip, renderPortalClip } from '../server/portalClip';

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
  if (!plateA || !plateB || !out) {
    console.error('Uso: npx tsx scripts/portal-clip.ts --a <Placa A> --b <Placa B> --out <clip.mp4> [--type TIPO] [--seconds 8] [--vertical] [--plan]');
    process.exit(2);
  }
  const options = {
    plateA: path.resolve(plateA),
    plateB: path.resolve(plateB),
    out: path.resolve(out),
    portalType: arg('type'),
    durationSec: Number(arg('seconds')) || 8,
    aspect: has('vertical') ? ('9:16' as const) : ('16:9' as const),
  };
  if (has('plan')) {
    const plan = planPortalClip(options);
    console.log(JSON.stringify({ ...plan, args: undefined }, null, 2));
    console.log([ffmpegBin(), ...plan.args.map((a) => (/[\s;'\[\]()]/.test(a) ? JSON.stringify(a) : a))].join(' '));
    return;
  }
  if (fs.existsSync(options.out)) {
    console.error(`Ya existe ${options.out}: bórralo o elige otro nombre.`);
    process.exit(2);
  }
  const t0 = Date.now();
  const made = await renderPortalClip(ffmpegBin(), options);
  if (!made.ok || !made.file || !made.plan) {
    console.error(`No se pudo montar el portal: ${made.error || 'ffmpeg no terminó'}`);
    process.exit(1);
  }
  const mb = (fs.statSync(made.file).size / 1024 / 1024).toFixed(1);
  console.log(`Portal montado en ${Math.round((Date.now() - t0) / 1000)} s: ${made.file} (${mb} MB, ${made.plan.durationSec} s, cruce «${made.plan.transition}» en el segundo ${made.plan.crossAt}).`);
}

main().catch((e) => {
  console.error(String(e?.stack || e).slice(0, 600));
  process.exit(1);
});

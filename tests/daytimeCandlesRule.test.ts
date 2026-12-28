import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildPreAnimateImagePrompt, parsePreAnimateImageReview } from '../server/clipReviewTools';
import { imageReviewPrompt, reviewPromptFor } from '../server/geminiProduction';
import { fileReviewPrompt } from '../server/reviewFile';

const readRepoFile = (rel: string) => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');

test('shotCatalogue DOCUMENT defaults to natural window daylight instead of forcing candlelight', () => {
  const src = readRepoFile('src/utils/shotCatalogue.ts');
  const match = src.match(/DOCUMENT:\s*\n?\s*('[\s\S]*?'),/);
  assert.ok(match, 'DOCUMENT entry must exist in shotCatalogue.ts');
  const desc = match[1];
  assert.ok(!/on a desk by candlelight/i.test(desc), 'must not unconditionally force "by candlelight"');
  assert.match(desc, /natural window daylight/i);
  assert.match(desc, /no lit candles/i);
  assert.match(desc, /nighttime or a windowless interior/i);
});

test('PromptGenerator.jsx clarifies period interiors are not dark by default', () => {
  const src = readRepoFile('src/components/PromptGenerator.jsx');
  assert.match(src, /Un interior de época NO es oscuro por defecto/i);
  assert.match(src, /Intimidad y Oscuridad \(NO usar por defecto en interiores de época\)/i);
  assert.match(src, /windowless interior, zero windows, zero daylight/i);
  assert.match(src, /de día, ambient daylight \/ luz natural de ventana sin velas ni faroles encendidos/i);
  assert.match(src, /de día, luz natural de ventana con velas\/faroles apagados o ninguno/i);
  assert.doesNotMatch(src, /Intimidad y Oscuridad: Torchlight, candlelight, oil lamp, gaslight\. Esenciales para interiores de época\./);
});

test('cloudSync.ts enforces explicit DAY / NIGHT / WINDOWLESS rules across thumbnail, Stage 6 location refs, and Stage 8', () => {
  const src = readRepoFile('src/utils/cloudSync.ts');
  assert.match(src, /daytime interiors are NOT dark by default/i);
  assert.match(src, /ONE explicit lighting state in English — DAY = natural window daylight/i);
  assert.match(src, /MANDATORY INTERIOR LIGHTING & TIME-OF-DAY RULE/);
  assert.match(src, /EVERY interior Image NN, Image NN_END, Clip NN, and location @Reference MUST declare ONE lighting state/);
  assert.match(src, /ZERO lit candles, lanterns, oil lamps, or torches/);
  assert.match(src, /unlit/);
  assert.match(src, /closed wooden shutters beyond any window, ZERO daylight in BOTH the image prompt \(Image NN \/ Image NN_END\) and the video prompt \(Clip NN\)/);
  assert.match(src, /windowless interior, zero windows, zero daylight/);
  assert.match(src, /vague standalone "dusk", "shadowed", or "candlelit"/i);
});

test('buildPreAnimateImagePrompt includes imagePrompt lighting cues alongside videoPrompt and asks bidirectional point 7', () => {
  const prompt = buildPreAnimateImagePrompt({
    imagePrompt: 'Interior of @Parish_Desk_1721 in DAY natural window daylight, unlit brass candlestick.',
    videoPrompt: 'Slow dolly push-in on @Governor_1721 writing with a quill.',
    narration: 'Durante la mañana redactó la carta.',
    hasPrevFrame: false,
  });
  assert.ok(prompt.includes('Slow dolly push-in on Governor_1721 writing with a quill.'));
  assert.ok(prompt.includes('Interior of Parish_Desk_1721 in DAY natural window daylight, unlit brass candlestick.'));
  assert.ok(!prompt.includes('@'), 'must strip @ from both prompts');
  assert.match(prompt, /7\) LUZ \(solo aviso, bidireccional\)/);
  assert.match(prompt, /vela, farol, lámpara de aceite o antorcha encendida/i);
  assert.match(prompt, /apagada o «unlit» = OK/i);
  assert.match(prompt, /calabozo, bodega de barco o sótano = OK/i);
  assert.match(prompt, /luz de día fuerte por ventana en una escena nocturna con vela encendida/i);
  assert.match(prompt, /LUZ_VELA:\s*OK\s*\|\s*FAIL/);

  const onlyImg = buildPreAnimateImagePrompt({
    imagePrompt: 'Fallback @Prop image in daylight',
    hasPrevFrame: false,
  });
  assert.ok(onlyImg.includes('Fallback Prop image in daylight'));
  assert.ok(!onlyImg.includes('Prompt de la imagen inicial (luz/hora esperada):'), 'must not duplicate imagePrompt when videoPrompt is empty');
});

test('parsePreAnimateImageReview parses LUZ_VELA OK / FAIL and omits key when absent', () => {
  assert.deepEqual(parsePreAnimateImageReview('LUZ_VELA: OK\nRESUMEN: Todo bien.\nVEREDICTO: ✅'), {
    verdict: 'ok',
    summary: 'Todo bien.',
    luzVela: 'ok',
  });
  assert.deepEqual(parsePreAnimateImageReview('**LUZ_VELA:** FAIL\nRESUMEN: Vela encendida de día.\nVEREDICTO: ⚠️'), {
    verdict: 'warn',
    summary: 'Vela encendida de día.',
    luzVela: 'fail',
  });
  const missing = parsePreAnimateImageReview('RESUMEN: Sin línea de luz.\nVEREDICTO: ✅');
  assert.deepEqual(missing, { verdict: 'ok', summary: 'Sin línea de luz.' });
  assert.ok(!('luzVela' in missing), 'must omit luzVela when absent for backward compatibility');

  const echoed = parsePreAnimateImageReview('LUZ_VELA: OK | FAIL\nRESUMEN: Eco literal.\nVEREDICTO: ✅');
  assert.equal(echoed.luzVela, undefined);
});

test('geminiProduction.ts and reviewFile.ts stay warn-only, preserve peekDoc count (4), and mirror bidirectional check', () => {
  const gpSrc = readRepoFile('server/geminiProduction.ts');
  const peekMatches = gpSrc.match(/\bpeekDoc\(/g) || [];
  assert.equal(peekMatches.length, 4, 'peekDoc( count in server/geminiProduction.ts must stay strictly 4');
  assert.match(gpSrc, /export function buildNonBlockingPreAnimateResult[\s\S]{0,400}mode:\s*'warn-only'[\s\S]{0,80}blocked:\s*false/);

  const imgP = imageReviewPrompt({
    what: 'el primer fotograma',
    imagePrompt: 'Desk by sunlit window.',
    videoPrompt: 'Hand writes a letter.',
    refNames: [],
  });
  assert.match(imgP, /\d+\) Coherencia de iluminación, hora del día y realismo histórico/);
  assert.match(imgP, /solo como aviso por ahora/i);
  assert.match(imgP, /apagada o «unlit» = OK/i);
  assert.match(imgP, /calabozo, bodega o sótano = OK/i);
  assert.match(imgP, /nada de luz de día entrando por una ventana en una escena nocturna a la luz de velas/i);
  const imgLines = imgP.trim().split('\n');
  assert.ok(imgLines.at(-4)!.startsWith('ARREGLO:'));
  assert.ok(imgLines.at(-2)!.startsWith('VEREDICTO:'));
  assert.ok(imgLines.at(-1)!.startsWith('CAUSA:'));

  const revP = reviewPromptFor(
    { clipNumber: 1, videoPrompt: 'Desk by sunlit window.' },
    [0, 2, 4, 6, 8],
    { durationSec: 8, contactSheet: true }
  );
  assert.match(revP, /luz de día entrando por una ventana en escena nocturna de velas/i);
  assert.match(revP, /solo como aviso por ahora/i);
  assert.match(revP, /calabozo, bodega o sótano = OK/i);
  const revLines = revP.trim().split('\n');
  assert.ok(revLines.at(-4)!.startsWith('ARREGLO:'));
  assert.ok(revLines.at(-2)!.startsWith('VEREDICTO:'));
  assert.ok(revLines.at(-1)!.startsWith('CAUSA:'));

  const fileP = fileReviewPrompt({
    request: 'Prompt de la escena: «Escritorio junto a la ventana.»',
    portal: false,
    seconds: 8,
    frameTimes: [0, 2, 4, 6, 8],
    contactSheet: true,
  });
  assert.match(fileP, /sin luz de día entrando por ventana en escena nocturna de velas/i);
  assert.match(fileP, /solo como aviso por ahora/i);
  assert.match(fileP, /calabozo, bodega o sótano = OK/i);
  const fileLines = fileP.trim().split('\n');
  assert.ok(fileLines.at(-4)!.startsWith('ARREGLO:'));
  assert.ok(fileLines.at(-2)!.startsWith('VEREDICTO:'));
  assert.ok(fileLines.at(-1)!.startsWith('CAUSA:'));
});

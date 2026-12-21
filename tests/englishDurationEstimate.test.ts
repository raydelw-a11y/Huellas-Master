// Calibrated English narration pace (Video 36, 12/21/2026): 108 written WPM net (1.80 w/s),
// keeping Spanish at 147 WPM (2.45 w/s). Run: npx tsx --test tests/englishDurationEstimate.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import {
  CALIBRATED_TTS_WORDS_PER_MINUTE,
  CALIBRATED_TTS_WORDS_PER_MINUTE_EN,
  CALIBRATED_TTS_WORDS_PER_SEC,
  ttsWordsPerMinuteFor,
  ttsWordsPerSecFor,
  computeCalibratedVoiceoverBudget,
  autoFitVoiceoverScriptToDuration,
} from '../src/utils/smartParsers';
import { STAGE1_PASO2_EXPAND_STAGE, STAGE1_PASO3_STAGE } from '../src/utils/stage1Proposals';

register('./sync/assetStubHooks.mjs', import.meta.url);
if (!(globalThis as any).localStorage) {
  const mem = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => (mem.has(k) ? mem.get(k)! : null),
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
    clear: () => void mem.clear(),
    key: (i: number) => Array.from(mem.keys())[i] ?? null,
    get length() {
      return mem.size;
    },
  };
}
if (!(globalThis as any).window) (globalThis as any).window = globalThis;
if (!(globalThis as any).location) {
  (globalThis as any).location = {
    hostname: 'localhost',
    origin: 'http://localhost:4200',
    protocol: 'http:',
    host: 'localhost:4200',
    href: 'http://localhost:4200/',
    pathname: '/',
    search: '',
    hash: '',
  };
}

test('English and Spanish calibrated WPM constants and language dispatch', () => {
  assert.equal(CALIBRATED_TTS_WORDS_PER_MINUTE, 147);
  assert.equal(CALIBRATED_TTS_WORDS_PER_SEC, 147 / 60);
  assert.equal(CALIBRATED_TTS_WORDS_PER_MINUTE_EN, 108);

  assert.equal(ttsWordsPerMinuteFor({ primaryLanguage: 'en' }), 108);
  assert.equal(ttsWordsPerSecFor({ primaryLanguage: 'en' }), 1.8);

  // Spanish and absent/null doc stay unchanged at 147 WPM
  assert.equal(ttsWordsPerMinuteFor({ primaryLanguage: 'es' }), 147);
  assert.equal(ttsWordsPerMinuteFor({}), 147);
  assert.equal(ttsWordsPerMinuteFor(null), 147);
  assert.equal(ttsWordsPerMinuteFor(undefined), 147);
  assert.equal(ttsWordsPerSecFor({ primaryLanguage: 'es' }), 2.45);
});

test('Video 36 empirical match: 5,485 written words + 38 s explicit pauses estimates 51:25 (3085 s)', () => {
  const wpsEn = ttsWordsPerSecFor({ primaryLanguage: 'en' });
  const estimatedAudioSec = Math.round(5485 / wpsEn) + 38;
  assert.ok(
    Math.abs(estimatedAudioSec - 3085.45) <= 2,
    `expected ~3085 s for Video 36, got ${estimatedAudioSec} s`
  );
});

test('computeCalibratedVoiceoverBudget produces realistic English word budgets and handles edge cases', () => {
  const wpsEn = ttsWordsPerSecFor({ primaryLanguage: 'en' });
  const wpsEs = ttsWordsPerSecFor({ primaryLanguage: 'es' });

  // 40-minute English documentary (16s entry, 8s outro, default 45s explicit pauses -> 2331s net)
  const b40En = computeCalibratedVoiceoverBudget(2400, 16, 8, undefined, wpsEn);
  assert.equal(b40En.netSpeechSec, 2331);
  assert.equal(b40En.targetWords, Math.round(2331 * 1.8)); // 4196
  assert.equal(b40En.minWords, Math.round(4196 * 0.92));
  assert.equal(b40En.maxWords, Math.round(4196 * 1.06));

  // Spanish 40-minute documentary keeps the 147 WPM budget
  const b40Es = computeCalibratedVoiceoverBudget(2400, 16, 8, undefined, wpsEs);
  assert.equal(b40Es.targetWords, Math.round(2331 * 2.45));
  assert.ok(b40En.targetWords < b40Es.targetWords);

  // Explicit 0s pause override and degenerate inputs clamp cleanly
  const bZeroPause = computeCalibratedVoiceoverBudget(600, 0, 0, 0, wpsEn);
  assert.equal(bZeroPause.estPauseSec, 0);
  assert.equal(bZeroPause.netSpeechSec, 600);
  assert.equal(bZeroPause.targetWords, 1080);

  const bBadRate = computeCalibratedVoiceoverBudget(600, 0, 0, 0, 0);
  assert.equal(bBadRate.targetWords, Math.round(600 * CALIBRATED_TTS_WORDS_PER_SEC));

  const bTiny = computeCalibratedVoiceoverBudget(-10, 0, 0, 0, wpsEn);
  assert.equal(bTiny.totalDurationSec, 900);
});

test('autoFitVoiceoverScriptToDuration trims oversized English scripts to the 108 WPM budget while leaving Spanish intact', () => {
  // Build a ~2,000-word multi-paragraph script: fits a 15-min Spanish doc (max ~2,226 w), exceeds a 15-min English doc (max ~1,636 w)
  const makePara = (idx: number) =>
    Array.from(
      { length: 8 },
      (_, s) => `In paragraph ${idx} sentence ${s}, archival records describe daily maritime trade and harbor logistics across the colonial Atlantic coast.`
    ).join(' ');
  const script = [
    '1720, Kingston, Jamaica. A single parish ledger hides two vanished lives. [pausa: 1.5s]',
    'In the next few minutes you will trace every court record. Every story leaves a trace. Here, we follow its trail. [pausa: 2s]',
    ...Array.from({ length: 12 }, (_, i) => makePara(i + 1)),
    'Let us know in the comments what stood out most. Every story leaves a trace. Here, we follow its trail.',
  ].join('\n\n');

  const countWords = (s: string) => s.replace(/\[[^\]]*\]/g, ' ').trim().split(/\s+/).filter(Boolean).length;
  const origWords = countWords(script);
  assert.ok(origWords > 1750 && origWords < 2150, `fixture expected ~1950 words, got ${origWords}`);

  const fittedEs = autoFitVoiceoverScriptToDuration(
    script,
    {
      primaryLanguage: 'es',
      targetDurationSeconds: 900,
    },
    { allowTrim: true }
  );
  assert.equal(countWords(fittedEs), origWords, '15-min Spanish doc should NOT trim a ~1950-word script');

  const untouchedEn = autoFitVoiceoverScriptToDuration(script, {
    primaryLanguage: 'en',
    targetDurationSeconds: 900,
  });
  assert.equal(countWords(untouchedEn), origWords, 'without allowTrim, autoFit only cleans and keeps full script');

  const fittedEn = autoFitVoiceoverScriptToDuration(
    script,
    {
      primaryLanguage: 'en',
      targetDurationSeconds: 900,
    },
    { allowTrim: true }
  );
  const enWords = countWords(fittedEn);
  assert.ok(enWords < origWords, '15-min English doc MUST trim a ~1950-word script when allowTrim is true');
  assert.ok(enWords <= 1650, `expected trimmed English script <= 1650 words, got ${enWords}`);
});

test('Stage 1 Step 3, Step 2 Expansion, and Stage 2 prompts include language-calibrated narrator pace (108 EN vs 147 ES)', async () => {
  const { buildStagePromptText } = await import('../src/utils/cloudSync');
  const baseDoc: any = {
    id: 'test-calib',
    title: 'Test Calibration Doc',
    topic: 'Atlantic Maritime Archive',
    historicalTime: '1715-1721',
    historicalLocation: 'Nassau, Bahamas',
    targetDurationSeconds: 2400,
    promptConfig: { UBICACION_INTRO_MARCA: 'INTRO_POST_GANCHO' },
    deepResearchResult: '1. CRÓNICA HISTÓRICA:\nDocumented events [1].',
    voiceoverScript: '1718, Nassau, Bahamas. Test narration.',
  };

  const enDoc = { ...baseDoc, primaryLanguage: 'en' };
  const esDoc = { ...baseDoc, primaryLanguage: 'es' };

  const paso3En = buildStagePromptText(STAGE1_PASO3_STAGE, enDoc);
  const paso3Es = buildStagePromptText(STAGE1_PASO3_STAGE, esDoc);
  assert.match(paso3En, /~108 written words\/minute/, 'Stage 1 Step 3 EN must state 108 WPM pace');
  assert.match(paso3En, /automatic inter-sentence silences/, 'Stage 1 Step 3 EN must note inter-sentence silences');
  assert.doesNotMatch(paso3En, /~147 written words\/minute/);
  assert.match(paso3Es, /~147 written words\/minute/, 'Stage 1 Step 3 ES must keep 147 WPM pace');

  const paso3FixedEn = buildStagePromptText(STAGE1_PASO3_STAGE, {
    ...enDoc,
    promptConfig: { ...enDoc.promptConfig, DURACION_MANUAL_CONFIRMADA: 'SI' },
  });
  // 2400s - 8s intro (INTRO_POST_GANCHO) - 8s outro - 45s default pauses = 2339s net -> 4210 words at 1.8 w/s
  assert.match(paso3FixedEn, /~4210 spoken words for 40 minutes/);

  const expandEn = buildStagePromptText(STAGE1_PASO2_EXPAND_STAGE, enDoc);
  const expandEs = buildStagePromptText(STAGE1_PASO2_EXPAND_STAGE, esDoc);
  assert.match(expandEn, /~108 written words\/minute/, 'Stage 1 Step 2 Expansion EN must state 108 WPM');
  assert.match(expandEs, /~147 written words\/minute/, 'Stage 1 Step 2 Expansion ES must state 147 WPM');

  const stage2En = buildStagePromptText(4, enDoc);
  const stage2Es = buildStagePromptText(4, esDoc);
  assert.match(stage2En, /108 words per minute/, 'Stage 2 EN must state 108 words per minute');
  assert.match(stage2Es, /147 words per minute/, 'Stage 2 ES must state 147 words per minute');
});

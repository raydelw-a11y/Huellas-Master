import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDykFactNumberAss,
  buildViralOriginalOrder,
  hasDykLastFactHook,
  isDidYouKnowClip,
  normalizeViralOriginal,
  viralOriginalIssues,
} from '../server/shortOriginals';

test('isDidYouKnowClip detects DYK clipIds and pieceKind without false positives on normal virals', () => {
  assert.equal(isDidYouKnowClip('v15-dyk-1'), true);
  assert.equal(isDidYouKnowClip('doc_did_you_know_2'), true);
  assert.equal(isDidYouKnowClip('vc-123', { pieceKind: 'did_you_know' }), true);
  assert.equal(isDidYouKnowClip('v35-vc3-palmar-ays'), false);
  assert.equal(isDidYouKnowClip('vc-123', { pieceKind: 'viral_clip' }), false);
});

test('hasDykLastFactHook recognizes EN and ES last-fact teaser hooks and rejects generic shock or wrong fact number', () => {
  assert.equal(hasDykLastFactHook('Three wild facts about Krakatoa, and the last one will shock you.', 3), true);
  assert.equal(hasDykLastFactHook('Wait until number 3, because historians still debate it.', 3), true);
  assert.equal(hasDykLastFactHook('Tres datos sobre Pompeya, y el último te va a sorprender.', 3), true);
  // Skeptic #1: generic "will shock you" without referencing the last fact MUST fail
  assert.equal(hasDykLastFactHook('These three facts will shock you.', 3), false);
  // Skeptic #1: "number 3" when there are 5 facts MUST fail
  assert.equal(hasDykLastFactHook('Wait until number 3, it is wild.', 5), false);
  assert.equal(hasDykLastFactHook('Wait until number 5, it is wild.', 5), true);
  assert.equal(hasDykLastFactHook('In eighteen eighty three a volcano erupted in Indonesia.', 3), false);
});

test('buildViralOriginalOrder injects DYK rules for DYK clipIds and keeps regular virals untouched', () => {
  const dykPrompt = buildViralOriginalOrder({
    clipId: 'v15-dyk-1',
    token: 'tok-1',
    docTitle: 'Krakatoa 1883',
    topic: '3 facts',
    title: '3 Facts About Krakatoa',
    hook: '',
    now: '',
    story: ['Scene 1'],
    others: [],
    wordRules: '',
  });
  assert.match(dykPrompt, /DID YOU KNOW FORMAT \(MANDATORY\)/);
  assert.match(dykPrompt, /The last one will shock you/);
  assert.match(dykPrompt, /"factNumber": 1/);
  assert.match(dykPrompt, /"pieceKind":"did_you_know"/);

  const viralPrompt = buildViralOriginalOrder({
    clipId: 'v15-vc-1',
    token: 'tok-2',
    docTitle: 'Krakatoa 1883',
    topic: 'The night of the blast',
    title: 'The Night Krakatoa Exploded',
    hook: '',
    now: '',
    story: ['Scene 1'],
    others: [],
    wordRules: '',
  });
  assert.doesNotMatch(viralPrompt, /DID YOU KNOW FORMAT \(MANDATORY\)/);
});

test('viralOriginalIssues enforces last-fact hook and sequential factNumber 1..3 on DYK recipes', () => {
  const baseShots = Array.from({ length: 10 }, (_, i) => ({
    n: i + 1,
    image: `Historical scene number ${i + 1}`,
    motion: 'Slow camera push forward',
    hasPeople: false,
  }));
  const longText = (prefix: string) =>
    `${prefix} This historical event changed maritime navigation across the entire ocean for decades afterward and left records in harbors around the world.`;

  const validDyk = normalizeViralOriginal({
    pieceKind: 'did_you_know',
    title: '3 Datos de Krakatoa',
    hook: 'El último te va a sorprender',
    shots: baseShots,
    lines: [
      {
        text: longText('Tres datos reales de Krakatoa y el último te va a sorprender.'),
        clips: [1, 2],
        en: { text: longText('Three real facts about Krakatoa and the last one will shock you.') },
      },
      {
        text: longText('Primero, el estruendo se oyó a miles de kilómetros de distancia.'),
        clips: [3, 4],
        factNumber: 1,
        en: { text: longText('First, the blast was heard thousands of miles away across the sea.') },
      },
      {
        text: longText('Segundo, la ceniza tiñó los atardeceres de rojo en todo el planeta.'),
        clips: [5, 6],
        factNumber: 2,
        en: { text: longText('Second, the ash painted sunsets deep crimson around the entire globe.') },
      },
      {
        text: longText('Tercero, la onda expansiva dio la vuelta a la Tierra varias veces.'),
        clips: [7, 8],
        factNumber: 3,
        en: { text: longText('Third, the pressure wave circled the entire planet multiple times.') },
      },
      {
        text: longText('¿Cuál de estos tres datos te sorprendió más hoy?'),
        clips: [9, 10],
        en: { text: longText('Which of these three facts surprised you the most today?') },
      },
    ],
    musicPrompt: 'Dramatic orchestral strings with sparse percussion.',
    socialCaption: 'Three facts about Krakatoa. Which one surprised you?',
    hashtags: '#HistoriaReal #VolcanKrakatoa #DatosHistoricos',
    pinnedComment: '🌋 Which fact surprised you most?',
    en: {
      title: '3 Facts About Krakatoa',
      socialCaption: 'Three facts about Krakatoa. Which one surprised you?',
      hashtags: '#RealHistory #KrakatoaBlast #HistoryFacts',
      pinnedComment: '🌋 Which fact surprised you most?',
    },
  });

  const okIssues = viralOriginalIssues(validDyk, { narration: [], kind: 'dyk' }).filter((i) => i.stops);
  assert.equal(okIssues.length, 0, `Expected 0 stopping issues, got: ${JSON.stringify(okIssues)}`);

  // Missing last-fact hook + missing factNumber -> MUST stop!
  const brokenDyk = normalizeViralOriginal({
    ...validDyk,
    hook: 'Tres datos sobre Krakatoa',
    lines: validDyk.lines.map((l, idx) => ({
      ...l,
      factNumber: undefined,
      ...(idx === 0
        ? {
            text: longText('Hoy vamos a ver tres datos sobre el volcán Krakatoa.'),
            en: { text: longText('Today we will look at three facts about the Krakatoa volcano.') },
          }
        : {}),
    })),
  });
  const badIssues = viralOriginalIssues(brokenDyk, { narration: [], kind: 'dyk' }).filter((i) => i.stops);
  assert.ok(badIssues.some((i) => /gancho inicial del último dato|primera frase en inglés/i.test(i.text)));
  assert.ok(badIssues.some((i) => /apertura y cierre sin número/i.test(i.text)));

  // Skeptic #2: numbered opening/closing or unnumbered middle hole MUST fail
  const numberedOpening = normalizeViralOriginal({
    ...validDyk,
    lines: validDyk.lines.map((l, idx) => (idx === 0 ? { ...l, factNumber: 1 } : l)),
  });
  assert.ok(
    viralOriginalIssues(numberedOpening, { narration: [], kind: 'dyk' }).some(
      (i) => i.stops && /apertura y cierre sin número/i.test(i.text)
    )
  );
});

test('buildDykFactNumberAss generates #1, #2, #3 events spanning each fact group in upper safe zone', () => {
  const lines = [
    { factNumber: undefined },
    { factNumber: 1 },
    { factNumber: 1 },
    { factNumber: 2 },
    { factNumber: 3 },
  ];
  const placed = [
    { line: 0, startSec: 0, endSec: 4.0 },
    { line: 1, startSec: 4.0, endSec: 12.0 },
    { line: 2, startSec: 12.0, endSec: 20.5 },
    { line: 3, startSec: 20.5, endSec: 38.0 },
    { line: 4, startSec: 38.0, endSec: 60.0 },
  ];
  const ass = buildDykFactNumberAss(1440, 2560, placed, lines, { fontName: 'Oswald' });
  assert.match(ass, /Style: DykNum,Oswald,/);
  // Skeptic #3: posY = 28% of 2560 = 717 (strictly below 24% title safe zone)
  assert.match(ass, /\\pos\(720,717\)/);
  assert.match(ass, /Dialogue: 2,0:00:04\.00,0:00:20\.50,DykNum.*#1/);
  assert.match(ass, /Dialogue: 2,0:00:20\.50,0:00:38\.00,DykNum.*#2/);
  assert.match(ass, /Dialogue: 2,0:00:38\.00,0:01:00\.00,DykNum.*#3/);
});

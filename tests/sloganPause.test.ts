// The pause after the opening slogan (12/18/2026): at most 2 s of silence, and every clip after the slogan still
// starts with its own row of the Stage 8 table. Run: npx tsx --test tests/sloganPause.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OPENING_SLOGAN_PAUSE_MAX_SEC,
  openingSloganPauseSec,
  openingSloganPauseIsShort,
  buildOpeningSloganStoryGridBlocks,
  openingSloganClipSecFromRows,
  openingSloganEndIndex,
  type NarrationGridItem,
} from '../src/utils/smartParsers';

test('the pause after the slogan never passes 2 s, nor goes below what the script asked', () => {
  // Slogan ends 2.1 s into a 10 s clip: the old rule stretched the pause to 7.9 s
  assert.equal(openingSloganPauseSec(52.1, 1.5, 10), OPENING_SLOGAN_PAUSE_MAX_SEC);
  assert.equal(openingSloganPauseIsShort(52.1, 2, 10), true);
  // The story already crosses into the next clip: unchanged
  assert.equal(openingSloganPauseSec(58.9, 1.5, 10), 1.5);
  assert.equal(openingSloganPauseIsShort(58.9, 1.5, 10), false);
  // Less than 2 s reach the next clip: exactly that, and the story opens it
  assert.equal(openingSloganPauseSec(58.8, 0.5, 10), 1.2);
  assert.equal(openingSloganPauseIsShort(58.8, 1.2, 10), false);
  // A longer pause written in the script stays while the story is still in the slogan's clip
  assert.equal(openingSloganPauseSec(52.1, 3, 10), 3);
  // ...but one that crosses into the next clip stops 2 s into it (the story used to start 3.8 s in)
  assert.equal(openingSloganPauseSec(58.8, 5, 10), 3.2);
});

/** A voice laid out as the voice assembly does it: words spread over each text piece, the slogan's pause in between */
function voiceItems(opts: { voiceStartSec: number; clipSec: number; useOldRule?: boolean; beforeWords?: number; scriptPause?: number }) {
  const { voiceStartSec, clipSec } = opts;
  const before = Array.from({ length: opts.beforeWords ?? 120 }, (_, i) => `palabra${i}`).join(' ') + ' Cada historia deja una huella. Aquí seguimos sus rastros.';
  const after = Array.from({ length: 900 }, (_, i) => `historia${i}`).join(' ');
  const wps = 2.4; // words per second
  const items: NarrationGridItem[] = [];
  let t = 0;
  const pushWords = (text: string) => {
    for (const w of text.split(/\s+/)) {
      const d = 1 / wps;
      items.push({ kind: 'word', text: w, start: voiceStartSec + t, end: voiceStartSec + t + d, mid: voiceStartSec + t + d / 2 });
      t += d;
    }
  };
  pushWords(before);
  const sloganEnd = t;
  const longPause = (Math.floor((sloganEnd - 0.05) / clipSec) + 1) * clipSec - sloganEnd;
  const pause = opts.useOldRule ? longPause : openingSloganPauseSec(sloganEnd, opts.scriptPause ?? 1.5, clipSec);
  items.push({ kind: 'pause', text: `[pausa: ${pause.toFixed(1)}s]`, start: voiceStartSec + t, end: voiceStartSec + t + pause, mid: voiceStartSec + t + pause / 2 });
  t += pause;
  const storyStart = voiceStartSec + t;
  pushWords(after);
  return { items, voiceEndSec: voiceStartSec + t, storyStart, sloganEnd: voiceStartSec + sloganEnd, pause };
}

test('a new voice: every clip after the slogan starts on its own row, and the story opens a clip of its own', () => {
  // (10 s clips: the slogan ends 3.75 s into its clip; 8 s clips: 2.4 s into it)
  for (const [clipSec, beforeWords] of [[10, 120], [8, 112]] as const) {
    const voiceStartSec = 16; // 8 s Intro + the 8 s before the voice
    const v = voiceItems({ voiceStartSec, clipSec, beforeWords });
    assert.ok(v.pause <= OPENING_SLOGAN_PAUSE_MAX_SEC + 1e-9);
    const grid = buildOpeningSloganStoryGridBlocks(v.items, { voiceStartSec, voiceEndSec: v.voiceEndSec, segLen: clipSec });
    assert.ok(grid, `grid for ${clipSec} s clips`);
    const rows = grid!.sentences;
    // Rows follow each other with no gap
    for (let i = 1; i < rows.length; i++) assert.equal(rows[i].start, rows[i - 1].end);
    // The editor: regular clips, the slogan's clip as long as its row
    const sloganSec = openingSloganClipSecFromRows(rows, clipSec);
    assert.ok(sloganSec != null && sloganSec < clipSec, 'the slogan clip is shortened');
    const sloganRowIdx = openingSloganEndIndex(rows.map((r) => r.text));
    let clipStart = voiceStartSec;
    rows.forEach((row, i) => {
      // Clip i of the editor starts where row i starts
      assert.equal(Number(clipStart.toFixed(3)), Number(row.start.toFixed(3)), `${clipSec} s clips, row ${i}`);
      const isLast = i === rows.length - 1;
      clipStart += i === sloganRowIdx ? sloganSec! : isLast ? row.end - row.start : clipSec;
    });
    // The story's first word opens the row after the slogan (within the first second), never the slogan's row
    const storyRow = rows[sloganRowIdx + 1];
    assert.ok(v.storyStart >= storyRow.start - 0.1 && v.storyStart < storyRow.start + 1, `story at ${v.storyStart}, row at ${storyRow.start}`);
    assert.ok(storyRow.text.startsWith('historia0'), storyRow.text.slice(0, 30));
    assert.ok(!/historia0\b/.test(rows[sloganRowIdx].text));
    // The rows hold every word once, in order
    const words = rows.map((r) => r.text).join(' ').split(/\s+/).filter((w) => !/^\[|^\d|s\]$/.test(w));
    assert.equal(words.filter((w) => /^historia\d+$/.test(w)).length, 900);
  }
});

test('when 2 s or less reach the next clip, the pause reaches it and the table stays regular', () => {
  const voiceStartSec = 16;
  // 8 s clips: the slogan ends 1.83 s before the next clip
  const v = voiceItems({ voiceStartSec, clipSec: 8, beforeWords: 121 });
  assert.ok(Math.abs(v.storyStart - voiceStartSec - 56) < 0.01, `story at ${v.storyStart}`);
  assert.equal(buildOpeningSloganStoryGridBlocks(v.items, { voiceStartSec, voiceEndSec: v.voiceEndSec, segLen: 8 }), null);
});

test('a voice made with the long pause keeps its table and its clips as they were', () => {
  const voiceStartSec = 16;
  const v = voiceItems({ voiceStartSec, clipSec: 10, useOldRule: true });
  assert.equal(buildOpeningSloganStoryGridBlocks(v.items, { voiceStartSec, voiceEndSec: v.voiceEndSec, segLen: 10 }), null);
  // Video 35's table (the slogan's row is a regular 10 s row): its clip is left to its hand cut
  const v35Rows = [
    { text: '[SIN VOZ NARRATIVA — Intro Oficial de Marca (8s)]', start: 0, end: 8 },
    { text: 'If you want more, share it and subscribe. Every story leaves a trace. Here, we follow its trail.', start: 58, end: 68 },
    { text: "[pausa: 7.9s] On paper, Spain's transatlantic convoy", start: 68, end: 78 },
  ];
  assert.equal(openingSloganClipSecFromRows(v35Rows, 10), null);
});

test('a slogan split between two rows: the desk is the row with its last words', () => {
  const rows = [
    { text: 'si te gusta, suscríbete. Cada historia deja una huella. Aquí seguimos', start: 48, end: 58 },
    { text: 'sus rastros.', start: 58, end: 62 },
    { text: 'En 1715 la flota zarpó de La Habana', start: 62, end: 72 },
  ];
  assert.equal(openingSloganEndIndex(rows.map((r) => r.text)), 1);
  assert.equal(openingSloganClipSecFromRows(rows, 10), 4);
  // The clips of Stage 6, in the same way
  assert.equal(openingSloganEndIndex(['uno', 'Aquí seguimos sus', 'rastros.', 'historia']), 2);
  assert.equal(openingSloganEndIndex(['Here, we follow its trail.', 'On paper']), 0);
  assert.equal(openingSloganEndIndex(['nada', 'que ver']), -1);
});

test("the user's rule, every case: the slogan ends in the desk's clip and the story starts at most 2 s into the next one", () => {
  const voiceStartSec = 16;
  let cases = 0;
  for (const clipSec of [8, 10]) {
    for (let beforeWords = 100; beforeWords <= 150; beforeWords++) {
      for (const scriptPause of [0.5, 1.5, 3, 6, 9]) {
        const v = voiceItems({ voiceStartSec, clipSec, beforeWords, scriptPause });
        const grid = buildOpeningSloganStoryGridBlocks(v.items, { voiceStartSec, voiceEndSec: v.voiceEndSec, segLen: clipSec });
        // The editor's clips: regular ones, or the table's rows when the slogan's row was closed early
        let deskStart: number;
        let nextStart: number;
        if (grid) {
          const rows = grid.sentences;
          const i = openingSloganEndIndex(rows.map((r) => r.text));
          assert.equal(openingSloganClipSecFromRows(rows, clipSec), Number((rows[i].end - rows[i].start).toFixed(2)));
          deskStart = rows[i].start;
          nextStart = rows[i + 1].start;
        } else {
          const k = Math.floor((v.sloganEnd - 0.05 - voiceStartSec) / clipSec);
          deskStart = voiceStartSec + k * clipSec;
          nextStart = deskStart + clipSec;
        }
        const where = `clips ${clipSec} s, ${beforeWords} words, script pause ${scriptPause} s`;
        assert.ok(v.sloganEnd > deskStart && v.sloganEnd <= nextStart + 1e-6, `slogan out of the desk's clip (${where})`);
        assert.ok(v.storyStart >= nextStart - 0.06, `story starts ${(nextStart - v.storyStart).toFixed(2)} s before the next clip (${where})`);
        assert.ok(v.storyStart <= nextStart + OPENING_SLOGAN_PAUSE_MAX_SEC + 0.01, `story ${(v.storyStart - nextStart).toFixed(2)} s into the next clip (${where})`);
        cases++;
      }
    }
  }
  assert.equal(cases, 510);
});

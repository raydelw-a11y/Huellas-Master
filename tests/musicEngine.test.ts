// Suno makes new music by default and Flow Music is the backup option with the long prompt (12/28/2026).
// Run: npx tsx --test tests/musicEngine.test.ts
import test, { beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// The page's modules import pictures, which only Vite knows how to load
registerHooks({
  load: (url, context, next) =>
    url.endsWith('.png') ? { format: 'module', source: 'export default ""', shortCircuit: true } : next(url, context),
});

// The page, stood in for by a window that keeps the orders sent to the extension and passes on what the extension says
type Listener = (event: any) => void;
const listeners: Listener[] = [];
const orders: any[] = [];
(globalThis as any).window = {
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (t: any) => clearTimeout(t),
  addEventListener: (_type: string, fn: Listener) => void listeners.push(fn),
  removeEventListener: (_type: string, fn: Listener) => {
    const i = listeners.indexOf(fn);
    if (i >= 0) listeners.splice(i, 1);
  },
  postMessage: (data: any) => void orders.push(data),
};
const says = (msg: any) => [...listeners].forEach((fn) => fn({ data: { source: 'HUELLAS_EXTENSION', ...msg } }));
const status = (st: string, message: string, trackNumber?: number) =>
  says({ type: 'BRIDGE_STATUS', service: 'SUNO', status: st, message, trackNumber });
const song = (trackNumber: number, extra: any = {}) =>
  says({ type: 'SUNO_AUDIO_CAPTURED', trackNumber, audioDataUrl: 'data:audio/mpeg;base64,AAAA', ...extra });

const { DEFAULT_MUSIC_ENGINE, docMusicEngine, FLOW_MUSIC_OFFER, resolveMusicEngine, SONG_WAIT_MS } = await import('../src/utils/musicEngine');
const { requestTrailerSong } = await import('../src/utils/trailerSong');

const made = (engine: 'FLOWMUSIC' | 'SUNO'): any => ({ isGenerated: true, musicEngine: engine });
const pending: any = { isGenerated: false };

beforeEach(() => {
  orders.length = 0;
  listeners.length = 0;
});

test('a documentary with no songs yet: Suno by default', () => {
  assert.equal(DEFAULT_MUSIC_ENGINE, 'SUNO');
  assert.equal(docMusicEngine(null), 'SUNO');
  assert.equal(docMusicEngine({}), 'SUNO');
  assert.equal(docMusicEngine({ sunoTracks: [pending, pending] }), 'SUNO');
  assert.equal(resolveMusicEngine(''), 'SUNO');
  assert.equal(resolveMusicEngine(undefined), 'SUNO');
  assert.equal(resolveMusicEngine('SUNO'), 'SUNO');
  assert.equal(resolveMusicEngine('FLOWMUSIC'), 'FLOWMUSIC');
});

test('a documentary with songs, finished or halfway, goes on with the engine that made them', () => {
  assert.equal(docMusicEngine({ sunoTracks: [made('SUNO'), made('SUNO')] }), 'SUNO');
  assert.equal(docMusicEngine({ sunoTracks: [made('SUNO'), pending, pending] }), 'SUNO');
  assert.equal(docMusicEngine({ sunoTracks: [made('FLOWMUSIC'), pending] }), 'FLOWMUSIC');
});

test('the engine picked by hand always wins', () => {
  assert.equal(docMusicEngine({ musicEngine: 'FLOWMUSIC', sunoTracks: [made('SUNO')] }), 'FLOWMUSIC');
  assert.equal(docMusicEngine({ musicEngine: 'SUNO', sunoTracks: [pending] }), 'SUNO');
});

test('a trailer song: one order, whole in one text for Flow Music, and its audio comes back', async () => {
  const notes: string[] = [];
  const wait = requestTrailerSong('FLOWMUSIC', 'Dark ambient score, no vocals', 'Trailer_X', (t) => notes.push(t));
  const sent = orders[0].payload;
  assert.equal(sent.engine, 'FLOWMUSIC');
  assert.equal(sent.trackNumber, 971);
  assert.match(sent.prompt, /^Dark ambient score, no vocals, target duration 1:30, 100% instrumental/);
  assert.match(sent.prompt, /\n\n\[Instrumental\]\n\[End - 1:30\]$/);
  status('GENERATING', 'componiendo', 971);
  song(3); // a song of the documentary
  song(971, { fromPassiveScan: true }); // an old one the extension noticed
  song(971);
  assert.match(await wait, /^data:audio\/mpeg/);
  assert.deepEqual(notes, ['componiendo']);
  assert.equal(orders.length, 1);
  assert.equal(listeners.length, 0);
});

test('Suno gets the same fields as before', async () => {
  const wait = requestTrailerSong('SUNO', 'Epic score', 'Trailer_X');
  const { engine, stylePrompt, lyricsPrompt, durationLabel, songTitle, reuseExistingTitleMatch } = orders[0].payload;
  assert.deepEqual(
    { engine, stylePrompt, lyricsPrompt, durationLabel, songTitle, reuseExistingTitleMatch },
    {
      engine: 'SUNO',
      stylePrompt: 'Epic score, 100% instrumental, no vocals',
      lyricsPrompt: '',
      durationLabel: '1:30',
      songTitle: 'Trailer_X',
      reuseExistingTitleMatch: false,
    }
  );
  song(971);
  await wait;
});

test('Suno fails: the reason and the offer of Flow Music, and nothing is sent to Flow Music', async () => {
  const wait = requestTrailerSong('SUNO', 'x', 'Trailer_X');
  status('ERROR', '⚠️ Suno — Canción #02: de otra canción', 2);
  status('ERROR', '⚠️ Suno — Canción #971: Suno se quedó sin créditos.', 971);
  await assert.rejects(wait, (why: any) => why === `Suno — Canción #971: Suno se quedó sin créditos. ${FLOW_MUSIC_OFFER}`);
  assert.equal(orders.length, 1);
});

test('an error with no track number (the tab was closed) is this song’s; Flow Music’s errors offer nothing', async () => {
  const wait = requestTrailerSong('FLOWMUSIC', 'x', 'Trailer_X');
  status('ERROR', '⚠️ La pestaña de Flow Music se cerró antes de recibir la orden.');
  await assert.rejects(wait, (why: any) => why === 'La pestaña de Flow Music se cerró antes de recibir la orden.');
});

test('no answer at all on Suno: it stops waiting and offers Flow Music', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const wait = requestTrailerSong('SUNO', 'x', 'Trailer_X');
    mock.timers.tick(SONG_WAIT_MS);
    await assert.rejects(wait, (why: any) => why === `Suno no entregó la canción en 12 minutos. ${FLOW_MUSIC_OFFER}`);
  } finally {
    mock.timers.reset();
  }
});

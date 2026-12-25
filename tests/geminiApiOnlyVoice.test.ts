// 12/25/2026, the owner: «no se puede usar Gemini a través de la API, es solo para las generaciones de voz. Todas las
// revisiones tienen que ser en Gemini web». This reads the code: whatever calls the API and is not the narrator's voice
// fails here, with its file and its line. What is asked of Gemini web goes through the extension and never needs a key.
// Run: npx tsx --test tests/geminiApiOnlyVoice.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.cwd());
const SOURCE = /\.(?:[cm]?[jt]sx?|py|sh|swift|html|command)$/;
const sources = (dir: string): string[] =>
  fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sources(p) : SOURCE.test(e.name) ? [p] : [];
  });
// (docs/ is the page already built: it says what these said the last time it was built)
const files = [
  ...fs.readdirSync(root).filter((n) => SOURCE.test(n)),
  ...['server', 'src', 'scripts', 'chrome-extension', 'docker', 'public'].flatMap(sources),
];
const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');

/** Every line that matches, with the function of the top level it is in. */
function found(re: RegExp): Array<{ file: string; line: number; inside: string; text: string }> {
  return files.flatMap((file) => {
    let inside = '';
    return read(file)
      .split('\n')
      .flatMap((text, i) => {
        // (what begins at the margin: a function, or a route, that is not one)
        const top = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s*\*?\s*|const\s+|let\s+|class\s+|def\s+)([\w$]+)/.exec(text) || /^(app\.\w+\(\s*'[^']*')/.exec(text);
        if (top) inside = top[1];
        return re.test(text) ? [{ file, line: i + 1, inside, text: text.trim().slice(0, 140) }] : [];
      });
  });
}
const places = (list: ReturnType<typeof found>) => [...new Set(list.map((x) => `${x.file} · ${x.inside}`))].sort();
const VOICE = ['server.ts · requestGeminiTtsTake', 'src/utils/cloudSync.ts · synthesizeTtsClientSide'];

test('only the voice calls the Gemini API', () => {
  assert.ok(files.length > 150 && ['server.ts', 'src/App.tsx', 'src/components/PromptGenerator.jsx'].every((f) => files.includes(f)));
  // (also what the Python SDK calls it, and any Google API by its address: all but the files of Suno and Flow, and the fonts)
  const calls = found(
    /\b(?:stream)?generateContent(?:Stream)?\b|generativelanguage\.googleapis\.com|aiplatform\.googleapis\.com|getGeminiClient|generate_content|google\.generativeai|google\.genai|from google import genai|\b(?!(?:storage|fonts)\.)[a-z-]+\.googleapis\.com/i
  );
  const others = calls.filter((x) => !VOICE.includes(`${x.file} · ${x.inside}`));
  assert.deepEqual(others, [], 'esto llama a la API de Gemini y no es la voz: tiene que pedirse a Gemini web');
  assert.deepEqual(places(calls), VOICE, 'the voice itself is still there');
});

test('the client of the API is made for the voice and for nothing else', () => {
  assert.deepEqual(places(found(/GoogleGenAI\(/)), ['server.ts · geminiClientForKey']);
  assert.deepEqual(places(found(/\bgeminiClientForKey\(/)), ['server.ts · geminiClientForKey', 'server.ts · synthesizeSpeechCore']);
  assert.deepEqual(places(found(/['"]@google\/genai['"]/)).map((x) => x.split(' · ')[0]), ['server.ts']);
  // …and what it asks for is speech
  const asked = found(/models\/gemini-[\w.-]+|targetModel = '/).map((x) => /gemini-[\w.-]+/.exec(x.text)?.[0]);
  assert.ok(asked.length >= 2 && asked.every((m) => /-tts$/.test(String(m))), JSON.stringify(asked));
});

test('the saved key is read for the voice and to say that it is there, and by nothing else', () => {
  assert.deepEqual(places(found(/\bgetSavedGeminiKey\(/)), [
    "server.ts · app.get('/api/cloud/setup-link'",
    "server.ts · app.get('/api/health'",
    "server.ts · app.get('/api/status'",
    'server.ts · getGeminiTtsExtraKeys',
    'server.ts · getGeminiTtsKeys',
    'server.ts · getSavedGeminiKey',
    'server.ts · replaceGeminiTtsExtraKeys',
    // Cloud Speech-to-Text takes it as a reserve when no Google Cloud key is set: known, the owner decides (12/25/2026)
    'server.ts · runTranscriptionOnFile',
  ]);
  // the same key also goes out through these, and these are the clients of Google Cloud that the server makes
  assert.deepEqual(places(found(/\b(?:getGeminiTtsKeys|pickGeminiTtsKey|getGeminiTtsExtraKeys)\(/)), [
    'server.ts · addGeminiTtsExtraKey',
    "server.ts · app.get('/api/cloud/setup-link'",
    "server.ts · app.get('/api/status'",
    "server.ts · app.get('/api/tts/extra-keys'",
    "server.ts · app.post('/api/settings/gemini-tts-extra-key'",
    'server.ts · getGeminiTtsExtraKeys',
    'server.ts · getGeminiTtsKeys',
    'server.ts · pickGeminiTtsKey',
    'server.ts · synthesizeSpeechCore',
  ]);
  assert.deepEqual(places(found(/new (?:speech\.SpeechClient|textToSpeech\.TextToSpeechClient)\(/)), [
    'server.ts · getGcloudTtsClient',
    'server.ts · runTranscriptionOnFile',
    'server.ts · transcribeVideoFileWithTimestamps',
  ]);
});

test('nothing on the page offers the API for anything but the voice', () => {
  const offers = found(/API directa|allowPaidApi|confirmPaidGeminiApiUsage|Usar API Key|ClientSide\b.*(?:audit|reply|thumbnail)|(?:para|for) generar guiones/i);
  assert.deepEqual(offers, []);
});

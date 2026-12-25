// Cambio de claves (12/22/2026): una clave que Google rechaza se aparta y sigue la siguiente; las claves de la Mac
// solo se cambian desde la página de la Mac; las de voz se pueden sustituir.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isRejectedGeminiKeyError, REJECTED_GEMINI_KEY_PAUSE_MS } from '../../src/utils/rejectedGeminiKey';

const root = path.resolve(process.cwd());
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

test('clave rechazada: los textos con que Google rechaza una clave anulada, caducada o bloqueada', () => {
  for (const msg of [
    'API key not valid. Please pass a valid API key.',
    '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}',
    'API key expired. Please renew the API key.',
    'Your API key was reported as leaked. Please use another API key.',
    'Permission denied: Consumer \'api_key:XXXX\' has been suspended.',
    'API_KEY_SERVICE_BLOCKED',
  ]) {
    assert.equal(isRejectedGeminiKeyError(msg), true, msg);
  }
});

test('clave rechazada: un límite de uso no es una clave rechazada (esperar la devuelve)', () => {
  for (const msg of [
    'You exceeded your current quota, please check your plan and billing details. Quota exceeded for metric: generate_requests_per_model_per_day, limit: 100',
    'Resource has been exhausted (e.g. check quota). RESOURCE_EXHAUSTED',
    'Please retry in 21.5s. limit: 10 per minute',
    'Your project has exceeded its monthly spending cap.',
    'Quota exceeded for quota metric \'Requests\' of consumer \'api_key:XXXX\'',
    'The model is overloaded. Please try again later.',
    'fetch failed',
    '',
  ]) {
    assert.equal(isRejectedGeminiKeyError(msg), false, msg);
  }
  assert.equal(isRejectedGeminiKeyError(undefined), false);
  assert.equal(isRejectedGeminiKeyError(null), false);
});

test('las dos rutas que cambian claves solo responden a la página de la Mac, antes de leer la clave', () => {
  const src = read('server.ts');
  for (const route of ["app.post('/api/settings/gemini-key'", "app.post('/api/settings/gemini-tts-extra-key'"]) {
    const at = src.indexOf(route);
    assert.ok(at > 0, `falta la ruta ${route}`);
    const body = src.slice(at, at + 900);
    const guard = body.indexOf('isOwnPageOrLocalTool(req, isDirectLocalRequest(req))');
    const reads = body.indexOf('req.body');
    assert.ok(guard > 0, `${route}: sin el filtro de la página de la Mac`);
    assert.ok(reads > guard, `${route}: lee la clave antes de comprobar quién llama`);
    assert.match(body.slice(guard, guard + 260), /res\.status\(403\)/, `${route}: el filtro no contesta 403`);
  }
});

test('sustituir las claves de voz: el servidor pone las nuevas en lugar de las viejas, no al lado', () => {
  const src = read('server.ts');
  const at = src.indexOf('function replaceGeminiTtsExtraKeys(');
  assert.ok(at > 0);
  const body = src.slice(at, at + 700);
  assert.match(body, /cfg\.geminiTtsExtraKeys = clean;/);
  assert.match(body, /readConfigForUpdate\(\)/); // (un config.json ilegible nunca se reescribe: J17)
  assert.match(body, /writeConfigAtomic\(cfg\)/);
  const page = read('src/utils/cloudSync.ts');
  const pAt = page.indexOf('export function setBrowserTtsExtraKeys(');
  assert.ok(pAt > 0);
  const pBody = page.slice(pAt, pAt + 700);
  assert.match(pBody, /localStorage\.removeItem\(TTS_EXTRA_KEYS_STORAGE\)/);
  // (a typing slip never empties the list: the new key is checked before the old ones are removed)
  assert.ok(pBody.indexOf('valid.length === 0') > 0 && pBody.indexOf('valid.length === 0') < pBody.indexOf('localStorage.removeItem'));
});

test('una clave rechazada espera un cuarto de hora, no horas; y la que se vuelve a guardar empieza limpia', () => {
  assert.equal(REJECTED_GEMINI_KEY_PAUSE_MS, 15 * 60 * 1000);
  const srv = read('server.ts');
  const at = srv.indexOf('const isRejectedKey = !isPerMinuteQuota && isRejectedGeminiKeyError(errMsg);');
  assert.ok(at > 0);
  const block = srv.slice(at, at + 500);
  assert.match(block, /geminiTtsKeyCappedUntil\.set\(ttsKey\.key, Date\.now\(\) \+ REJECTED_GEMINI_KEY_PAUSE_MS\)/);
  assert.ok(!/6 \* 3600 \* 1000/.test(block), 'la clave rechazada ya no se aparta seis horas');
  for (const route of ["app.post('/api/settings/gemini-key'", "app.post('/api/settings/gemini-tts-extra-key'"]) {
    const rAt = srv.indexOf(route);
    assert.match(srv.slice(rAt, rAt + 1300), /geminiTtsKeyCappedUntil\.delete\(/, `${route}: no limpia la marca de la clave guardada`);
  }
  const page = read('src/utils/cloudSync.ts');
  assert.match(page, /markBrowserTtsKeyCapped\(ttsKey\.key, Date\.now\(\) \+ REJECTED_GEMINI_KEY_PAUSE_MS\)/);
  assert.match(page, /export function unmarkBrowserTtsKey\(/);
});

test('la ruta de efectos solo escribe junto a un archivo que está en la carpeta de un documental', () => {
  const srv = read('server.ts');
  const at = srv.indexOf("let rawOptPath = '';");
  assert.ok(at > 0);
  const block = srv.slice(at, at + 900);
  assert.match(block, /const inDocFolder = \(x: string\) => !docFolderWrites\.why\(path\.dirname\(path\.resolve\(x\)\)\);/);
  assert.match(block, /fs\.existsSync\(baseOpt\) && inDocFolder\(baseOpt\)\) rawOptPath = baseOpt;/);
  assert.match(block, /fs\.existsSync\(fp\) && inDocFolder\(fp\)\) rawOptPath = fp;/);
});

test('un guardado que no llega a GitHub se dice; y la lectura periódica no baja la lista entera más de una vez por minuto', () => {
  const app = read('src/App.tsx');
  const at = app.indexOf('const res = await pushDocumentariesToGitHub(nextDocs);');
  assert.ok(at > 0);
  const block = app.slice(at, at + 1900);
  assert.match(block, /if \(res\.synced\) \{\s*setSavingStatus\('saved'\);[\s\S]*?clearUploadNotice\(\);\s*\} else \{/);
  assert.match(
    block,
    /\} else \{[\s\S]*setSavingStatus\('idle'\);\s*setCloudUnsaved\(true\);[\s\S]*setNotSavedNotice\(/,
    'un guardado que no sube no avisa'
  );
  // (a notice about something else is never covered by this one)
  assert.match(block, /setNotSavedNotice\(\(prev\) => \(prev && !isUploadNotice\(prev\) \? prev : msg\)\);/);
  assert.match(app, /if \(getBrowserGitHubToken\(\)\) setSavingStatus\('saved'\);\s*else \{\s*setSavingStatus\('idle'\);\s*setCloudUnsaved\(true\);/);
  // the header never says «Guardado» for a save that was not uploaded, even with the notice closed
  assert.match(app, /savingStatus === 'saving' \? 'Guardando\.\.\.' : cloudUnsaved \? '⚠️ Sin subir' : '✓ Guardado'/);
  assert.ok(!/savingStatus === 'saving' \? 'Guardando\.\.\.' : '✓ Guardado'/.test(app));
  // a save the Mac took clears the notice too (outside cloud mode this push is only the fallback)
  const macOk = app.indexOf('// (the Mac took this save: the notice of an earlier one that reached nowhere leaves');
  assert.ok(macOk > 0);
  assert.match(app.slice(macOk - 60, macOk + 220), /setSavingStatus\('saved'\);\s*\/\/ \(the Mac took this save[^\n]*\n\s*clearUploadNotice\(\);/);
  assert.match(app, /fetchRemoteDocumentariesFromGitHub\(\{\s*periodic: true,/);
  const sync = read('src/utils/cloudSync.ts');
  const fAt = sync.indexOf('export async function fetchRemoteDocumentariesFromGitHub(');
  const fBody = sync.slice(fAt, fAt + 4200);
  const gate = fBody.indexOf('if (now - lastPeriodicFallbackAt < PERIODIC_FALLBACK_EVERY_MS) return null;');
  const api = fBody.indexOf('// 1. ');
  const raw = fBody.indexOf('// 2. Try raw.githubusercontent.com');
  assert.ok(api > 0 && gate > api, 'el camino normal, con credencial, va antes del tope: nunca lo frena');
  assert.ok(raw > gate, 'el tope va antes de los caminos de respaldo');
  // (a fallback that failed is tried again soon, not a minute later)
  assert.match(sync, /const PERIODIC_FALLBACK_RETRY_MS = 10_000;/);
  assert.match(fBody + sync.slice(fAt + 4200, fAt + 6500), /return fallbacksFailed\(\);\n\}/);
  // (the automatic copy of the Mac's keys never clears the daily-cap mark of a key nobody typed again)
  const addAt = sync.indexOf('export function addBrowserTtsExtraKeys(');
  assert.ok(!sync.slice(addAt, sync.indexOf('\n}\n', addAt)).includes('unmarkBrowserTtsKey'));
  assert.match(app, /if \(extraKept\) unmarkBrowserTtsKey\(x\);/);
  // a credential GitHub rejected (401) is left out of the 4.5 s poll for ten minutes; a read asked for on purpose sends it
  assert.match(sync, /const REJECTED_GH_TOKEN_PAUSE_MS = 10 \* 60 \* 1000;/);
  assert.match(sync, /if \(res\.status === 401 && token\) \{\s*rejectedGitHubToken = \{ token, until: Date\.now\(\) \+ REJECTED_GH_TOKEN_PAUSE_MS \};/);
  assert.match(sync, /const ghToken = opts\?\.periodic \? gitHubTokenForPolling\(\) : getBrowserGitHubToken\(\);/);
  const pollAt = sync.indexOf('function gitHubTokenForPolling(): string {');
  const pollBody = sync.slice(pollAt, sync.indexOf('\n}\n', pollAt));
  assert.match(pollBody, /rejectedGitHubToken\.token === token && Date\.now\(\) < rejectedGitHubToken\.until\) return '';/);
  // (the upload does not use that ten-minute filter: it has its own check, tested with a fake fetch in tests/saveRetry.test.ts)
  const pushAt = sync.indexOf('export async function pushDocumentariesToGitHub(');
  assert.ok(!sync.slice(pushAt, pushAt + 9000).includes('gitHubTokenForPolling'));
  // a credential saved on the public page is tried at once, whether or not the page remembers a failed upload
  assert.match(app, /if \(h && isCloudMode\) \{\s*const pendingDocs = latestRenderDocumentariesRef\.current;/);
  assert.match(sync, /const PERIODIC_FALLBACK_EVERY_MS = 60_000;/);
});

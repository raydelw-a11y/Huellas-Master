// Cambio de claves (12/22/2026): una clave que Google rechaza se aparta y sigue la siguiente; las claves de la Mac
// solo se cambian desde la página de la Mac; las de voz se pueden sustituir.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isRejectedGeminiKeyError } from '../../src/utils/rejectedGeminiKey';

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
  assert.match(page.slice(pAt, pAt + 300), /localStorage\.removeItem\(TTS_EXTRA_KEYS_STORAGE\)/);
});

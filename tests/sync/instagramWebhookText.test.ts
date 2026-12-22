// 12/22/2026: Meta's webhook check sends the caller's own text back — as plain text, never as a page of this server.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('instagramWebhook.theChallengeGoesBackAsPlainText', () => {
  // (the challenge of Meta's webhook is the caller's own text: it must never come back as a page of this server)
  const src = fs.readFileSync(path.join(path.resolve(process.cwd()), 'server.ts'), 'utf8');
  const i = src.indexOf("app.get('/api/instagram/webhook'");
  assert.ok(i !== -1);
  const route = src.slice(i, src.indexOf('\napp.', i + 10));
  assert.match(route, /res\.status\(200\)\.type\('text\/plain'\)\.send\(typeof challenge === 'string' \? challenge : ''\);/);
  assert.match(route, /res\.setHeader\('X-Content-Type-Options', 'nosniff'\);/);
  assert.ok(!/\.send\(challenge\)/.test(route));
});

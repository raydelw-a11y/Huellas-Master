// 12/24/2026: the clip audit of Stage 6 («🧠 Revisar Sentido de Clips y Sugerir Cambios») asked Gemini through the paid API
// key, and the user wants nothing charged to it (12/03/2026). Its button left the page on 11/11/2026 (ebdbe7c48): nobody
// could open it any more, but the route was still there, ready to spend the key for whoever called it. The prompts are
// checked without a key when they arrive (auditStage6Prompts, src/utils/shotCatalogue.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.cwd());
const sources = (dir: string): string[] =>
  fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sources(p) : /\.(tsx?|m?js)$/.test(e.name) ? [p] : [];
  });

test('nothing can ask for the paid clip audit: no route on the server, no call on the page or in the extension', () => {
  const files = ['server.ts', ...sources('server'), ...sources('src'), ...sources('scripts'), ...sources('chrome-extension')];
  assert.ok(files.length > 100 && files.includes('src/App.tsx'));
  const left = files.filter((f) => /\/api\/ai\/audit-clips\b|auditClipsClientSide|handleAuditProductionClipsWithAI/.test(fs.readFileSync(path.join(root, f), 'utf8')));
  assert.deepEqual(left, []);
});

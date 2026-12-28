// «Parar» of a trailer's montage: the program that is exporting ends, also when it does not answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { transformSync } from 'esbuild';
import { stopChild } from '../server/stopChild';

const closed = (p: any) => new Promise<string>((r) => p.on('close', (code: number | null, signal: string | null) => r(String(signal ?? code))));

test('a program that is working ends at once', async () => {
  const p = spawn('sleep', ['30']);
  const end = closed(p);
  stopChild(p, 4000);
  assert.equal(await end, 'SIGTERM');
  stopChild(p); // (already gone: nothing happens)
});

test('one that does not answer is ended a moment later', async () => {
  const p = spawn('/bin/sh', ['-c', 'trap "" TERM; echo ready; while :; do sleep 0.2; done']);
  const end = closed(p);
  await new Promise((r) => p.stdout.once('data', r));
  const t0 = Date.now();
  stopChild(p, 400);
  assert.equal(await end, 'SIGKILL');
  assert.ok(Date.now() - t0 >= 350);
});

test('the montage of a trailer hands its export to «Parar», and leaves no half-made file', () => {
  const src = fs.readFileSync('server.ts', 'utf8');
  // (the same export makes the trailers and the viral clips with new material)
  const from = src.indexOf('function runTrailerExport(');
  assert.ok(from > 0);
  const render = src.slice(from, src.indexOf('\n}\n', from));
  assert.ok(src.split('await runTrailerExport(').length > 2);
  assert.match(render, /job\.stopExport = \(\) => stopChild\(proc\)/);
  assert.match(render, /if \(job\.cancelRequested\) \{[\s\S]{0,200}unlinkSync\(outFile\)[\s\S]{0,120}reject\(new Error\('Parado\.'\)\)/);
  const loop = src.slice(src.indexOf('for (const seg of timeline.segments) {'), src.indexOf('Encuadre de las escenas: '));
  assert.match(loop, /stopIfAsked\(\);/);
});

/** The route «Parar» and what it uses, taken from server.ts and run with doubles */
function stopRoute(cover: { file: any }) {
  const src = fs.readFileSync('server.ts', 'utf8');
  const cut = (from: string, to: string) => {
    const a = src.indexOf(from);
    assert.ok(a >= 0, from);
    return src.slice(a, src.indexOf(to, a) + to.length);
  };
  const code =
    cut('const viralTrailerCoverUndo = new Map', '\n}\n') +
    cut('function failViralTrailerSongOrder(', '\n}\n') +
    cut("app.post('/api/viral-clips/trailer/stop'", '\n});\n');
  const jobs = new Map<string, any>();
  const orders = new Map<string, any>();
  let handler: any;
  const make = new Function('viralTrailerJobs', 'viralTrailerSongOrders', 'app', 'geminiProdHandlers', 'viralTrailerId', 'viralTrailerSlotParam', 'console', transformSync(code, { loader: 'ts' }).code + '\nreturn viralTrailerCoverUndo;');
  const undo = make(jobs, orders, { post: (_: string, h: any) => (handler = h) }, { stopPovShots: () => {} }, (d: string, s: number) => `${d}~${s}`, (v: any) => Number(v) || 1, { warn: () => {} });
  undo.set('d~1', () => (cover.file = 'la de antes'));
  const stop = () => {
    let out: any;
    const res: any = { status: () => res, json: (x: any) => ((out = x), res) };
    handler({ body: { docId: 'd', slot: 1 } }, res);
    return out;
  };
  return { jobs, orders, stop };
}

test('«Parar» while a song is awaited lets the order go and puts the old cover back', () => {
  const cover = { file: 'la nueva' };
  const r = stopRoute(cover);
  r.jobs.set('d~1', { status: 'running', step: 'Esperando que la Mac pida la canción' });
  r.orders.set('d~1', {});
  const out = r.stop();
  assert.equal(r.orders.size, 0);
  assert.equal(out.job.status, 'error');
  assert.equal(out.job.error, 'Parado.');
  assert.equal(cover.file, 'la de antes');
});

test('«Parar» ends the export that runs, and says so when the video is already made', () => {
  const r = stopRoute({ file: '' });
  let ended = 0;
  const job: any = { status: 'running', step: 'Exportando el tráiler', stopExport: () => ended++ };
  r.jobs.set('d~1', job);
  assert.equal(r.stop().tooLate, undefined);
  assert.equal(ended, 1);
  assert.equal(job.step, 'Parando…');
  const made: any = { status: 'running', step: 'Portada elegida', exported: true };
  r.jobs.set('d~1', made);
  assert.equal(r.stop().tooLate, true);
  assert.equal(made.cancelRequested, undefined);
  assert.equal(made.step, 'Portada elegida');
});

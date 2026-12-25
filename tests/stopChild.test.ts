// «Parar» of a trailer's montage: the program that is exporting ends, also when it is paused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { stopChild } from '../server/stopChild';

const closed = (p: any) => new Promise<string>((r) => p.on('close', (code: number | null, signal: string | null) => r(String(signal ?? code))));

test('a program that is working ends at once', async () => {
  const p = spawn('sleep', ['30']);
  const end = closed(p);
  stopChild(p, 4000);
  assert.equal(await end, 'SIGTERM');
  stopChild(p); // (already gone: nothing happens)
});

test('one that is paused is ended a moment later', async () => {
  const p = spawn('sleep', ['30']);
  const end = closed(p);
  p.kill('SIGSTOP');
  const t0 = Date.now();
  stopChild(p, 300);
  assert.equal(await end, 'SIGKILL');
  assert.ok(Date.now() - t0 >= 250);
});

test('the montage of a trailer hands its export to «Parar», and leaves no half-made file', () => {
  const src = fs.readFileSync('server.ts', 'utf8');
  const render = src.slice(src.indexOf("setStep('Exportando el tráiler', 48)"), src.indexOf('// Older exports of this trailer are removed'));
  assert.match(render, /job\.stopExport = \(\) => stopChild\(proc\)/);
  assert.match(render, /if \(job\.cancelRequested\) \{[\s\S]{0,200}unlinkSync\(tmpOut\)[\s\S]{0,120}reject\(new Error\('Parado\.'\)\)/);
  const route = src.slice(src.indexOf("app.post('/api/viral-clips/trailer/stop'"), src.indexOf('/** Starts a trailer'));
  assert.match(route, /job\.stopExport\?\.\(\)/);
});

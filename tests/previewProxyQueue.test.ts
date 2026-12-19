import test from 'node:test';
import assert from 'node:assert/strict';
import { previewProxyHoldReasonFor } from '../src/utils/previewProxyQueue';

const free = { pausedByHand: false, exportRunning: false, viralExportRunning: false, load: 4, maxLoad: 16 };

test('copias: libres con la Mac tranquila y sin exportación', () => {
  assert.equal(previewProxyHoldReasonFor(free), '');
});

test('copias: en espera durante una exportación (también la de Viral Clips)', () => {
  assert.equal(previewProxyHoldReasonFor({ ...free, exportRunning: true }), 'export');
  assert.equal(previewProxyHoldReasonFor({ ...free, viralExportRunning: true }), 'viral-export');
});

test('copias: en espera con la Mac cargada; carga desconocida no bloquea', () => {
  assert.equal(previewProxyHoldReasonFor({ ...free, load: 16.5 }), 'load');
  assert.equal(previewProxyHoldReasonFor({ ...free, load: 16 }), '');
  assert.equal(previewProxyHoldReasonFor({ ...free, load: NaN }), '');
});

test('copias: la pausa a mano manda sobre todo lo demás', () => {
  assert.equal(previewProxyHoldReasonFor({ ...free, pausedByHand: true, exportRunning: true, load: 99 }), 'paused');
});

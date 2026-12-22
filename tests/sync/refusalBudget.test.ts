import test from 'node:test';
import assert from 'node:assert/strict';
import { RefusalBudget, cheapHash, clipListDiffSignature } from '../../src/sync/refusalBudget';

const MIN = 60 * 1000;

test('refusal budget: three sends, then held back until the retry time', () => {
  const b = new RefusalBudget();
  const k = 'doc-1|folder|46|name|46_x_Broll_4K.mp4|0';
  let t = 1_000_000;
  for (let i = 0; i < 3; i++) {
    assert.equal(b.allows(k, t), true, `send ${i + 1}`);
    b.sent(k, t);
    t += 3500;
  }
  assert.equal(b.allows(k, t), false, 'the 4th pass is held back');
  assert.equal(b.allows(k, t + 29 * MIN), false);
  assert.equal(b.allows(k, t + 30 * MIN), true, 'one probe after 30 minutes');
  b.sent(k, t + 30 * MIN);
  assert.equal(b.allows(k, t + 30 * MIN + 3500), false, 'and held back again');
});

test('refusal budget: another change has its own budget', () => {
  const b = new RefusalBudget({ maxTries: 2 });
  b.sent('d|folder|46|name|a|0', 0);
  b.sent('d|folder|46|name|a|0', 1);
  assert.equal(b.allows('d|folder|46|name|a|0', 2), false);
  assert.equal(b.allows('d|folder|47|name|b|0', 2), true, 'another clip');
  assert.equal(b.allows('d|folder|46|name|a|99', 2), true, 'the same name written again later (new file time)');
});

test('refusal budget: a fix that stuck is forgotten, one still wanted is not', () => {
  const b = new RefusalBudget({ maxTries: 2 });
  const stuck = 'd|folder|10|name|a|0';
  const refused = 'd|folder|46|name|b|0';
  const other = 'e|folder|46|name|b|0';
  b.sent(stuck, 0);
  b.sent(refused, 0);
  b.sent(refused, 3500);
  b.sent(other, 0);
  // 30 s later: too soon, the reply may still be on its way
  b.settle('d|folder|', new Set([refused]), 30_000);
  assert.equal(b.size, 3);
  b.settle('d|folder|', new Set([refused]), 61_000);
  assert.equal(b.size, 2, 'the one that stuck is gone; the other documentary is untouched');
  assert.equal(b.allows(refused, 61_000), false, 'still held back');
  assert.equal(b.allows(stuck, 61_000), true);
  // the refused one is finally accepted (not wanted any more): its budget starts again
  b.settle('d|folder|', new Set(), 3500 + 61_000);
  assert.equal(b.allows(refused, 3500 + 61_000), true);
});

test('refusal budget: one warning per hold', () => {
  const b = new RefusalBudget({ maxTries: 1 });
  b.sent('k', 0);
  assert.equal(b.shouldWarn('k'), true);
  assert.equal(b.shouldWarn('k'), false);
  b.sent('k', 30 * MIN);
  assert.equal(b.shouldWarn('k'), true, 'sent again (the 30-minute probe) and held again: a new warning');
  assert.equal(b.shouldWarn('k'), false);
  b.settle('k', new Set(), 31 * MIN + 1000);
  assert.equal(b.shouldWarn('k'), true, 'forgotten with its entry');
});

test('clip list difference: nothing when the values are the same', () => {
  const cur = [
    { clipNumber: 1, id: 'a', videoPrompt: 'x', auditStatus: 'ok', tags: ['p', 'q'], meta: { b: 1, a: 2 } },
    { clipNumber: 2, id: 'b', videoPrompt: 'y' },
  ];
  const sameValues = [
    { id: 'a', clipNumber: 1, auditStatus: 'ok', videoPrompt: 'x', tags: ['p', 'q'], meta: { a: 2, b: 1 }, extra: undefined },
    { clipNumber: 2, id: 'b', videoPrompt: 'y' },
  ];
  assert.equal(clipListDiffSignature(cur, sameValues), '');
  assert.equal(clipListDiffSignature(cur, cur), '');
  assert.equal(clipListDiffSignature([], []), '');
  assert.equal(clipListDiffSignature(null, undefined), '');
});

test('clip list difference: names the clip, the field and the new value', () => {
  const cur = [
    { clipNumber: 21, auditStatus: 'ok', auditReason: 'Sincronizado' },
    { clipNumber: 22, auditStatus: 'ok' },
  ];
  const next = [
    { clipNumber: 21, auditStatus: 'warning', auditReason: 'Posible repetición' },
    { clipNumber: 22, auditStatus: 'ok' },
  ];
  const sig = clipListDiffSignature(cur, next);
  assert.equal(sig, ['21.auditReason="Posible repetición"', '21.auditStatus="warning"'].join('\u0001'));
  // the same proposal against the same copy gives the same signature (that is what the budget counts)
  assert.equal(clipListDiffSignature(cur, next.map((c) => ({ ...c }))), sig);
  // a value that only moved back (the Mac kept its own) is a different signature from the opposite change
  assert.notEqual(clipListDiffSignature(next, cur), sig);
});

test('clip list difference: added, removed and cleared', () => {
  assert.notEqual(clipListDiffSignature([{ clipNumber: 1 }], [{ clipNumber: 1 }, { clipNumber: 2 }]), '');
  assert.notEqual(clipListDiffSignature([{ clipNumber: 1 }, { clipNumber: 2 }], [{ clipNumber: 1 }]), '');
  assert.equal(
    clipListDiffSignature([{ clipNumber: 1, videoSavedFileName: 'a.mp4' }], [{ clipNumber: 1 }]),
    '1.videoSavedFileName=null'
  );
});

test('cheapHash: stable, 8 hex digits, different for different text', () => {
  assert.match(cheapHash(''), /^[0-9a-f]{8}$/);
  assert.equal(cheapHash('abc'), cheapHash('abc'));
  assert.notEqual(cheapHash('abc'), cheapHash('abd'));
});

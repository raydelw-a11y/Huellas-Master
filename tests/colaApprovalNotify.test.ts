import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COLA_NOTIFY_DISPATCHER_AGY_ID,
  COLA_NOTIFY_SENDER,
  COLA_NOTIFY_SMM_ID,
  buildColaApprovalNotificationTargets,
  classifyPuenteDeliveryOutcome,
} from '../server/colaApprovalNotify';

test('buildColaApprovalNotificationTargets wakes SMM (544adad9) and both Dispatchers using valid --from flags (zero --from-id)', () => {
  const targets = buildColaApprovalNotificationTargets({
    id: 'v15-vc-next',
    title: 'Krakatoa 1883 VC#1',
    docLabel: 'Video 15 · Krakatoa',
    version: 'v1',
    approvedAt: '12/30/2026 11:25 PM',
    approvedSha256: '1d334a9f31e0abcdef123456',
    approvedNetworks: ['rumble', 'facebook', 'instagram', 'tiktok'],
  });

  assert.equal(targets.length, 3);
  assert.equal(targets[0].label, 'Social Media Manager');
  assert.equal(targets[0].args[0], 'to-agy');
  assert.equal(targets[0].args[1], COLA_NOTIFY_SMM_ID);
  assert.equal(targets[0].args[3], '--from');
  assert.equal(targets[0].args[4], COLA_NOTIFY_SENDER);
  assert.equal(targets[0].fallbackArgs?.[1], 'Social Media Manager');

  assert.equal(targets[1].label, 'Despachador (Antigravity)');
  assert.equal(targets[1].args[0], 'to-agy');
  assert.equal(targets[1].args[1], COLA_NOTIFY_DISPATCHER_AGY_ID);
  assert.equal(targets[1].fallbackArgs?.[1], 'Despachador');

  assert.equal(targets[2].label, 'Despachador (Claude)');
  assert.equal(targets[2].args[0], 'to-claude');
  assert.equal(targets[2].args[1], 'Despachador');
  assert.equal(targets[2].args[3], '--from');
  assert.equal(targets[2].args[4], COLA_NOTIFY_SENDER);

  for (const t of targets) {
    assert.equal(t.args.includes('--from-id'), false, `Target ${t.label} MUST NOT use invalid --from-id`);
    if (t.fallbackArgs) {
      assert.equal(t.fallbackArgs.includes('--from-id'), false);
    }
    assert.match(t.args[2], /v15-vc-next/);
    assert.match(t.args[2], /1d334a9f31e0/);
    assert.match(t.args[2], /rumble, facebook, instagram, tiktok/);
  }
});

test('Skeptic R1: timeout marks entrega_incierta with zero fallback retry; missing recipient allows fallback; stdout distinguishes confirmado vs enviado', () => {
  // 1) Timeout -> entrega_incierta & canFallback: false (never duplicate!)
  const timedOut = classifyPuenteDeliveryOutcome({
    err: { killed: true, message: 'Command failed' },
    stdout: '',
    stderr: '',
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.state, 'entrega_incierta');
  assert.equal(timedOut.canFallback, false);

  // 2) Missing recipient -> canFallback: true
  const missing = classifyPuenteDeliveryOutcome({
    err: { code: 1, message: 'exit 1' },
    stdout: '',
    stderr: 'puente: no encuentro ninguna conversación de Antigravity llamada «544adad9»',
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.state, 'destinatario_no_encontrado');
  assert.equal(missing.canFallback, true);

  // 3) Generic non-recipient error -> canFallback: false
  const generic = classifyPuenteDeliveryOutcome({
    err: { code: 2, message: 'permission denied' },
    stdout: '',
    stderr: 'EACCES',
  });
  assert.equal(generic.ok, false);
  assert.equal(generic.state, 'fallo');
  assert.equal(generic.canFallback, false);

  // 4) Real puente stdout distinguishes confirmado vs enviado (buzón)
  const confirmed = classifyPuenteDeliveryOutcome({
    err: null,
    stdout: 'entregado a la sesión de Claude «Despachador» (estaba escuchando) · mensaje p1234',
  });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.state, 'confirmado');

  const queued = classifyPuenteDeliveryOutcome({
    err: null,
    stdout: 'guardado en el buzón de «Despachador» (sin escuchar ahora)',
  });
  assert.equal(queued.ok, true);
  assert.equal(queued.state, 'enviado');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  registerGeminiProductionRoutes,
  validateAuditAttachPaths,
  AUDIT_PROMPT_MAX_ATTACHMENTS,
  GEMINI_PROD_REVIEW_STAGE,
} from '../server/geminiProduction';

const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'audit-prompt-'));

test('validateAuditAttachPaths valida raíces seguras con realpathSync, extensiones y tope de 4 archivos', () => {
  const safeRoot = mkTmp();
  const outsideRoot = mkTmp();
  const okFiles = ['a.mp4', 'b.jpg', 'c.jpeg', 'd.png', 'e.webp'].map((n) => {
    const f = path.join(safeRoot, n);
    fs.writeFileSync(f, 'x');
    return f;
  });
  const badExt = path.join(safeRoot, 'script.sh');
  fs.writeFileSync(badExt, '#!/bin/sh\n');
  const outsideFile = path.join(outsideRoot, 'secret.png');
  fs.writeFileSync(outsideFile, 'x');
  const escapeLink = path.join(safeRoot, 'escape.png');
  fs.symlinkSync(outsideFile, escapeLink);

  // Sin adjuntos -> permitido
  assert.deepEqual(validateAuditAttachPaths(undefined, [safeRoot]), { ok: true, paths: [] });

  // Hasta 4 archivos válidos dentro de raíz segura
  const four = validateAuditAttachPaths(okFiles.slice(0, 4), [safeRoot]);
  assert.equal(four.ok, true);
  assert.equal(four.paths?.length, 4);

  // Más de 4 archivos rechazado
  assert.equal(AUDIT_PROMPT_MAX_ATTACHMENTS, 4);
  assert.equal(validateAuditAttachPaths(okFiles, [safeRoot]).ok, false);

  // Extensión no permitida rechazada
  assert.equal(validateAuditAttachPaths([badExt], [safeRoot]).ok, false);

  // Archivo fuera de raíces permitidas rechazado
  assert.equal(validateAuditAttachPaths([outsideFile], [safeRoot]).ok, false);

  // Symlink dentro de raíz segura apuntando fuera rechazado vía fs.realpathSync
  assert.equal(validateAuditAttachPaths([escapeLink], [safeRoot]).ok, false);

  // Archivo inexistente o ruta relativa rechazados
  assert.equal(validateAuditAttachPaths([path.join(safeRoot, 'nope.mp4')], [safeRoot]).ok, false);
  assert.equal(validateAuditAttachPaths(['relative/a.mp4'], [safeRoot]).ok, false);

  // En macOS os.tmpdir() devuelve /var/folders/... mientras realpathSync devuelve /private/var/folders/...:
  // validar directamente contra defaultAuditAttachRoots() sin falsos rechazos.
  const neutralTmp = path.join(mkTmp(), 'clip_neutro_01.mp4');
  fs.writeFileSync(neutralTmp, 'fakemp4');
  const tmpCheck = validateAuditAttachPaths([neutralTmp]);
  assert.equal(tmpCheck.ok, true);
  assert.equal(tmpCheck.paths?.[0], fs.realpathSync(neutralTmp));
});

function makeAuditHarness(opts: {
  isDirectLocal?: () => boolean;
  externalBusy?: () => string;
  auditRoots?: string[];
} = {}) {
  const dir = mkTmp();
  const orders: any[] = [];
  const dropped: string[] = [];
  const claimedAt = new Map<string, number>();
  const postHandlers: Record<string, (req: any, res: any) => any> = {};
  const fakeApp = {
    get: () => {},
    post: (p: string, fn: any) => {
      postHandlers[p] = fn;
    },
  };
  const handlers = registerGeminiProductionRoutes(fakeApp, {
    dataDir: dir,
    port: 4200,
    readDocumentaries: () => [],
    resolveDocFolder: () => '',
    enqueueGeminiOrder: (cmd) => {
      orders.push(cmd);
      claimedAt.set(String(cmd.commandId), Date.now());
    },
    dropGeminiOrder: (id) => {
      dropped.push(id);
      claimedAt.delete(id);
    },
    orderClaimedAt: (id) => claimedAt.get(id) || 0,
    extensionSeenAgoMs: () => 500,
    ffmpegPath: () => 'ffmpeg',
    isLocalCaller: () => true,
    isDirectLocalRequest: opts.isDirectLocal || (() => true),
    auditAttachRoots: opts.auditRoots || [dir],
    externalGeminiBusyReason: opts.externalBusy || (() => ''),
  });

  const post = (body: any) =>
    new Promise<{ status: number; body: any }>((resolve) => {
      let status = 200;
      const res: any = {
        writableEnded: false,
        status(code: number) {
          status = code;
          return this;
        },
        json(payload: any) {
          this.writableEnded = true;
          resolve({ status, body: payload });
        },
        on() {},
      };
      void postHandlers['/api/gemini-prod/audit-prompt']({ body }, res);
    });

  return { dir, orders, dropped, handlers, post };
}

test('POST /api/gemini-prod/audit-prompt exige isDirectLocalRequest, valida entradas y respeta busyReason', async () => {
  let directLocal = false;
  let extBusy = '';
  const h = makeAuditHarness({
    isDirectLocal: () => directLocal,
    externalBusy: () => extBusy,
  });

  // Rechaza no-local con 403 (aunque isLocalCaller sea true)
  const denied = await h.post({ prompt: 'Revisa este clip.' });
  assert.equal(denied.status, 403);
  directLocal = true;

  // Falta prompt o thinkingLevel inválido -> 400
  assert.equal((await h.post({ prompt: '' })).status, 400);
  assert.equal((await h.post({ prompt: 'Hola', thinkingLevel: 'EXTREME' })).status, 400);

  // Si Viral Clips o documental está usando Gemini -> 409 busy
  extBusy = 'revisión de un viral o tráiler';
  const busyRes = await h.post({ prompt: 'Revisa este clip.' });
  assert.equal(busyRes.status, 409);
  assert.equal(busyRes.body.busy, true);
});

test('POST /api/gemini-prod/audit-prompt despacha REVIEW en segundo plano (HELIUM + MEDIUM, closeTabAfterAnswer) y acepta JSON corto', async () => {
  const h = makeAuditHarness();
  const frame = path.join(h.dir, 'frame_01.jpg');
  fs.writeFileSync(frame, 'fakejpeg');

  const p = h.post({
    prompt: 'Responde JSON con defectos del clip.',
    attachPaths: [frame],
  });

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(h.orders.length, 1);
  const o = h.orders[0];
  assert.equal(o.stageNumber, GEMINI_PROD_REVIEW_STAGE);
  assert.equal(o.preferredModel, 'HELIUM');
  assert.equal(o.thinkingLevel, 'MEDIUM');
  assert.equal(o.enableHighModel, false);
  assert.equal(o.parallelNewTab, true);
  assert.equal(o.focusTab, false);
  assert.equal(o.closeTabAfterAnswer, true);
  assert.deepEqual(o.attachPaths, [fs.realpathSync(frame)]);
  // Comparte busyReason mientras está en vuelo (evita choque con Viral Clips / documental)
  assert.match(h.handlers.busyReason(), /REVIEW/);

  // Respuesta corta (< 200 caracteres, sin VEREDICTO): válida para audit-prompt
  const shortJson = '{"ok":true,"defects":[]}';
  assert.equal(
    h.handlers.handleRemoteResult({
      remoteCommandId: o.commandId,
      stageNumber: GEMINI_PROD_REVIEW_STAGE,
      text: shortJson,
    }),
    true
  );

  const res = await p;
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.text, shortJson);
  assert.equal(res.body.model, 'HELIUM');
  assert.equal(res.body.thinkingLevel, 'MEDIUM');
  assert.equal(res.body.attachedCount, 1);
  assert.equal(h.handlers.busyReason(), '');
});

test('POST /api/gemini-prod/audit-prompt soporta thinkingLevel HIGH y devuelve 429 en rate limit', async () => {
  const h = makeAuditHarness();

  const pHigh = h.post({ prompt: 'Audita con pensamiento alto.', thinkingLevel: 'HIGH' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(h.orders[0].thinkingLevel, 'HIGH');
  assert.equal(h.orders[0].enableHighModel, true);
  h.handlers.handleRemoteResult({
    remoteCommandId: h.orders[0].commandId,
    stageNumber: GEMINI_PROD_REVIEW_STAGE,
    rateLimited: true,
    text: '',
  });
  const res = await pHigh;
  assert.equal(res.status, 429);
  assert.equal(res.body.limit, true);
});

test('POST /api/gemini-prod/audit-prompt no marca 429 cuando una respuesta v4B/audit válida menciona "límite" o "limit"', async () => {
  const h = makeAuditHarness();
  const samples = [
    `COMPROBACION 1: CONFIRMADO — La figura permanece quieta y llega al límite del encuadre sin deformarse ni atravesar objetos cercanos. ${'Detalle adicional de verificación. '.repeat(10)}\nCOMPROBACION 2: DESCARTADO — El movimiento de la mano se mantiene sin superar el limit físico visible en la toma original.`,
    '**COMPROBACIÓN 1:** DESCARTADO — El borde derecho queda justo en el límite de la cubierta.',
    'SOSPECHA 1: La sombra parece cortarse cerca del límite superior del marco.',
    'LIMPIO — Sin fallos visibles pese a que el humo alcanza el límite de la vela.',
    'MARCAR: Revisar si el remo roza el limit de la borda.',
    'NINGUNA',
  ];

  for (const sample of samples) {
    const p = h.post({ prompt: 'Revisa este clip con formato v4B.' });
    await new Promise((r) => setTimeout(r, 20));
    const o = h.orders[h.orders.length - 1];
    assert.equal(
      h.handlers.handleRemoteResult({
        remoteCommandId: o.commandId,
        stageNumber: GEMINI_PROD_REVIEW_STAGE,
        text: sample,
      }),
      true
    );
    const res = await p;
    assert.equal(res.status, 200, sample);
    assert.equal(res.body.ok, true, sample);
    assert.equal(res.body.limit, undefined, sample);
    assert.equal(res.body.text, sample, 'debe conservar el texto entero sin truncar a 300 chars');
  }
});

test('POST /api/gemini-prod/audit-prompt sigue detectando avisos reales de límite/cuota y devuelve 429', async () => {
  const realLimits = [
    'Has alcanzado tu límite de uso de Gemini. Vuelve a intentarlo más tarde.',
    'You have reached your usage limit. Please try again later.',
    'Demasiadas solicitudes (1155). Vuelve a intentarlo más tarde.',
  ];

  for (const warning of realLimits) {
    // Un harness nuevo por aviso: noteRateLimit() del primero activa cooldown compartido en el mismo semáforo.
    const h = makeAuditHarness();
    const p = h.post({ prompt: 'Revisa este clip.' });
    await new Promise((r) => setTimeout(r, 20));
    const o = h.orders[h.orders.length - 1];
    assert.equal(
      h.handlers.handleRemoteResult({
        remoteCommandId: o.commandId,
        stageNumber: GEMINI_PROD_REVIEW_STAGE,
        text: warning,
      }),
      true
    );
    const res = await p;
    assert.equal(res.status, 429, warning);
    assert.equal(res.body.ok, false, warning);
    assert.equal(res.body.limit, true, warning);
  }
});

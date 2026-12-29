/**
 * Direct-local Express routes exposing Video Auditor's strictly AVISO-only catalog (`blocking: false`, 0 credits).
 */
import type express from 'express';
import { evaluatePromptHygieneAvisos } from './clipAvisoCatalog';
import { ALL_LOCAL_AVISO_CHECKS, runLocalAvisoChecks, type LocalAvisoCheckName } from './clipAvisoRunner';
import { defaultAuditAttachRoots, validateAuditAttachPaths } from './geminiProduction';

export interface ClipAvisoRoutesDeps {
  isDirectLocalRequest: (req: express.Request) => boolean;
  ffmpegPath: () => string;
  auditAttachRoots?: string[];
  runLocalChecks?: typeof runLocalAvisoChecks;
}

const VALID_CHECKS = new Set<string>(ALL_LOCAL_AVISO_CHECKS);

export function registerClipAvisoRoutes(app: express.Application, deps: ClipAvisoRoutesDeps): void {
  const runChecks = deps.runLocalChecks ?? runLocalAvisoChecks;
  let localAvisoInFlight = false;

  // Pre-generation prompt hygiene check (0 credits, <1 ms, strictly AVISO).
  app.post('/api/clip-audit/prompt-avisos', (req, res) => {
    if (!deps.isDirectLocalRequest(req)) {
      return res.status(403).json({ ok: false, error: 'Solo peticiones locales directas desde la Mac.' });
    }
    const body = (req.body || {}) as Record<string, any>;
    const avisos = evaluatePromptHygieneAvisos({
      imagePrompt: typeof body.imagePrompt === 'string' ? body.imagePrompt : '',
      videoPrompt: typeof body.videoPrompt === 'string' ? body.videoPrompt : '',
      narration: typeof body.narration === 'string' ? body.narration : '',
      expectedCharacterNames: Array.isArray(body.expectedCharacterNames) ? body.expectedCharacterNames : undefined,
      isStaticBroll: body.isStaticBroll === true,
      sceneType: typeof body.sceneType === 'string' ? body.sceneType : undefined,
    });
    return res.status(200).json({ ok: true, blocking: false, severity: 'aviso', avisos });
  });

  // Post-generation local checks (0 credits, taskpolicy -c utility, ffmpeg -nostdin -threads 1, strictly AVISO).
  app.post('/api/clip-audit/local-avisos', async (req, res) => {
    if (!deps.isDirectLocalRequest(req)) {
      return res.status(403).json({ ok: false, error: 'Solo peticiones locales directas desde la Mac.' });
    }
    const body = (req.body || {}) as Record<string, any>;
    const videoPath = String(body.videoPath || '').trim();
    if (!videoPath) return res.status(400).json({ ok: false, error: 'Falta videoPath.' });

    const roots = deps.auditAttachRoots && deps.auditAttachRoots.length ? deps.auditAttachRoots : defaultAuditAttachRoots();
    const rawNeighbors = Array.isArray(body.neighbors) ? body.neighbors : [];
    const mainCheck = validateAuditAttachPaths([videoPath], roots);
    if (!mainCheck.ok || !mainCheck.paths?.length) {
      return res.status(400).json({ ok: false, error: mainCheck.error || 'Ruta de video inválida.' });
    }

    const validatedNeighbors: Array<{ clipNumber: number; path: string; timeSec?: number }> = [];
    for (const item of rawNeighbors.slice(0, 12)) {
      const p = String(item?.path || '').trim();
      const n = Number(item?.clipNumber);
      if (!p || !Number.isFinite(n)) continue;
      const nc = validateAuditAttachPaths([p], roots);
      if (nc.ok && nc.paths?.[0]) {
        validatedNeighbors.push({
          clipNumber: n,
          path: nc.paths[0],
          ...(Number.isFinite(Number(item?.timeSec)) ? { timeSec: Number(item.timeSec) } : {}),
        });
      }
    }

    const checks = Array.isArray(body.checks)
      ? (body.checks.filter((c: unknown) => typeof c === 'string' && VALID_CHECKS.has(c)) as LocalAvisoCheckName[])
      : undefined;

    if (localAvisoInFlight) {
      return res.status(409).json({
        ok: false,
        busy: true,
        error: 'Ya hay una auditoría local de clip en marcha; espera a que termine.',
      });
    }

    localAvisoInFlight = true;
    try {
      const result = await runChecks({
        ffmpegBin: deps.ffmpegPath(),
        videoPath: mainCheck.paths[0],
        checks,
        imagePrompt: typeof body.imagePrompt === 'string' ? body.imagePrompt : '',
        videoPrompt: typeof body.videoPrompt === 'string' ? body.videoPrompt : '',
        narration: typeof body.narration === 'string' ? body.narration : '',
        isStaticBroll: body.isStaticBroll === true,
        isArchivalPlate: body.isArchivalPlate === true,
        sceneType: typeof body.sceneType === 'string' ? body.sceneType : undefined,
        isTrailerOrDyk: body.isTrailerOrDyk === true,
        cameraFixed: body.cameraFixed !== false,
        allowMidAppearance: body.allowMidAppearance === true,
        durationSec: Number.isFinite(Number(body.durationSec)) ? Number(body.durationSec) : undefined,
        clipNumber: Number.isFinite(Number(body.clipNumber)) ? Number(body.clipNumber) : undefined,
        neighbors: validatedNeighbors,
      });
      return res.status(200).json({ ok: true, ...result });
    } finally {
      localAvisoInFlight = false;
    }
  });
}

/**
 * Direct-local Express routes exposing Video Auditor's strictly AVISO-only catalog (`blocking: false`, 0 credits).
 */
import type express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { evaluatePromptHygieneAvisos } from './clipAvisoCatalog';
import { ALL_LOCAL_AVISO_CHECKS, runLocalAvisoChecks, type LocalAvisoCheckName } from './clipAvisoRunner';
import { defaultAuditAttachRoots, validateAuditAttachPaths } from './geminiProduction';
import {
  checkSimilarNeighborScenes,
  compareGeneratedNeighborImages,
  SIMILAR_SCENES_DEFAULT_WINDOW,
  type SimilarImageInput,
  type SimilarSceneClipInput,
} from './similarScenesCheck';

export interface ClipAvisoRoutesDeps {
  isDirectLocalRequest: (req: express.Request) => boolean;
  ffmpegPath: () => string;
  auditAttachRoots?: string[];
  runLocalChecks?: typeof runLocalAvisoChecks;
  peekDoc?: (docId: string) => any | null;
  resolveDocClipsDir?: (doc: any) => string | null;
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
    // Momento 1 (Raydel 12/31 09:54 AM): advisory ±5 neighbor similarity check when writing/editing a clip prompt
    let similarScenes: ReturnType<typeof checkSimilarNeighborScenes> | null = null;
    const clipNumber = Number(body.clipNumber);
    if (Number.isFinite(clipNumber) && clipNumber > 0) {
      const docId = typeof body.docId === 'string' ? body.docId.trim() : '';
      const doc = docId && deps.peekDoc ? deps.peekDoc(docId) : null;
      const baseClips: SimilarSceneClipInput[] = Array.isArray(body.neighborClips)
        ? body.neighborClips
            .filter((c: any) => c && Number.isFinite(Number(c.clipNumber)))
            .map((c: any) => ({
              clipNumber: Number(c.clipNumber),
              imagePrompt: String(c.imagePrompt || ''),
              videoPrompt: String(c.videoPrompt || ''),
            }))
        : Array.isArray(doc?.clips)
          ? doc.clips
              .filter((c: any) => c && Number.isFinite(Number(c.clipNumber)))
              .map((c: any) => ({
                clipNumber: Number(c.clipNumber),
                imagePrompt: String(c.imagePrompt || ''),
                videoPrompt: String(c.videoPrompt || ''),
              }))
          : [];
      const merged = [
        ...baseClips.filter((c) => c.clipNumber !== clipNumber),
        {
          clipNumber,
          imagePrompt: typeof body.imagePrompt === 'string' ? body.imagePrompt : '',
          videoPrompt: typeof body.videoPrompt === 'string' ? body.videoPrompt : '',
        },
      ];
      similarScenes = checkSimilarNeighborScenes(merged, {
        targetClipNumber: clipNumber,
        windowSize: Number.isFinite(Number(body.windowSize)) ? Number(body.windowSize) : SIMILAR_SCENES_DEFAULT_WINDOW,
      });
    }
    return res.status(200).json({
      ok: true,
      blocking: false,
      severity: 'aviso',
      avisos,
      ...(similarScenes ? { similarScenes } : {}),
    });
  });

  // Momentos 1, 2 y 3 (Raydel 12/31 09:54 AM): advisory ±5 similar neighbor scenes check (prompts + optional generated images).
  let imageCheckInFlight = false;
  const collectDocInitialImages = (doc: any): SimilarImageInput[] => {
    const dir = deps.resolveDocClipsDir ? deps.resolveDocClipsDir(doc) : null;
    if (!dir || !fs.existsSync(dir)) return [];
    const byClip = new Map<number, string>();
    try {
      for (const f of fs.readdirSync(dir)) {
        // Skeptic R1 #1 + R2 #1: support BOTH `Inicial_292[_desc].jpg` / `Imagen_Inicial_292[_desc].jpg` AND `292_Imagen_Inicial[_desc].jpg`!
        const mPrefix = /^(?:Inicial|Broll|Imagen_Inicial)_0*(\d+)(?:_[^.]*)?\.(?:jpg|jpeg|png|webp)$/i.exec(f);
        const mNumFirst = /^0*(\d+)_(?:Inicial|Broll|Imagen_Inicial)(?:_[^.]*)?\.(?:jpg|jpeg|png|webp)$/i.exec(f);
        const m = mPrefix || mNumFirst;
        if (!m) continue;
        const n = Number(m[1]);
        if (!Number.isFinite(n)) continue;
        const isPreferred = /^(?:Inicial|Broll)_/i.test(f) || /^0*\d+_(?:Inicial|Broll)_/i.test(f);
        if (!byClip.has(n) || isPreferred) {
          byClip.set(n, path.join(dir, f));
        }
      }
    } catch {}
    return [...byClip.entries()].map(([clipNumber, filePath]) => ({ clipNumber, filePath }));
  };

  app.get('/api/documentaries/:id/similar-scenes-check', async (req, res) => {
    // Skeptic R1 #2: enforce direct-local request guard matching all other clip-audit routes
    if (!deps.isDirectLocalRequest(req)) {
      return res.status(403).json({ ok: false, error: 'Solo peticiones locales directas desde la Mac.' });
    }
    const docId = String(req.params.id || '').trim();
    const doc = docId && deps.peekDoc ? deps.peekDoc(docId) : null;
    if (!doc) return res.status(404).json({ ok: false, error: 'Documental no encontrado.' });
    const clips: SimilarSceneClipInput[] = Array.isArray(doc.clips)
      ? doc.clips
          .filter((c: any) => c && Number.isFinite(Number(c.clipNumber)))
          .map((c: any) => ({
            clipNumber: Number(c.clipNumber),
            imagePrompt: String(c.imagePrompt || ''),
            videoPrompt: String(c.videoPrompt || ''),
          }))
      : [];
    const targetClipNumber = req.query.clipNumber !== undefined ? Number(req.query.clipNumber) : undefined;
    const windowSize = req.query.window !== undefined ? Number(req.query.window) : SIMILAR_SCENES_DEFAULT_WINDOW;
    const promptResult = checkSimilarNeighborScenes(clips, {
      ...(targetClipNumber !== undefined && Number.isFinite(targetClipNumber) ? { targetClipNumber } : {}),
      windowSize: Number.isFinite(windowSize) ? windowSize : SIMILAR_SCENES_DEFAULT_WINDOW,
    });
    const includeImages = String(req.query.includeImages || '') === '1';
    let imageResult: Awaited<ReturnType<typeof compareGeneratedNeighborImages>> | null = null;
    if (includeImages) {
      if (imageCheckInFlight) {
        return res.status(409).json({ ok: false, busy: true, error: 'Ya hay una comparación de imágenes vecinas en marcha.' });
      }
      imageCheckInFlight = true;
      try {
        imageResult = await compareGeneratedNeighborImages(collectDocInitialImages(doc), {
          ffmpegBin: deps.ffmpegPath(),
          windowSize: Number.isFinite(windowSize) ? windowSize : SIMILAR_SCENES_DEFAULT_WINDOW,
          ...(targetClipNumber !== undefined && Number.isFinite(targetClipNumber) ? { targetClipNumber } : {}),
        });
      } finally {
        imageCheckInFlight = false;
      }
    }
    return res.status(200).json({
      ok: true,
      blocking: false,
      severity: 'aviso',
      enabled: promptResult.enabled,
      windowSize: promptResult.windowSize,
      warnings: promptResult.warnings,
      ...(imageResult
        ? {
            imageWarnings: imageResult.warnings,
            imageStats: {
              analyzedCount: imageResult.analyzedCount,
              failedCount: imageResult.failedCount,
              failedClips: imageResult.failedClips,
              comparedPairs: imageResult.comparedPairs,
              targetImageMissing: imageResult.targetImageMissing,
            },
          }
        : {}),
    });
  });

  app.post('/api/documentaries/:id/similar-scenes-check', (req, res) => {
    // Skeptic R1 #2: enforce direct-local request guard matching all other clip-audit routes
    if (!deps.isDirectLocalRequest(req)) {
      return res.status(403).json({ ok: false, error: 'Solo peticiones locales directas desde la Mac.' });
    }
    const docId = String(req.params.id || '').trim();
    const doc = docId && deps.peekDoc ? deps.peekDoc(docId) : null;
    if (!doc) return res.status(404).json({ ok: false, error: 'Documental no encontrado.' });
    const body = (req.body || {}) as Record<string, any>;
    const clipNumber = Number(body.clipNumber);
    if (!Number.isFinite(clipNumber) || clipNumber <= 0) {
      return res.status(400).json({ ok: false, error: 'Falta clipNumber válido.' });
    }
    const baseClips: SimilarSceneClipInput[] = Array.isArray(doc.clips)
      ? doc.clips
          .filter((c: any) => c && Number.isFinite(Number(c.clipNumber)) && Number(c.clipNumber) !== clipNumber)
          .map((c: any) => ({
            clipNumber: Number(c.clipNumber),
            imagePrompt: String(c.imagePrompt || ''),
            videoPrompt: String(c.videoPrompt || ''),
          }))
      : [];
    baseClips.push({
      clipNumber,
      imagePrompt: typeof body.imagePrompt === 'string' ? body.imagePrompt : '',
      videoPrompt: typeof body.videoPrompt === 'string' ? body.videoPrompt : '',
    });
    const windowSize = Number.isFinite(Number(body.windowSize)) ? Number(body.windowSize) : SIMILAR_SCENES_DEFAULT_WINDOW;
    const result = checkSimilarNeighborScenes(baseClips, { targetClipNumber: clipNumber, windowSize });
    return res.status(200).json({
      ok: true,
      blocking: false,
      severity: 'aviso',
      ...result,
    });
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

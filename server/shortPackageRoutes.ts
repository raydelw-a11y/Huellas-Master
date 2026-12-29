// Express routes for Hoja 2: automated short package (server/shortPackage.ts, 12/28/2026).
// Local Mac callers only (same guard as server/shortReviewRoutes.ts).
// Never publishes or auto-approves anything.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  checkShortProvenance,
  getShortPackageStatus,
  markShortPublishedIdempotent,
  runShortPackage,
  type Look916Config,
  type PublishableNetwork,
  type ShortReviewEnqueuer,
} from './shortPackage';

function resolveRealAncestor(targetPath: string): string {
  let current = path.resolve(targetPath);
  const missingTail: string[] = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    missingTail.unshift(path.basename(current));
    current = parent;
  }
  const realBase = fs.existsSync(current) ? fs.realpathSync(current) : current;
  return missingTail.length > 0 ? path.join(realBase, ...missingTail) : realBase;
}

function isPathInsideAny(filePath: string, roots: string[]): boolean {
  if (!filePath) return false;
  const resolvedTarget = resolveRealAncestor(filePath);
  return roots.some((root) => {
    if (!root) return false;
    const realBase = resolveRealAncestor(root);
    const rel = path.relative(realBase, resolvedTarget);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
}

export interface ShortPackageRouteDeps {
  storeRoot: string;
  viralDir: string;
  videosRoot: string;
  colaDir?: string;
  ffmpegPath: () => string;
  getLook916: (docId?: string) => Look916Config;
  shortReview: ShortReviewEnqueuer;
  isLocal: (req: any) => boolean;
  applyLocalPublishedMark: (payload: {
    docId: string;
    clipId: string;
    network: PublishableNetwork;
    publishedAt: string;
    atMs: number;
    publishedUrl: string;
    publishedPostId: string;
  }) => Promise<{ ok: boolean; error?: string; publishedNetworks?: string[]; rollback?: () => Promise<void> }>;
}

export function registerShortPackageRoutes(app: any, deps: ShortPackageRouteDeps) {
  const local = (req: any, res: any) => {
    if (deps.isLocal(req)) return true;
    res.status(403).json({ ok: false, error: 'Solo desde la Mac.' });
    return false;
  };

  app.get('/api/short-package/status', (req: any, res: any) => {
    if (!local(req, res)) return;
    try {
      const pieceId = String(req.query?.pieceId || '').trim() || undefined;
      res.json(getShortPackageStatus({ storeRoot: deps.storeRoot, colaDir: deps.colaDir, pieceId }));
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'No se pudo leer el estado del paquete.' });
    }
  });

  app.post('/api/short-package/check-provenance', (req: any, res: any) => {
    if (!local(req, res)) return;
    try {
      const provenance = req.body?.provenance;
      if (!provenance || typeof provenance !== 'object') {
        return res.status(400).json({ ok: false, error: 'Falta el objeto provenance.' });
      }
      const existing = Array.isArray(req.body?.existingRecords) ? req.body.existingRecords : [];
      const result = checkShortProvenance(provenance, existing);
      res.status(result.ok ? 200 : 409).json(result);
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'Error comprobando procedencia.' });
    }
  });

  app.post('/api/short-package/run', async (req: any, res: any) => {
    if (!local(req, res)) return;
    try {
      const body = req.body || {};
      const pieceId = String(body.pieceId || '').trim();
      const mp4Path = String(body.mp4Path || '').trim();
      const title = String(body.title || '').trim();
      if (!pieceId || !mp4Path || !title || !body.metadata || !body.provenance) {
        return res.status(400).json({ ok: false, error: 'Faltan pieceId, mp4Path, title, metadata o provenance.' });
      }
      const docId = String(body.metadata?.docId || '').trim();
      const rawKind = body.kind != null ? String(body.kind).trim().toLowerCase() : '';
      const rawType = body.pieceType != null ? String(body.pieceType).trim().toLowerCase() : '';
      if (rawKind && rawKind !== 'viral' && rawKind !== 'trailer') {
        return res.status(400).json({ ok: false, error: 'kind debe ser «viral» o «trailer».' });
      }
      if (rawType && rawType !== 'viral' && rawType !== 'trailer' && rawType !== 'dyk') {
        return res.status(400).json({ ok: false, error: 'pieceType debe ser «viral», «trailer» o «dyk».' });
      }
      if (rawKind === 'trailer' && rawType && rawType !== 'trailer') {
        return res.status(400).json({ ok: false, error: 'Contradicción: kind=trailer no puede llevar pieceType distinto de trailer.' });
      }
      if (rawKind === 'viral' && rawType === 'trailer') {
        return res.status(400).json({ ok: false, error: 'Contradicción: kind=viral no puede llevar pieceType=trailer.' });
      }
      // Single unified classification: derive both kind and pieceType consistently.
      const resolvedPieceType: 'viral' | 'trailer' | 'dyk' =
        rawType === 'trailer' || rawKind === 'trailer' ? 'trailer' : rawType === 'dyk' ? 'dyk' : 'viral';
      const resolvedKind: 'viral' | 'trailer' = resolvedPieceType === 'trailer' ? 'trailer' : 'viral';

      const allowedRoots = [deps.viralDir, deps.videosRoot, deps.storeRoot].filter(Boolean);
      if (!isPathInsideAny(mp4Path, allowedRoots)) {
        return res.status(400).json({ ok: false, error: 'mp4Path fuera de las carpetas permitidas.' });
      }
      const versionStr = body.version ? String(body.version).trim() : 'v1';
      // Unambiguous folder per pieceId + version (prevents doc#3 and doc~3 colliding on doc_3).
      const uniqueHash = crypto.createHash('sha1').update(`${pieceId}|${versionStr}`).digest('hex').slice(0, 10);
      const safeFolder = `${pieceId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48)}_${versionStr.replace(/[^A-Za-z0-9_-]/g, '_')}_${uniqueHash}`;
      const rawCoversDir = String(body.coversDir || '').trim();
      const coversDir = rawCoversDir
        ? path.join(rawCoversDir, safeFolder)
        : path.join(deps.viralDir, 'paquetes', safeFolder);
      if (!isPathInsideAny(coversDir, [deps.viralDir, deps.videosRoot])) {
        return res.status(400).json({ ok: false, error: 'coversDir fuera de las carpetas permitidas.' });
      }
      const rawRefs = Array.isArray(body.referenceVideos) ? body.referenceVideos : undefined;
      const safeRefs = rawRefs
        ? rawRefs.filter((r: any) => r && typeof r.mp4Path === 'string' && isPathInsideAny(r.mp4Path, allowedRoots))
        : undefined;
      if (rawRefs && safeRefs && safeRefs.length !== rawRefs.length) {
        return res.status(400).json({ ok: false, error: 'Algún referenceVideos.mp4Path está fuera de las carpetas permitidas.' });
      }
      const result = await runShortPackage({
        storeRoot: deps.storeRoot,
        colaDir: deps.colaDir,
        viralDir: deps.viralDir,
        videosRoot: deps.videosRoot,
        actor: String(body.actor || 'short-package').trim(),
        pieceId,
        kind: resolvedKind,
        pieceType: resolvedPieceType,
        lang: body.lang === 'es' ? 'es' : 'en',
        title,
        version: versionStr,
        docLabel: body.docLabel ? String(body.docLabel) : undefined,
        slotLabel: body.slotLabel ? String(body.slotLabel) : undefined,
        order: Number.isFinite(Number(body.order)) ? Number(body.order) : undefined,
        mp4Path,
        coversDir,
        look916: deps.getLook916(docId),
        metadata: body.metadata,
        provenance: body.provenance,
        existingProvenanceRecords: Array.isArray(body.existingProvenanceRecords) ? body.existingProvenanceRecords : [],
        measurements: body.measurements && typeof body.measurements === 'object' ? body.measurements : undefined,
        expectedW: Number.isFinite(Number(body.expectedW)) ? Number(body.expectedW) : undefined,
        expectedH: Number.isFinite(Number(body.expectedH)) ? Number(body.expectedH) : undefined,
        // Never accept client-supplied hdBadgePresent=true over HTTP; let AVFoundation inspect the real frame.
        hdBadgePresent: undefined,
        referenceVideos: safeRefs,
        ffmpegPath: deps.ffmpegPath(),
        shortReview: deps.shortReview,
        notes: body.notes ? String(body.notes) : undefined,
        targetNetworks: Array.isArray(body.targetNetworks) ? body.targetNetworks : undefined,
      });
      res.status(result.statusCode || (result.ok ? 200 : 400)).json(result);
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'Error armando el paquete del corto.' });
    }
  });

  app.post('/api/short-package/mark-published', async (req: any, res: any) => {
    if (!local(req, res)) return;
    try {
      const body = req.body || {};
      const pieceId = String(body.pieceId || '').trim();
      const network = String(body.network || '').trim();
      if (!pieceId || !network) {
        return res.status(400).json({ ok: false, error: 'Faltan pieceId o network.' });
      }
      const result = await markShortPublishedIdempotent({
        colaDir: deps.colaDir,
        pieceId,
        docId: body.docId ? String(body.docId) : undefined,
        clipId: body.clipId ? String(body.clipId) : undefined,
        network,
        publishedUrl: body.publishedUrl ? String(body.publishedUrl) : undefined,
        publishedPostId: body.publishedPostId ? String(body.publishedPostId) : undefined,
        mp4Path: body.mp4Path ? String(body.mp4Path) : undefined,
        mp4Sha256: body.mp4Sha256 ? String(body.mp4Sha256) : undefined,
        actor: body.actor ? String(body.actor) : 'short-package',
        atMs: Number.isFinite(Number(body.atMs)) ? Number(body.atMs) : undefined,
        applyLocalPublishedMark: deps.applyLocalPublishedMark,
      });
      res.status(result.statusCode).json(result);
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'Error marcando red publicada.' });
    }
  });
}

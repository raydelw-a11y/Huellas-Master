/**
 * HTTP routes for the «como espectador» Gemini web review (`server/viewerReview.ts`).
 *
 * Security invariants:
 * - Fail-closed 3-environment authorization via `deps.authorize(req)` (Mac :4200, Render/iPhone, GitHub Pages).
 * - Per-document and global switch enforced on `POST /api/viewer-review/run`.
 * - Symlink-safe confinement handled by `resolveViewerReviewTarget`.
 */
import {
  compareViewerReviews,
  formatViewerReviewForCola,
  isViewerReviewEnabledFor,
  isViewerReviewKind,
  readViewerReviewConfig,
  readViewerReviewResult,
  readViewerReviewVersions,
  resolveViewerReviewTarget,
  sha256OfFile,
  viewerReviewResultFile,
  writeViewerReviewConfig,
  type ViewerReview,
} from './viewerReview';

export interface ViewerReviewRouteDeps {
  storeDir: string;
  viralDir: string;
  review: ViewerReview;
  authorize: (req: any) => boolean;
  docFolderOf?: (docId: string) => string;
}

export function registerViewerReviewRoutes(app: any, deps: ViewerReviewRouteDeps): void {
  const guard = (req: any, res: any): boolean => {
    if (deps.authorize(req)) return true;
    res.status(401).json({ ok: false, error: 'Acceso no autorizado.' });
    return false;
  };

  app.get('/api/viewer-review/config', (req: any, res: any) => {
    if (!guard(req, res)) return;
    const config = readViewerReviewConfig(deps.storeDir);
    const docId = String(req.query?.docId || '').trim();
    res.json({
      ok: true,
      config,
      enabledForDoc: isViewerReviewEnabledFor(config, docId || undefined),
    });
  });

  app.post('/api/viewer-review/config', (req: any, res: any) => {
    if (!guard(req, res)) return;
    const rawDocId = req.body?.docId !== undefined ? String(req.body.docId).trim() : undefined;
    if (req.body?.docEnabled !== undefined && !rawDocId) {
      return res.status(400).json({ ok: false, error: 'docId requerido cuando se indica docEnabled.' });
    }
    const r = writeViewerReviewConfig(deps.storeDir, {
      enabled: typeof req.body?.enabled === 'boolean' ? req.body.enabled : undefined,
      docId: rawDocId,
      docEnabled: req.body?.docEnabled,
    });
    if (r.ok === false) return res.status(r.status).json({ ok: false, error: r.error });
    if (req.body?.enabled === false) {
      deps.review.purgeDisabled?.();
    } else if (req.body?.docEnabled === false && rawDocId) {
      deps.review.purgeDisabled?.(rawDocId);
    }
    const docId = rawDocId || '';
    res.json({
      ok: true,
      config: r.config,
      enabledForDoc: isViewerReviewEnabledFor(r.config, docId || undefined),
    });
  });

  app.post('/api/viewer-review/run', (req: any, res: any) => {
    if (!guard(req, res)) return;
    const resolved = resolveViewerReviewTarget({
      storeDir: deps.storeDir,
      viralDir: deps.viralDir,
      kind: req.body?.kind,
      docId: req.body?.docId,
      pieceId: req.body?.pieceId,
      runId: req.body?.runId,
      fileName: req.body?.fileName,
      title: req.body?.title,
      docFolderOf: deps.docFolderOf,
    });
    if (resolved.ok === false) {
      return res.status(resolved.status).json({ ok: false, error: resolved.error });
    }
    const config = readViewerReviewConfig(deps.storeDir);
    if (!isViewerReviewEnabledFor(config, resolved.target.docId || undefined)) {
      return res.status(409).json({
        ok: false,
        disabled: true,
        error: 'La revisión como espectador está desactivada para este documental.',
      });
    }
    const added = deps.review.add(resolved.target);
    if (added.ok === false) return res.status(added.status).json({ ok: false, error: added.error });
    const t = resolved.target;
    res.json({
      ok: true,
      position: added.position,
      already: added.already,
      target: {
        kind: t.kind,
        docId: t.docId,
        pieceId: t.pieceId,
        scope: t.scope,
        file: t.file.split('/').pop(),
      },
    });
  });

  app.get('/api/viewer-review/status', (req: any, res: any) => {
    if (!guard(req, res)) return;
    const kindRaw = req.query?.kind;
    if (!isViewerReviewKind(kindRaw)) {
      return res.status(400).json({ ok: false, error: 'kind debe ser documental, viral, trailer, dyk, format_explorer o pov_contemplative.' });
    }
    const config = readViewerReviewConfig(deps.storeDir);
    const resolved = resolveViewerReviewTarget({
      storeDir: deps.storeDir,
      viralDir: deps.viralDir,
      kind: kindRaw,
      docId: req.query?.docId,
      pieceId: req.query?.pieceId,
      runId: req.query?.runId,
      fileName: req.query?.fileName,
      docFolderOf: deps.docFolderOf,
    });
    const okTarget = resolved.ok === true ? resolved.target : null;
    const errRes = resolved.ok === false ? resolved : null;
    if (errRes && errRes.status === 400) {
      return res.status(400).json({ ok: false, error: errRes.error });
    }
    const docId = okTarget ? okTarget.docId : (errRes?.docId || String(req.query?.docId || '').trim());
    const pieceId = okTarget ? okTarget.pieceId : (errRes?.pieceId || String(req.query?.pieceId || req.query?.runId || '').trim());
    const scope = okTarget ? okTarget.scope : (kindRaw === 'format_explorer' ? String(req.query?.runId || req.query?.pieceId || '').trim() : docId);
    const resultFile = okTarget
      ? okTarget.resultFile
      : errRes?.resultFile || (scope && pieceId ? viewerReviewResultFile(deps.storeDir, kindRaw, scope, pieceId) : '');
    const saved = resultFile ? readViewerReviewResult(resultFile) : null;
    const versions = resultFile ? readViewerReviewVersions(resultFile) : [];
    const comparison =
      saved && saved.status === 'done' && saved.complete && saved.previousReview
        ? compareViewerReviews(saved.previousReview, saved)
        : null;
    const currentSha = okTarget ? sha256OfFile(okTarget.file) : '';
    const matchesCurrentVideo = Boolean(saved && saved.status === 'done' && saved.complete && saved.fileSha256 && currentSha && saved.fileSha256 === currentSha);
    const where = scope && pieceId ? deps.review.where(kindRaw, scope, pieceId) : { running: false, position: 0, step: '', waitingFor: '' };
    res.json({
      ok: true,
      config,
      enabledForDoc: isViewerReviewEnabledFor(config, docId || undefined),
      hasVideo: Boolean(okTarget),
      unavailableReason: okTarget ? '' : (errRes?.error || ''),
      ...where,
      result: saved,
      versions,
      comparison,
      matchesCurrentVideo,
      colaSummary: saved && matchesCurrentVideo ? (saved.colaSummary || formatViewerReviewForCola(saved)) : '',
    });
  });

  app.post('/api/viewer-review/cancel', (req: any, res: any) => {
    if (!guard(req, res)) return;
    const kindRaw = req.body?.kind;
    if (!isViewerReviewKind(kindRaw)) {
      return res.status(400).json({ ok: false, error: 'kind debe ser documental, viral, trailer, dyk, format_explorer o pov_contemplative.' });
    }
    const resolved = resolveViewerReviewTarget({
      storeDir: deps.storeDir,
      viralDir: deps.viralDir,
      kind: kindRaw,
      docId: req.body?.docId,
      pieceId: req.body?.pieceId,
      runId: req.body?.runId,
      fileName: req.body?.fileName,
      docFolderOf: deps.docFolderOf,
    });
    const docId = resolved.ok ? resolved.target.docId : String(req.body?.docId || '').trim();
    const pieceId = resolved.ok ? resolved.target.pieceId : String(req.body?.pieceId || req.body?.runId || '').trim();
    const scope = resolved.ok ? resolved.target.scope : (kindRaw === 'format_explorer' ? String(req.body?.runId || req.body?.pieceId || '').trim() : docId);
    res.json({ ok: true, cancelled: scope && pieceId ? deps.review.cancel(kindRaw, scope, pieceId) : false });
  });

  app.get('/api/viewer-review/queue', (req: any, res: any) => {
    if (!guard(req, res)) return;
    res.json({ ok: true, ...deps.review.list() });
  });
}

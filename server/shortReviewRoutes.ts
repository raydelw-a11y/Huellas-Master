// The routes of the viral-clip and trailer review in Gemini web (server/shortReview.ts, 12/25/2026). Only from the Mac
// itself (the sessions and Antigravity ask from here; the tunnel and the page never): a piece is asked for by its id,
// with its language and title if they differ from the saved ones, and its result is read back from next to the piece.
import type { ShortKind, ShortReview } from './shortReview';
import { resolveViralPiece, resolveTrailerPiece, readShortResult } from './shortReview';

export interface ShortReviewRouteDeps {
  /** data/viral-clips */
  viralDir: string;
  review: ShortReview;
  /** the request comes from the Mac itself, not through the tunnel */
  isLocal: (req: any) => boolean;
  /** the documentary's own folder ('' when unknown): a viral clip saved there may be read from it */
  docFolderOf?: (docId: string) => string;
}

const kindOf = (v: unknown): ShortKind | '' => (v === 'viral' || v === 'trailer' ? v : v === 'tráiler' || v === 'trailer ' ? 'trailer' : '');

export function registerShortReviewRoutes(app: any, deps: ShortReviewRouteDeps) {
  const resolve = (kind: ShortKind, id: unknown, lang?: unknown, title?: unknown, docId?: unknown) =>
    kind === 'viral'
      ? resolveViralPiece({ viralDir: deps.viralDir, id: String(id || ''), docId, lang, title, docFolderOf: deps.docFolderOf })
      : resolveTrailerPiece({ viralDir: deps.viralDir, id: String(id || ''), lang, title });
  const local = (req: any, res: any) => {
    if (deps.isLocal(req)) return true;
    res.status(403).json({ ok: false, error: 'Solo desde la Mac.' });
    return false;
  };

  // POST { kind: 'viral' | 'trailer', id, lang?, title? }: the piece goes to the queue (one at a time)
  app.post('/api/short-review', (req: any, res: any) => {
    if (!local(req, res)) return;
    const kind = kindOf(req.body?.kind);
    if (!kind) return res.status(400).json({ ok: false, error: 'kind tiene que ser «viral» o «trailer».' });
    const r = resolve(kind, req.body?.id, req.body?.lang, req.body?.title, req.body?.docId);
    if (r.ok === false) return res.status(r.status).json({ ok: false, error: r.error });
    const added = deps.review.add(r.piece);
    if (added.ok === false) return res.status(added.status).json({ ok: false, error: added.error });
    const p = r.piece;
    res.json({
      ok: true,
      position: added.position,
      already: added.already,
      piece: { kind: p.kind, id: p.id, docId: p.docId, lang: p.lang, title: p.title, file: p.file.split('/').pop() },
    });
  });

  // GET ?kind=&id=: where the piece is (reviewing, waiting) and its last result, saved next to it
  app.get('/api/short-review', (req: any, res: any) => {
    if (!local(req, res)) return;
    const kind = kindOf(req.query?.kind);
    if (!kind) return res.status(400).json({ ok: false, error: 'kind tiene que ser «viral» o «trailer».' });
    const r = resolve(kind, req.query?.id, undefined, undefined, req.query?.docId);
    if (r.ok === false && (r.status !== 409 || /varios documentales/i.test(r.error))) {
      return res.status(r.status).json({ ok: false, error: r.error });
    }
    const where = deps.review.where(kind, String(req.query?.id || '').trim());
    res.json({ ok: true, ...where, result: r.ok === true ? readShortResult(r.piece.resultFile) : null });
  });

  // GET: the piece being reviewed and the ones waiting
  app.get('/api/short-review/queue', (req: any, res: any) => {
    if (!local(req, res)) return;
    res.json({ ok: true, ...deps.review.list() });
  });

  // POST { kind, id }: out of the queue, or the one being reviewed stopped
  app.post('/api/short-review/cancel', (req: any, res: any) => {
    if (!local(req, res)) return;
    const kind = kindOf(req.body?.kind);
    if (!kind) return res.status(400).json({ ok: false, error: 'kind tiene que ser «viral» o «trailer».' });
    res.json({ ok: true, cancelled: deps.review.cancel(kind, String(req.body?.id || '').trim()) });
  });
}

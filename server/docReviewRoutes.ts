// The routes of the whole-documentary review (12/24/2026): the Mac's own check, the light copy's map, Gemini's pieces,
// the pictures of each finding and the user's marks. Like the exporter, they answer the app's pages (the global
// guards of server.ts: the tunnel asks for the Acceso Privado key); nothing here changes a documentary.
import path from 'node:path';
import type { TechReview, ReviewFinding, ReviewSeverity, ReviewMark } from './docReview';
import { readMarks, writeMark } from './docReview';
import type { GeminiDocReview, GeminiReviewState } from './docReviewGemini';
import { readCopyInfo } from './docReviewGemini';

export interface DocReviewRouteDeps {
  storeDir: string;
  tech: TechReview;
  gemini: GeminiDocReview;
  /** the documentary as it is now (its clips' prompts tell Gemini what each scene asked for) */
  peekDoc: (docId: string) => any | null;
  /** an export of that documentary is running (it may be remaking the light copy Gemini would cut) */
  exportBusy?: (docId: string) => boolean;
}

const docIdOf = (v: unknown) => String(v || '').trim().slice(0, 120);

/** What each clip's scene asked for, by clip number (the video prompt, else the picture's). */
export function clipAsksOf(doc: any): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of Array.isArray(doc?.clips) ? doc.clips : []) {
    const n = Number(c?.clipNumber);
    if (!Number.isFinite(n)) continue;
    const ask = String(c?.videoPrompt || c?.imagePrompt || '').replace(/\s+/g, ' ').trim();
    if (ask && !out[String(n)]) out[String(n)] = ask.slice(0, 400);
  }
  return out;
}

/** Gemini's state for the page: without its long answers unless asked. */
function geminiForPage(st: GeminiReviewState | null, full: boolean) {
  if (!st) return null;
  return {
    ...st,
    chunks: st.chunks.map((c) => (full ? c : { ...c, answer: undefined, description: undefined })),
  };
}

/** The open grave findings: not marked «dejar así» by the user. */
export function openGraveCount(findings: ReviewFinding[], marks: Record<string, { mark: ReviewMark }>): number {
  return findings.filter((f) => f.severity === 'grave' && marks[f.id]?.mark !== 'dejar').length;
}

export function registerDocReviewRoutes(app: any, deps: DocReviewRouteDeps) {
  // ---- the Mac's own check
  // POST { docId, clips?, voiceStartSec?, montageAt?, missing? }: without clips, the montage kept on the Mac
  app.post('/api/doc-review/tech', (req: any, res: any) => {
    const docId = docIdOf(req.body?.docId);
    if (!docId) return res.status(400).json({ ok: false, error: 'Falta el documental.' });
    const r = deps.tech.start({
      docId,
      clips: Array.isArray(req.body?.clips) ? req.body.clips : undefined,
      voiceStartSec: req.body?.voiceStartSec,
      montageAt: req.body?.montageAt,
      missing: Array.isArray(req.body?.missing) ? req.body.missing : undefined,
    });
    if ('error' in r) return res.status(r.status).json({ ok: false, error: r.error });
    res.json({ ok: true, started: true });
  });
  app.get('/api/doc-review/tech', (req: any, res: any) => {
    const docId = docIdOf(req.query?.docId);
    if (!docId) return res.status(400).json({ ok: false, error: 'Falta el documental.' });
    res.json({ ok: true, ...deps.tech.status(docId) });
  });
  app.post('/api/doc-review/tech/cancel', (_req: any, res: any) => {
    res.json({ ok: true, cancelled: deps.tech.cancel() });
  });

  // ---- the light copy (made by render-ffmpeg with reviewCopy: true)
  app.get('/api/doc-review/copy', (req: any, res: any) => {
    const docId = docIdOf(req.query?.docId);
    if (!docId) return res.status(400).json({ ok: false, error: 'Falta el documental.' });
    const info = readCopyInfo(deps.storeDir, docId);
    res.json({
      ok: true,
      copy: info ? { at: info.at, copySec: info.copySec, hookSec: info.hookSec, clips: info.segments.filter((s) => s.kind === 'clip').length } : null,
    });
  });

  // ---- Gemini, piece by piece
  app.post('/api/doc-review/gemini', (req: any, res: any) => {
    const docId = docIdOf(req.body?.docId);
    if (!docId) return res.status(400).json({ ok: false, error: 'Falta el documental.' });
    const info = readCopyInfo(deps.storeDir, docId);
    if (!info) return res.status(409).json({ ok: false, error: 'Primero hay que hacer la copia ligera del montaje.' });
    if (deps.exportBusy?.(docId)) return res.status(409).json({ ok: false, error: 'Hay una exportación de este documental en marcha: espera a que termine.' });
    const doc = deps.peekDoc(docId);
    if (!doc) return res.status(404).json({ ok: false, error: 'No se encontró el documental.' });
    const r = deps.gemini.start({
      docId,
      title: String(doc?.title || ''),
      copyFile: info.copyFile,
      segments: info.segments,
      voice: info.voice,
      clipAsks: clipAsksOf(doc),
      screenTexts: info.screenTexts,
      copySec: info.copySec,
    });
    if ('error' in r) return res.status(r.status).json({ ok: false, error: r.error });
    res.json({ ok: true, id: r.id, chunks: r.chunks });
  });
  app.get('/api/doc-review/gemini', (req: any, res: any) => {
    const docId = docIdOf(req.query?.docId);
    if (!docId) return res.status(400).json({ ok: false, error: 'Falta el documental.' });
    res.json({ ok: true, review: geminiForPage(deps.gemini.status(docId), req.query?.full === '1'), busy: deps.gemini.isRunning(docId) });
  });
  app.post('/api/doc-review/gemini/cancel', (_req: any, res: any) => {
    res.json({ ok: true, cancelled: deps.gemini.cancel() });
  });
  // the picture of a finding's second (from the light copy)
  app.get('/api/doc-review/frame', (req: any, res: any) => {
    const docId = docIdOf(req.query?.docId);
    const file = docId ? deps.gemini.framePath(docId, String(req.query?.name || '')) : '';
    if (!file) return res.status(404).end();
    res.setHeader('Cache-Control', 'private, max-age=600');
    res.sendFile(path.resolve(file));
  });

  // ---- the user's marks («arreglar» / «dejar así»)
  app.get('/api/doc-review/marks', (req: any, res: any) => {
    const docId = docIdOf(req.query?.docId);
    if (!docId) return res.status(400).json({ ok: false, error: 'Falta el documental.' });
    res.json({ ok: true, marks: readMarks(deps.storeDir, docId) });
  });
  app.post('/api/doc-review/mark', (req: any, res: any) => {
    const docId = docIdOf(req.body?.docId);
    const id = String(req.body?.id || '').trim();
    const mark = req.body?.mark === 'arreglar' || req.body?.mark === 'dejar' ? (req.body.mark as ReviewMark) : '';
    if (!docId || !id) return res.status(400).json({ ok: false, error: 'Falta el documental o el aviso.' });
    try {
      res.json({ ok: true, marks: writeMark(deps.storeDir, docId, id, mark) });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: String(e?.message || e).slice(0, 200) });
    }
  });

  // ---- for the export: whether the documentary was reviewed and what is still open
  app.get('/api/doc-review/summary', (req: any, res: any) => {
    const docId = docIdOf(req.query?.docId);
    if (!docId) return res.status(400).json({ ok: false, error: 'Falta el documental.' });
    const marks = readMarks(deps.storeDir, docId);
    const tech = deps.tech.status(docId);
    const gem = deps.gemini.status(docId);
    const count = (list: ReviewFinding[]) => {
      const c: Record<ReviewSeverity, number> = { grave: 0, aviso: 0, info: 0 };
      for (const f of list) c[f.severity]++;
      return c;
    };
    const techFindings = tech.last?.ok ? tech.last.findings : [];
    const gemFindings = gem && gem.status !== 'running' ? gem.findings || [] : [];
    const copy = readCopyInfo(deps.storeDir, docId);
    res.json({
      ok: true,
      tech: tech.last ? { at: tech.last.at, ok: tech.last.ok, counts: count(techFindings), running: Boolean(tech.running?.thisDoc) } : null,
      gemini: gem ? { at: gem.endedAt || gem.startedAt, status: gem.status, counts: count(gemFindings), chunks: gem.chunks.length, done: gem.chunks.filter((c) => c.status === 'done').length } : null,
      copyAt: copy?.at || 0,
      openGrave: openGraveCount([...techFindings, ...gemFindings], marks),
    });
  });
}

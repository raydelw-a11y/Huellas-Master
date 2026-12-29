/**
 * Express routes for staging, previewing, approving, discarding, and rolling back
 * remade documentary clips ("Aprobar un clip rehecho desde la app").
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import multer from 'multer';
import { parseClipNumber, type ClipRemakeManager, type ClipRemakeTextPatch } from './clipRemakeStaging';

export interface ClipRemakeRouteDeps {
  manager: ClipRemakeManager;
  isLocal: (req: any) => boolean;
  authorize?: (req: any) => boolean;
  maxUploadBytes?: number;
}

const DEFAULT_MAX_UPLOAD_BYTES = 350 * 1024 * 1024;
const isErr = <T extends { ok: boolean }>(v: T | null | undefined): v is Extract<T, { ok: false }> => !v || v.ok === false;
const optStr = (v: unknown) => (v !== undefined && v !== null && String(v) !== '' ? String(v) : undefined);
const isBool = (v: unknown) => typeof v === 'boolean' ? v : typeof v === 'number' ? v === 1 : typeof v === 'string' && /^(?:true|1|yes)$/i.test(v.trim());
const parseJson = <T = any>(raw: unknown): T | undefined => {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'object') return raw as T;
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try { return JSON.parse(raw.trim()) as T; } catch { return raw as unknown as T; }
};
const docTarget = (s: any) => ({ docId: optStr(s?.docId), folderPath: optStr(s?.folderPath), folderName: optStr(s?.folderName), docTitle: optStr(s?.docTitle) });
const sendErr = (res: any, err: any, msg: string, withRb = false) =>
  res.status(500).json({ ok: false, error: err?.message ? `${msg}: ${err.message}` : `${msg}.`, ...(withRb ? { rolledBack: false } : {}) });

function stageFields(body: any) {
  return {
    ...docTarget(body),
    clipNumber: parseClipNumber(body.clipNumber),
    originalFileName: optStr(body.originalFileName),
    proposedFileName: optStr(body.proposedFileName),
    initialFramePath: optStr(body.initialFramePath),
    installedBy: optStr(body.installedBy),
    reviewResult: parseJson(body.reviewResult),
    note: optStr(body.note),
    textPatch: parseJson<ClipRemakeTextPatch>(body.textPatch),
    archiveCredit: parseJson(body.archiveCredit),
    autoApprove: isBool(body.autoApprove),
  };
}

export function registerClipRemakeRoutes(app: any, deps: ClipRemakeRouteDeps): void {
  const maxUploadBytes = deps.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  const isAuth = deps.authorize ?? (() => true);
  const deny = (req: any, res: any, withRb = false) => {
    if (isAuth(req)) return false;
    res.status(401).json({ ok: false, error: 'Acceso no autorizado.', ...(withRb ? { rolledBack: false } : {}) });
    return true;
  };

  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => cb(null, os.tmpdir()),
      filename: (_req, file, cb) => {
        const ext = path.extname(file.originalname || '').toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 10);
        cb(null, `huellas_clip_remake_up_${process.pid}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`);
      },
    }),
    limits: { fileSize: maxUploadBytes, files: 2 },
  }).fields([{ name: 'file', maxCount: 1 }, { name: 'video', maxCount: 1 }]);

  app.get('/api/clip-remakes/list', async (req: any, res: any) => {
    if (deny(req, res)) return;
    try {
      const cp = req.query?.clipNumber;
      const result = await deps.manager.listSlots({
        ...docTarget(req.query),
        clipNumber: cp !== undefined && String(cp).trim() !== '' ? parseClipNumber(cp) : undefined,
      });
      return res.status(result.status).json(isErr(result) ? { ok: false, error: result.error } : result);
    } catch (err: any) { return sendErr(res, err, 'No se pudo consultar el historial de clips'); }
  });

  app.post('/api/clip-remakes/stage', async (req: any, res: any) => {
    if (deny(req, res)) return;
    const isMultipart = String(req.headers?.['content-type'] || '').toLowerCase().includes('multipart/form-data');
    if (isMultipart) {
      const uploadedPaths: string[] = [];
      try {
        await new Promise<void>((resolve, reject) => upload(req, res, (err: any) => (err ? reject(err) : resolve())));
      } catch (err: any) {
        for (const list of Object.values((req.files || {}) as Record<string, Express.Multer.File[]>)) {
          for (const f of list || []) { try { if (f?.path && fs.existsSync(f.path)) fs.unlinkSync(f.path); } catch {} }
        }
        if (err?.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({ ok: false, error: `El video supera el tamaño máximo permitido (${Math.round(maxUploadBytes / 1048576)} MB).` });
        }
        return res.status(400).json({ ok: false, error: err?.message ? `No se pudo recibir el archivo subido: ${err.message}` : 'No se pudo recibir el archivo subido.' });
      }
      try {
        const filesMap = (req.files || {}) as Record<string, Express.Multer.File[]>;
        for (const list of Object.values(filesMap)) for (const f of list || []) if (f?.path) uploadedPaths.push(f.path);
        const file = filesMap.file?.[0] || filesMap.video?.[0];
        if (!file) return res.status(400).json({ ok: false, error: 'Falta adjuntar el archivo de video.' });
        const body = req.body || {};
        if (body.initialFramePath && !deps.isLocal(req)) {
          return res.status(403).json({ ok: false, error: 'Solo desde la Mac se puede usar una ruta local para la imagen inicial.' });
        }
        const result = await deps.manager.stageCandidate({
          ...stageFields(body),
          uploadedTempPath: file.path,
          originalFileName: optStr(body.originalFileName) || file.originalname,
          origin: body.origin ?? 'manual',
        });
        return res.status(result.status).json(result);
      } catch (err: any) {
        return sendErr(res, err, 'Error al preparar el clip subido');
      } finally {
        for (const p of uploadedPaths) { try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch {} }
      }
    }

    if (!deps.isLocal(req)) {
      return res.status(403).json({ ok: false, error: 'Solo desde la Mac se puede preparar un clip desde una ruta local.' });
    }
    try {
      const body = req.body || {};
      const result = await deps.manager.stageCandidate({ ...stageFields(body), filePath: body.filePath, origin: body.origin });
      return res.status(result.status).json(result);
    } catch (err: any) { return sendErr(res, err, 'Error al preparar el clip local'); }
  });

  app.post('/api/clip-remakes/approve', async (req: any, res: any) => {
    if (deny(req, res, true)) return;
    try {
      const b = req.body || {};
      const result = await deps.manager.approveCandidate({
        ...docTarget(b), clipNumber: parseClipNumber(b.clipNumber), candidateId: optStr(b.candidateId),
        approvedBy: optStr(b.approvedBy) || optStr(b.installedBy), note: optStr(b.note),
        textPatch: parseJson<ClipRemakeTextPatch>(b.textPatch), archiveCredit: parseJson(b.archiveCredit), reviewResult: parseJson(b.reviewResult),
      });
      return res.status(result.status).json(result);
    } catch (err: any) { return sendErr(res, err, 'Error al aprobar el clip', true); }
  });

  app.post('/api/clip-remakes/rollback', async (req: any, res: any) => {
    if (deny(req, res, true)) return;
    try {
      const b = req.body || {};
      const result = await deps.manager.rollbackToPrevious({
        ...docTarget(b), clipNumber: parseClipNumber(b.clipNumber), backupId: optStr(b.backupId),
        rolledBackBy: optStr(b.rolledBackBy) || optStr(b.installedBy), note: optStr(b.note),
      });
      return res.status(result.status).json(result);
    } catch (err: any) { return sendErr(res, err, 'Error al volver a la versión anterior', true); }
  });

  app.post('/api/clip-remakes/discard', async (req: any, res: any) => {
    if (deny(req, res)) return;
    try {
      const b = req.body || {};
      const result = await deps.manager.discardCandidate({
        ...docTarget(b), clipNumber: parseClipNumber(b.clipNumber), candidateId: optStr(b.candidateId),
        discardedBy: optStr(b.discardedBy) || optStr(b.installedBy), reason: optStr(b.reason) || optStr(b.note),
      });
      return res.status(result.status).json(result);
    } catch (err: any) { return sendErr(res, err, 'Error al descartar la prueba'); }
  });

  app.get('/api/clip-remakes/media', (req: any, res: any) => {
    if (deny(req, res)) return;
    try {
      const resolved = deps.manager.resolveMediaFile({
        docId: req.query?.docId, clipNumber: req.query?.clipNumber, kind: req.query?.kind, asset: req.query?.asset, id: req.query?.id,
      });
      if (isErr(resolved)) return res.status(resolved.status).json({ ok: false, error: resolved.error });
      res.setHeader('Cache-Control', 'private, no-cache, must-revalidate');
      res.setHeader('Content-Type', resolved.contentType);
      res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length, Last-Modified');
      return res.sendFile(path.resolve(resolved.filePath), { cacheControl: false, dotfiles: 'allow' }, (err: any) => {
        if (err && !res.headersSent) {
          const code = err.statusCode || err.status || 500;
          res.status(code).json({ ok: false, error: code === 416 ? 'El rango solicitado está fuera de los límites del archivo.' : 'Error al servir el archivo.' });
        }
      });
    } catch (err: any) { if (!res.headersSent) sendErr(res, err, 'Error al servir el archivo'); }
  });
}

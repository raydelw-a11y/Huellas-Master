import React, { useCallback, useEffect, useRef, useState } from 'react';
import { getOrderedMediaBridgeBases, getTunnelAccessToken } from '../utils/mediaBridge';
import type {
  ClipRemakeArchiveCredit,
  ClipRemakeMediaInfo,
  ClipRemakeOrigin,
  ClipRemakeReviewResult,
  ClipRemakeReviewStatus,
  ClipRemakeSlotSummary,
  ClipRemakeTextPatch,
} from '../../server/clipRemakeStaging';

export type {
  ClipRemakeArchiveCredit,
  ClipRemakeCandidateSummary,
  ClipRemakeCurrentMeta,
  ClipRemakeMediaInfo,
  ClipRemakeOrigin,
  ClipRemakeReviewResult,
  ClipRemakeReviewStatus,
  ClipRemakeSlotSummary,
  ClipRemakeTextPatch,
  ClipRemakeVersionSummary,
} from '../../server/clipRemakeStaging';

export interface ClipRemakeAppliedPayload {
  docId: string; clipNumber: number; fileName: string; url: string; frameFileName: string;
  frameUrl: string; appliedAt: number; updatedClip: any; slot: ClipRemakeSlotSummary;
}
export interface ClipRemakeComparePanelProps {
  docId: string; docTitle?: string; folderPath?: string; folderName?: string; isVertical?: boolean;
  clip: any; activeVideoUrl?: string; activePosterUrl?: string; activeFileName?: string;
  slot?: ClipRemakeSlotSummary;
  onSlotChange: (docId: string, clipNumber: number, slot: ClipRemakeSlotSummary) => void;
  onApplied: (payload: ClipRemakeAppliedPayload) => void;
}

const ORIGIN_LABEL: Record<ClipRemakeOrigin, string> = {
  flow: 'Flow', vids: 'Vids', gemini: 'Gemini', lab: 'Lab 3D', archivo: 'Archivo', manual: 'Manual',
};
const REVIEW_STYLE: Record<ClipRemakeReviewStatus, { label: string; cls: string }> = {
  approved: { label: '✅ Aprobado', cls: 'bg-emerald-900/50 border-emerald-500/40 text-emerald-200' },
  warning: { label: '⚠️ Revisar', cls: 'bg-amber-900/50 border-amber-500/40 text-amber-200' },
  rejected: { label: '❌ Fallido', cls: 'bg-rose-900/50 border-rose-500/40 text-rose-200' },
  pending: { label: '⏳ Pendiente', cls: 'bg-sky-900/50 border-sky-500/40 text-sky-200' },
  unreviewed: { label: 'Sin revisar', cls: 'bg-slate-800 border-slate-600 text-slate-300' },
};
const CREDIT_FIELDS: Array<{ key: keyof ClipRemakeArchiveCredit; label: string; placeholder: string }> = [
  { key: 'author', label: 'Autor', placeholder: 'Ej. Nicolas de Fer' },
  { key: 'year', label: 'Año', placeholder: 'Ej. 1720' },
  { key: 'institution', label: 'Institución / Fuente', placeholder: 'Ej. BnF / Library of Congress' },
  { key: 'license', label: 'Licencia', placeholder: 'Ej. Public domain' },
  { key: 'sourceUrl', label: 'URL fuente', placeholder: 'https://...' },
];
const HTML_TAG_RE = /<\s*\/?\s*[a-zA-Z!][^>]*>|<!--|-->/;

async function apiCall(path: string, init: RequestInit = {}): Promise<any> {
  const token = getTunnelAccessToken();
  const bases = getOrderedMediaBridgeBases();
  const list = bases.length > 0 ? bases : [''];
  let lastErr = 'No se pudo conectar con el servidor.';
  for (const rawBase of list) {
    const base = String(rawBase || '').trim().replace(/\/+$/, '');
    const headers = new Headers(init.headers);
    if (token && !headers.has('x-huellas-token')) headers.set('x-huellas-token', token);
    try {
      const res = await fetch(`${base}${path}`, { ...init, headers });
      const data = await res.json().catch(() => null);
      if (data && typeof data === 'object') return data;
      lastErr = `Respuesta inválida (${res.status})`;
    } catch (err: any) {
      lastErr = err?.message || lastErr;
    }
  }
  return { ok: false, error: lastErr };
}

function mediaSrc(rawUrl?: string | null): string {
  const clean = String(rawUrl || '').trim();
  if (!clean) return '';
  const idx = clean.indexOf('/api/clip-remakes/media');
  if (idx === -1) return clean;
  const base = (getOrderedMediaBridgeBases()[0] || '').trim().replace(/\/+$/, '');
  const token = getTunnelAccessToken();
  const sep = clean.includes('?') ? '&' : '?';
  const tok = token && !clean.includes('token=') ? `${sep}token=${encodeURIComponent(token)}` : '';
  return `${base}${clean.slice(idx)}${tok}`;
}

export async function fetchDocClipRemakes(docId: string): Promise<Record<number, ClipRemakeSlotSummary>> {
  const id = String(docId || '').trim();
  if (!id) return {};
  const data = await apiCall(`/api/clip-remakes/list?docId=${encodeURIComponent(id)}`, { method: 'GET' });
  if (!data?.ok) return {};
  const map: Record<number, ClipRemakeSlotSummary> = {};
  const slots: ClipRemakeSlotSummary[] = Array.isArray(data.slots) ? data.slots : [];
  for (const s of slots) if (s && Number(s.clipNumber) > 0) map[Number(s.clipNumber)] = s;
  return map;
}

const fmtSize = (b?: number) => (!b ? '' : b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`);
const fmtInfo = (m?: ClipRemakeMediaInfo) =>
  !m ? '' : [m.width && m.height ? `${m.width}×${m.height}` : '', m.durationSec ? `${m.durationSec}s` : '', m.fps ? `${m.fps} fps` : '', m.hasAudio === false ? 'sin audio' : '', fmtSize(m.sizeBytes)].filter(Boolean).join(' · ');
const fmtTime = (ms?: number) =>
  !ms ? '' : new Date(ms).toLocaleString('en-US', { timeZone: 'America/New_York', month: '2-digit', day: '2-digit', hour: 'numeric', minute: '2-digit' });

function computeDiffs(clip: any, patch?: ClipRemakeTextPatch): Array<{ label: string; before: string; after: string }> {
  if (!patch) return [];
  const defs: Array<[keyof ClipRemakeTextPatch, string]> = [
    ['videoPrompt', 'Prompt video'], ['imagePrompt', 'Prompt imagen'], ['narrationSegment', 'Voz'], ['visualExplanation', 'Descripción'], ['auditReason', 'Nota'],
  ];
  return defs
    .filter(([k]) => typeof patch[k] === 'string' && String(patch[k]) !== String(clip?.[k] || ''))
    .map(([k, label]) => ({ label, before: String(clip?.[k] || '(vacío)'), after: String(patch[k]) }));
}

const ClipRemakeComparePanelInner: React.FC<ClipRemakeComparePanelProps> = ({
  docId, docTitle, folderPath, folderName, isVertical, clip,
  activeVideoUrl, activePosterUrl, activeFileName, slot, onSlotChange, onApplied,
}) => {
  const clipNumber = Number(clip?.clipNumber || 0);
  const cand = slot?.candidate ?? null;
  const backups = slot?.backups ?? [];
  const [busy, setBusy] = useState<'stage' | 'approve' | 'rollback' | 'discard' | null>(null);
  const [err, setErr] = useState('');
  const [showHist, setShowHist] = useState(false);
  const [previewBkpId, setPreviewBkpId] = useState<string | null>(null);
  const [playedCandId, setPlayedCandId] = useState<string | null>(null);
  const [credit, setCredit] = useState<Record<string, string>>({});
  const fileRef = useRef<HTMLInputElement | null>(null);
  const scopeKeyRef = useRef(`${docId}::${clipNumber}`);
  scopeKeyRef.current = `${docId}::${clipNumber}`;
  const isCurrentCandPlayed = Boolean(cand && playedCandId === cand.candidateId);

  useEffect(() => { setErr(''); setShowHist(false); setPreviewBkpId(null); setPlayedCandId(null); }, [docId, clipNumber]);
  useEffect(() => {
    if (!cand) { setCredit({}); setPlayedCandId(null); return; }
    const c = cand.archiveCredit || {};
    setCredit({ author: c.author || '', year: c.year || '', institution: c.institution || '', license: c.license || '', sourceUrl: c.sourceUrl || '' });
  }, [cand?.candidateId]);

  const docTarget = { docId, docTitle, folderPath, folderName };

  const handleUpload = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !clipNumber) return;
    setBusy('stage'); setErr('');
    const fd = new FormData();
    fd.append('file', file); fd.append('docId', docId); fd.append('clipNumber', String(clipNumber));
    if (docTitle) fd.append('docTitle', docTitle);
    if (folderPath) fd.append('folderPath', folderPath);
    if (folderName) fd.append('folderName', folderName);
    fd.append('origin', 'manual');
    const reqKey = scopeKeyRef.current;
    const reqDocId = docId;
    const res = await apiCall('/api/clip-remakes/stage', { method: 'POST', body: fd });
    if (scopeKeyRef.current === reqKey) setBusy(null);
    if (!res?.ok) { if (scopeKeyRef.current === reqKey) setErr(res?.error || 'No se pudo subir la prueba.'); return; }
    if (res.slot) onSlotChange(reqDocId, clipNumber, res.slot);
  }, [clipNumber, docId, docTitle, folderName, folderPath, onSlotChange]);

  const postAction = useCallback(async (path: string, body: Record<string, unknown>, busyKind: 'approve' | 'rollback' | 'discard', fallbackErr: string) => {
    const reqKey = scopeKeyRef.current;
    setBusy(busyKind); setErr('');
    const res = await apiCall(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (scopeKeyRef.current === reqKey) setBusy(null);
    if (!res?.ok) { if (scopeKeyRef.current === reqKey) setErr(res?.error || fallbackErr); return null; }
    return res;
  }, []);

  const handleApprove = useCallback(async () => {
    if (!cand || playedCandId !== cand.candidateId) { setErr('Reproduce esta prueba antes de aprobarla.'); return; }
    if (cand.origin === 'archivo') {
      for (const f of CREDIT_FIELDS) {
        const v = String(credit[f.key] || '').trim();
        if (!v) { setErr(`Falta completar "${f.label}" para material de archivo.`); return; }
        if (HTML_TAG_RE.test(v)) { setErr(`"${f.label}" no puede incluir etiquetas HTML.`); return; }
      }
      if (!/^https?:\/\//i.test(String(credit.sourceUrl || '').trim())) {
        setErr('La URL fuente debe empezar con http:// o https://'); return;
      }
    }
    const reqDocId = docId;
    const res = await postAction('/api/clip-remakes/approve', { ...docTarget, clipNumber, candidateId: cand.candidateId, approvedBy: 'Raydel', ...(cand.origin === 'archivo' ? { archiveCredit: credit } : {}) }, 'approve', 'No se pudo aplicar el clip nuevo.');
    if (res) onApplied({ docId: reqDocId, clipNumber, fileName: res.fileName, url: res.url, frameFileName: res.frameFileName, frameUrl: res.frameUrl, appliedAt: res.appliedAt, updatedClip: res.updatedClip, slot: res.slot });
  }, [cand, clipNumber, credit, docId, docTarget, onApplied, playedCandId, postAction]);

  const handleDiscard = useCallback(async () => {
    if (!cand) return;
    const reqDocId = docId;
    const res = await postAction('/api/clip-remakes/discard', { ...docTarget, clipNumber, candidateId: cand.candidateId, discardedBy: 'Raydel' }, 'discard', 'No se pudo descartar la prueba.');
    if (res?.slot) onSlotChange(reqDocId, clipNumber, res.slot);
  }, [cand, clipNumber, docId, docTarget, onSlotChange, postAction]);

  const handleRollback = useCallback(async (backupId: string) => {
    const reqDocId = docId;
    const res = await postAction('/api/clip-remakes/rollback', { ...docTarget, clipNumber, backupId, rolledBackBy: 'Raydel' }, 'rollback', 'No se pudo restaurar la versión anterior.');
    if (!res) return;
    if (scopeKeyRef.current === `${reqDocId}::${clipNumber}`) setPreviewBkpId(null);
    onApplied({ docId: reqDocId, clipNumber, fileName: res.fileName, url: res.url, frameFileName: res.frameFileName, frameUrl: res.frameUrl, appliedAt: res.appliedAt, updatedClip: res.updatedClip, slot: res.slot });
  }, [clipNumber, docId, docTarget, onApplied, postAction]);

  const diffs = computeDiffs(clip, cand?.textPatch);
  const rv = REVIEW_STYLE[cand?.reviewResult?.status || 'unreviewed'];
  const aspectCls = isVertical ? 'aspect-[9/16] max-h-[300px]' : 'aspect-video';

  return (
    <div className="w-full rounded-xl border border-slate-700/80 bg-slate-950/75 p-2.5 space-y-2 text-xs text-slate-200">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="font-bold text-slate-100">🔁 Prueba de clip rehecho</span>
          {cand && <span className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold ${rv.cls}`}>{rv.label}</span>}
          {cand && <span className="px-1.5 py-0.5 rounded border border-indigo-500/40 bg-indigo-950/60 text-indigo-200 text-[10px] font-semibold">{ORIGIN_LABEL[cand.origin]}</span>}
          {backups.length > 0 && (
            <button type="button" onClick={() => setShowHist((v) => !v)} className="px-1.5 py-0.5 rounded border border-slate-600 bg-slate-800/80 text-[10px] hover:bg-slate-700">
              {showHist ? 'Ocultar' : 'Historial'} ({backups.length})
            </button>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <input ref={fileRef} type="file" accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm" className="hidden" onChange={handleUpload} />
          <button type="button" disabled={Boolean(busy)} onClick={() => fileRef.current?.click()} className="px-2 py-1 rounded-md border border-slate-600 bg-slate-800 hover:bg-slate-700 text-[11px] font-semibold disabled:opacity-50">
            {busy === 'stage' ? 'Subiendo…' : 'Subir prueba'}
          </button>
          {cand && (
            <>
              <button type="button" disabled={Boolean(busy)} onClick={handleDiscard} className="px-2 py-1 rounded-md border border-rose-500/40 bg-rose-950/60 text-rose-200 hover:bg-rose-900/60 text-[11px] font-semibold disabled:opacity-50">
                {busy === 'discard' ? '…' : 'Descartar'}
              </button>
              <button type="button" disabled={Boolean(busy) || !isCurrentCandPlayed} title={!isCurrentCandPlayed ? 'Reproduce la prueba antes de aprobarla' : undefined} onClick={handleApprove} className="px-2.5 py-1 rounded-md border border-emerald-400/60 bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-bold disabled:opacity-50">
                {busy === 'approve' ? 'Aplicando…' : 'Usar este'}
              </button>
            </>
          )}
        </div>
      </div>

      {err && <div className="rounded-lg border border-rose-500/50 bg-rose-950/60 px-2.5 py-1.5 text-[11px] text-rose-200">{err}</div>}

      {cand && (
        <div className="space-y-2">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            <div className="rounded-lg border border-slate-700 bg-slate-900/70 p-2 space-y-1">
              <div className="flex justify-between text-[10px] text-slate-400">
                <span className="font-bold text-slate-200">Actual</span>
                <span className="truncate max-w-[65%]">{activeFileName || '—'}</span>
              </div>
              {activeVideoUrl ? (
                <video src={activeVideoUrl} poster={activePosterUrl} controls preload="metadata" className={`w-full rounded bg-black object-contain ${aspectCls}`} />
              ) : (
                <div className={`w-full rounded bg-black/70 flex items-center justify-center text-slate-500 ${aspectCls}`}>Sin video actual</div>
              )}
            </div>
            <div className="rounded-lg border border-emerald-500/40 bg-slate-900/70 p-2 space-y-1">
              <div className="flex justify-between text-[10px] text-emerald-300">
                <span className="font-bold">Prueba nueva ({cand.installedBy})</span>
                <span className="truncate max-w-[60%]">{fmtInfo(cand.mediaInfo)}</span>
              </div>
              <video key={cand.candidateId} src={mediaSrc(cand.videoUrl)} poster={mediaSrc(cand.posterUrl)} onTimeUpdate={(e) => { if (e.currentTarget.currentTime > 0 && playedCandId !== cand.candidateId) setPlayedCandId(cand.candidateId); }} controls preload="metadata" className={`w-full rounded bg-black object-contain ${aspectCls}`} />
              {!isCurrentCandPlayed && <div className="text-[10px] text-amber-300">Reproduce esta versión para activar «Usar este».</div>}
              {cand.reviewResult?.summary && <div className="text-[10px] text-slate-300">{cand.reviewResult.summary}</div>}
              {cand.note && <div className="text-[10px] text-amber-200/90">Nota: {cand.note}</div>}
            </div>
          </div>

          {diffs.length > 0 && (
            <div className="rounded-lg border border-slate-700 bg-slate-900/60 p-2 space-y-1">
              <div className="text-[10px] font-bold text-slate-300">Cambios de texto incluidos</div>
              {diffs.map((d) => (
                <div key={d.label} className="text-[10px] grid grid-cols-1 md:grid-cols-2 gap-1 border-t border-slate-800 pt-1">
                  <div className="text-rose-300/80 whitespace-pre-wrap break-words"><span className="font-bold">{d.label}:</span> {d.before}</div>
                  <div className="text-emerald-300/90 whitespace-pre-wrap break-words"><span className="font-bold">Nuevo:</span> {d.after}</div>
                </div>
              ))}
            </div>
          )}

          {cand.origin === 'archivo' && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-950/25 p-2 space-y-1.5">
              <div className="text-[10px] font-bold text-amber-200">Créditos obligatorios de archivo</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1.5">
                {CREDIT_FIELDS.map((f) => (
                  <label key={f.key} className="block space-y-0.5">
                    <span className="text-[10px] text-slate-300">{f.label}</span>
                    <input
                      value={credit[f.key] || ''}
                      onChange={(ev) => setCredit((prev) => ({ ...prev, [f.key]: ev.target.value }))}
                      placeholder={f.placeholder}
                      className="w-full rounded border border-slate-600 bg-slate-900 px-2 py-1 text-[11px] text-slate-100"
                    />
                  </label>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {showHist && backups.length > 0 && (
        <div className="rounded-lg border border-slate-700 bg-slate-900/60 p-2 space-y-1.5">
          <div className="text-[10px] font-bold text-slate-300">Versiones guardadas</div>
          {backups.map((b) => (
            <div key={b.backupId} className="space-y-1 border-t border-slate-800 pt-1.5 first:border-t-0 first:pt-0">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[10px]">
                <span className="text-slate-300">
                  <strong className="text-slate-100">{fmtTime(b.createdAt)}</strong> · {ORIGIN_LABEL[b.origin]} · {b.installedBy} · {b.videoFileName || 'sin video'}
                </span>
                <div className="flex items-center gap-1.5">
                  {b.hasVideo && (
                    <button type="button" onClick={() => setPreviewBkpId((cur) => (cur === b.backupId ? null : b.backupId))} className="px-1.5 py-0.5 rounded border border-slate-600 bg-slate-800 hover:bg-slate-700">
                      {previewBkpId === b.backupId ? 'Cerrar' : 'Ver'}
                    </button>
                  )}
                  <button type="button" disabled={Boolean(busy) || !b.hasVideo} onClick={() => handleRollback(b.backupId)} className="px-2 py-0.5 rounded border border-amber-400/50 bg-amber-600/80 hover:bg-amber-500 text-white font-semibold disabled:opacity-50">
                    {busy === 'rollback' ? '…' : 'Volver al anterior'}
                  </button>
                </div>
              </div>
              {previewBkpId === b.backupId && b.hasVideo && (
                <video src={mediaSrc(b.videoUrl)} poster={mediaSrc(b.posterUrl)} controls preload="metadata" className={`w-full max-w-md rounded bg-black object-contain ${aspectCls}`} />
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export const ClipRemakeComparePanel = React.memo(ClipRemakeComparePanelInner);
export default ClipRemakeComparePanel;

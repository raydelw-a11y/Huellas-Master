import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ColaDocumentalesSection } from './ColaDocumentalesSection';

type ColaViewStatus =
  | 'en_produccion'
  | 'en_cola'
  | 'en_arreglo'
  | 'por_aprobar'
  | 'aprobado'
  | 'publicado';

type ColaNetworkKey = 'rumble' | 'facebook' | 'instagram' | 'tiktok' | 'youtube';

interface ColaNetworkEntry {
  published: boolean;
  url: string;
  at: string;
}

interface ColaArchiveAsset {
  title: string;
  author: string;
  source: string;
  license: string;
  file?: string;
}

interface ColaCreditsCheck {
  ok: boolean;
  hasDescription: boolean;
  descriptionLength: number;
  archiveCount: number;
  verifiedCount: number;
  missing: string[];
}

interface ColaViewItem {
  id: string;
  source: 'cola_json' | 'live_queue';
  order: number;
  slotLabel: string;
  docLabel: string;
  docId: string;
  pieceType: 'viral' | 'trailer' | 'documental';
  lang: string;
  title: string;
  version: string;
  viewStatus: ColaViewStatus;
  rawStatus: string;
  approvalInvalidated?: boolean;
  durationSec: number | null;
  geminiScore: string;
  geminiNote: string;
  changesNote: string;
  notes: string;
  approvedAt: string;
  approvedBy: string;
  approvedOrigin: string;
  updatedAt: string;
  updatedBy: string;
  lane: string;
  step: string;
  hasVideo: boolean;
  videoUrl: string;
  lightVideoUrl: string;
  videoSha256: string;
  filename: string;
  description?: string;
  descriptionPath?: string;
  archiveAssets?: ColaArchiveAsset[];
  noArchiveAssets?: boolean;
  creditsCheck?: ColaCreditsCheck;
  creditsFingerprint?: string;
  targetNetworks: ColaNetworkKey[];
  networks: Record<ColaNetworkKey, ColaNetworkEntry>;
}

interface ColaVideosSnapshot {
  ok: boolean;
  sourceExists?: boolean;
  updatedAt?: string;
  updatedBy?: string;
  counts?: Record<'all' | ColaViewStatus, number>;
  items?: ColaViewItem[];
  error?: string;
}

const STATUS_META: Record<
  ColaViewStatus,
  { label: string; icon: string; badgeClass: string }
> = {
  en_produccion: {
    label: 'En producción',
    icon: '⚙️',
    badgeClass: 'bg-sky-500/20 text-sky-300 border-sky-400/40',
  },
  en_cola: {
    label: 'En cola',
    icon: '⏳',
    badgeClass: 'bg-slate-700/60 text-slate-200 border-slate-600/60',
  },
  en_arreglo: {
    label: 'En arreglo',
    icon: '✏️',
    badgeClass: 'bg-orange-500/20 text-orange-300 border-orange-400/40',
  },
  por_aprobar: {
    label: 'Por aprobar',
    icon: '✅',
    badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-400/40',
  },
  aprobado: {
    label: 'Aprobado',
    icon: '👍',
    badgeClass: 'bg-emerald-500/20 text-emerald-300 border-emerald-400/40',
  },
  publicado: {
    label: 'Publicado',
    icon: '🚀',
    badgeClass: 'bg-violet-500/20 text-violet-300 border-violet-400/40',
  },
};

const FILTER_ORDER: readonly ('all' | ColaViewStatus)[] = [
  'all',
  'en_produccion',
  'en_cola',
  'en_arreglo',
  'por_aprobar',
  'aprobado',
  'publicado',
] as const;

const NETWORK_LABELS: Record<ColaNetworkKey, string> = {
  rumble: 'Rumble',
  facebook: 'Facebook',
  instagram: 'Instagram',
  tiktok: 'TikTok',
  youtube: 'YouTube',
};

const NETWORK_ORDER: readonly ColaNetworkKey[] = [
  'rumble',
  'facebook',
  'instagram',
  'tiktok',
  'youtube',
] as const;

const PIECE_TYPE_LABELS: Record<ColaViewItem['pieceType'], string> = {
  viral: 'Viral',
  trailer: 'Tráiler',
  documental: 'Documental',
};

function formatDuration(sec: number | null): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return '';
  const s = Math.round(sec);
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m > 0 ? `${m}:${String(rem).padStart(2, '0')}` : `${rem} s`;
}

function isLikelyPhoneViewport(): boolean {
  if (typeof window === 'undefined') return false;
  return window.innerWidth < 768 || /iPhone|iPad|Android/i.test(navigator.userAgent || '');
}

export interface ViralColaVideosPanelProps {
  active: boolean;
}

export const ViralColaVideosPanel: React.FC<ViralColaVideosPanelProps> = ({ active }) => {
  const [data, setData] = useState<ColaVideosSnapshot | null>(null);
  const [colaSection, setColaSection] = useState<'cortos' | 'documentales'>('cortos');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | ColaViewStatus>('all');
  const [typeFilter, setTypeFilter] = useState<'all' | ColaViewItem['pieceType']>('all');
  const [search, setSearch] = useState('');
  const [previewItem, setPreviewItem] = useState<ColaViewItem | null>(null);
  const [useLightVideo, setUseLightVideo] = useState<boolean>(() => isLikelyPhoneViewport());
  const [lastFetchedAt, setLastFetchedAt] = useState('');

  // Human approval session state (CSRF token kept ONLY in React RAM, paired with HttpOnly cookie)
  const [csrfToken, setCsrfToken] = useState('');
  const [unlockModalOpen, setUnlockModalOpen] = useState(false);
  const [unlockPassword, setUnlockPassword] = useState('');
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [unlockError, setUnlockError] = useState('');
  const [pendingActionAfterUnlock, setPendingActionAfterUnlock] = useState<
    { kind: 'approve' | 'changes'; item: ColaViewItem } | null
  >(null);

  // Confirm Approve / Request Changes modals
  const [approveTarget, setApproveTarget] = useState<ColaViewItem | null>(null);
  const [approveNetworks, setApproveNetworks] = useState<ColaNetworkKey[]>([]);
  const [changesTarget, setChangesTarget] = useState<ColaViewItem | null>(null);
  const [changesText, setChangesText] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState('');

  const abortRef = useRef<AbortController | null>(null);

  const checkSession = useCallback(async () => {
    try {
      const resp = await fetch('/api/cola-videos/session', { cache: 'no-store', credentials: 'same-origin' });
      const json = await resp.json();
      if (resp.ok && json.ok && json.unlocked && json.csrfToken) {
        setCsrfToken(String(json.csrfToken));
      } else {
        setCsrfToken('');
      }
    } catch {
      setCsrfToken('');
    }
  }, []);

  const fetchCola = useCallback(async (silent = false) => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    if (!silent) setLoading(true);
    try {
      const resp = await fetch('/api/cola-videos', {
        cache: 'no-store',
        credentials: 'same-origin',
        signal: ctrl.signal,
      });
      const json: ColaVideosSnapshot = await resp.json();
      if (!resp.ok || !json.ok) {
        setError(json.error || `Error ${resp.status} leyendo la cola de videos.`);
      } else {
        setData(json);
        setError('');
        setLastFetchedAt(
          new Date().toLocaleTimeString('en-US', {
            hour: 'numeric',
            minute: '2-digit',
            second: '2-digit',
          })
        );
      }
    } catch (e: any) {
      if (e?.name === 'AbortError') return;
      setError('No se pudo conectar con la cola de videos.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) {
      abortRef.current?.abort();
      return;
    }
    void checkSession();
    void fetchCola(false);
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void fetchCola(true);
      }
    }, 8000);
    const onVis = () => {
      if (document.visibilityState === 'visible') void fetchCola(true);
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
      abortRef.current?.abort();
    };
  }, [active, fetchCola, checkSession]);

  const openApproveOrUnlock = (item: ColaViewItem) => {
    setActionError('');
    if (!csrfToken) {
      setPendingActionAfterUnlock({ kind: 'approve', item });
      setUnlockError('');
      setUnlockPassword('');
      setUnlockModalOpen(true);
      return;
    }
    setApproveNetworks(item.targetNetworks.length > 0 ? [...item.targetNetworks] : []);
    setApproveTarget(item);
  };

  const openChangesOrUnlock = (item: ColaViewItem) => {
    setActionError('');
    if (!csrfToken) {
      setPendingActionAfterUnlock({ kind: 'changes', item });
      setUnlockError('');
      setUnlockPassword('');
      setUnlockModalOpen(true);
      return;
    }
    setChangesText('');
    setChangesTarget(item);
  };

  const handleUnlockSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!unlockPassword.trim() || unlockBusy) return;
    setUnlockBusy(true);
    setUnlockError('');
    try {
      const resp = await fetch('/api/cola-videos/session/unlock', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: unlockPassword }),
      });
      const json = await resp.json();
      if (!resp.ok || !json.ok || !json.csrfToken) {
        setUnlockError(json.error || 'No se pudo desbloquear la sesión.');
        return;
      }
      setCsrfToken(String(json.csrfToken));
      setUnlockPassword('');
      setUnlockModalOpen(false);
      const pending = pendingActionAfterUnlock;
      setPendingActionAfterUnlock(null);
      if (pending?.kind === 'approve') {
        setApproveNetworks(pending.item.targetNetworks.length > 0 ? [...pending.item.targetNetworks] : []);
        setApproveTarget(pending.item);
      } else if (pending?.kind === 'changes') {
        setChangesText('');
        setChangesTarget(pending.item);
      }
    } catch {
      setUnlockError('Error de conexión al verificar Acceso Privado.');
    } finally {
      setUnlockBusy(false);
    }
  };

  const handleLockSession = async () => {
    try {
      await fetch('/api/cola-videos/session/logout', { method: 'POST', credentials: 'same-origin' });
    } catch {}
    setCsrfToken('');
  };

  const handleConfirmApprove = async () => {
    if (!approveTarget || actionBusy) return;
    if (approveNetworks.length === 0) {
      setActionError('Selecciona al menos una red destino autorizada antes de confirmar.');
      return;
    }
    setActionBusy(true);
    setActionError('');
    try {
      // Step 1: request single-use transaction challenge bound to exact (id, version, sha256, networks)
      const chResp = await fetch('/api/cola-videos/approve-challenge', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-Cola-Csrf': csrfToken,
        },
        body: JSON.stringify({
          id: approveTarget.id,
          expectedVersion: approveTarget.version,
          expectedSha256: approveTarget.videoSha256,
          expectedCreditsSha256: approveTarget.creditsFingerprint || '',
          expectedNetworks: approveNetworks,
        }),
      });
      const chJson = await chResp.json();
      if (chResp.status === 401 || chResp.status === 403) {
        setCsrfToken('');
        setActionError(chJson.error || 'Sesión expirada. Vuelve a desbloquear con tu contraseña.');
        return;
      }
      if (!chResp.ok || !chJson.ok || !chJson.approvalNonce) {
        setActionError(chJson.error || 'No se pudo iniciar la confirmación de aprobación.');
        return;
      }

      // Step 2: submit approval consuming the single-use challenge
      const resp = await fetch('/api/cola-videos/approve', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-Cola-Csrf': csrfToken,
        },
        body: JSON.stringify({
          id: approveTarget.id,
          expectedVersion: approveTarget.version,
          expectedSha256: approveTarget.videoSha256,
          expectedCreditsSha256: approveTarget.creditsFingerprint || '',
          expectedNetworks: approveNetworks,
          approvalNonce: chJson.approvalNonce,
        }),
      });
      const json = await resp.json();
      if (resp.status === 401 || resp.status === 403) {
        setCsrfToken('');
        setActionError(json.error || 'Sesión expirada. Vuelve a desbloquear con tu contraseña.');
        return;
      }
      if (!resp.ok || !json.ok) {
        setActionError(json.error || 'No se pudo marcar OK.');
        return;
      }
      setNotice(`OK registrado para «${approveTarget.title}» (${approveTarget.version || 'versión actual'}). Se avisó a Social Media Manager.`);
      setApproveTarget(null);
      void fetchCola(false);
    } catch {
      setActionError('Error de conexión al enviar tu OK.');
    } finally {
      setActionBusy(false);
    }
  };

  const handleSubmitChanges = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!changesTarget || actionBusy) return;
    const note = changesText.trim();
    if (note.length < 3) {
      setActionError('Escribe qué arreglo necesitas (mínimo 3 caracteres).');
      return;
    }
    setActionBusy(true);
    setActionError('');
    try {
      const resp = await fetch('/api/cola-videos/request-changes', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-Cola-Csrf': csrfToken,
        },
        body: JSON.stringify({
          id: changesTarget.id,
          expectedVersion: changesTarget.version,
          expectedSha256: changesTarget.videoSha256,
          note,
        }),
      });
      const json = await resp.json();
      if (resp.status === 401 || resp.status === 403) {
        setCsrfToken('');
        setActionError(json.error || 'Sesión expirada. Vuelve a desbloquear con tu contraseña.');
        return;
      }
      if (!resp.ok || !json.ok) {
        setActionError(json.error || 'No se pudo guardar la nota de arreglo.');
        return;
      }
      setNotice(`Arreglo pedido para «${changesTarget.title}».`);
      setChangesTarget(null);
      setChangesText('');
      void fetchCola(false);
    } catch {
      setActionError('Error de conexión al pedir arreglo.');
    } finally {
      setActionBusy(false);
    }
  };

  const counts = data?.counts || {
    all: 0,
    en_produccion: 0,
    en_cola: 0,
    en_arreglo: 0,
    por_aprobar: 0,
    aprobado: 0,
    publicado: 0,
  };

  const filteredItems = useMemo(() => {
    const list = Array.isArray(data?.items) ? data.items : [];
    const q = search.trim().toLowerCase();
    return list.filter((it) => {
      if (statusFilter !== 'all' && it.viewStatus !== statusFilter) return false;
      if (typeFilter !== 'all' && it.pieceType !== typeFilter) return false;
      if (q) {
        const hay = `${it.title} ${it.docLabel} ${it.id} ${it.slotLabel} ${it.version} ${it.notes}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [data, statusFilter, typeFilter, search]);

  return (
    <div className="space-y-4">
      {/* Header & auto-refresh bar */}
      <div className="bg-[#14110d] border border-amber-500/25 rounded-2xl p-3.5 sm:p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base sm:text-lg font-black text-amber-300">📋 Cola de Videos (en vivo)</h2>
            {csrfToken ? (
              <button
                type="button"
                onClick={() => void handleLockSession()}
                title="Cerrar sesión de aprobación en este dispositivo"
                className="text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-400/40 cursor-pointer"
              >
                🔓 Aprobación activa (bloquear)
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setPendingActionAfterUnlock(null);
                  setUnlockError('');
                  setUnlockPassword('');
                  setUnlockModalOpen(true);
                }}
                className="text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 cursor-pointer"
              >
                🔒 Desbloquear para aprobar
              </button>
            )}
          </div>
          <p className="text-xs text-slate-400 mt-0.5">
            Fuente única compartida · se actualiza sola cada 8 s · tu OK queda ligado al archivo y versión exacta.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:gap-3 text-xs text-slate-400">
          {data?.updatedAt && (
            <span>
              Último cambio: <strong className="text-slate-200">{data.updatedAt}</strong>
            </span>
          )}
          {lastFetchedAt && <span className="text-slate-500 hidden sm:inline">Sync {lastFetchedAt}</span>}
          <button
            type="button"
            onClick={() => void fetchCola(false)}
            disabled={loading}
            className="px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-200 font-bold cursor-pointer disabled:opacity-50"
          >
            {loading ? 'Actualizando…' : '↻ Actualizar'}
          </button>
        </div>
      </div>

      {notice && (
        <div className="bg-emerald-950/60 border border-emerald-500/40 rounded-xl px-3.5 py-2.5 text-xs sm:text-sm text-emerald-200 flex items-center justify-between gap-2">
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice('')}
            className="text-emerald-300 hover:text-white font-bold px-1.5 cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {/* Top-level section switch: Cortos/Tráilers vs Documentales completos */}
      <div className="flex items-center gap-2 bg-slate-950/90 border border-slate-800 rounded-2xl p-1.5">
        <button
          type="button"
          onClick={() => setColaSection('cortos')}
          className={`flex-1 px-3 py-2 rounded-xl text-xs sm:text-sm font-bold transition cursor-pointer ${
            colaSection === 'cortos'
              ? 'bg-amber-500 text-slate-950 shadow'
              : 'text-slate-300 hover:text-white hover:bg-slate-900'
          }`}
        >
          🎬 Cortos y Tráilers ({counts.all ?? 0})
        </button>
        <button
          type="button"
          onClick={() => setColaSection('documentales')}
          className={`flex-1 px-3 py-2 rounded-xl text-xs sm:text-sm font-bold transition cursor-pointer ${
            colaSection === 'documentales'
              ? 'bg-amber-500 text-slate-950 shadow'
              : 'text-slate-300 hover:text-white hover:bg-slate-900'
          }`}
        >
          🎞️ Documentales
        </button>
      </div>

      {colaSection === 'documentales' ? (
        <ColaDocumentalesSection
          active={active && colaSection === 'documentales'}
          csrfToken={csrfToken}
          onRequestUnlock={() => {
            setUnlockError('');
            setUnlockPassword('');
            setUnlockModalOpen(true);
          }}
        />
      ) : (
        <>
      {/* Status filter pills (scrollable & touch-friendly on phones) */}
      <div className="flex flex-wrap gap-1.5 sm:gap-2">
        {FILTER_ORDER.map((key) => {
          const isAll = key === 'all';
          const label = isAll ? 'Todos' : `${STATUS_META[key].icon} ${STATUS_META[key].label}`;
          const count = counts[key] ?? 0;
          const selected = statusFilter === key;
          return (
            <button
              key={key}
              type="button"
              onClick={() => setStatusFilter(key)}
              className={`px-2.5 sm:px-3 py-1.5 rounded-xl text-xs font-bold border transition cursor-pointer flex items-center gap-1.5 ${
                selected
                  ? 'bg-amber-500 text-slate-950 border-amber-400 shadow'
                  : 'bg-slate-900/90 text-slate-300 border-slate-700 hover:border-amber-500/40 hover:text-white'
              }`}
            >
              <span>{label}</span>
              <span
                className={`px-1.5 py-0.5 rounded-md text-[10px] font-black ${
                  selected ? 'bg-slate-950/20 text-slate-950' : 'bg-slate-800 text-slate-300'
                }`}
              >
                {count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Search & type filter */}
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Buscar por título, documental o versión…"
          className="flex-1 min-w-[200px] bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-amber-500/60"
        />
        <div className="flex items-center gap-1 bg-slate-950 border border-slate-800 rounded-xl p-1">
          {(['all', 'viral', 'trailer', 'documental'] as const).map((tp) => (
            <button
              key={tp}
              type="button"
              onClick={() => setTypeFilter(tp)}
              className={`px-2.5 py-1 rounded-lg text-xs font-bold cursor-pointer transition ${
                typeFilter === tp
                  ? 'bg-amber-500/25 text-amber-200 border border-amber-500/40'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              {tp === 'all' ? 'Todos' : PIECE_TYPE_LABELS[tp]}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="bg-red-950/50 border border-red-500/40 rounded-xl p-3 text-sm text-red-200">
          {error}
        </div>
      )}

      {/* Items grid */}
      {filteredItems.length === 0 ? (
        <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-8 text-center text-sm text-slate-400">
          {loading ? 'Cargando cola de videos…' : 'No hay videos en este filtro.'}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
          {filteredItems.map((it) => {
            const meta = STATUS_META[it.viewStatus];
            const publishedNets = NETWORK_ORDER.filter((n) => it.networks?.[n]?.published);
            const durText = formatDuration(it.durationSec);
            const canApprove =
              it.source === 'cola_json' &&
              it.hasVideo &&
              Boolean(it.videoSha256) &&
              (it.viewStatus === 'por_aprobar' || it.viewStatus === 'en_arreglo');
            const canRequestChanges =
              it.source === 'cola_json' &&
              it.viewStatus !== 'publicado' &&
              it.viewStatus !== 'en_produccion';

            return (
              <div
                key={it.id}
                className="bg-slate-950/90 border border-slate-800 hover:border-amber-500/35 rounded-2xl p-3.5 flex flex-col justify-between gap-2.5 transition"
              >
                <div className="space-y-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full border ${meta.badgeClass}`}>
                      {meta.icon} {meta.label}
                    </span>
                    <div className="flex items-center gap-1.5 text-[11px] text-slate-400 shrink-0">
                      {it.slotLabel && <span className="font-mono text-slate-300">{it.slotLabel}</span>}
                      <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-bold">
                        {PIECE_TYPE_LABELS[it.pieceType]}
                      </span>
                      {it.lang && (
                        <span className="px-1.5 py-0.5 rounded bg-slate-800 text-amber-300 font-bold uppercase">
                          {it.lang}
                        </span>
                      )}
                      {it.version && (
                        <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-mono">
                          {it.version}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="text-sm font-black text-white leading-snug">{it.title}</div>
                  {it.docLabel && <div className="text-xs text-amber-300/80 font-semibold">{it.docLabel}</div>}

                  {it.approvalInvalidated && (
                    <div className="text-xs bg-amber-950/60 border border-amber-500/40 rounded-lg px-2.5 py-1.5 text-amber-200">
                      El archivo o la versión cambió después del OK anterior; requiere nueva aprobación.
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                    {durText && <span>⏱ {durText}</span>}
                    {it.geminiScore && <span>⭐ Gemini: {it.geminiScore}</span>}
                    {it.updatedAt && <span>🕒 {it.updatedAt}</span>}
                  </div>

                  {it.approvedAt && it.viewStatus === 'aprobado' && (
                    <div className="text-[11px] text-emerald-300/90">
                      ✓ OK: {it.approvedAt} · {it.approvedBy || 'Raydel'}
                    </div>
                  )}

                  {it.changesNote && (
                    <div className="text-xs bg-orange-950/40 border border-orange-500/30 rounded-lg px-2.5 py-1.5 text-orange-200">
                      <strong>Arreglo pedido:</strong> {it.changesNote}
                    </div>
                  )}
                  {it.geminiNote && (
                    <div className="text-[11px] text-slate-400 line-clamp-2" title={it.geminiNote}>
                      {it.geminiNote}
                    </div>
                  )}
                  {!it.geminiNote && it.notes && (
                    <div className="text-[11px] text-slate-400 line-clamp-2" title={it.notes}>
                      {it.notes}
                    </div>
                  )}

                  {/* Description & archive credits visibility + blocker (Raydel 01/01 9:58 PM) */}
                  {it.source === 'cola_json' && (
                    <div className="space-y-1.5 pt-1">
                      {it.description ? (
                        <details className="bg-slate-900/75 border border-slate-800 rounded-lg px-2.5 py-1.5 text-[11px]">
                          <summary className="cursor-pointer font-bold text-slate-200 flex items-center justify-between gap-2">
                            <span>📄 Descripción final</span>
                            {it.creditsCheck && (
                              <span className={it.creditsCheck.ok ? 'text-emerald-300' : 'text-rose-300'}>
                                {it.creditsCheck.archiveCount > 0
                                  ? `${it.creditsCheck.ok ? '✅' : '⚠️'} ${it.creditsCheck.verifiedCount}/${it.creditsCheck.archiveCount} créditos`
                                  : it.creditsCheck.ok
                                    ? '✅ Lista'
                                    : '⚠️ Incompleta'}
                              </span>
                            )}
                          </summary>
                          <pre className="mt-1.5 whitespace-pre-wrap font-sans text-[11px] text-slate-300 max-h-36 overflow-y-auto leading-relaxed">
                            {it.description}
                          </pre>
                          {Array.isArray(it.archiveAssets) && it.archiveAssets.length > 0 && (
                            <div className="mt-2 pt-1.5 border-t border-slate-800 space-y-1">
                              <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wide">
                                Material de archivo ({it.archiveAssets.length})
                              </div>
                              {it.archiveAssets.map((a, idx) => (
                                <div key={`${it.id}-arch-${idx}`} className="text-[10px] text-slate-400">
                                  • <strong className="text-slate-200">{a.title || a.file || `Archivo #${idx + 1}`}</strong>
                                  {` — ${a.author || 'sin autor'} · ${a.source || 'sin fuente'} · ${a.license || 'sin licencia'}`}
                                </div>
                              ))}
                            </div>
                          )}
                        </details>
                      ) : null}

                      {canApprove && it.creditsCheck && !it.creditsCheck.ok && (
                        <div className="text-[11px] bg-rose-950/60 border border-rose-500/45 rounded-lg px-2.5 py-1.5 text-rose-200 space-y-0.5">
                          <div className="font-bold text-rose-300">🔒 «OK, subir» bloqueado:</div>
                          {it.creditsCheck.missing.map((msg, idx) => (
                            <div key={`${it.id}-miss-${idx}`}>• {msg}</div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Published links + actions */}
                <div className="pt-2 border-t border-slate-800/80 space-y-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {publishedNets.length > 0 ? (
                      publishedNets.map((net) => {
                        const entry = it.networks[net];
                        return entry.url ? (
                          <a
                            key={net}
                            href={entry.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={entry.at ? `Publicado ${entry.at}` : NETWORK_LABELS[net]}
                            className="text-[11px] font-bold px-2 py-0.5 rounded-lg bg-violet-500/20 hover:bg-violet-500/35 border border-violet-400/40 text-violet-200 transition"
                          >
                            ↗ {NETWORK_LABELS[net]}
                          </a>
                        ) : (
                          <span
                            key={net}
                            className="text-[11px] font-bold px-2 py-0.5 rounded-lg bg-violet-500/15 border border-violet-500/30 text-violet-300"
                          >
                            ✓ {NETWORK_LABELS[net]}
                          </span>
                        );
                      })
                    ) : it.targetNetworks.length > 0 ? (
                      <span className="text-[11px] text-slate-500">
                        Destino: {it.targetNetworks.map((n) => NETWORK_LABELS[n]).join(', ')}
                      </span>
                    ) : (
                      <span className="text-[11px] text-slate-600">
                        {it.source === 'live_queue' ? 'En proceso en la Mac' : 'Sin enlaces publicados'}
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {it.hasVideo && it.videoUrl && (
                      <button
                        type="button"
                        onClick={() => setPreviewItem(it)}
                        className="flex-1 sm:flex-none text-xs font-bold px-3 py-2 sm:py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-white cursor-pointer transition"
                      >
                        ▶ Ver video
                      </button>
                    )}
                    {canApprove && (
                      <button
                        type="button"
                        disabled={Boolean(it.creditsCheck && !it.creditsCheck.ok)}
                        title={
                          it.creditsCheck && !it.creditsCheck.ok
                            ? it.creditsCheck.missing.join(' ')
                            : 'Aprobar y enviar a subir'
                        }
                        onClick={() => openApproveOrUnlock(it)}
                        className={
                          it.creditsCheck && !it.creditsCheck.ok
                            ? 'flex-1 sm:flex-none text-xs font-black px-3 py-2 sm:py-1.5 rounded-lg bg-slate-800 border border-rose-500/40 text-rose-300/80 cursor-not-allowed'
                            : 'flex-1 sm:flex-none text-xs font-black px-3 py-2 sm:py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 cursor-pointer transition'
                        }
                      >
                        {it.creditsCheck && !it.creditsCheck.ok ? '🔒 OK bloqueado' : '✅ OK, subir'}
                      </button>
                    )}
                    {canRequestChanges && (
                      <button
                        type="button"
                        onClick={() => openChangesOrUnlock(it)}
                        className="text-xs font-bold px-2.5 py-2 sm:py-1.5 rounded-lg bg-orange-500/20 hover:bg-orange-500/30 border border-orange-500/40 text-orange-200 cursor-pointer transition"
                      >
                        ✏️ Arreglo
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Video preview modal (mobile-friendly, light copy by default on phones) */}
      {previewItem && (
        <div
          className="fixed inset-0 z-50 bg-black/85 flex items-center justify-center p-2 sm:p-4"
          onClick={() => setPreviewItem(null)}
        >
          <div
            className="bg-slate-950 border border-amber-500/40 rounded-2xl max-w-lg w-full p-3.5 sm:p-4 space-y-3 shadow-2xl max-h-[95vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="text-sm font-black text-white">{previewItem.title}</div>
                <div className="text-xs text-slate-400">
                  {previewItem.docLabel}
                  {previewItem.version ? ` · ${previewItem.version}` : ''}
                  {previewItem.durationSec ? ` · ${formatDuration(previewItem.durationSec)}` : ''}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPreviewItem(null)}
                className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold cursor-pointer shrink-0"
              >
                ✕ Cerrar
              </button>
            </div>
            <div className="flex justify-center bg-black rounded-xl overflow-hidden">
              <video
                key={`${previewItem.id}-${useLightVideo ? 'light' : 'orig'}`}
                src={useLightVideo ? previewItem.lightVideoUrl : previewItem.videoUrl}
                controls
                playsInline
                preload="metadata"
                className={
                  previewItem.pieceType === 'documental'
                    ? 'w-full max-h-[60vh] object-contain'
                    : 'max-h-[65vh] aspect-[9/16] object-contain'
                }
              />
            </div>
            {/* Description & archive credits right alongside the video */}
            <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-3 space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-bold text-slate-200">📄 Descripción final de esta versión</span>
                {previewItem.creditsCheck && (
                  <span className={previewItem.creditsCheck.ok ? 'text-emerald-300 font-bold' : 'text-rose-300 font-bold'}>
                    {previewItem.creditsCheck.ok
                      ? previewItem.creditsCheck.archiveCount > 0
                        ? `✅ ${previewItem.creditsCheck.verifiedCount}/${previewItem.creditsCheck.archiveCount} créditos verificados`
                        : '✅ Lista'
                      : '🔒 Faltan datos'}
                  </span>
                )}
              </div>
              {previewItem.description ? (
                <pre className="whitespace-pre-wrap font-sans text-xs text-slate-200 max-h-40 overflow-y-auto leading-relaxed bg-slate-950/80 border border-slate-800 rounded-lg p-2.5">
                  {previewItem.description}
                </pre>
              ) : (
                <div className="text-xs text-rose-300">No hay descripción guardada para esta versión.</div>
              )}
              {previewItem.creditsCheck && !previewItem.creditsCheck.ok && (
                <div className="text-xs bg-rose-950/60 border border-rose-500/45 rounded-lg p-2 text-rose-200 space-y-0.5">
                  {previewItem.creditsCheck.missing.map((msg, idx) => (
                    <div key={`prev-miss-${idx}`}>• {msg}</div>
                  ))}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setUseLightVideo((v) => !v)}
                className="text-[11px] font-bold px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-slate-300 cursor-pointer"
              >
                {useLightVideo ? '📱 Copia ligera (rápida)' : '🖥️ Archivo original'}
              </button>
              <div className="flex items-center gap-2">
                {previewItem.source === 'cola_json' &&
                  previewItem.hasVideo &&
                  (previewItem.viewStatus === 'por_aprobar' || previewItem.viewStatus === 'en_arreglo') && (
                    <button
                      type="button"
                      disabled={Boolean(previewItem.creditsCheck && !previewItem.creditsCheck.ok)}
                      title={
                        previewItem.creditsCheck && !previewItem.creditsCheck.ok
                          ? previewItem.creditsCheck.missing.join(' ')
                          : 'Aprobar y enviar a subir'
                      }
                      onClick={() => {
                        const target = previewItem;
                        setPreviewItem(null);
                        openApproveOrUnlock(target);
                      }}
                      className={
                        previewItem.creditsCheck && !previewItem.creditsCheck.ok
                          ? 'text-xs font-black px-3 py-1.5 rounded-lg bg-slate-800 border border-rose-500/40 text-rose-300/80 cursor-not-allowed'
                          : 'text-xs font-black px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 cursor-pointer'
                      }
                    >
                      {previewItem.creditsCheck && !previewItem.creditsCheck.ok ? '🔒 OK bloqueado' : '✅ OK, subir'}
                    </button>
                  )}
                {previewItem.source === 'cola_json' && previewItem.viewStatus !== 'publicado' && (
                  <button
                    type="button"
                    onClick={() => {
                      const target = previewItem;
                      setPreviewItem(null);
                      openChangesOrUnlock(target);
                    }}
                    className="text-xs font-bold px-2.5 py-1.5 rounded-lg bg-orange-500/20 border border-orange-500/40 text-orange-200 cursor-pointer"
                  >
                    ✏️ Pedir arreglo
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Acceso Privado human session unlock modal */}
      {unlockModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4"
          onClick={() => setUnlockModalOpen(false)}
        >
          <form
            onSubmit={handleUnlockSubmit}
            className="bg-slate-950 border border-amber-500/40 rounded-2xl max-w-sm w-full p-5 space-y-3 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-black text-amber-300">🔒 Confirmar Acceso Privado</h3>
            <p className="text-xs text-slate-400">
              Solo tu sesión humana puede marcar «OK, subir» o pedir arreglos. Ningún agente ni programa puede aprobar por ti.
            </p>
            <input
              type="password"
              autoFocus
              value={unlockPassword}
              onChange={(e) => setUnlockPassword(e.target.value)}
              placeholder="Contraseña de Acceso Privado"
              className="w-full bg-slate-900 border border-slate-700 focus:border-amber-500 rounded-xl px-3.5 py-2.5 text-sm text-white outline-none"
            />
            {unlockError && <div className="text-xs text-red-300">{unlockError}</div>}
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setUnlockModalOpen(false)}
                className="px-3 py-2 rounded-lg bg-slate-800 text-slate-300 text-xs font-bold cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={unlockBusy || !unlockPassword.trim()}
                className="px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-black cursor-pointer disabled:opacity-50"
              >
                {unlockBusy ? 'Verificando…' : 'Desbloquear'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Confirm OK, subir modal */}
      {approveTarget && (
        <div
          className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4"
          onClick={() => setApproveTarget(null)}
        >
          <div
            className="bg-slate-950 border border-emerald-500/40 rounded-2xl max-w-md w-full p-5 space-y-3 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-black text-emerald-300">✅ Confirmar «OK, subir»</h3>
            <p className="text-sm text-white font-bold">{approveTarget.title}</p>
            <div className="text-xs text-slate-300 space-y-1 bg-slate-900/80 border border-slate-800 rounded-xl p-3">
              <div>Documental: <strong>{approveTarget.docLabel || approveTarget.docId}</strong></div>
              <div>Versión: <strong>{approveTarget.version || 'actual'}</strong></div>
              <div className="pt-1">
                <div className="text-[11px] text-slate-400 mb-1">
                  Redes autorizadas (obligatorio confirmar):
                </div>
                {approveTarget.targetNetworks.length > 0 ? (
                  <div className="font-bold text-emerald-300">
                    {approveTarget.targetNetworks.map((n) => NETWORK_LABELS[n]).join(', ')}
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {NETWORK_ORDER.map((net) => {
                      const activeNet = approveNetworks.includes(net);
                      return (
                        <button
                          key={net}
                          type="button"
                          onClick={() =>
                            setApproveNetworks((prev) =>
                              prev.includes(net) ? prev.filter((x) => x !== net) : [...prev, net]
                            )
                          }
                          className={`px-2 py-1 rounded-lg text-[11px] font-bold border cursor-pointer ${
                            activeNet
                              ? 'bg-emerald-500/25 border-emerald-400 text-emerald-200'
                              : 'bg-slate-950 border-slate-700 text-slate-400'
                          }`}
                        >
                          {activeNet ? '✓ ' : ''}{NETWORK_LABELS[net]}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
              <div className="text-[11px] text-slate-400 pt-1">
                El OK quedará ligado a este archivo exacto y su descripción (si el video o la descripción cambian, se anula solo) y avisará a Social Media Manager para subirlo.
              </div>
              {approveTarget.description && (
                <div className="pt-2 border-t border-slate-800 space-y-1">
                  <div className="text-[11px] font-bold text-slate-300">
                    📄 Descripción que se subirá
                    {approveTarget.creditsCheck && approveTarget.creditsCheck.archiveCount > 0
                      ? ` (✅ ${approveTarget.creditsCheck.verifiedCount}/${approveTarget.creditsCheck.archiveCount} créditos)`
                      : ''}:
                  </div>
                  <pre className="whitespace-pre-wrap font-sans text-[11px] text-slate-300 max-h-32 overflow-y-auto bg-slate-950/80 border border-slate-800 rounded-lg p-2">
                    {approveTarget.description}
                  </pre>
                </div>
              )}
            </div>
            {actionError && <div className="text-xs text-red-300">{actionError}</div>}
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setApproveTarget(null)}
                className="px-3 py-2 rounded-lg bg-slate-800 text-slate-300 text-xs font-bold cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => void handleConfirmApprove()}
                className="px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-black cursor-pointer disabled:opacity-50"
              >
                {actionBusy ? 'Guardando OK…' : 'Confirmar OK, subir'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Request changes modal */}
      {changesTarget && (
        <div
          className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4"
          onClick={() => setChangesTarget(null)}
        >
          <form
            onSubmit={handleSubmitChanges}
            className="bg-slate-950 border border-orange-500/40 rounded-2xl max-w-md w-full p-5 space-y-3 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-black text-orange-300">✏️ Pedir arreglo</h3>
            <p className="text-sm text-white font-bold">{changesTarget.title}</p>
            <textarea
              rows={4}
              autoFocus
              value={changesText}
              onChange={(e) => setChangesText(e.target.value)}
              placeholder="Describe qué hay que cambiar (p. ej. bajar música en 0:15, cambiar clip 4…)"
              className="w-full bg-slate-900 border border-slate-700 focus:border-orange-500 rounded-xl px-3 py-2 text-sm text-white outline-none resize-y"
            />
            {actionError && <div className="text-xs text-red-300">{actionError}</div>}
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setChangesTarget(null)}
                className="px-3 py-2 rounded-lg bg-slate-800 text-slate-300 text-xs font-bold cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={actionBusy || changesText.trim().length < 3}
                className="px-4 py-2 rounded-lg bg-orange-500 hover:bg-orange-400 text-slate-950 text-xs font-black cursor-pointer disabled:opacity-50"
              >
                {actionBusy ? 'Guardando…' : 'Enviar arreglo'}
              </button>
            </div>
          </form>
        </div>
      )}
        </>
      )}
    </div>
  );
};

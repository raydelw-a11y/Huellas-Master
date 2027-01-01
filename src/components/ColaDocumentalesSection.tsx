import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

type DocNetworkKey = 'youtube' | 'facebook' | 'rumble' | 'tiktok';
type DocNetworkStatus = 'published' | 'not_published' | 'unverified';
type DocFacebookReadiness = 'ready' | 'needs_compression' | 'published' | 'in_icloud' | 'no_copy';
type DocRumbleReadiness = 'ready' | 'published' | 'in_icloud' | 'no_copy';
type DocFilterKey = 'all' | 'ready_fb_rumble' | 'published_rumble' | 'missing_fb' | 'over_4gb' | 'missing_ok' | 'published_yt';

interface DocNetworkRecord {
  status: DocNetworkStatus;
  url: string;
  at: string;
  lang: string;
  title?: string;
}

interface DocExportFileInfo {
  fileName: string;
  network: DocNetworkKey | 'other';
  lang: 'ES' | 'EN' | '';
  sizeBytes: number;
  sizeGb: number;
  overFbLimit: boolean;
  inIcloud: boolean;
}

interface ColaDocumentalEntry {
  key: string;
  docId: string;
  videoNumber: number | null;
  title: string;
  duration: string;
  publishedLanguages: string[];
  raydelOk: boolean;
  raydelOkAt: string;
  raydelOkBy: string;
  facebookReadiness: DocFacebookReadiness;
  facebookReadyCopy: DocExportFileInfo | null;
  rumbleReadiness?: DocRumbleReadiness;
  rumbleReadyCopy?: DocExportFileInfo | null;
  copies: DocExportFileInfo[];
  networks: Record<DocNetworkKey, DocNetworkRecord>;
  notes: string;
  source: 'docstore' | 'inventory_only';
}

interface ColaDocumentalesSnapshot {
  ok: boolean;
  updatedAt?: string;
  audits?: {
    youtube: string;
    facebook: string;
    tiktok: string;
    rumble: string;
  };
  counts?: {
    total: number;
    readyForFacebook: number;
    readyForRumble?: number;
    readyForFbOrRumble?: number;
    missingOnFacebook: number;
    missingOnRumble?: number;
    needsCompressionForFacebook: number;
    missingRaydelOk: number;
    publishedYoutube: number;
    publishedFacebook: number;
    publishedRumble: number;
    publishedTiktok: number;
  };
  items?: ColaDocumentalEntry[];
  error?: string;
}

const DOC_NETWORKS: readonly { key: DocNetworkKey; label: string }[] = [
  { key: 'youtube', label: 'YouTube' },
  { key: 'facebook', label: 'Facebook' },
  { key: 'rumble', label: 'Rumble' },
  { key: 'tiktok', label: 'TikTok' },
] as const;

const READINESS_META: Record<DocFacebookReadiness, { label: string; badgeClass: string }> = {
  ready: {
    label: '📦 Copia lista FB (≤ 4 GB)',
    badgeClass: 'bg-emerald-500/20 text-emerald-200 border-emerald-400/40',
  },
  needs_compression: {
    label: '⚠️ Copia FB > 4 GB (comprimir)',
    badgeClass: 'bg-amber-500/20 text-amber-200 border-amber-400/40',
  },
  in_icloud: {
    label: '☁️ Copia en iCloud',
    badgeClass: 'bg-sky-500/20 text-sky-200 border-sky-400/40',
  },
  no_copy: {
    label: '⬜ Sin copia FB local',
    badgeClass: 'bg-slate-800/80 text-slate-300 border-slate-700',
  },
  published: {
    label: '🚀 Publicado en FB',
    badgeClass: 'bg-violet-500/20 text-violet-200 border-violet-400/40',
  },
};

export interface ColaDocumentalesSectionProps {
  active: boolean;
}

export const ColaDocumentalesSection: React.FC<ColaDocumentalesSectionProps> = ({ active }) => {
  const [snap, setSnap] = useState<ColaDocumentalesSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<DocFilterKey>('all');
  const [search, setSearch] = useState('');
  const [lastFetchedAt, setLastFetchedAt] = useState('');
  const abortRef = useRef<AbortController | null>(null);

  const fetchDocs = useCallback(async (silent = false) => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    if (!silent) setLoading(true);
    try {
      const resp = await fetch('/api/cola-videos/documentales', {
        cache: 'no-store',
        credentials: 'same-origin',
        signal: ctrl.signal,
      });
      const json: ColaDocumentalesSnapshot = await resp.json();
      if (!resp.ok || !json.ok) {
        setError(json.error || `Error ${resp.status} leyendo el estado de documentales.`);
      } else {
        setSnap(json);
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
      setError('No se pudo cargar la lista de documentales.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) {
      abortRef.current?.abort();
      return;
    }
    void fetchDocs(false);
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void fetchDocs(true);
    }, 20000);
    const onVis = () => {
      if (document.visibilityState === 'visible') void fetchDocs(true);
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
      abortRef.current?.abort();
    };
  }, [active, fetchDocs]);

  const items = snap?.items || [];
  const counts = snap?.counts;

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((it) => {
      if (
        filter === 'ready_fb_rumble' &&
        it.facebookReadiness !== 'ready' &&
        it.rumbleReadiness !== 'ready' &&
        it.networks.rumble.status !== 'published'
      ) {
        return false;
      }
      if (filter === 'published_rumble' && it.networks.rumble.status !== 'published') return false;
      if (filter === 'missing_fb' && it.networks.facebook.status === 'published') return false;
      if (filter === 'over_4gb' && it.facebookReadiness !== 'needs_compression') return false;
      if (filter === 'missing_ok' && (it.raydelOk || (it.facebookReadiness !== 'ready' && it.rumbleReadiness !== 'ready'))) return false;
      if (filter === 'published_yt' && it.networks.youtube.status !== 'published') return false;
      if (q) {
        const hay = `${it.title} ${it.docId} ${it.videoNumber ?? ''} ${it.notes} ${it.copies.map((c) => c.fileName).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, filter, search]);

  const readyFbRumbleCount = items.filter(
    (it) => it.facebookReadiness === 'ready' || it.rumbleReadiness === 'ready' || it.networks.rumble.status === 'published'
  ).length;
  const filterPills: Array<{ key: DocFilterKey; label: string; count: number }> = [
    { key: 'all', label: 'Todos', count: counts?.total ?? items.length },
    { key: 'ready_fb_rumble', label: '✅ Listos para FB / Rumble', count: readyFbRumbleCount },
    { key: 'published_rumble', label: '🟢 Subidos a Rumble', count: counts?.publishedRumble ?? 0 },
    { key: 'missing_fb', label: '⬜ Falta en FB', count: counts?.missingOnFacebook ?? 0 },
    { key: 'over_4gb', label: '⚠️ Pesa > 4 GB', count: counts?.needsCompressionForFacebook ?? 0 },
    { key: 'missing_ok', label: '⏳ Falta OK', count: counts?.missingRaydelOk ?? 0 },
    { key: 'published_yt', label: '📺 En YouTube', count: counts?.publishedYoutube ?? 0 },
  ];

  return (
    <div className="space-y-3">
      {/* Summary & refresh bar */}
      <div className="bg-slate-950/80 border border-slate-800 rounded-2xl p-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-300">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="font-bold text-amber-300">🎞️ Control de Documentales</span>
          <span>YouTube: <strong className="text-white">{counts?.publishedYoutube ?? 0}</strong></span>
          <span>Facebook: <strong className="text-white">{counts?.publishedFacebook ?? 0}</strong></span>
          <span>TikTok: <strong className="text-white">{counts?.publishedTiktok ?? 0}</strong></span>
          <span>Rumble: <strong className="text-white">{counts?.publishedRumble ?? 0}</strong> <span className="text-amber-300/80">(resto sin verificar)</span></span>
        </div>
        <div className="flex items-center gap-2">
          {lastFetchedAt && <span className="text-[11px] text-slate-500">Actualizado {lastFetchedAt}</span>}
          <button
            type="button"
            onClick={() => void fetchDocs(false)}
            className="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 font-semibold cursor-pointer"
          >
            {loading ? 'Actualizando…' : '↻ Actualizar'}
          </button>
        </div>
      </div>

      {/* Filter pills (touch-friendly on phone) */}
      <div className="flex flex-wrap gap-1.5 sm:gap-2">
        {filterPills.map((p) => {
          const selected = filter === p.key;
          return (
            <button
              key={p.key}
              type="button"
              onClick={() => setFilter(p.key)}
              className={`px-2.5 sm:px-3 py-1.5 rounded-xl text-xs font-bold border transition cursor-pointer flex items-center gap-1.5 ${
                selected
                  ? 'bg-amber-500 text-slate-950 border-amber-400 shadow'
                  : 'bg-slate-900/90 text-slate-300 border-slate-700 hover:border-amber-500/40 hover:text-white'
              }`}
            >
              <span>{p.label}</span>
              <span
                className={`px-1.5 py-0.5 rounded-md text-[10px] font-black ${
                  selected ? 'bg-slate-950/20 text-slate-950' : 'bg-slate-800 text-slate-300'
                }`}
              >
                {p.count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Search */}
      <input
        type="text"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder="Buscar documental por título, número o archivo…"
        className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-amber-500/60"
      />

      {error && (
        <div className="bg-red-950/50 border border-red-500/40 rounded-xl p-3 text-sm text-red-200">{error}</div>
      )}

      {filtered.length === 0 ? (
        <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-8 text-center text-sm text-slate-400">
          {loading ? 'Cargando documentales…' : 'No hay documentales en este filtro.'}
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          {filtered.map((doc) => {
            const fbMeta = READINESS_META[doc.facebookReadiness];
            return (
              <div
                key={doc.key}
                className="bg-slate-950/90 border border-slate-800 hover:border-amber-500/35 rounded-2xl p-3.5 flex flex-col gap-2.5 transition"
              >
                {/* Header */}
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-0.5 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {doc.videoNumber !== null && (
                        <span className="text-[10px] font-black px-1.5 py-0.5 rounded bg-slate-800 text-amber-300 border border-slate-700">
                          #{doc.videoNumber}
                        </span>
                      )}
                      {doc.duration && (
                        <span className="text-[10px] font-semibold text-slate-400">{doc.duration}</span>
                      )}
                      {doc.publishedLanguages.length > 0 && (
                        <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 border border-sky-400/30">
                          {doc.publishedLanguages.join(' · ')}
                        </span>
                      )}
                    </div>
                    <h4 className="text-sm font-bold text-white leading-snug break-words">{doc.title}</h4>
                  </div>

                  <div className="flex flex-col items-end gap-1 shrink-0">
                    <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full border ${fbMeta.badgeClass}`}>
                      {fbMeta.label}
                    </span>
                    {doc.networks.rumble.status === 'published' ? (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full border bg-emerald-500/20 text-emerald-200 border-emerald-400/40">
                        🟢 En Rumble{doc.networks.rumble.lang ? ` (${doc.networks.rumble.lang})` : ''}
                      </span>
                    ) : doc.rumbleReadiness === 'ready' && doc.rumbleReadyCopy ? (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full border bg-teal-500/15 text-teal-200 border-teal-400/35">
                        📦 Copia lista Rumble ({doc.rumbleReadyCopy.sizeGb.toFixed(2)} GB)
                      </span>
                    ) : null}
                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                        doc.raydelOk
                          ? 'bg-emerald-500/15 text-emerald-300 border-emerald-400/35'
                          : 'bg-slate-900 text-slate-400 border-slate-700'
                      }`}
                    >
                      {doc.raydelOk ? `✅ OK Raydel${doc.raydelOkAt ? ` (${doc.raydelOkAt})` : ''}` : '⏳ Falta OK de Raydel'}
                    </span>
                  </div>
                </div>

                {/* 4 Networks grid */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                  {DOC_NETWORKS.map(({ key, label }) => {
                    const rec = doc.networks[key];
                    if (rec.status === 'published') {
                      return (
                        <a
                          key={key}
                          href={rec.url || undefined}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="rounded-xl p-2 bg-emerald-950/40 border border-emerald-500/35 hover:border-emerald-400/70 transition flex flex-col gap-0.5"
                        >
                          <div className="flex items-center justify-between gap-1 text-[11px] font-bold text-emerald-200">
                            <span>✅ {label}</span>
                            {rec.lang && <span className="text-[10px] text-emerald-300/90">{rec.lang}</span>}
                          </div>
                          <span className="text-[10px] text-emerald-300/80 truncate">{rec.at || 'Publicado'}</span>
                        </a>
                      );
                    }
                    if (rec.status === 'unverified') {
                      return (
                        <div
                          key={key}
                          className="rounded-xl p-2 bg-amber-950/20 border border-amber-500/25 flex flex-col gap-0.5"
                        >
                          <span className="text-[11px] font-bold text-amber-200/90">❓ {label}</span>
                          <span className="text-[10px] text-amber-300/70">Sin verificar</span>
                        </div>
                      );
                    }
                    return (
                      <div
                        key={key}
                        className="rounded-xl p-2 bg-slate-900/70 border border-slate-800 flex flex-col gap-0.5"
                      >
                        <span className="text-[11px] font-semibold text-slate-400">⬜ {label}</span>
                        <span className="text-[10px] text-slate-500">No subido</span>
                      </div>
                    );
                  })}
                </div>

                {/* Local copies in 06_Video_Final */}
                {doc.copies.length > 0 && (
                  <div className="bg-slate-900/60 border border-slate-800/80 rounded-xl p-2 space-y-1">
                    <div className="text-[10px] font-bold uppercase tracking-wide text-slate-400">
                      Copias listas en disco (FB máx. 4 GB)
                    </div>
                    <div className="flex flex-col gap-1">
                      {doc.copies.map((c) => (
                        <div
                          key={c.fileName}
                          className="flex items-center justify-between gap-2 text-[11px] text-slate-300"
                        >
                          <span className="truncate font-mono text-[10px] text-slate-300" title={c.fileName}>
                            {c.fileName}
                          </span>
                          <span
                            className={`shrink-0 font-bold text-[10px] px-1.5 py-0.5 rounded ${
                              c.inIcloud
                                ? 'bg-sky-500/15 text-sky-300'
                                : c.overFbLimit
                                  ? 'bg-amber-500/20 text-amber-200'
                                  : 'bg-emerald-500/15 text-emerald-300'
                            }`}
                          >
                            {c.lang ? `${c.lang} · ` : ''}
                            {c.inIcloud ? 'iCloud' : `${c.sizeGb.toFixed(2)} GB`}
                            {c.network === 'facebook' && !c.inIcloud ? (c.overFbLimit ? ' (>4 GB)' : ' ✓ FB') : ''}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {doc.notes && (
                  <div className="text-[11px] text-slate-400">{doc.notes}</div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {snap?.audits && (
        <div className="text-[11px] text-slate-500 px-1">
          Auditorías base: YouTube ({snap.audits.youtube}) · Facebook ({snap.audits.facebook}) · TikTok ({snap.audits.tiktok}) · Rumble ({snap.audits.rumble}). Ningún botón sube videos sin tu OK explícito.
        </div>
      )}
    </div>
  );
};

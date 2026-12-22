import React from 'react';
import { Check, Download } from 'lucide-react';
import {
  VIRAL_SOCIAL_NETWORKS,
  VIRAL_SOCIAL_NETWORK_LABEL,
  formatPublishedNetworksTooltip,
  normalizePublishedNetworks,
  type ViralSocialNetwork,
} from '../utils/viralPublishNetworks';

const NETWORK_ACTIVE_CLASSES: Record<ViralSocialNetwork, string> = {
  youtube: 'bg-red-500/20 border-red-500/70 text-[#FF3B30]',
  facebook: 'bg-blue-500/20 border-blue-500/70 text-[#3B82F6]',
  instagram: 'bg-pink-500/20 border-pink-500/70 text-[#F472B6]',
  tiktok: 'bg-cyan-400/20 border-cyan-400/70 text-[#25F4EE]',
  rumble: 'bg-[#85C742]/20 border-[#85C742]/75 text-[#85C742]',
};

/** Compact recognizable brand SVG for each of the 5 supported social networks. */
export const ViralSocialNetworkIcon: React.FC<{
  network: ViralSocialNetwork;
  className?: string;
}> = ({ network, className = 'w-3.5 h-3.5' }) => {
  switch (network) {
    case 'youtube':
      return (
        <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden="true">
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.6 12 3.6 12 3.6s-7.5 0-9.4.5A3 3 0 0 0 .5 6.2 31.3 31.3 0 0 0 0 12a31.3 31.3 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.5 9.4.5 9.4.5s7.5 0 9.4-.5a3 3 0 0 0 2.1-2.1A31.3 31.3 0 0 0 24 12a31.3 31.3 0 0 0-.5-5.8ZM9.6 15.6V8.4l6.3 3.6-6.3 3.6Z"
          />
        </svg>
      );
    case 'facebook':
      return (
        <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden="true">
          <path d="M24 12.07C24 5.4 18.63 0 12 0S0 5.4 0 12.07C0 18.1 4.39 23.1 10.13 24v-8.44H7.08v-3.49h3.05V9.41c0-3.02 1.79-4.69 4.53-4.69 1.31 0 2.69.24 2.69.24v2.96h-1.52c-1.49 0-1.96.93-1.96 1.89v2.26h3.33l-.53 3.49h-2.8V24C19.61 23.1 24 18.1 24 12.07Z" />
        </svg>
      );
    case 'instagram':
      return (
        <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="2.1" aria-hidden="true">
          <rect x="2.5" y="2.5" width="19" height="19" rx="5.5" />
          <circle cx="12" cy="12" r="4.2" />
          <circle cx="17.5" cy="6.5" r="1.25" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'tiktok':
      return (
        <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden="true">
          <path d="M19.59 6.69a4.83 4.83 0 0 1-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 0 1-5.2 1.74 2.89 2.89 0 0 1 2.31-4.64c.3 0 .59.04.88.13V9.4a6.84 6.84 0 0 0-1-.05A6.33 6.33 0 0 0 5 20.1a6.34 6.34 0 0 0 10.86-4.43v-7a8.16 8.16 0 0 0 4.77 1.52v-3.4a4.85 4.85 0 0 1-1.04-.1Z" />
        </svg>
      );
    case 'rumble':
      return (
        <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden="true">
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M13.5 2.4c3.9 1.6 7.1 4.1 8.4 6.5.9 1.7.9 4.5 0 6.2-1.3 2.4-4.5 4.9-8.4 6.5-2.6 1.1-5.4 1.2-7.4.1-2-1.1-3.3-3.6-3.6-6.9-.1-1.8-.1-3.8 0-5.6.3-3.3 1.6-5.8 3.6-6.9 2-1.1 4.8-1 7.4.1Zm-3.6 5.4c-.7-.3-1.4.2-1.4 1v6.4c0 .8.7 1.3 1.4 1l5.7-3.2c.7-.4.7-1.4 0-1.8l-5.7-3.4Z"
          />
        </svg>
      );
  }
};

/** Icon-only download badge with accessible tooltip (replaces "⬇ Descargado"). */
export const ViralDownloadedBadge: React.FC<{
  size?: 'xs' | 'sm';
  title?: string;
  className?: string;
}> = ({ size = 'xs', title = 'Descargado en 07_Viral_Clips', className = '' }) => (
  <span
    className={`inline-flex items-center justify-center rounded border bg-sky-500/20 border-sky-500/55 text-sky-300 shrink-0 ${
      size === 'sm' ? 'w-6 h-6 rounded-lg' : 'w-[18px] h-[18px]'
    } ${className}`}
    title={title}
    aria-label={title}
  >
    <Download className={size === 'sm' ? 'w-3.5 h-3.5' : 'w-2.5 h-2.5'} />
  </span>
);

/**
 * Compact read-only row of brand icons showing on which networks a clip or trailer was published.
 * Backward compatible: legacy items with `published: true` and no specific networks render a compact check icon.
 */
export const ViralPublishedIconsSummary: React.FC<{
  published?: boolean;
  publishedNetworks?: unknown;
  size?: 'xs' | 'sm';
  className?: string;
}> = ({ published, publishedNetworks, size = 'xs', className = '' }) => {
  const nets = normalizePublishedNetworks(publishedNetworks);
  if (nets.length === 0 && !published) return null;
  const boxCls = size === 'sm' ? 'w-6 h-6 rounded-lg' : 'w-[18px] h-[18px] rounded';
  const iconCls = size === 'sm' ? 'w-3.5 h-3.5' : 'w-2.5 h-2.5';
  const summaryTitle = formatPublishedNetworksTooltip(published, nets);
  if (nets.length === 0) {
    return (
      <span
        className={`inline-flex items-center justify-center border bg-emerald-500/20 border-emerald-500/55 text-emerald-300 shrink-0 ${boxCls} ${className}`}
        title={summaryTitle}
        aria-label={summaryTitle}
      >
        <Check className={iconCls} />
      </span>
    );
  }
  return (
    <span className={`inline-flex items-center gap-1 shrink-0 ${className}`} title={summaryTitle} aria-label={summaryTitle}>
      {nets.map((net) => (
        <span
          key={net}
          className={`inline-flex items-center justify-center border ${NETWORK_ACTIVE_CLASSES[net]} ${boxCls}`}
          title={`Publicado en ${VIRAL_SOCIAL_NETWORK_LABEL[net]}`}
          aria-label={`Publicado en ${VIRAL_SOCIAL_NETWORK_LABEL[net]}`}
        >
          <ViralSocialNetworkIcon network={net} className={iconCls} />
        </span>
      ))}
    </span>
  );
};

/**
 * Interactive 5-network toggle bar (YouTube, Facebook, Instagram, TikTok, Rumble)
 * for marking where a viral clip or trailer has been published.
 */
export const ViralPublishedNetworkPicker: React.FC<{
  published?: boolean;
  publishedNetworks?: unknown;
  onToggleNetwork: (network: ViralSocialNetwork) => void;
  onClearLegacy?: () => void;
  disabled?: boolean;
}> = ({ published, publishedNetworks, onToggleNetwork, onClearLegacy, disabled = false }) => {
  const activeNets = normalizePublishedNetworks(publishedNetworks);
  const activeSet = new Set<ViralSocialNetwork>(activeNets);
  const hasLegacyOnly = Boolean(published) && activeNets.length === 0;

  return (
    <div className="inline-flex items-center gap-1 flex-wrap" role="group" aria-label="Redes donde se publicó">
      {hasLegacyOnly && (
        <button
          type="button"
          disabled={disabled}
          onClick={() => onClearLegacy?.()}
          className="w-7 h-7 rounded-lg border bg-emerald-500/20 border-emerald-500/65 text-emerald-300 hover:bg-emerald-500/30 flex items-center justify-center transition cursor-pointer disabled:opacity-50"
          title="Publicado (marca anterior sin red especificada) · clic para desmarcar, o marca las redes concretas"
          aria-label="Quitar marca anterior de publicado"
        >
          <Check className="w-3.5 h-3.5" />
        </button>
      )}
      {VIRAL_SOCIAL_NETWORKS.map((net) => {
        const active = activeSet.has(net);
        const label = VIRAL_SOCIAL_NETWORK_LABEL[net];
        return (
          <button
            key={net}
            type="button"
            disabled={disabled}
            aria-pressed={active}
            onClick={() => onToggleNetwork(net)}
            className={`w-7 h-7 rounded-lg border flex items-center justify-center transition cursor-pointer disabled:opacity-50 ${
              active
                ? `${NETWORK_ACTIVE_CLASSES[net]} shadow-sm`
                : 'bg-slate-950 border-slate-700/90 text-slate-500 hover:text-slate-200 hover:border-slate-500'
            }`}
            title={active ? `Publicado en ${label} (clic para quitar)` : `Marcar publicado en ${label}`}
            aria-label={active ? `Quitar publicado en ${label}` : `Marcar publicado en ${label}`}
          >
            <ViralSocialNetworkIcon network={net} className="w-3.5 h-3.5" />
          </button>
        );
      })}
    </div>
  );
};

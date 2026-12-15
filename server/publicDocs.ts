/**
 * The public copy of the documentaries (sync plan P1.3, F28): the bytes GitHub gets at data/ and docs/data/
 * documentaries.json, which the server also writes to the local docs/data mirror, with every helper they need. Pure: no
 * I/O and no server state, so the docs CLI can build the same bytes as the server. Moved verbatim from server.ts.
 */

export function isServerNonPortableAudioUrl(rawUrl?: any): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return true;
  const u = rawUrl.trim();
  if (!u || u.startsWith('blob:')) return true;
  return (
    /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)(?::\d+)?(?:\/|$)/i.test(
      u
    ) ||
    /\/api\/flow\/serve-folder-file\b/i.test(u) ||
    /^(?:file:\/\/|\/Users\/|\/private\/)/i.test(u)
  );
}

export function normalizeServerPortableAudioUrl(rawUrl?: any): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  let u = rawUrl
    .trim()
    .replace(/^(?:\.\/|\/+)?Huellas-Master\/(?=tts-files\/)/i, '')
    .replace(/^(?:\.\/|\/+)?(?:docs|data)\/(?=tts-files\/)/i, '')
    .replace(/^\.\/(?=tts-files\/)/i, '');
  if (u.startsWith('/tts-files/')) u = u.slice(1);
  if (/^tts-files\/tts-video-77-penicilina\.mp3(?:\?.*)?$/i.test(u)) {
    return 'tts-files/tts-video-77-penicilina.mp3?v=nodup3';
  }
  return u;
}

export function normalizeServerProductionType(raw: unknown, promptConfig?: Record<string, any> | null): string {
  const v = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (v === 'REEL_9X16' || v === 'REELS_9X16' || v === 'SHORT_9X16') return 'REEL_9X16';
  if (
    v === 'DOCUMENTAL_16X9' ||
    v === 'INMERSIVO' ||
    v === 'TIMELAPSE' ||
    v === 'NOTEBOOKLM' ||
    v === 'POST_3X4'
  ) {
    return v;
  }
  if (promptConfig?.SUB_OPCION_REELS === '9X16') return 'REEL_9X16';
  return 'DOCUMENTAL_16X9';
}

export function normalizeServerFolderServedMediaUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  return trimmed.replace(
    /^https?:\/\/(?:(?:localhost|127\.0\.0\.1)(?::\d+)?|[a-z0-9-]+\.trycloudflare\.com)(\/api\/flow\/serve-folder-file(?:[/?#].*)?)$/i,
    '$1'
  );
}

// Renumbered documentaries: stale clients must never bring the old number back.
export function applyDocumentaryRenumbering(doc: any): any {
  if (!doc || typeof doc !== 'object') return doc;
  const OLD = 'Video 75 Castillo Louvre';
  const NEW = 'Video 30 Castillo Louvre';
  let out = doc;
  for (const key of ['title', 'topic', 'downloadFolderName', 'downloadFolderPath']) {
    const v = doc[key];
    if (typeof v === 'string' && v.includes(OLD)) {
      if (out === doc) out = { ...doc };
      out[key] = v.split(OLD).join(NEW);
    }
  }
  return out;
}

export function stripJunkPublishMetadata(doc: any): any {
  if (!doc || typeof doc !== 'object') return doc;
  let out = doc;
  for (const field of ['rawYoutubeMetadata', 'rawFacebookMetadata', 'pinnedComment']) {
    if (isJunkPublishMetadata(field, doc[field])) {
      if (out === doc) out = { ...doc };
      out[field] = '';
    }
  }
  return out;
}

export function sanitizeServerDocAudioUrls(docIn: any): any {
  if (!docIn || typeof docIn !== 'object') return docIn;
  // Junk publish metadata is dropped from every copy (disk, GitHub, client payload) before merging,
  // so a healthy copy always refills the field instead of losing to the junk one.
  const doc = stripJunkPublishMetadata(applyDocumentaryRenumbering(docIn));
  const rawTracks = Array.isArray(doc.audioTracks) ? doc.audioTracks : [];
  const folderDonor = rawTracks.find(
    (t: any) =>
      (String(t?.id || '').startsWith('tts-folder-') || isServerNonPortableAudioUrl(t?.audioUrl)) &&
      Array.isArray(t?.segmentTimings) &&
      t.segmentTimings.length > 0
  );
  const cleanedTracks = rawTracks
    .filter((t: any) => !String(t?.id || '').startsWith('tts-folder-'))
    .map((t: any) => {
      const cleanUrl = normalizeServerPortableAudioUrl(t?.audioUrl);
      if (isServerNonPortableAudioUrl(cleanUrl)) {
        return { ...t, audioUrl: '' };
      }
      const nextTrack = cleanUrl !== t?.audioUrl ? { ...t, audioUrl: cleanUrl } : { ...t };
      if (
        folderDonor &&
        (!Array.isArray(nextTrack.segmentTimings) || nextTrack.segmentTimings.length === 0) &&
        Math.abs((Number(nextTrack.duration) || 0) - (Number(folderDonor.duration) || 0)) <= 6
      ) {
        nextTrack.segmentTimings = folderDonor.segmentTimings;
        nextTrack.duration = nextTrack.duration || folderDonor.duration;
      }
      return nextTrack;
    });
  const normMaster = normalizeServerPortableAudioUrl(doc.masterAudioUrl);
  let cleanedMaster = isServerNonPortableAudioUrl(normMaster) ? '' : normMaster;
  if (!cleanedMaster) {
    const portableTrack = cleanedTracks.find(
      (t: any) => t?.audioUrl && !isServerNonPortableAudioUrl(t.audioUrl)
    );
    if (portableTrack?.audioUrl) {
      cleanedMaster = portableTrack.audioUrl;
    } else if (doc.id === 'doc-video-77-huellas') {
      cleanedMaster = 'tts-files/tts-video-77-penicilina.mp3?v=nodup3';
    }
  }
  const cleanedReferences = Array.isArray(doc.references)
    ? doc.references.map((r: any) => {
        if (!r || typeof r !== 'object') return r;
        const normUrl = normalizeServerFolderServedMediaUrl(r.imageUrl);
        return normUrl !== (r.imageUrl || '') ? { ...r, imageUrl: normUrl } : r;
      })
    : doc.references;
  const cleanedClips = Array.isArray(doc.clips)
    ? doc.clips.map((c: any) => {
        if (!c || typeof c !== 'object' || typeof c.imagePreviewUrl !== 'string') return c;
        const normPrev = normalizeServerFolderServedMediaUrl(c.imagePreviewUrl);
        return normPrev !== c.imagePreviewUrl ? { ...c, imagePreviewUrl: normPrev } : c;
      })
    : doc.clips;
  // Etapa 8: nunca persistir el MP3 de FlowMusic en base64 (3–5 MB por canción) dentro de documentaries.json;
  // el archivo vive en 02_Audio y se rehidrata desde la carpeta. Se conserva isGenerated.
  const cleanedSunoTracks = Array.isArray(doc.sunoTracks)
    ? doc.sunoTracks.map((st: any) =>
        st &&
        typeof st.audioUrl === 'string' &&
        st.audioUrl.startsWith('data:') &&
        st.audioUrl.length > 60000
          ? { ...st, audioUrl: '' }
          : st
      )
    : doc.sunoTracks;
  return {
    ...doc,
    productionType: normalizeServerProductionType(doc.productionType, doc.promptConfig),
    masterAudioUrl: cleanedMaster,
    audioTracks: cleanedTracks,
    ...(cleanedReferences !== undefined ? { references: cleanedReferences } : {}),
    ...(cleanedClips !== undefined ? { clips: cleanedClips } : {}),
    ...(cleanedSunoTracks !== undefined ? { sunoTracks: cleanedSunoTracks } : {}),
  };
}

// Junk in a publish metadata field (server.ts's PUBLISH METADATA GUARD keeps a healthy value instead; every copy
// built by sanitizeServerDocAudioUrls drops it).
export function isJunkPublishMetadata(field: string, value: any): boolean {
  const v = String(value || '');
  if (!v.trim()) return false;
  const scriptLike =
    /ETAPA\s*\d+\s*:|GUION\s+DE\s+LA\s+VOZ|\[pausa:|\(\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}\s*\|/i.test(v);
  const codeLike = /```|Canvas\s*2D|\b60\s*FPS\b|function\s*\(|=>\s*\{/i.test(v);
  if (field === 'rawYoutubeMetadata' || field === 'rawFacebookMetadata') {
    return scriptLike || codeLike || v.length > 7000;
  }
  if (field === 'pinnedComment') {
    const letters = v.replace(/[^A-Za-zÁÉÍÓÚÜÑáéíóúüñ]/g, '');
    const allCaps = letters.length > 0 && letters === letters.toUpperCase();
    return scriptLike || codeLike || v.trim().length < 60 || allCaps;
  }
  return false;
}

// «use nano banana 3» → «use Nano Banana 3» in the header and the clip prompts (the rule the build script applied).
export function normalizeNanoBananaCasingText(text: unknown): unknown {
  return typeof text === 'string' ? text.replace(/\buse nano banana (?:2\.1|3)\b/g, 'use Nano Banana 3') : text;
}
export function normalizeServerNanoBananaCasing(doc: any): any {
  if (!doc || typeof doc !== 'object') return doc;
  const header = normalizeNanoBananaCasingText(doc.operationalHeader);
  const raw = normalizeNanoBananaCasingText(doc.rawClipsText);
  if (header === doc.operationalHeader && raw === doc.rawClipsText) return doc;
  return { ...doc, operationalHeader: header, rawClipsText: raw };
}

// Big data: images (over 60 KB) never go to the public copy (Gate 5 J4), as the build script did.
export function stripPublicHeavyImages(doc: any): any {
  if (!doc || typeof doc !== 'object') return doc;
  const isHeavy = (u: unknown) => typeof u === 'string' && u.startsWith('data:') && u.length > 60000;
  const refs = Array.isArray(doc.references)
    ? doc.references.map((r: any) => (r && isHeavy(r.imageUrl) ? { ...r, imageUrl: '' } : r))
    : doc.references;
  const clips = Array.isArray(doc.clips)
    ? doc.clips.map((c: any) => (c && isHeavy(c.imagePreviewUrl) ? { ...c, imagePreviewUrl: '' } : c))
    : doc.clips;
  return { ...doc, ...(refs !== undefined ? { references: refs } : {}), ...(clips !== undefined ? { clips } : {}) };
}

/**
 * The bytes GitHub gets at data/ and docs/data/documentaries.json, also written to the local docs/data copy.
 * With `fullLength` (the size of the unstripped JSON) the strip mode is chosen up front: one pass, not two.
 */
export function buildPublicDocsJson(
  list: any[],
  opts: { alreadySanitized?: boolean; fullLength?: number } = {}
): string {
  const build = (stripReferenceImages: boolean) =>
    JSON.stringify(
      stripHeavyMediaForGitHubServer(list, stripReferenceImages, Boolean(opts.alreadySanitized))
        .map(stripPublicHeavyImages)
        .map(normalizeServerNanoBananaCasing),
      null,
      2
    );
  if (typeof opts.fullLength === 'number') return build(opts.fullLength > 3500000);
  const full = build(false);
  return full.length > 3500000 ? build(true) : full;
}

export function stripHeavyMediaForGitHubServer(
  list: any[],
  stripReferenceImages = false,
  alreadySanitized = false
): any[] {
  return (alreadySanitized ? list || [] : (list || []).map(sanitizeServerDocAudioUrls)).map((doc: any) => ({
    ...doc,
    ...(stripReferenceImages &&
    typeof doc.thumbnailImageUrl === 'string' &&
    doc.thumbnailImageUrl.startsWith('data:') &&
    doc.thumbnailImageUrl.length > 60000
      ? { thumbnailImageUrl: '' }
      : {}),
    ...(stripReferenceImages &&
    typeof doc.thumbnailHorizontalImageUrl === 'string' &&
    doc.thumbnailHorizontalImageUrl.startsWith('data:') &&
    doc.thumbnailHorizontalImageUrl.length > 60000
      ? { thumbnailHorizontalImageUrl: '' }
      : {}),
    ...(stripReferenceImages &&
    typeof doc.thumbnailVerticalImageUrl === 'string' &&
    doc.thumbnailVerticalImageUrl.startsWith('data:') &&
    doc.thumbnailVerticalImageUrl.length > 60000
      ? { thumbnailVerticalImageUrl: '' }
      : {}),
    ...(stripReferenceImages &&
    typeof doc.masterAudioUrl === 'string' &&
    doc.masterAudioUrl.startsWith('data:') &&
    doc.masterAudioUrl.length > 60000
      ? { masterAudioUrl: '' }
      : {}),
    ...(stripReferenceImages && Array.isArray(doc.audioTracks)
      ? {
          audioTracks: doc.audioTracks.map((t: any) =>
            typeof t?.audioUrl === 'string' && t.audioUrl.startsWith('data:') && t.audioUrl.length > 60000
              ? { ...t, audioUrl: '' }
              : t
          ),
        }
      : {}),
    ...(stripReferenceImages && Array.isArray(doc.references)
      ? {
          references: doc.references.map((r: any) =>
            typeof r?.imageUrl === 'string' && r.imageUrl.startsWith('data:') && r.imageUrl.length > 60000
              ? { ...r, imageUrl: '' }
              : r
          ),
        }
      : {}),
    clips: Array.isArray(doc.clips)
      ? doc.clips.map((c: any) => {
          if (!c?.videoFrames || c.videoFrames.length === 0) return c;
          const { videoFrames, ...rest } = c;
          return rest;
        })
      : [],
  }));
}

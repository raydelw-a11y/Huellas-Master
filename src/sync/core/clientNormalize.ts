// P2.0 (final-plan P2.1, §2.10): the voice-over normalizer and its helpers, moved out of src/utils/cloudSync.ts
// (which re-exports them) so the server can run the same normalization. No asset, mediaBridge or import.meta imports:
// this module loads under plain Node. `window` is read only when no `runtime` is passed, so with no `opts` the
// behaviour is the browser's, unchanged.
import {
  type DocumentaryProject,
  DEFAULT_OPERATIONAL_HEADER,
  sanitizeOperationalHeader,
  normalizeProductionType,
} from '../../types';
import {
  sanitizeImagePromptForFlowSafety,
  sanitizeVideoClipPromptForFlowSafety,
  getStage1ClipDurations,
  safeRebuildRawClipsText,
  normalizeClip1Line1Format,
  resolveClipFlowVideoEngine,
  applyClipFlowVideoEngineTag,
  ensureOperationalHeaderInRawClips,
} from '../../utils/smartParsers';
import { usesNeutralGraphics } from '../../utils/docLanguage';

/** Where the normalized copy will be used: a local origin (the Mac, localhost) and/or an https page. */
export type NormalizeRuntime = { localOrigin: boolean; https: boolean };

export function isLocalRuntimeOrigin(): boolean {
  if (typeof window === 'undefined') return false;
  const { hostname, protocol } = window.location;
  if (protocol === 'file:') return true;
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '0.0.0.0' ||
    hostname === '[::1]' ||
    hostname === '::1' ||
    hostname.endsWith('.local')
  );
}

export function isWorkstationOnlyAudioUrl(rawUrl?: string | null): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const u = rawUrl.trim();
  if (!u) return false;
  return (
    /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)(?::\d+)?(?:\/|$)/i.test(
      u
    ) ||
    /\/api\/flow\/serve-folder-file\b/i.test(u) ||
    /^(?:file:\/\/|\/Users\/|\/private\/)/i.test(u)
  );
}

export function isNonPortableAudioUrl(rawUrl?: string | null): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return true;
  const u = rawUrl.trim();
  return !u || u.startsWith('blob:') || isWorkstationOnlyAudioUrl(u);
}

export function isUnusableAudioUrlForCurrentRuntime(
  rawUrl?: string | null,
  treatBlobAsDead = false,
  runtime?: NormalizeRuntime
): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return true;
  const u = rawUrl.trim();
  if (!u) return true;
  if (treatBlobAsDead && u.startsWith('blob:')) return true;
  const https = runtime ? runtime.https : typeof window !== 'undefined' && window.location.protocol === 'https:';
  if (https && /^http:\/\//i.test(u)) {
    return true;
  }
  if (!(runtime ? runtime.localOrigin : isLocalRuntimeOrigin()) && isWorkstationOnlyAudioUrl(u)) {
    return true;
  }
  return false;
}

export function normalizeVoiceoverUrlString(url?: string): string {
  if (!url || typeof url !== 'string') return '';
  let trimmed = url.trim();
  if (!trimmed) return '';
  trimmed = trimmed
    .replace(/^(?:\.\/|\/+)?Huellas-Master\/(?=tts-files\/)/i, '')
    .replace(/^(?:\.\/|\/+)?(?:docs|data)\/(?=tts-files\/)/i, '')
    .replace(/^\.\/(?=tts-files\/)/i, '');
  if (/^\/?tts-files\/(.+)\.wav$/i.test(trimmed)) {
    trimmed = trimmed.replace(/^\/?tts-files\/(.+)\.wav$/i, 'tts-files/$1.mp3');
  }
  if (trimmed.startsWith('/tts-files/')) {
    trimmed = trimmed.slice(1);
  }
  if (/^tts-files\/tts-video-77-penicilina\.mp3(?:\?.*)?$/i.test(trimmed)) {
    return 'tts-files/tts-video-77-penicilina.mp3?v=nodup3';
  }
  return trimmed;
}

// Renumbered documentaries: stale copies (browser caches, old tabs) must never bring the old number back.
export function applyDocumentaryRenumbering<T extends Record<string, any>>(doc: T): T {
  if (!doc || typeof doc !== 'object') return doc;
  const OLD = 'Video 75 Castillo Louvre';
  const NEW = 'Video 30 Castillo Louvre';
  let out: any = doc;
  for (const key of ['title', 'topic', 'downloadFolderName', 'downloadFolderPath']) {
    const v = (doc as any)[key];
    if (typeof v === 'string' && v.includes(OLD)) {
      if (out === doc) out = { ...doc };
      out[key] = v.split(OLD).join(NEW);
    }
  }
  return out as T;
}

// Junk that stale copies kept pushing into the publish fields (the Stage 4 narration script, an
// unrelated chat, the thumbnail text). Dropped from every copy so a healthy one refills the field.
export function isJunkPublishMetadata(field: string, value: unknown): boolean {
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

export function stripJunkPublishMetadata<T extends Record<string, any>>(doc: T): T {
  if (!doc || typeof doc !== 'object') return doc;
  let out: any = doc;
  for (const field of ['rawYoutubeMetadata', 'rawFacebookMetadata', 'pinnedComment']) {
    if (isJunkPublishMetadata(field, (doc as any)[field])) {
      if (out === doc) out = { ...doc };
      out[field] = '';
    }
  }
  return out as T;
}

export function normalizeDocumentaryVoiceoverAudio(
  docIn: DocumentaryProject,
  opts?: { runtime?: NormalizeRuntime }
): DocumentaryProject {
  const runtime = opts?.runtime;
  if (!docIn) return docIn;
  const doc = stripJunkPublishMetadata(applyDocumentaryRenumbering(docIn));
  let masterAudioUrl = normalizeVoiceoverUrlString(doc.masterAudioUrl);
  let audioTracks = Array.isArray(doc.audioTracks)
    ? doc.audioTracks.map((t) => ({
        ...t,
        audioUrl: normalizeVoiceoverUrlString(t.audioUrl),
      }))
    : [];

  // Promote portable tracks (`tts-files/...` or `https://...`) ahead of workstation-only `tts-folder-*` / `localhost` entries
  const firstPortableIdx = audioTracks.findIndex(
    (t) => !String(t?.id || '').startsWith('tts-folder-') && !isNonPortableAudioUrl(t?.audioUrl)
  );
  if (firstPortableIdx >= 0) {
    const portableTrack = audioTracks[firstPortableIdx];
    const folderDonor = audioTracks.find(
      (t) =>
        (String(t?.id || '').startsWith('tts-folder-') || isWorkstationOnlyAudioUrl(t?.audioUrl)) &&
        Array.isArray(t?.segmentTimings) &&
        t.segmentTimings.length > 0
    );
    const enrichedPortable =
      folderDonor &&
      (!Array.isArray(portableTrack.segmentTimings) || portableTrack.segmentTimings.length === 0) &&
      Math.abs((Number(portableTrack.duration) || 0) - (Number(folderDonor.duration) || 0)) <= 6
        ? {
            ...portableTrack,
            segmentTimings: folderDonor.segmentTimings,
            duration: portableTrack.duration || folderDonor.duration,
          }
        : portableTrack;
    const remainingTracks = audioTracks.filter(
      (t, idx) =>
        idx !== firstPortableIdx &&
        !String(t?.id || '').startsWith('tts-folder-') &&
        !isWorkstationOnlyAudioUrl(t?.audioUrl)
    );
    if (
      firstPortableIdx !== 0 ||
      enrichedPortable !== portableTrack ||
      remainingTracks.length !== audioTracks.length - 1
    ) {
      audioTracks = [enrichedPortable, ...remainingTracks];
    }
    if (isNonPortableAudioUrl(masterAudioUrl)) {
      masterAudioUrl = enrichedPortable.audioUrl;
    }
  } else if (!(runtime ? runtime.localOrigin : isLocalRuntimeOrigin())) {
    if (isUnusableAudioUrlForCurrentRuntime(masterAudioUrl, true, runtime)) {
      masterAudioUrl = '';
    }
    if (audioTracks.some((t) => isUnusableAudioUrlForCurrentRuntime(t?.audioUrl, true, runtime))) {
      audioTracks = audioTracks.filter(
        (t) => !String(t?.id || '').startsWith('tts-folder-') && !isUnusableAudioUrlForCurrentRuntime(t?.audioUrl, true, runtime)
      );
    }
  }

  const combinedText = `${doc.title || ''} ${doc.topic || ''} ${doc.downloadFolderName || ''} ${(doc.voiceoverScript || '').slice(0, 400)}`.toLowerCase();
  const isVideo76Exodo =
    combinedText.includes('76') ||
    combinedText.includes('éxodo español') ||
    combinedText.includes('exodo espanol') ||
    combinedText.includes('maliaño, santander');
  const isVideo74Princesas =
    combinedText.includes('74') ||
    combinedText.includes('princesas de la edad media') ||
    combinedText.includes('cortes reales de europa');
  const isVideo77Penicilina =
    doc.id === 'doc-video-77-huellas' ||
    combinedText.includes('video 77') ||
    combinedText.includes('penicilina');

  const isDeadOrEmptyUrl = (u?: string) => isNonPortableAudioUrl(u);

  let nextTimelineSentences = doc.timelineSentences;
  let nextTimelineFormattedText = doc.timelineFormattedText;

  if (isVideo77Penicilina && isDeadOrEmptyUrl(masterAudioUrl)) {
    masterAudioUrl = 'tts-files/tts-video-77-penicilina.mp3?v=nodup3';
    if (audioTracks.length === 0 || audioTracks.every((t) => isDeadOrEmptyUrl(t.audioUrl))) {
      audioTracks = [
        {
          id: 'tts-video-77-penicilina',
          label: 'Voz Narrativa Video 77 — La Penicilina',
          text: doc.voiceoverScript || '',
          voice: doc.selectedVoice || 'Charon',
          style: doc.selectedStyle || 'formal',
          speed: doc.selectedSpeed || 'medium',
          language: doc.selectedLanguage || 'es-la',
          consistencyMode: true,
          filename: 'tts-video-77-penicilina.mp3',
          audioUrl: 'tts-files/tts-video-77-penicilina.mp3?v=nodup3',
          createdAt: doc.updatedAt || new Date().toISOString(),
          storageMode: 'local',
          wordCount: 2787,
          duration: 1129.6,
          providerUsed: 'Gemini 3.8 Flash TTS (Charon · Limpieza C2PA + Anti-Duplicado)',
        },
      ];
    } else {
      audioTracks = audioTracks.map((t, i) =>
        i === 0
          ? {
              ...t,
              audioUrl: isDeadOrEmptyUrl(t.audioUrl)
                ? 'tts-files/tts-video-77-penicilina.mp3?v=nodup3'
                : t.audioUrl,
              duration: 1129.6,
            }
          : t
      );
    }
  } else if (isVideo77Penicilina && audioTracks.length > 0) {
    // Self-heal stale pre-deduplication durations (1139.7s / 1161.2s / 1920s) on the canonical cleaned Video 77 MP3 (1129.55s)
    const t0 = audioTracks[0];
    const isCanonicalV77Mp3 = /tts-video-77-penicilina\.mp3/i.test(String(t0?.audioUrl || ''));
    const lastTimingEnd = Array.isArray(t0?.segmentTimings) && t0.segmentTimings.length > 0
      ? Number(t0.segmentTimings[t0.segmentTimings.length - 1]?.endSec) || 0
      : 0;
    if (isCanonicalV77Mp3 && (Math.abs((Number(t0.duration) || 0) - 1129.6) > 2 || lastTimingEnd > 1132)) {
      const scale = lastTimingEnd > 10 ? 1129.55 / lastTimingEnd : 1;
      const fixedTimings =
        Array.isArray(t0.segmentTimings) && lastTimingEnd > 1132
          ? t0.segmentTimings.map((seg) => ({
              ...seg,
              startSec: Number((seg.startSec * scale).toFixed(3)),
              endSec: Number((seg.endSec * scale).toFixed(3)),
              durationSec: Number(((seg.endSec - seg.startSec) * scale).toFixed(3)),
            }))
          : t0.segmentTimings;
      audioTracks = [
        {
          ...t0,
          duration: 1129.6,
          ...(fixedTimings ? { segmentTimings: fixedTimings } : {}),
        },
        ...audioTracks.slice(1),
      ];
    }
    const tlMaxEnd = Array.isArray(nextTimelineSentences) && nextTimelineSentences.length > 0
      ? nextTimelineSentences.reduce((m, s) => Math.max(m, Number(s?.end) || 0), 0)
      : 0;
    if (isCanonicalV77Mp3 && (tlMaxEnd > 1156 || /19:52|19:28|19:24|32:/i.test(String(nextTimelineFormattedText || '')))) {
      nextTimelineSentences = [];
      nextTimelineFormattedText = '';
    }
  } else if (isVideo76Exodo && isDeadOrEmptyUrl(masterAudioUrl)) {
    masterAudioUrl = 'tts-files/tts-video-76-exodo-espanol.mp3';
    if (audioTracks.length === 0 || audioTracks.every((t) => isDeadOrEmptyUrl(t.audioUrl))) {
      audioTracks = [
        {
          id: 'tts-video-76-exodo-espanol',
          label: 'Voz Narrativa Master — Video 76 Éxodo Español Transatlántico',
          text: doc.voiceoverScript || '',
          voice: doc.selectedVoice || 'Charon',
          style: doc.selectedStyle || 'dramatic',
          speed: doc.selectedSpeed || 'medium',
          language: doc.selectedLanguage || 'es-la',
          consistencyMode: true,
          filename: 'Voz_Narrativa_Master_Video_76_Exodo_Espanol_Transatlantico.mp3',
          audioUrl: 'tts-files/tts-video-76-exodo-espanol.mp3',
          createdAt: doc.updatedAt || new Date().toISOString(),
          storageMode: 'local',
          wordCount: 1980,
          duration: 890.83,
          providerUsed: 'Gemini 3.8 Flash TTS (Charon)',
        },
      ];
    } else {
      audioTracks = audioTracks.map((t, i) =>
        i === 0
          ? {
              ...t,
              audioUrl: isDeadOrEmptyUrl(t.audioUrl)
                ? 'tts-files/tts-video-76-exodo-espanol.mp3'
                : t.audioUrl,
              duration: 890.83,
            }
          : t
      );
    }
  } else if (isVideo74Princesas && isDeadOrEmptyUrl(masterAudioUrl)) {
    masterAudioUrl = 'tts-files/tts-1793103539750-763.mp3';
  }

  let nextClips = doc.clips;
  let nextRawClipsText = doc.rawClipsText;
  if (isVideo76Exodo) {
    const newImg2 =
      'Image 2: Create an image of an adult Spanish farmer wearing a dark wool beret and brown corduroy jacket standing on the left side of a small wooden registration table on the wet stone dock of Maliaño in Santander, Spain, 1885, holding a single white rectangular paper steamship ticket in his right hand near his chest (strictly no coins or pouches), facing a port clerk in a dark wool coat and cap who is already seated on a wooden chair on the right side of the wooden table with his open hand resting on the tabletop waiting to receive the ticket, 16:9 horizontal, cinematic lighting, historical accuracy, no text, clean uncluttered composition with rigid architectural perspective, stationary period props, and clear anatomical separation between subjects, portrayed by anonymous historical reenactment actors in authentic period costume (no real public figures or prominent people).';
    const newClip2 =
      "Clip 2 (00:06 - 00:16): Create a video in a steady medium two-shot on the wet stone dock in Santander, Spain, 1885, as the standing Spanish farmer in the dark wool beret reaches his right arm forward across the wooden table and places the single white rectangular paper steamship ticket directly into the waiting hand of the port clerk sitting on the wooden chair at the table, who closes his fingers around the paper ticket, pulls it toward himself over the tabletop, and looks down to inspect it, strictly no voiceover. The paper ticket stays a single flat rectangular paper ticket as it passes smoothly from the farmer's hand into the seated clerk's hand without morphing or transforming into coins or any other object. Both men keep their mouths closed in silent action with zero spoken words, zero narration, and zero voiceover. Ambient Foley: steady rain pattering on wet stone, crisp paper ticket rustle as it changes hands, distant harbor waves, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name";

    const newImg5 =
      'Image 5: Create an image of a massive black-hulled 1885 transatlantic steamship sailing away into a dark stormy Atlantic night, illuminated by a sweeping golden beam of light from a stone harbor lighthouse in the foreground as waves crash against the wet breakwater, 16:9 horizontal, cinematic lighting, historical accuracy, no text, clean uncluttered composition with rigid architectural perspective, stationary period props, strictly empty environment with no people present.';
    const newClip5 =
      'Clip 5 (00:36 - 00:46): Create a video showing a slow cinematic push-in along the wet stone breakwater in Santander, Spain, 1885, as the golden lighthouse beam sweeps through the mist over the dark Atlantic waves and the distant black-hulled steamship sails deeper into the night horizon, with no people present. Smooth, controlled fluid-head camera motion maintaining rigid 3D spatial perspective throughout the 8-second shot. Sustained, unhurried continuous motion across the full 8 seconds, holding a stable composed frame through the final second. Strictly zero people and zero human figures from 0s to 8s with no people present. Solid, non-deforming walls and rigid 3D architectural geometry. All tables, documents, furniture, and props remain 100% gravity-locked and stationary with zero self-moving objects, steady continuous lighting with zero sudden flashes. Ambient Foley: deep distant foghorn echoing, heavy Atlantic waves breaking against stone, wind whistling, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name';

    const newImg19 =
      'Image 19: Create an image of a bright sunlit outdoor harbor pier in Santander, Spain, 1885, a weathered peasant hand holding a printed third-class steamship ticket and silver peseta coins in the foreground while a massive black-hulled transatlantic steamship vents white steam in the background, 16:9 horizontal, cinematic daylight, historical accuracy, no text.';
    const newClip19 =
      "Clip 19 (02:56 - 03:06): Create a video showing a slow camera push-in past the peasant's hand holding the third-class steamship ticket and silver coins on the sunlit stone pier toward the towering black hull of the transatlantic steamship in Santander harbor, Spain, 1885. Ambient Foley: crisp paper ticket fluttering in sea breeze, clinking silver coins, distant steamship horn and harbor waves, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name";

    const newImg20 =
      'Image 20: Create an image of an adult Asturian peasant emigrant in a dark wool beret and homespun jacket holding a rope-tied wooden trunk and embracing his weeping mother in black wool shawls in the foreground beside their stone cottage in Lué, Asturias, Spain, 1885, with a long misty dirt road stretching straight away into the background distance, 16:9 horizontal, cinematic lighting, historical accuracy, no text.';
    const newClip20 =
      "Clip 20 (03:06 - 03:16): Create a video showing a steady shot from behind as the adult Asturian peasant emigrant in a dark wool beret gently releases his weeping mother's embrace in the foreground, turns his back to the camera, and walks straight away from her and away from the camera down the misty dirt road into the distance in Asturias, Spain, 1885, without ever turning back or changing direction. Ambient Foley: rough wool fabric rustling, wooden trunk handle creaking, footsteps receding on wet gravel, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name";

    const newImg23 =
      'Image 23: Create an image from behind of a single Spanish soldier in a straw hat and canvas pack standing still with his hands resting on the iron deck railing of a transport steamship departing Cádiz harbor, Spain, 1895, looking out at the receding stone pier across the water, 16:9 horizontal, golden late-afternoon light, cinematic lighting, historical accuracy, no text.';
    const newClip23 =
      "Clip 23 (03:36 - 03:46): Create a video showing a slow over-the-shoulder push-in behind the single Spanish soldier standing still at the ship's iron railing in Cádiz harbor, Spain, 1895, as sea breeze gently moves his hat brim and ocean waves ripple below. Ambient Foley: deep steamship horn echoing across the bay, ocean waves lapping against the hull, sea wind, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name";

    const newImg27 =
      'Image 27: Create an image of two mature 45-year-old Spanish emigrants in wool berets and heavy corduroy coats standing beside rope-tied wooden trunks on the wet cobblestone pier of La Coruña, Spain, 1905, examining a paper steamship ticket while a massive black-hulled steamship rests moored in soft f/1.8 background bokeh, 16:9 horizontal, cinematic lighting, historical accuracy, no text, clean uncluttered composition with rigid architectural perspective, stationary period props, and clear anatomical separation between subjects, portrayed by anonymous historical reenactment actors in authentic period costume (no real public figures or prominent people). STRICT ADULTS-ONLY CAST (AGES 35–60): Every single person in foreground and background is a mature adult aged 35 to 60 years old; strictly zero children, zero infants, zero minors, zero teenagers, and zero underage figures anywhere in the frame.';
    const newClip27 =
      'Clip 27 (04:16 - 04:26): Create a video showing a slow dolly push-in on the two mature 45-year-old Spanish emigrants in wool berets standing beside their stationary wooden trunks on the wet stone pier in La Coruña, Spain, 1905, looking up from their ticket toward the moored steamship as harbor mist drifts past. STRICT ADULTS-ONLY CAST (AGES 35–60): Every single person in foreground and background is a mature adult aged 35 to 60 years old; strictly zero children, zero infants, zero minors, zero teenagers, and zero underage figures anywhere in the frame. Smooth, controlled fluid-head camera motion maintaining rigid 3D spatial perspective throughout the 8-second shot. Fixed subject count from 0s to 8s with stationary wooden trunks on the stone ground. Ambient Foley: Atlantic harbor breeze, gentle water lapping stone pier, distant steamship horn, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name';

    const newImg35 =
      'Image 35: Create an image of the dark iron boiler room of a Spanish transatlantic steamship in 1907, soot-covered stokers resting their shovels as the glowing coal furnaces dim and white steam settles around brass pressure gauges, 16:9 horizontal, cinematic lighting, historical accuracy, no text.';
    const newClip35 =
      'Clip 35 (05:36 - 05:46): Create a video showing a slow push-in toward the dimming iron coal furnaces and brass pressure gauges in the quiet steamship boiler room in 1907 as thin white steam gently dissipates in the air, with no people present. Ambient Foley: dying furnace embers crackling softly, final steam valve hiss fading into silence, cooling iron ticking, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name';
    const newImg42 =
      "Image 42: Create an image of stacked emigrants' wooden trunks with tied cardboard quarantine tags in the empty sunlit reception hall of Triscornia camp, Havana, Cuba, 1905, beside a wooden table holding amber glass bottles of disinfectant and a brass medical seal, strictly an empty architectural interior with zero people and no human figures anywhere in the frame, 16:9 horizontal, warm window light, cinematic lighting, historical accuracy, no text.";
    const newClip42 =
      'Clip 42 (06:46 - 06:56): Create a video showing a slow lateral camera dolly across the stacked wooden trunks with quarantine tags and the amber glass disinfectant bottles on the wooden table in the empty sunlit reception hall of Triscornia, Havana, Cuba, 1905, as dust motes float in the warm window light, strictly an empty architectural interior with zero people and no human figures anywhere in the frame. Ambient Foley: paper quarantine tags fluttering softly in the draft, wooden floorboards creaking, distant harbor breeze, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name';
    const newImg45 =
      "Image 45: Create an image of the interior of a wooden dormitory pavilion in Triscornia camp, Havana, Cuba, 1905, showing neat rows of empty folding canvas cots with folded wool blankets and emigrants' wooden trunks resting at the foot of each cot, warm beams of tropical sunlight streaming through screened wooden windows, strictly an empty architectural interior with zero people and no human figures anywhere in the frame, 16:9 horizontal, cinematic lighting, historical accuracy, no text.";
    const newClip45 =
      'Clip 45 (07:16 - 07:26): Create a video showing a slow, smooth forward dolly shot down the center aisle between the rows of empty canvas cots and wooden trunks inside the sunlit wooden pavilion in Havana, Cuba, 1905, as dust motes float gently in the beams of window light, strictly an empty architectural interior with zero people and no human figures anywhere in the frame. Ambient Foley: wooden floorboards creaking softly, warm tropical breeze rustling window screens, distant harbor ambience, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name';
    const newImg52 =
      'Image 52: Create an image of two adult Spanish immigrant women in wool berets and dark shawls walking forward down a cobblestone street in Mexico City, Mexico, 1910, carrying rope-tied wooden trunks, 16:9 horizontal, cinematic lighting, historical accuracy, no text, clean uncluttered composition with rigid architectural perspective, stationary period props, and clear anatomical separation between subjects, portrayed by anonymous historical reenactment actors in authentic period costume (no real public figures or prominent people). STRICT ADULTS-ONLY CAST (AGES 35–60): Every single person in foreground and background is a mature adult aged 35 to 60 years old; strictly zero children, zero infants, zero minors, zero teenagers, and zero underage figures anywhere in the frame.';
    const newClip52 =
      'Clip 52 (08:26 - 08:36): Create a video showing a smooth backward tracking dolly shot moving continuously ahead of the two Spanish immigrant women in wool berets as they keep walking steadily forward down the cobblestone street in Mexico City, Mexico, 1910, carrying their wooden trunks while the camera follows their uninterrupted walk from start to finish without stopping. SINGLE CONTINUOUS UNBROKEN TAKE (ZERO CUTS): Strict one-shot continuous cinematography from 0s to 8s in a single uninterrupted camera take; strictly zero camera cuts, zero shot jumps, zero angle switches, zero scene changes, and zero split screens throughout the entire clip. STRICT ADULTS-ONLY CAST (AGES 35–60): Every single person in foreground and background is a mature adult aged 35 to 60 years old; strictly zero children, zero infants, zero minors, zero teenagers, and zero underage figures anywhere in the frame. Smooth, controlled fluid-head camera motion maintaining rigid 3D spatial perspective throughout the 8-second shot. Ambient Foley: steady leather boots walking on cobblestones, wooden trunk handles creaking softly, distant carriage wheels, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name';
    const newImg55 =
      "Image 55: Create an image of a stern older Spanish store owner in a dark vest standing with both hands resting empty on a polished mahogany counter in a traditional grocery store in Mexico City, Mexico, 1910, speaking seriously to an adult newly arrived Spanish clerk in a white linen apron standing across the counter with empty hands (strictly no brooms or tools in anyone's hands), 16:9 horizontal, cinematic lighting, historical accuracy, no text. STRICT ADULTS-ONLY CAST (AGES 35–60): Every single person in foreground and background is a mature adult aged 35 to 60 years old; strictly zero children, zero infants, zero minors, zero teenagers, and zero underage figures anywhere in the frame.";
    const newClip55 =
      'Clip 55 (08:56 - 09:06): Create a video showing a steady medium shot as the stern Spanish store owner stands behind the mahogany counter in Mexico City, Mexico, 1910, speaking and giving instructions with a calm authoritative gesture of his empty hand (without handing over any broom or object), while the clerk in the white apron nods respectfully, turns away from the counter, and walks out of the scene to go work. Ambient Foley: hands resting on polished mahogany wood, linen apron rustling, leather boots walking away on wooden floorboards, pocket watch ticking, single continuous shot, strictly no shot changes, no music, no speech, no text. STRICT ADULTS-ONLY CAST (AGES 35–60): Every single person in foreground and background is a mature adult aged 35 to 60 years old; strictly zero children, zero infants, zero minors, zero teenagers, and zero underage figures anywhere in the frame. fix the name';
    const newImg58 =
      'Image 58: Create an image captured from behind of a single mature 40-year-old Spanish store clerk in rolled-up white shirt sleeves and a linen apron standing inside the dim empty grocery store in Mexico City, Mexico, 1910, pushing open the tall wooden window shutters at 5 AM as the first blue-gold light of dawn spills across the swept wooden floor and stacked burlap flour sacks, strictly one single adult in frame, 16:9 horizontal, cinematic lighting, historical accuracy, no text. STRICT ADULTS-ONLY CAST (AGES 35–60): Strictly zero children, zero infants, zero minors, zero teenagers, and zero underage figures anywhere in the frame.';
    const newClip58 =
      'Clip 58 (09:26 - 09:36): Create a video showing a slow push-in from behind the single mature 40-year-old Spanish clerk standing by the tall open wooden shutters at 5 AM dawn inside the quiet grocery store in Mexico City, Mexico, 1910, as early morning light floods across the swept wooden floorboards and stationary burlap sacks. STRICT ADULTS-ONLY CAST (AGES 35–60): Strictly one single mature adult in frame with zero minors. Smooth, controlled fluid-head camera motion maintaining rigid 3D spatial perspective throughout the 8-second shot. Ambient Foley: heavy wooden shutter hinges creaking open, quiet dawn breeze, distant rooster and morning bell, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name';
    const newImg59 =
      "Image 59: Create an image of an authentic 1910 Spanish bodega counter in Havana, Cuba at 10 PM at night with zero people, featuring a steaming porcelain cup of dark coffee and a glass of clear aguardiente beside a heavy glass bottle on a worn zinc-topped wooden counter, illuminated by a glowing brass carbide gas lamp hanging above, an antique round wall clock in the dim background showing ten o'clock, 16:9 horizontal, moody chiaroscuro lighting, 35mm film grain, photorealistic historical still life, no text, clean uncluttered composition with rigid architectural perspective and stationary period props (strictly zero people or human figures in frame).";
    const newClip59 =
      'Clip 59 (09:36 - 09:46): Create a video showing a slow, ultra-smooth macro push-in across the empty zinc-topped wooden bodega counter in Havana, Cuba, 1910, with strictly zero people in frame, focusing on gentle steam rising from a porcelain coffee cup beside a glass of aguardiente under the warm flickering glow of an overhead brass carbide gas lamp. Smooth, controlled fluid-head camera motion maintaining rigid 3D spatial perspective throughout the 8-second shot. Strictly zero people or human figures appearing anywhere in the frame from 0s to 8s. Solid, non-deforming walls and rigid 3D architectural geometry from 0s to 8s that never warp, breathe, or mutate during camera movement. All tables, documents, weapons, tools, furniture, and props remain 100% gravity-locked, physically solid, and completely stationary on surfaces from 0s to 8s, with zero self-moving, floating, morphing, mutating, vanishing, or shape-shifting objects. Cinematic historical documentary still-life cinematography (strictly zero people in frame, steady continuous lighting with zero sudden flashes). Ambient Foley: steady hiss of the carbide gas lamp, faint wooden floorboard creak, quiet night room tone, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name';
    const newImg60 =
      'Image 60: Create an image of an exhausted adult Spanish store clerk sitting quietly on an already unrolled straw petate mat and folded canvas blanket atop a long mahogany and zinc store counter at night in Mexico City, Mexico, 1910, beside a stationary brass scale and a dim oil lantern, 16:9 horizontal, cinematic low-key night lighting, historical accuracy, no text.';
    const newClip60 =
      'Clip 60 (09:46 - 09:56): Create a video showing a slow dolly push-in on the exhausted Spanish clerk sitting still on the straw mat atop the mahogany counter in the dark store in Mexico City, Mexico, 1910, resting his head on his hand beside the brass scale as the oil lantern flame flickers softly. Ambient Foley: quiet night room tone, faint oil lamp hum, tired sigh, wooden counter creaking slightly, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name';
    const newImg72 =
      'Image 72: Create an image of an elderly mother in black wool shawl standing by a stone mailbox on a rainy mountain road in Galicia, Spain, 1931, with the muddy country lane stretching away into the misty distance behind her, 16:9 horizontal, cinematic lighting, historical accuracy, no text, clean uncluttered composition with rigid architectural perspective, stationary period props, and clear anatomical separation between subjects, portrayed by anonymous historical reenactment actors in authentic period costume (no real public figures or prominent people).';
    const newClip72 =
      'Clip 72 (11:46 - 11:56): Create a video showing a steady shot as the elderly mother in black wool shawl turns her back to the camera and walks slowly and steadily away from the camera down the rainy mountain road into the misty distance in Galicia, Spain, 1931, receding farther down the path without ever turning back. SINGLE CONTINUOUS UNBROKEN TAKE (ZERO CUTS): Strict one-shot continuous cinematography from 0s to 8s in a single uninterrupted camera take; strictly zero camera cuts, zero shot jumps, zero angle switches, zero scene changes, and zero split screens throughout the entire clip. STRICT PURE AMBIENT FOLEY ONLY (NO MUSIC, NO VOICE): Characters keep mouths naturally closed in silent contemplation with zero lip movement or speaking; audio track must contain 100% pure environmental foley and natural room tone only (subtle fabric rustle, soft footsteps, wind, or room acoustics) with strictly zero background music, zero musical instruments, zero singing, zero choir, zero dialogue, zero narration, and zero human voices. Smooth, controlled fluid-head camera motion maintaining rigid 3D spatial perspective throughout the 8-second shot. Ambient Foley: cold rain falling on stone, slow footsteps receding on wet muddy gravel, lonely wind across valley, single continuous shot, strictly no shot changes, no music, no speech, no text. fix the name';
    const newImg76 =
      'Image 76: Create an image of a 38-year-old exiled Spanish poet wearing thick tortoise-shell glasses, a black beret, and a worn shepherd jacket standing thoughtfully at the iron railing on the Sinaia steamship deck in Veracruz harbor, Mexico, 1939, surrounded only by adult passengers aged 35 to 60 in the background, 16:9 horizontal, cinematic lighting, historical accuracy, no text. STRICT ADULTS-ONLY CAST (AGES 35–60): Every single person in foreground and background is a mature adult aged 35 to 60 years old; strictly zero children, zero infants, zero minors, zero teenagers, and zero underage figures anywhere in the frame.';
    const newClip76 =
      'Clip 76 (12:26 - 12:36): Create a video showing a slow dolly-in on the 38-year-old exiled Spanish poet wearing thick glasses and a black beret standing thoughtfully at the ship railing in Veracruz harbor, Mexico, 1939, looking toward the port as the harbor breeze moves his coat lapel. Ambient Foley: gentle harbor waves against the hull, distant gull cries, soft sea breeze, single continuous shot, strictly no shot changes, no music, no speech, no text. STRICT ADULTS-ONLY CAST (AGES 35–60): Every single person in foreground and background is a mature adult aged 35 to 60 years old; strictly zero children, zero infants, zero minors, zero teenagers, and zero underage figures anywhere in the frame. fix the name';

    const repairV76LegacyCorruptions = (txt: string, clipNum: number, isImg: boolean): string => {
      if (!txt) return txt;
      let out = txt;
      if (clipNum === 33) {
        out = out.replace(
          /\bthe period historical artifact\b/gi,
          isImg ? 'an adult Spanish emigrant passenger in a worn wool coat' : 'the adult Spanish emigrant passenger'
        );
      } else if (clipNum === 36) {
        out = out
          .replace(
            /\bof an elderly historical clergyman in ornate ceremonial vestments,\s*portrayed by an anonymous actor\b/gi,
            'of the historic coastal island bastion'
          )
          .replace(/\bthe ancient coral-stone fortress of the historic coastal island bastion\b/gi, 'the ancient coastal island coral-stone fortress');
      } else if (clipNum === 41 || clipNum === 43) {
        out = out
          .replace(
            /\bthe period historical artifact,\s*age\s*39\b/gi,
            'a 39-year-old quarantine camp chief physician'
          )
          .replace(
            /\bthe period historical artifact\b/gi,
            isImg ? 'a 39-year-old quarantine camp chief physician' : 'the quarantine camp chief physician'
          );
      } else if (clipNum === 49) {
        out = out
          .replace(
            /\bthe period historical artifact,\s*age\s*18\b/gi,
            'a 22-year-old Asturian immigrant laborer'
          )
          .replace(
            /\bthe period historical artifact\b/gi,
            isImg ? 'a 22-year-old Asturian immigrant laborer' : 'the adult Asturian immigrant laborer'
          );
      } else if (clipNum === 50) {
        out = out.replace(
          /\bthe period historical artifact\b/gi,
          isImg ? 'an adult Spanish immigrant laborer' : 'the adult Spanish immigrant laborer'
        );
      }
      out = out
        .replace(/\btwo mature adult woman in her mid-twenties\b/gi, 'two mature 45-year-old')
        .replace(/\bsingle mature adult woman in her mid-twenties\b/gi, 'single mature 40-year-old')
        .replace(/\badult woman in her mid-twenties Spanish\b/gi, 'adult 40-year-old Spanish');
      return out;
    };

    if (Array.isArray(doc.clips)) {
      let clipsChanged = false;
      const updated = doc.clips.map((c) => {
        if (!c) return c;
        let nextImg = c.imagePrompt || '';
        let nextVid = c.videoPrompt || '';
        if (
          c.clipNumber === 2 &&
          (/holding a ticket and coin pouch|period historical artifact/i.test(nextImg) ||
            /handing his savings|narrative voice enters at 00:08|showing a slow dolly push-in on the wet stone dock|Año 1885/i.test(
              nextVid
            ) ||
            !/standing on the left side of a small wooden registration table/i.test(nextImg))
        ) {
          nextImg = newImg2;
          nextVid = newClip2;
        } else if (
          c.clipNumber === 5 &&
          (/antique historian's|parchment scrolls|feather quill/i.test(nextImg) ||
            /antique historian's|parchment scrolls|inkpot|de hacer la América/i.test(nextVid) ||
            !/stone harbor lighthouse/i.test(nextImg) ||
            !/^Image\s+5\s*:/i.test(nextImg.trim()))
        ) {
          nextImg = newImg5;
          nextVid = newClip5;
        } else if (
          c.clipNumber === 19 &&
          (/shipping agent's counter|wooden counter in Santander/i.test(nextImg) ||
            /shipping agent's hand stamps|wooden counter in Santander|billete de tercera clase/i.test(nextVid))
        ) {
          nextImg = newImg19;
          nextVid = newClip19;
        } else if (
          c.clipNumber === 20 &&
          (/stone doorway of their cottage|@Ricardo_Ruiz_Balbin|Ricardo Ruiz|period historical artifact/i.test(nextImg) ||
            /@Ricardo_Ruiz_Balbin|Ricardo Ruiz|period historical artifact|picks up his wooden trunk|pagar 2 mil pesetas/i.test(
              nextVid
            ))
        ) {
          nextImg = newImg20;
          nextVid = newClip20;
        } else if (
          c.clipNumber === 23 &&
          (/rayadillo|marching onto a transport ship/i.test(nextImg) ||
            /rayadillo|boarding the transport vessel|y Gibraltar/i.test(nextVid))
        ) {
          nextImg = newImg23;
          nextVid = newClip23;
        } else if (
          c.clipNumber === 27 &&
          (/crowded harbor pier in Vigo|hundreds of emigrants|adult woman in her mid-twenties/i.test(nextImg) ||
            /emigrants lifting their wooden trunks|crowded stone pier in Vigo|adult woman in her mid-twenties|de La Coruña/i.test(
              nextVid
            ))
        ) {
          nextImg = newImg27;
          nextVid = newClip27;
        } else if (
          c.clipNumber === 35 &&
          (/heavy iron anchor|anchor chain plunges/i.test(nextImg) ||
            /heavy iron anchor|anchor chain plunges|de Alfonso XIII/i.test(nextVid))
        ) {
          nextImg = newImg35;
          nextVid = newClip35;
        } else if (
          c.clipNumber === 42 &&
          (/Disinfection Brigade|steam autoclave/i.test(nextImg) ||
            /steam autoclave|iron door of the steam autoclave|Frank Menocal/i.test(nextVid) ||
            !/strictly an empty architectural interior with zero people/i.test(nextImg) ||
            !/strictly an empty architectural interior with zero people/i.test(nextVid))
        ) {
          nextImg = newImg42;
          nextVid = newClip42;
        } else if (
          c.clipNumber === 45 &&
          (/overcrowded wooden dormitory|hundreds of Spanish immigrants|packed aisle of canvas cots/i.test(
            nextImg
          ) ||
            /packed aisle of canvas cots|muffled coughing|varilla de vidrio/i.test(nextVid) ||
            !/empty folding canvas cots/i.test(nextImg))
        ) {
          nextImg = newImg45;
          nextVid = newClip45;
        } else if (
          c.clipNumber === 52 &&
          (/stopping before heavy wooden store doors|tracking shot behind|Bernarda Ruiz/i.test(nextVid) ||
            !/smooth backward tracking dolly shot moving continuously ahead/i.test(nextVid))
        ) {
          nextImg = newImg52;
          nextVid = newClip52;
        } else if (
          c.clipNumber === 55 &&
          (/hands a broom|wooden broom handle|tiendas y panaderías/i.test(nextVid) ||
            !/without handing over any broom or object/i.test(nextVid) ||
            !/strictly no brooms or tools in anyone's hands/i.test(nextImg))
        ) {
          nextImg = newImg55;
          nextVid = newClip55;
        } else if (
          c.clipNumber === 58 &&
          (/scooping rice and chickpeas|two-pan brass scale in a busy store|adult woman in her mid-twenties/i.test(
            nextImg
          ) ||
            /drops bronze weights onto the brass scale|pours grain from a tin scoop|adult woman in her mid-twenties|que borraba toda frontera/i.test(
              nextVid
            ) ||
            !/pushing open the tall wooden window shutters at 5 AM/i.test(nextImg))
        ) {
          nextImg = newImg58;
          nextVid = newClip58;
        } else if (
          c.clipNumber === 59 &&
          (/sliding a heavy iron bolt|slides the heavy iron bolt|iron bolt on the wooden shutters/i.test(
            nextImg
          ) ||
            /sliding a heavy iron bolt|slides the heavy iron bolt|wooden shutters at 10 PM|los hornos abovedados/i.test(
              nextVid
            ) ||
            !/steaming porcelain cup of dark coffee/i.test(nextImg))
        ) {
          nextImg = newImg59;
          nextVid = newClip59;
        } else if (
          c.clipNumber === 60 &&
          (/unrolling a straw petate mat/i.test(nextImg) ||
            /unrolls his straw mat|lies down beside the brass scale|Para ahorrar alquileres/i.test(nextVid))
        ) {
          nextImg = newImg60;
          nextVid = newClip60;
        } else if (
          c.clipNumber === 72 &&
          (/turns away empty-handed from the stone mailbox|looking down the empty path/i.test(nextImg) ||
            /turns away empty-handed from the stone mailbox|Triscornia o repatriados/i.test(nextVid) ||
            !/walks slowly and steadily away from the camera/i.test(nextVid))
        ) {
          nextImg = newImg72;
          nextVid = newClip72;
        } else if (
          c.clipNumber === 76 &&
          (/period historical artifact|Pedro Garfias|@Pedro_Garfias_Zurita/i.test(nextImg) ||
            /period historical artifact|Pedro Garfias|@Pedro_Garfias_Zurita/i.test(nextVid) ||
            !/STRICT ADULTS-ONLY CAST/i.test(nextImg))
        ) {
          nextImg = newImg76;
          nextVid = newClip76;
        }

        nextImg = repairV76LegacyCorruptions(nextImg, c.clipNumber, true).replace(/(?:\s*8\s*bokeh\)\.)+/gi, '');
        nextVid = repairV76LegacyCorruptions(nextVid, c.clipNumber, false).replace(/(?:\s*8\s*bokeh\)\.)+/gi, '');
        if (nextImg) {
          nextImg = sanitizeImagePromptForFlowSafety(nextImg, doc.references);
        }
        if (nextVid && !c.isStaticBroll) {
          nextVid = sanitizeVideoClipPromptForFlowSafety(nextVid, doc.references);
        }

        if (nextImg !== (c.imagePrompt || '') || nextVid !== (c.videoPrompt || '')) {
          clipsChanged = true;
          return {
            ...c,
            imagePrompt: nextImg,
            videoPrompt: nextVid,
          };
        }
        return c;
      });
      if (clipsChanged) {
        nextClips = updated;
        const { clip1Sec, standardClipSec } = getStage1ClipDurations(doc);
        nextRawClipsText = safeRebuildRawClipsText(
          updated,
          doc.rawClipsText || '',
          doc.operationalHeader || DEFAULT_OPERATIONAL_HEADER,
          doc.flowVideoEngine || 'HYBRID_PEOPLE_OMNI_REST_LOWER',
          clip1Sec,
          standardClipSec,
          doc.references
        );
      }
    }
  }

  // New documentaries keep the universal opening card as written (no "Año" / "Siglo" added)
  let nextClip1Line1 = usesNeutralGraphics(doc)
    ? doc.clip1Line1LocationTime || ''
    : normalizeClip1Line1Format(doc.clip1Line1LocationTime || '');
  let nextClip1Line2 = doc.clip1Line2Hook || '';
  let nextClip1OptionsRaw = doc.clip1OptionsRaw || '';

  if (isVideo76Exodo) {
    const defaultV76Options = `Opción 1:
Línea 1: Santander, España, Año 1885
Línea 2: EL ÉXODO DE 3 MILLONES DE ESPAÑOLES QUE TRANSFORMÓ AMÉRICA

Opción 2:
Línea 1: La Habana y Veracruz, Siglo XIX
Línea 2: LA CRUDA VERDAD DETRÁS DEL SUEÑO ESPAÑOL DE HACER LA AMÉRICA

Opción 3:
Línea 1: Puertos del Atlántico, Año 1885
Línea 2: DE HUIR DE LA GUERRA EN ESPAÑA A LEVANTAR UN IMPERIO EN AMÉRICA`;

    const hasRevealingThemeInHook =
      /éxodo|exodo|españoles|espanoles|hacer la américa|hacer la america|emigrantes|3 millones/i.test(
        nextClip1Line2
      );
    if (!nextClip1Line1 || !/\b(?:Año|Siglo)\b/.test(nextClip1Line1)) {
      nextClip1Line1 = 'Santander, España, Año 1885';
    }
    if (!nextClip1Line2 || !hasRevealingThemeInHook) {
      nextClip1Line2 = 'EL ÉXODO DE 3 MILLONES DE ESPAÑOLES QUE TRANSFORMÓ AMÉRICA';
    }
    if (
      !nextClip1OptionsRaw ||
      !/Santander,\s*España,\s*Año\s*1885/i.test(nextClip1OptionsRaw)
    ) {
      nextClip1OptionsRaw = defaultV76Options;
    }
  }

  let nextConfirmedFinalDuration = doc.confirmedFinalDuration;
  let nextSunoTracks = doc.sunoTracks;

  if (isVideo76Exodo) {
    if (!nextConfirmedFinalDuration || nextConfirmedFinalDuration === '02:00') {
      nextConfirmedFinalDuration = '13:26';
    }
    // Solo se siembran las canciones del Video 76 si nunca existieron; si el usuario las borró
    // (tombstone FIELD_CLEARED_AT_sunoTracks) o dejó pocas, se respeta su decisión.
    const sunoClearedByUser = Number((doc.promptConfig as any)?.FIELD_CLEARED_AT_sunoTracks || 0) > 0;
    if (
      !sunoClearedByUser &&
      (!Array.isArray(nextSunoTracks) ||
        nextSunoTracks.some((t: any) => String(t?.videoTimeRange || '').includes('13:26')))
    ) {
      nextSunoTracks = [
        {
          id: 'flowmusic-v76-track-1',
          trackNumber: 1,
          title: 'El Muelle de la Despedida (Santander y Asturias, 1885)',
          duration: '2:04',
          videoTimeRange: '00:08 - 02:12 (Clip 1 al Clip 14)',
          lyricsPrompt:
            '[Instrumental]\n[00:00 Soft 2.5s Fade-In Intro]\n[Melancholic Spanish Acoustic Guitar & Cello Underscore Below Narrator Voice]\n[Subtle Atlantic Fog Tension]\n[Gentle 3s Fade-Out Outro]\n[End - 2:04]',
          stylePrompt:
            'Cinematic historical documentary score, 19th century northern Spain farewell atmosphere, solo nylon-string Spanish guitar, mournful cello, soft distant Galician-Asturian woodwind drone, slow tempo 62 bpm, smooth 2.5-second fade-in intro, gentle 3-second fade-out outro, mixed as warm low-mid frequency documentary underscore designed to sit softly below a deep male narrator voice without competing in the 1kHz-4kHz vocal clarity range, 100% instrumental, strictly no vocals, no singing, no spoken words',
          explanation:
            'Acompaña el Hook en el muelle de Santander y el desgarro de las aldeas del norte ante la redención en metálico de 2 mil pesetas. Se apaga con Fade-Out dejando un espacio sin música de 40s.',
          isGenerated: false,
        },
        {
          id: 'flowmusic-v76-track-2',
          trackNumber: 2,
          title: 'Las Entrañas del Vapor Transatlántico',
          duration: '2:04',
          videoTimeRange: '02:52 - 04:56 (Clip 18 al Clip 30)',
          lyricsPrompt:
            '[Instrumental]\n[00:00 Soft 2.5s Fade-In Intro]\n[Dark Low Strings & Subdued Maritime Pulse Below Voice]\n[Deep Ocean Crossing Suspense]\n[Gentle 3s Fade-Out Outro]\n[End - 2:04]',
          stylePrompt:
            'Dark cinematic orchestral documentary underscore, late 19th century transatlantic steamship crossing in steerage, deep double bass, tremolo violas, muted French horn, subtle deep heartbeat percussion, slow-mid tempo 66 bpm, smooth 2.5-second fade-in intro, gentle 3-second fade-out outro, warm low-mid frequency documentary mix sitting softly underneath narrator voice, 100% instrumental, strictly no vocals, no singing, no lyrics',
          explanation:
            'Entra tras 40s sin música para acompañar el pasaje de tercera clase, las literas de hierro del entrepuente y la travesía oceánica.',
          isGenerated: false,
        },
        {
          id: 'flowmusic-v76-track-3',
          trackNumber: 3,
          title: 'Cuarentena en Triscornia y Muelles de Veracruz',
          duration: '2:04',
          videoTimeRange: '05:36 - 07:40 (Clip 34 al Clip 45)',
          lyricsPrompt:
            '[Instrumental]\n[00:00 Soft 2.5s Fade-In Intro]\n[Warm Tropical Noir Strings & Subtle Harp Underscore]\n[Solemn Arrival & Uncertainty]\n[Gentle 3s Fade-Out Outro]\n[End - 2:04]',
          stylePrompt:
            'Atmospheric historical documentary film score, turn-of-the-century Havana and Veracruz harbor arrival, chamber strings, solo classical guitar, warm bassoon, delicate harp harmonics, slow contemplative tempo 64 bpm, smooth 2.5-second fade-in intro, gentle 3-second fade-out outro, mixed as warm low-mid frequency underscore below narrator voice without vocal range clash, 100% instrumental, strictly no vocals, no singing',
          explanation:
            'Entra tras 40s sin música y acompaña la llegada al trópico, el campamento de cuarentena de Triscornia y el desembarco en Veracruz.',
          isGenerated: false,
        },
        {
          id: 'flowmusic-v76-track-4',
          trackNumber: 4,
          title: 'Dieciséis Horas Detrás del Mostrador',
          duration: '2:04',
          videoTimeRange: '08:20 - 10:24 (Clip 49 al Clip 59)',
          lyricsPrompt:
            '[Instrumental]\n[00:00 Soft 2.5s Fade-In Intro]\n[Intimate Piano & Solo Cello Documentary Underscore]\n[Quiet Perseverance & Solitude]\n[Gentle 3s Fade-Out Outro]\n[End - 2:04]',
          stylePrompt:
            'Intimate minimalist historical documentary score, early 20th century immigrant clerk working in dim wooden store, felt piano, warm solo cello, soft upright bass pizzicato, slow reflective tempo 60 bpm, smooth 2.5-second fade-in intro, gentle 3-second fade-out outro, warm low-mid frequency documentary underscore mixed softly underneath narrator voice, 100% instrumental, strictly no vocals, no singing',
          explanation:
            'Entra tras 40s sin música y retrata la dura realidad del dependiente durmiendo sobre el mostrador de cedro y las jornadas de 16 horas.',
          isGenerated: false,
        },
        {
          id: 'flowmusic-v76-track-5',
          trackNumber: 5,
          title: 'Palacios de Piedra y Escuelas de Indianos',
          duration: '2:00',
          videoTimeRange: '11:04 - 13:04 (Clip 63 al Clip 72)',
          lyricsPrompt:
            '[Instrumental]\n[00:00 Soft 2.5s Fade-In Intro]\n[Noble Chamber Orchestra & Classical Guitar Underscore]\n[Dignified Historical Transformation]\n[Gentle 3s Fade-Out Outro]\n[End - 2:00]',
          stylePrompt:
            'Noble cinematic documentary orchestral score, early 20th century mutual aid palaces and rural schools in Spain, warm string ensemble, classical Spanish guitar arpeggios, soft oboe, dignified tempo 68 bpm, smooth 2.5-second fade-in intro, gentle 3-second fade-out outro, warm low-mid frequency documentary underscore sitting softly below narrator voice, 100% instrumental, strictly no vocals, no singing',
          explanation:
            'Entra tras 40s sin música y acompaña el auge de los centros regionales, hospitales, remesas y las 500 escuelas financiadas en el norte de España.',
          isGenerated: false,
        },
        {
          id: 'flowmusic-v76-track-6',
          trackNumber: 6,
          title: 'La Sangre de Dos Orillas (Cierre Documental)',
          duration: '1:30',
          videoTimeRange: '13:44 - 15:14 (Clip 75 hasta el final del Clip 82 antes del Outro)',
          lyricsPrompt:
            '[Instrumental]\n[00:00 Soft 2.5s Fade-In Intro]\n[Emotional Cello & Spanish Guitar Finale Below Narrator Voice]\n[01:05 Sweeping Cinematic Resolution]\n[01:25 Gentle 3s Fade-Out Outro]\n[End - 1:30]',
          stylePrompt:
            'Sweeping emotional historical documentary finale score, 1 minute 30 seconds duration, poignant solo cello, expressive Spanish acoustic guitar, warm orchestral strings, timeless Atlantic horizon atmosphere, slow noble tempo 64 bpm, smooth 2.5-second fade-in intro, gentle 3-second fade-out outro, mixed as warm low-mid frequency documentary underscore below narrator voice rising gently in the final seconds, 100% instrumental, strictly no vocals, no singing, no spoken words',
          explanation:
            'Entra tras 40s sin música: última canción obligatoria de 1:30 que llega exactamente hasta el final del Clip 82 justo antes del Outro oficial de 8s.',
          isGenerated: false,
        },
      ];
    }
  }

  let nextCorrectedSrt = doc.correctedSrt;
  if (
    typeof nextCorrectedSrt === 'string' &&
    (/\[pausa/i.test(nextCorrectedSrt) || /^1\s*\r?\n00:00:00[,.]000/m.test(nextCorrectedSrt))
  ) {
    nextCorrectedSrt = '';
  }

  const VALID_FLOW_VIDEO_ENGINES = new Set<
    'HYBRID_PEOPLE_OMNI_REST_LOWER' | 'VEO_3_1_LITE_LOWER_PRIORITY' | 'OMNI_1_1_FLASH'
  >(['HYBRID_PEOPLE_OMNI_REST_LOWER', 'VEO_3_1_LITE_LOWER_PRIORITY', 'OMNI_1_1_FLASH']);

  const nextFlowVideoEngine:
    | 'HYBRID_PEOPLE_OMNI_REST_LOWER'
    | 'VEO_3_1_LITE_LOWER_PRIORITY'
    | 'OMNI_1_1_FLASH' =
    doc.flowVideoEngine && VALID_FLOW_VIDEO_ENGINES.has(doc.flowVideoEngine)
      ? doc.flowVideoEngine
      : 'HYBRID_PEOPLE_OMNI_REST_LOWER';

  const normalizeEngineRefs = (text?: string): string => {
    if (typeof text !== 'string' || !text) return text || '';
    if (nextFlowVideoEngine === 'HYBRID_PEOPLE_OMNI_REST_LOWER') {
      return text.replace(
        /Usa\s+(?:omni\s*(?:1\.[12]\s*)?flash(?:\s+únicamente\s+para\s+los\s+clips\s+de\s+video\s+donde\s+haya\s+personas\s+y\s+usa\s+veo\s*3\.1\s*-\s*lite\s*\[lower\s*priority\]\s+para\s+el\s+resto\s+de\s+los\s+clips\s+de\s+video\s+sin\s+personas)?|veo\s*3\.1(?:\s*-\s*lite\s*\[lower\s*priority\])?|lower\s*priority)\s+para\s+videos/gi,
        'Usa Omni 1.2 Flash únicamente para los clips de video donde haya personas y usa Veo 3.1 - Lite [Lower Priority] para el resto de los clips de video sin personas'
      );
    }
    if (nextFlowVideoEngine === 'OMNI_1_1_FLASH') {
      return text.replace(
        /Usa\s+(?:omni\s*(?:1\.[12]\s*)?flash(?:\s+únicamente\s+para\s+los\s+clips\s+de\s+video\s+donde\s+haya\s+personas\s+y\s+usa\s+veo\s*3\.1\s*-\s*lite\s*\[lower\s*priority\]\s+para\s+el\s+resto\s+de\s+los\s+clips\s+de\s+video\s+sin\s+personas)?|(?:veo\s*3\.1(?:\s*-\s*lite\s*\[lower\s*priority\])?|lower\s*priority)\s+para\s+videos)/gi,
        'Usa Omni 1.2 Flash para videos'
      );
    }
    return text.replace(
      /Usa\s+(?:omni\s*(?:1\.[12]\s*)?flash(?:\s+únicamente\s+para\s+los\s+clips\s+de\s+video\s+donde\s+haya\s+personas\s+y\s+usa\s+veo\s*3\.1\s*-\s*lite\s*\[lower\s*priority\]\s+para\s+el\s+resto\s+de\s+los\s+clips\s+de\s+video\s+sin\s+personas)?|(?:omni\s*(?:1\.[12]\s*)?flash|veo\s*3\.1(?:\s*-\s*lite\s*\[lower\s*priority\])?|lower\s*priority)\s+para\s+videos)/gi,
      'Usa Veo 3.1 - Lite [Lower Priority] para videos'
    );
  };

  if (Array.isArray(nextClips) && nextClips.length > 0) {
    let anyClipTagChanged = false;
    const taggedClips = nextClips.map((c) => {
      const resolvedEngine = resolveClipFlowVideoEngine(c, nextFlowVideoEngine, doc.references);
      const enforcedClipEngine =
        nextFlowVideoEngine === 'VEO_3_1_LITE_LOWER_PRIORITY' ||
        nextFlowVideoEngine === 'OMNI_1_1_FLASH'
          ? nextFlowVideoEngine
          : c.flowClipEngine;
      const taggedPrompt = c.videoPrompt
        ? applyClipFlowVideoEngineTag(c.videoPrompt, resolvedEngine)
        : c.videoPrompt;
      if (taggedPrompt !== c.videoPrompt || enforcedClipEngine !== c.flowClipEngine) {
        anyClipTagChanged = true;
        return {
          ...c,
          ...(c.videoPrompt ? { videoPrompt: taggedPrompt } : {}),
          flowClipEngine: enforcedClipEngine,
        };
      }
      return c;
    });
    if (anyClipTagChanged) {
      nextClips = taggedClips;
    }
  }

  const nextOperationalHeader = sanitizeOperationalHeader(
    normalizeEngineRefs(doc.operationalHeader || DEFAULT_OPERATIONAL_HEADER),
    nextFlowVideoEngine
  );
  nextRawClipsText = nextRawClipsText?.trim()
    ? ensureOperationalHeaderInRawClips(
        normalizeEngineRefs(nextRawClipsText),
        nextOperationalHeader,
        nextFlowVideoEngine
      )
    : nextRawClipsText;
  const nextRawReferencePrompts = doc.rawReferencePrompts || '';
  const nextCompiledMasterPrompt = normalizeEngineRefs(doc.compiledMasterPrompt);
  const hasIntroMarca = Boolean(doc.promptConfig && doc.promptConfig.UBICACION_INTRO_MARCA);
  const nextPromptConfig = hasIntroMarca
    ? doc.promptConfig
    : {
        ...(doc.promptConfig || {}),
        UBICACION_INTRO_MARCA: 'INTRO_INICIO_00',
      };
  const nextProductionType = normalizeProductionType(
    (doc as { productionType?: string }).productionType,
    nextPromptConfig
  );

  if (
    masterAudioUrl !== doc.masterAudioUrl ||
    audioTracks !== doc.audioTracks ||
    nextClips !== doc.clips ||
    nextRawClipsText !== doc.rawClipsText ||
    nextOperationalHeader !== (doc.operationalHeader || '') ||
    nextRawReferencePrompts !== (doc.rawReferencePrompts || '') ||
    nextCompiledMasterPrompt !== (doc.compiledMasterPrompt || '') ||
    nextFlowVideoEngine !== doc.flowVideoEngine ||
    nextProductionType !== doc.productionType ||
    !hasIntroMarca ||
    nextClip1Line1 !== (doc.clip1Line1LocationTime || '') ||
    nextClip1Line2 !== (doc.clip1Line2Hook || '') ||
    nextClip1OptionsRaw !== (doc.clip1OptionsRaw || '') ||
    nextConfirmedFinalDuration !== doc.confirmedFinalDuration ||
    nextSunoTracks !== doc.sunoTracks ||
    nextCorrectedSrt !== doc.correctedSrt ||
    nextTimelineSentences !== doc.timelineSentences ||
    nextTimelineFormattedText !== doc.timelineFormattedText
  ) {
    return {
      ...doc,
      productionType: nextProductionType,
      promptConfig: nextPromptConfig,
      masterAudioUrl,
      audioTracks,
      clips: nextClips,
      rawClipsText: nextRawClipsText,
      operationalHeader: nextOperationalHeader || doc.operationalHeader,
      rawReferencePrompts: nextRawReferencePrompts || doc.rawReferencePrompts,
      compiledMasterPrompt: nextCompiledMasterPrompt || doc.compiledMasterPrompt,
      flowVideoEngine: nextFlowVideoEngine,
      clip1Line1LocationTime: nextClip1Line1,
      clip1Line2Hook: nextClip1Line2,
      clip1OptionsRaw: nextClip1OptionsRaw,
      confirmedFinalDuration: nextConfirmedFinalDuration,
      sunoTracks: nextSunoTracks,
      correctedSrt: nextCorrectedSrt,
      timelineSentences: nextTimelineSentences,
      timelineFormattedText: nextTimelineFormattedText,
    };
  }
  return doc;
}

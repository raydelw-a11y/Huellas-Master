import { CHANNEL_SLOGAN, PRIMARY_LANGUAGE_PROMPT_NAME, docPrimaryLanguage, usesNeutralGraphics } from '../src/utils/docLanguage';
import { hasSlogan, isOnlySlogan, officialSloganTranslation, sloganLangOf, sloganWarning } from '../src/utils/officialSlogan';
import { fileSha256Hex, verifySavedVoiceFileFingerprint } from './exportSlogan';
import { MEMBER_JOIN_URL, stripMemberFooter, withMemberFooter } from '../src/utils/memberFooter';
import { properNamesRule, spellOutEnglishNumbers } from '../src/utils/translationRules';
import { spellOutCaptionTextNumbers } from '../src/utils/viralClipCuts';
import { isOfficialThumbnailMarksOff } from '../src/types';
import { STANDARD_PEAK_LIMITER_LINEAR } from './standardVolume';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
// Heavy tools (FFmpeg, the recogniser, sips) run at low priority, so the server keeps answering (12/13/2026)
import { execFile, execFileBuffer, unhideFileLater } from './childPriority';

// Other-language versions of a documentary, for YouTube: the thumbnail, the subtitles (.srt) and the narrator's
// voice. Spanish is the documentary itself; these are extra files made one by one, by hand, and saved in the
// documentary's folder (08_Idiomas/<language>/). They never enter the editor or the exported video.
//
// The video is the same for every language, so the clock of everything here is the FINAL VIDEO's: the subtitles
// file the exporter leaves next to the video (01_Guion_y_SEO/Subtitulos*.srt). Each Spanish sentence keeps its
// start and end; its translation takes exactly those times in the .srt, and the translated voice is recorded
// paragraph by paragraph and laid on the second where the Spanish paragraph starts.

export type LangKind = 'thumbnail' | 'srt' | 'voice' | 'seo';

export interface LangVersionDef {
  /** Suffix of the files and id on the page */
  code: string;
  /** Name shown on the page (Spanish) */
  name: string;
  /** Name given to Gemini */
  english: string;
  kinds: LangKind[];
  /** Written without spaces between words */
  cjk?: boolean;
  rtl?: boolean;
  /** Which one it is in YouTube's language menu, shown next to the name when the name alone does not say it */
  youtubeName?: string;
  /** How the narrator is told to speak */
  ttsInstruction: string;
}

// The order the user gave (2026-12-04): from the most to the least watched on YouTube; the page shows the
// cards in this order. English: title, description and thumbnail for YouTube (it dubs and subtitles by itself),
// and since 12/09/2026 also its subtitles and voice: the Viral Clips and trailers can be made in English. Chinese is written in Traditional characters (YouTube is blocked in mainland China; its Chinese
// audience is Taiwan and Hong Kong) and keeps the code 'zh' and the name 'Chino', so its folder stays the same.
export const LANG_VERSIONS: LangVersionDef[] = [
  {
    code: 'en',
    name: 'English',
    english: 'English',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    ttsInstruction: 'Speak in English with a native, neutral documentary narrator accent.',
  },
  {
    code: 'pt',
    name: 'Portuguese',
    english: 'Brazilian Portuguese',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    ttsInstruction: 'Speak in Brazilian Portuguese with a native, neutral, solemn documentary narrator accent.',
  },
  {
    code: 'ar',
    name: 'Arabic',
    english: 'Modern Standard Arabic',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    rtl: true,
    ttsInstruction: 'Speak in Modern Standard Arabic (fusha) with a native, solemn documentary narrator delivery.',
  },
  {
    code: 'hi',
    name: 'Hindi',
    english: 'Hindi (Devanagari script)',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    ttsInstruction: 'Speak in Hindi with a native, clear, solemn documentary narrator delivery.',
  },
  {
    code: 'id',
    name: 'Indonesian',
    english: 'Indonesian (Bahasa Indonesia)',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    ttsInstruction: 'Speak in Indonesian (Bahasa Indonesia) with a native, neutral, solemn documentary narrator accent.',
  },
  {
    code: 'ja',
    name: 'Japanese',
    english: 'Japanese',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    cjk: true,
    ttsInstruction: 'Speak in Japanese (standard Tokyo Japanese) with a native, solemn documentary narrator delivery.',
  },
  {
    code: 'fr',
    name: 'French',
    english: 'French',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    ttsInstruction: 'Speak in French (France) with a native, solemn documentary narrator accent.',
  },
  {
    code: 'de',
    name: 'German',
    english: 'German',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    ttsInstruction: 'Speak in German (Hochdeutsch) with a native, solemn documentary narrator accent.',
  },
  // Added on 2026-12-07 below German (the user's order)
  {
    code: 'pl',
    name: 'Polish',
    english: 'Polish',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    ttsInstruction: 'Speak in Polish with a native, neutral, solemn documentary narrator accent.',
  },
  {
    code: 'it',
    name: 'Italian',
    english: 'Italian',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    ttsInstruction: 'Speak in Italian with a native, solemn documentary narrator accent.',
  },
  {
    code: 'zh',
    name: 'Chinese',
    english: 'Traditional Chinese (Mandarin, Taiwan)',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    cjk: true,
    youtubeName: 'Chinese (Taiwan)',
    ttsInstruction: 'Speak in Mandarin Chinese with a native Taiwanese Mandarin accent and a solemn documentary narrator delivery.',
  },
  // Added at the end on 2026-12-06 (the user's order). Korean writes spaces between words, so it is not "cjk" here.
  {
    code: 'ko',
    name: 'Korean',
    english: 'Korean',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    ttsInstruction: 'Speak in Korean (standard Seoul Korean) with a native, solemn documentary narrator delivery.',
  },
  {
    code: 'ru',
    name: 'Russian',
    english: 'Russian',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    ttsInstruction: 'Speak in Russian with a native, neutral, solemn documentary narrator accent.',
  },
  // Added on 2026-12-13 (the user's order): languages YouTube does not dub by itself. Urdu is written right to
  // left in Arabic script; Thai writes no spaces between words (its captions are cut by words, see thaiTokens).
  {
    code: 'tr',
    name: 'Turkish',
    english: 'Turkish',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    ttsInstruction: 'Speak in Turkish (standard Istanbul Turkish) with a native, solemn documentary narrator accent.',
  },
  {
    code: 'vi',
    name: 'Vietnamese',
    english: 'Vietnamese',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    ttsInstruction: 'Speak in Vietnamese (standard Hanoi accent) with a native, solemn documentary narrator delivery.',
  },
  {
    code: 'bn',
    name: 'Bangla',
    english: 'Bengali (Bangla, Bengali script)',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    ttsInstruction: 'Speak in Bengali (standard Bangla) with a native, clear, solemn documentary narrator delivery.',
  },
  {
    code: 'ur',
    name: 'Urdu',
    english: 'Urdu (Arabic script, Nastaliq)',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    rtl: true,
    ttsInstruction: 'Speak in Urdu with a native, clear, solemn documentary narrator delivery.',
  },
  {
    code: 'th',
    name: 'Thai',
    english: 'Thai',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    ttsInstruction: 'Speak in Thai (standard Central Thai) with a native, solemn documentary narrator delivery.',
  },
  {
    code: 'ta',
    name: 'Tamil',
    english: 'Tamil (Tamil script)',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    ttsInstruction: 'Speak in Tamil with a native, clear, solemn documentary narrator delivery.',
  },
  {
    code: 'te',
    name: 'Telugu',
    english: 'Telugu (Telugu script)',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    ttsInstruction: 'Speak in Telugu with a native, clear, solemn documentary narrator delivery.',
  },
  {
    code: 'uk',
    name: 'Ukrainian',
    english: 'Ukrainian',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    ttsInstruction: 'Speak in Ukrainian with a native, neutral, solemn documentary narrator accent.',
  },
  {
    code: 'fil',
    name: 'Filipino',
    english: 'Filipino (Tagalog)',
    kinds: ['seo', 'thumbnail', 'srt', 'voice'],
    ttsInstruction: 'Speak in Filipino (Tagalog) with a native, neutral, solemn documentary narrator accent.',
  },
];

/**
 * Languages YouTube makes by itself when the video's own audio is English (United States): it dubs the audio and
 * translates the subtitles, the title and the description (seen on the channel on 12/13/2026). On the page they
 * sit apart («YouTube Auto») and «Crear todo» / «Retomar» leave them out; each piece can still be made by hand
 * (the Spanish track is the one the Viral Clips and trailers in Spanish use).
 * Spanish left the group on 12/14/2026 (the user: YouTube's Spanish dub is not good): it is made here, in «To Do».
 */
export const YOUTUBE_AUTO_FROM_ENGLISH = new Set(['pt', 'hi', 'id', 'fr', 'de', 'it']);
/** Scripts whose text is far shorter than its Spanish or English line (a cut translation is told apart by it) */
const COMPACT_SCRIPT_LANGS = new Set(['ar', 'hi', 'ur', 'bn', 'ta', 'te', 'th']);

export const LANG_OUTPUT_FOLDER = '08_Idiomas';
/**
 * The folder of each language inside 08_Idiomas, named in English like YouTube Studio lists it (12/13/2026; before,
 * in Spanish: «Árabe (ar)»). A folder still under its old Spanish name is renamed the first time it is used.
 */
export const LANG_FOLDER_NAME: Record<string, string> = {
  en: 'English',
  pt: 'Portuguese',
  ar: 'Arabic',
  hi: 'Hindi',
  id: 'Indonesian',
  ja: 'Japanese',
  fr: 'French',
  de: 'German',
  pl: 'Polish',
  it: 'Italian',
  zh: 'Chinese',
  ko: 'Korean',
  ru: 'Russian',
  tr: 'Turkish',
  vi: 'Vietnamese',
  bn: 'Bangla',
  ur: 'Urdu',
  th: 'Thai',
  ta: 'Tamil',
  te: 'Telugu',
  uk: 'Ukrainian',
  fil: 'Filipino',
  es: 'Spanish',
};
const OLD_LANG_FOLDER_NAME: Record<string, string> = {
  en: 'Inglés',
  pt: 'Portugués',
  ar: 'Árabe',
  hi: 'Hindi',
  id: 'Indonesio',
  ja: 'Japonés',
  fr: 'Francés',
  de: 'Alemán',
  pl: 'Polaco',
  it: 'Italiano',
  zh: 'Chino',
  ko: 'Coreano',
  ru: 'Ruso',
  tr: 'Turco',
  vi: 'Vietnamita',
  bn: 'Bengalí',
  ur: 'Urdu',
  th: 'Tailandés',
  ta: 'Tamil',
  te: 'Telugu',
  uk: 'Ucraniano',
  fil: 'Filipino',
  es: 'Español',
};
export function langDir(root: string, code: string): string {
  const dir = path.join(root, LANG_OUTPUT_FOLDER, `${LANG_FOLDER_NAME[code] || code} (${code})`);
  const oldName = OLD_LANG_FOLDER_NAME[code];
  if (oldName && oldName !== LANG_FOLDER_NAME[code]) {
    const oldDir = path.join(root, LANG_OUTPUT_FOLDER, `${oldName} (${code})`);
    try {
      if (fs.existsSync(oldDir) && !fs.existsSync(dir)) fs.renameSync(oldDir, dir);
    } catch {}
  }
  return dir;
}
/** A thumbnail order for another language travels with this mark in its documentary id, so nothing that
 *  handles the official (Spanish) thumbnail ever takes it for its own. */
const THUMB_ID_MARK = '__lang_';

export interface LangVersionDeps {
  /** The Mac is exporting that documentary now (its music and effects without the voice are an export too) */
  exportBusy?: (docId: string) => boolean;
  dataDir: string;
  readDocumentaries: () => any[];
  resolveDocFolder: (doc: any) => string;
  /** With docId, the question is asked inside that documentary's own Gemini chat */
  askGemini: (prompt: string, timeoutMs?: number, docId?: string) => Promise<{ ok: boolean; response?: string; error?: string }>;
  synthesize: (opts: {
    text: string;
    voice?: string;
    style?: string;
    speed?: string;
    language?: string;
    languageInstruction?: string;
    paceWordCount?: number;
  }) => Promise<{ buffer: Buffer; providerUsed: string }>;
  ffmpegPath: () => string;
  stampThumbnail: (img: Buffer, orientation: 'vertical' | 'horizontal', withMarks?: boolean) => Promise<Buffer>;
  /** Where the logo and the badge sit on a stamped thumbnail, as fractions of the frame */
  thumbMarkRects?: (orientation: 'vertical' | 'horizontal') => FrameRect[];
  enqueueGeminiOrder: (cmd: Record<string, any>) => void;
  readHookBlock?: (docId: string) => any;
  extensionSeenAgoMs: () => number | null;
}

interface Cue {
  start: number;
  end: number;
  text: string;
}
interface Sentence {
  idx: number;
  start: number;
  end: number;
  text: string;
  key: string;
  cues: Cue[];
}
interface BaseTiming {
  file: string;
  fileName: string;
  mtimeMs: number;
  cues: Cue[];
  sentences: Sentence[];
  hookLines: number;
  /** The montage's own clock (saveLangBaseTiming) and not an export's subtitles file */
  fromMontage?: boolean;
  /** Key of that montage (compared with the one the music and effects were made from) */
  sig?: string;
  /** Seconds of the whole finished video, gancho included (0 = not known) */
  totalSec?: number;
}
interface VoiceSegment {
  idx: number;
  start: number;
  end: number;
  sentences: Sentence[];
}
interface LangCache {
  version: 1;
  lang: string;
  /** Translation of each Spanish sentence, by the hash of its text (it survives a new export with new times) */
  sentences: Record<string, string>;
  thumb?: { source: string; text: string; edited?: boolean };
  /** YouTube title and description in this language (source = hash of the Spanish ones they were made from) */
  seo?: { source: string; title: string; description: string; edited?: boolean; at: number };
  srt?: { cues: number; baseFile: string; baseMtimeMs: number; at: number; timedToVoice?: boolean };
  /** The captions on the clock of this language's own voice (written by the voice run, 12/07/2026): the .srt uses
   *  them while their texts are still the ones the captions would have */
  voiceCues?: { at: number; baseMtimeMs: number; cues: Cue[] };
  /** Sentences whose translation Gemini shortened because their paragraph did not fit its room in the video, and
   *  how many times (never more than twice) */
  shortened?: Record<string, number>;
  voice?: {
    durationSec: number;
    segments: number;
    recordings?: number;
    /** Sentence boundaries inside the takes that were cut (each piece on its own second) and that were not
     *  (paragraph boundaries before 12/07/2026) */
    cutsMade?: number;
    cutsMissed?: number;
    /** ...of those, placed from the words the recogniser heard */
    cutsByWords?: number;
    spedUp: number;
    slowed: number;
    /** Sentences played faster or slower to keep one pace along the whole voice (planPaceEvening, 12/11/2026) */
    paceEvened?: number;
    maxLateSec: number;
    /** Sentences that started later than their Spanish one (pushed by the one before), and of those, the ones that
     *  were pushed while the sentence before them had itself been pushed */
    pushed?: number;
    pushedInChain?: number;
    placedBy?: 'sentence';
    videoDurationSec: number;
    baseFile: string;
    baseMtimeMs: number;
    at: number;
    sha256?: string;
  };
  thumbFiles?: Record<string, { at: number; text: string }>;
  /** The full mix (translated voice + the documentary's music and effects), or why it could not be made */
  mix?: { at: number; stemAt: number; voiceGainDb: number; finalGainDb: number; withHook: boolean } | { at: number; missing: string };
  updatedAt: number;
}
interface LangJob {
  status: 'queued' | 'running' | 'done' | 'error' | 'cancelled';
  step: string;
  done: number;
  total: number;
  error?: string;
  startedAt: number;
  finishedAt?: number;
  cancel?: boolean;
}

const SR = 24000;
const sha1 = (s: string) => crypto.createHash('sha1').update(s, 'utf8').digest('hex');
const normText = (s: string) => String(s || '').replace(/\s+/g, ' ').trim();
const sentenceKey = (text: string) => sha1(normText(text).toLocaleLowerCase('es-ES')).slice(0, 20);
const wordCount = (s: string) => normText(s).split(' ').filter(Boolean).length;
const langByCode = (code: string) => LANG_VERSIONS.find((l) => l.code === String(code || '').trim().toLowerCase()) || null;

/**
 * Spanish as a language version: only for documentaries whose primary language is English (12/08/2026). It is
 * made by the app with the same voice quality and the same timings as the original (not YouTube's dubbing).
 */
export const SPANISH_LANG_VERSION: LangVersionDef = {
  code: 'es',
  name: 'Spanish',
  english: 'neutral Latin American Spanish',
  kinds: ['seo', 'thumbnail', 'srt', 'voice'],
  // the same words as the documentary voice's own Spanish (server.ts synthesizeSpeechCore, 'es-la')
  ttsInstruction:
    'Speak in Spanish with a neutral, solemn, warm Latin American documentary accent (Español Neutro). Do NOT use European Spanish ceceo.',
};

/**
 * The language versions of a documentary: Spanish documentaries keep today's list; English ones drop English
 * (it is the original) and add Spanish first.
 */
export function langVersionsFor(doc: any): LangVersionDef[] {
  return docPrimaryLanguage(doc) === 'en'
    ? [SPANISH_LANG_VERSION, ...LANG_VERSIONS.filter((l) => l.code !== 'en')]
    : LANG_VERSIONS;
}
/** YouTube makes this language of this documentary by itself (only documentaries whose own audio is English). */
export const isYoutubeAutoLang = (doc: any, code: string): boolean =>
  docPrimaryLanguage(doc) === 'en' && YOUTUBE_AUTO_FROM_ENGLISH.has(code);
const langByCodeFor = (doc: any, code: string) =>
  langVersionsFor(doc).find((l) => l.code === String(code || '').trim().toLowerCase()) || null;
/** Code of the documentary's own language (its subtitles are the original ones, not a translation). */
const primaryCodeOf = (doc: any): 'es' | 'en' => docPrimaryLanguage(doc);
/** Language the orders translate from. */
const sourceLanguageName = (doc: any): string => PRIMARY_LANGUAGE_PROMPT_NAME[docPrimaryLanguage(doc)];
/**
 * New documentaries have a thumbnail that already reads the same in every language: "Crear todo" leaves the
 * per-language thumbnails out (they can still be made by hand).
 */
const autoThumbnailsFor = (doc: any): boolean => !usesNeutralGraphics(doc);

// ---------------------------------------------------------------------------------------------------------
// Subtitles text
// ---------------------------------------------------------------------------------------------------------

export function parseSrtCues(raw: string): Cue[] {
  const out: Cue[] = [];
  const toSec = (h: string, m: string, s: string, ms: string) =>
    Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(String(ms).padEnd(3, '0').slice(0, 3)) / 1000;
  for (const block of String(raw || '').replace(/^﻿/, '').replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const lines = block.split('\n').map((l) => l.trim());
    const tIdx = lines.findIndex((l) => l.includes('-->'));
    if (tIdx < 0) continue;
    const m = lines[tIdx].match(/(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)/);
    if (!m) continue;
    const text = normText(
      lines
        .slice(tIdx + 1)
        .join(' ')
        .replace(/<[^>]+>/g, '')
    );
    if (!text) continue;
    const start = toSec(m[1], m[2], m[3], m[4]);
    const end = toSec(m[5], m[6], m[7], m[8]);
    if (!(end > start)) continue;
    out.push({ start, end, text });
  }
  return out.sort((a, b) => a.start - b.start);
}

function srtClock(sec: number): string {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(totalMs / 3600000);
  const m = Math.floor((totalMs % 3600000) / 60000);
  const s = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

export function serializeSrtCues(cues: Cue[]): string {
  return (
    cues.map((c, i) => `${i + 1}\n${srtClock(c.start)} --> ${srtClock(c.end)}\n${c.text}`).join('\n\n') + '\n'
  );
}

const SENTENCE_END = /[.!?…。！？]["'»”’)\]]*$/;
/** A caption that ends in a name's initial ("Earl J.", "Dennis O.") or a title ("Sr.", "Dr."): the sentence goes on
 *  in the next caption. Cutting there left the name alone in its own sentence, and languages that put the verb at
 *  the end (Hindi, Japanese, Korean, Chinese) translated only the name (12/07/2026). */
const NOT_SENTENCE_END = /(?:^|[\s(«"“])(?:\p{Lu}|Sr|Sra|Srta|Dr|Dra|Sto|Sta|Fr|Fray|Gral|Mons|Cap|Excmo|Ilmo|Mr|Mrs|Ms|St|Mt|Gen|Col|Lt|Sgt|Capt|Gov|Sen|Rev)\.$/u;

/** Captions joined into sentences: a sentence ends at its full stop (or before a long silence). */
export function groupCuesIntoSentences(cues: Cue[]): Sentence[] {
  const out: Sentence[] = [];
  let cur: Cue[] = [];
  const close = () => {
    if (cur.length === 0) return;
    const text = normText(cur.map((c) => c.text).join(' '));
    out.push({ idx: out.length, start: cur[0].start, end: cur[cur.length - 1].end, text, key: sentenceKey(text), cues: cur });
    cur = [];
  };
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    cur.push(c);
    const next = cues[i + 1];
    const gap = next ? next.start - c.end : Infinity;
    const chars = cur.reduce((n, x) => n + x.text.length + 1, 0);
    if ((SENTENCE_END.test(c.text) && !NOT_SENTENCE_END.test(c.text)) || gap >= 1.5 || chars > 420) close();
  }
  close();
  return out;
}

/** True when a cut before chars[at] would break a number, a date or a Latin name in Chinese/Japanese text: "1715 年 7
 *  月 30 日至 31|日" left "日" alone at the start of the next caption (12/07/2026). Spaces around the cut are skipped. */
function splitsCjkToken(chars: string[], at: number): boolean {
  let p = at - 1;
  while (p >= 0 && /\s/.test(chars[p])) p--;
  let q = at;
  while (q < chars.length && /\s/.test(chars[q])) q++;
  if (p < 0 || q >= chars.length) return false;
  const prev = chars[p];
  const next = chars[q];
  const numOrLatin = /[0-9０-９A-Za-zＡ-Ｚａ-ｚ]/;
  if (numOrLatin.test(prev) && (numOrLatin.test(next) || /[.,，%％]/.test(next))) return true;
  // A figure and its unit or date mark
  if (/[0-9０-９]/.test(prev) && /[年月日時时號号世紀纪點点萬万億亿千百十艘名人隻只門门座枚個个歳岁度%％]/.test(next)) return true;
  if (/[.,]/.test(prev) && /[0-9０-９]/.test(next)) return true;
  // "17 世|紀", "200 多|年", "10月|時点"
  if (prev === '世' && /[紀纪]/.test(next)) return true;
  if (/[多余餘]/.test(prev) && /[年月日時时艘名人隻只萬万億亿千百]/.test(next)) return true;
  if (/[年月日]/.test(prev) && /[0-9０-９]/.test(chars[p - 1] || '') && /[時时]/.test(next)) return true;
  // The dot inside a foreign name ("厄爾·J", "アール・J")
  if (/[·・]/.test(prev) || /[·・]/.test(next)) return true;
  return false;
}

const THAI_SCRIPT = /[฀-๿]/;
/**
 * Thai text in the pieces a caption may be cut between: its words (Node's dictionary), each with the spaces and
 * the punctuation that follow it, so no piece starts with a mark and nothing is lost when they are joined again.
 */
export function thaiTokens(text: string): string[] {
  const out: string[] = [];
  try {
    const seg = new (Intl as any).Segmenter('th', { granularity: 'word' });
    for (const part of seg.segment(text) as Iterable<{ segment: string; isWordLike?: boolean }>) {
      if (part.isWordLike || out.length === 0) out.push(part.segment);
      else out[out.length - 1] += part.segment;
    }
  } catch {
    return text.split(/(?<= )/);
  }
  // A closing mark or a space never opens a piece; an opening quote or bracket goes with the word after it
  const merged: string[] = [];
  let carry = '';
  for (const t of out) {
    const m = /^(.*?)([(\[«“‘]+)$/u.exec(t);
    if (m && m[1]) {
      merged.push(carry + m[1]);
      carry = m[2];
    } else if (m) {
      carry += t;
    } else {
      merged.push(carry + t);
      carry = '';
    }
  }
  if (carry) merged.length ? (merged[merged.length - 1] += carry) : merged.push(carry);
  return merged;
}

/** A translated sentence cut into `weights.length` pieces of similar share (never an empty piece). */
function splitByWeights(text: string, weights: number[], cjk: boolean): string[] {
  const n = weights.length;
  const clean = normText(text);
  if (n <= 1) return [clean];
  const total = weights.reduce((a, b) => a + b, 0) || n;
  if (cjk) {
    const chars = Array.from(clean);
    if (chars.length < n * 2) return [clean];
    const parts: string[] = [];
    let from = 0;
    let acc = 0;
    for (let k = 0; k < n - 1; k++) {
      acc += weights[k];
      let cut = Math.round((acc / total) * chars.length);
      cut = Math.max(from + 1, Math.min(chars.length - (n - 1 - k), cut));
      // A break right after a comma or a stop near the share, when there is one
      let best = -1;
      for (let d = 0; d <= 4; d++) {
        for (const cand of [cut - d, cut + d]) {
          if (cand > from && cand < chars.length - (n - 2 - k) && /[，。、；：！？,.;:!?]/.test(chars[cand - 1])) {
            best = cand;
            break;
          }
        }
        if (best > 0) break;
      }
      if (best > 0) cut = best;
      // Never inside a number, a date ("31|日", "7 |月") or a Latin name: the nearest place that is not, up to 8 away
      if (splitsCjkToken(chars, cut)) {
        const lo = from + 1;
        const hi = chars.length - (n - 1 - k);
        for (let d = 1; d <= 8; d++) {
          if (cut + d <= hi && !splitsCjkToken(chars, cut + d)) {
            cut += d;
            break;
          }
          if (cut - d >= lo && !splitsCjkToken(chars, cut - d)) {
            cut -= d;
            break;
          }
        }
      }
      // Never start a piece with a punctuation mark
      while (cut < chars.length - (n - 1 - k) && /[，。、；：！？,.;:!?」』”’）)]/.test(chars[cut])) cut++;
      parts.push(chars.slice(from, cut).join('').trim());
      from = cut;
    }
    parts.push(chars.slice(from).join('').trim());
    return parts.filter(Boolean);
  }
  // Thai writes no spaces between words: it is cut between words found by its dictionary, never inside one
  if (THAI_SCRIPT.test(clean)) {
    const tokens = thaiTokens(clean);
    if (tokens.length < n) return [clean];
    const all = tokens.reduce((a, t) => a + t.length, 0);
    const pieces: string[] = [];
    let ti = 0;
    let share = 0;
    let used = 0;
    for (let k = 0; k < n - 1; k++) {
      share += weights[k];
      const target = (share / total) * all;
      let piece = '';
      while (ti < tokens.length - (n - 1 - k)) {
        const after = used + tokens[ti].length;
        if (piece.trim() && Math.abs(after - target) > Math.abs(used - target)) break;
        piece += tokens[ti];
        used = after;
        ti++;
      }
      pieces.push(piece.trim());
    }
    pieces.push(tokens.slice(ti).join('').trim());
    return pieces.filter(Boolean);
  }
  const words = clean.split(' ');
  if (words.length < n) return [clean];
  const totalChars = clean.length;
  const parts: string[] = [];
  let wi = 0;
  let acc = 0;
  let usedChars = 0;
  for (let k = 0; k < n - 1; k++) {
    acc += weights[k];
    const target = (acc / total) * totalChars;
    const piece: string[] = [];
    // At least one word per piece, and enough words left for the pieces that follow
    while (wi < words.length - (n - 1 - k)) {
      const w = words[wi];
      const after = usedChars + w.length + 1;
      if (piece.length > 0 && Math.abs(after - target) > Math.abs(usedChars - target)) break;
      piece.push(w);
      usedChars = after;
      wi++;
    }
    parts.push(piece.join(' '));
  }
  parts.push(words.slice(wi).join(' '));
  return parts.filter(Boolean);
}

/** The .srt of another language: the same cues and times as the Spanish one, each sentence translated. */
/** The subtitles as they are shown: in English, numbers in words (the voice already says them so; its text is not changed) */
export function shownCues(lang: { code: string }, cues: Cue[]): Cue[] {
  return lang.code === 'en' ? cues.map((c) => ({ ...c, text: spellOutEnglishNumbers(c.text) })) : cues;
}

export function buildTranslatedCues(sentences: Sentence[], translations: Record<string, string>, cjk: boolean): Cue[] {
  const out: Cue[] = [];
  for (const s of sentences) {
    const t = normText(translations[s.key] || '');
    if (!t) continue;
    const parts = splitByWeights(
      t,
      s.cues.map((c) => Math.max(1, c.text.length)),
      cjk
    );
    if (parts.length === s.cues.length) {
      s.cues.forEach((c, i) => out.push({ start: c.start, end: c.end, text: parts[i] }));
    } else {
      // Fewer pieces than Spanish captions (a short translation): the last piece stays until the sentence ends
      parts.forEach((p, i) => {
        const first = s.cues[i];
        const last = i === parts.length - 1 ? s.cues[s.cues.length - 1] : s.cues[i];
        out.push({ start: first.start, end: last.end, text: p });
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Voice: paragraphs and their place on the video's clock
// ---------------------------------------------------------------------------------------------------------

/** Sentences joined into the stretches the narrator records in one go (a paragraph: until a long pause). */
export function buildVoiceSegments(sentences: Sentence[]): VoiceSegment[] {
  if (sentences.length === 0) return [];
  const cut = (gapMin: number): Sentence[][] => {
    const groups: Sentence[][] = [];
    let cur: Sentence[] = [];
    for (let i = 0; i < sentences.length; i++) {
      cur.push(sentences[i]);
      const next = sentences[i + 1];
      if (!next || next.start - sentences[i].end >= gapMin) {
        groups.push(cur);
        cur = [];
      }
    }
    return groups;
  };
  // A paragraph pause is about 1.5–2 s and the pause between two sentences about 0.9 s. Fewer, longer stretches
  // when there would be too many recordings (each one is a call of the daily voice quota).
  let gapMin = 1.45;
  let groups = cut(gapMin);
  while (groups.length > 34 && gapMin < 3) {
    gapMin += 0.15;
    groups = cut(gapMin);
  }
  // A stretch too long for one recording is cut at its longest inner pause
  const MAX_CHARS = 1500;
  const splitLong = (g: Sentence[]): Sentence[][] => {
    const chars = g.reduce((n, s) => n + s.text.length + 1, 0);
    if (chars <= MAX_CHARS || g.length < 2) return [g];
    let bestI = -1;
    let bestScore = -1;
    let acc = 0;
    for (let i = 0; i < g.length - 1; i++) {
      acc += g[i].text.length + 1;
      const gap = g[i + 1].start - g[i].end;
      // The longest pause, preferring one near the middle
      const centred = 1 - Math.abs(acc / chars - 0.5);
      const score = gap * 2 + centred;
      if (score > bestScore) {
        bestScore = score;
        bestI = i;
      }
    }
    return [...splitLong(g.slice(0, bestI + 1)), ...splitLong(g.slice(bestI + 1))];
  };
  return groups
    .flatMap(splitLong)
    .map((g, idx) => ({ idx, start: g[0].start, end: g[g.length - 1].end, sentences: g }));
}

function readWavPcm(wav: Buffer): { pcm: Int16Array; sampleRate: number } {
  if (wav.length < 44 || wav.toString('latin1', 0, 4) !== 'RIFF') {
    // Raw PCM (the narrator's engine normally answers WAV)
    const n = wav.length >> 1;
    const pcm = new Int16Array(n);
    for (let i = 0; i < n; i++) pcm[i] = wav.readInt16LE(i * 2);
    return { pcm, sampleRate: SR };
  }
  let sampleRate = SR;
  let channels = 1;
  let off = 12;
  let dataStart = 44;
  let dataLen = wav.length - 44;
  while (off + 8 <= wav.length) {
    const id = wav.toString('latin1', off, off + 4);
    const size = wav.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      channels = wav.readUInt16LE(off + 10) || 1;
      sampleRate = wav.readUInt32LE(off + 12) || SR;
    } else if (id === 'data') {
      dataStart = off + 8;
      dataLen = Math.min(size, wav.length - dataStart);
      break;
    }
    off += 8 + size + (size % 2);
  }
  const frames = Math.floor(dataLen / (2 * channels));
  const pcm = new Int16Array(frames);
  for (let i = 0; i < frames; i++) pcm[i] = wav.readInt16LE(dataStart + i * 2 * channels);
  return { pcm, sampleRate };
}

function pcmToWavBuffer(pcm: Int16Array, sampleRate = SR): Buffer {
  const data = Buffer.alloc(pcm.length * 2);
  for (let i = 0; i < pcm.length; i++) data.writeInt16LE(pcm[i], i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** Silence taken off both ends (a short breath of room is kept), so the stretch starts on its second. */
function trimSilence(pcm: Int16Array, sampleRate: number): Int16Array {
  const win = Math.max(1, Math.round(sampleRate * 0.01));
  const thr = 0.006 * 32768;
  const loud = (from: number) => {
    let sum = 0;
    const to = Math.min(pcm.length, from + win);
    for (let i = from; i < to; i++) sum += pcm[i] * pcm[i];
    return Math.sqrt(sum / Math.max(1, to - from)) > thr;
  };
  let a = 0;
  while (a + win < pcm.length && !loud(a)) a += win;
  let b = pcm.length - win;
  while (b > a && !loud(b)) b -= win;
  const pad = Math.round(sampleRate * 0.03);
  const from = Math.max(0, a - pad);
  const to = Math.min(pcm.length, b + win + pad);
  return to > from ? pcm.subarray(from, to) : pcm;
}

/** Loudness of the spoken part (silences left out) */
function activeRms(pcm: Int16Array): number {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i] / 32768;
    if (Math.abs(v) > 0.01) {
      sum += v * v;
      n++;
    }
  }
  return n > 0 ? Math.sqrt(sum / n) : 0;
}

/**
 * Every sentence boundary of a take, found all together (12/06/2026): each one must sit in a silence, in order, and
 * the pieces between them must last what their text says at the take's own pace. A sentence boundary a few seconds
 * from where the letters alone put it is then still found (the pace drifts along a long take), and a pause inside a
 * sentence is not taken for one. Answers one sample index per boundary, or null when the take has fewer silences
 * than boundaries or the best fit is poor.
 */
export function alignSentenceBoundaries(
  pcm: Int16Array,
  sampleRate: number,
  weights: number[],
  /** true at the boundaries that also end a paragraph: the narrator tends to pause longer there */
  paragraphEnds: boolean[] = []
): number[] | null {
  const n = weights.length;
  if (n < 2) return [];
  const win = Math.max(1, Math.round(sampleRate * 0.01));
  const frames = Math.floor(pcm.length / win);
  if (frames < 100) return null;
  const level = activeRms(pcm) * 32768;
  const thr = Math.max(0.004 * 32768, level * 0.08);
  const mids: number[] = [];
  const lens: number[] = [];
  for (let f = 0; f < frames; ) {
    let sum = 0;
    for (let i = f * win; i < (f + 1) * win; i++) sum += pcm[i] * pcm[i];
    if (Math.sqrt(sum / win) >= thr) {
      f++;
      continue;
    }
    let g = f + 1;
    for (; g < frames; g++) {
      let s2 = 0;
      for (let i = g * win; i < (g + 1) * win; i++) s2 += pcm[i] * pcm[i];
      if (Math.sqrt(s2 / win) >= thr) break;
    }
    if (g - f >= 12 && f > 0 && g < frames) {
      mids.push((f + g) / 2);
      lens.push(g - f);
    }
    f = g;
  }
  const m = mids.length;
  const B = n - 1;
  if (m < B) return null;
  const total = weights.reduce((a, b) => a + Math.max(1, b), 0);
  const rate = frames / total;
  const expDur = weights.map((w) => Math.max(1, w) * rate);
  // Cost of a piece lasting `d` frames when its text says `e`, plus a reward for a longer silence at its end
  const pieceCost = (d: number, e: number) => {
    const r = (d - e) / Math.max(30, e);
    return r * r * 10;
  };
  // (up to 1.6 s of silence counts; twice as much at a paragraph's end)
  const silenceReward = (j: number, k: number) => (Math.min(lens[j], 160) / 80) * (paragraphEnds[k] ? 2 : 1);
  const INF = Number.POSITIVE_INFINITY;
  let prev = new Float64Array(m).fill(INF);
  const back: Int32Array[] = [];
  for (let j = 0; j < m; j++) prev[j] = pieceCost(mids[j], expDur[0]) - silenceReward(j, 0);
  back.push(new Int32Array(m).fill(-1));
  for (let k = 1; k < B; k++) {
    const cur = new Float64Array(m).fill(INF);
    const bk = new Int32Array(m).fill(-1);
    for (let j = k; j < m; j++) {
      let best = INF;
      let arg = -1;
      for (let i = k - 1; i < j; i++) {
        if (prev[i] === INF) continue;
        const c = prev[i] + pieceCost(mids[j] - mids[i], expDur[k]);
        if (c < best) {
          best = c;
          arg = i;
        }
      }
      if (arg >= 0) {
        cur[j] = best - silenceReward(j, k);
        bk[j] = arg;
      }
    }
    prev = cur;
    back.push(bk);
  }
  let bestEnd = INF;
  let endArg = -1;
  for (let j = B - 1; j < m; j++) {
    if (prev[j] === INF) continue;
    const c = prev[j] + pieceCost(frames - mids[j], expDur[B]);
    if (c < bestEnd) {
      bestEnd = c;
      endArg = j;
    }
  }
  if (endArg < 0) return null;
  const picked: number[] = new Array(B);
  for (let k = B - 1, j = endArg; k >= 0; k--) {
    picked[k] = j;
    j = back[k][j];
  }
  // A fit where some piece lasts less than half or more than twice what its text says is not trusted
  let from = 0;
  for (let k = 0; k <= B; k++) {
    const to = k < B ? mids[picked[k]] : frames;
    const ratio = (to - from) / expDur[k];
    if (ratio < 0.5 || ratio > 2) return null;
    from = to;
  }
  return picked.map((j) => Math.round(mids[j]) * win);
}

/** Vosk model of each language, in ~/.huellas-runtime/models (12/07/2026). No model (Indonesian): the silences alone */
export const VOSK_MODEL_BY_LANG: Record<string, string> = {
  es: 'vosk-model-small-es-0.42',
  en: 'vosk-model-small-en-us-0.15',
  pt: 'vosk-model-small-pt-0.3',
  ar: 'vosk-model-ar-mgb2-0.4',
  hi: 'vosk-model-small-hi-0.22',
  ja: 'vosk-model-small-ja-0.22',
  fr: 'vosk-model-small-fr-0.22',
  de: 'vosk-model-small-de-0.15',
  pl: 'vosk-model-small-pl-0.22',
  it: 'vosk-model-small-it-0.22',
  zh: 'vosk-model-small-cn-0.22',
  ko: 'vosk-model-small-ko-0.22',
  ru: 'vosk-model-small-ru-0.22',
  // Added on 2026-12-13 (measured on takes of Video 34: Turkish hears 71% of the words and places 22 of 24 cuts;
  // Vietnamese 64% and 17 of 24, and takes almost as long as the take lasts). Vosk has no model for Indonesian,
  // Bengali, Urdu, Thai or Tamil, and its Telugu one misses 88% of the words: those go by the silences alone.
  tr: 'vosk-model-small-tr-0.3',
  vi: 'vosk-model-small-vn-0.4',
  uk: 'vosk-model-small-uk-v3-small',
  fil: 'vosk-model-tl-ph-generic-0.6',
};
export interface HeardWord {
  w: string;
  s: number;
  e: number;
}
/** Letters and digits only, without accents or vowel marks, in lower case (the same on both sides) */
const matchTokens = (text: string, charLevel: boolean): string[] => {
  const norm = String(text || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();
  return charLevel ? Array.from(norm).filter((ch) => /[\p{L}\p{N}]/u.test(ch)) : norm.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
};

/**
 * Where each sentence of a take ends, from the words the recogniser heard (12/07/2026): the text of the take is
 * matched word by word (letter by letter in Japanese and Chinese) against what was heard, and a boundary is the
 * middle of the gap between the last word heard of one sentence and the first of the next. Words the recogniser
 * got wrong (numbers written in digits, names) are just skipped; a boundary with no heard word close to it on
 * either side answers null. Times in seconds of the take, one per boundary (sentences - 1).
 */
export function anchorSentenceEnds(sentences: string[], heard: HeardWord[], charLevel: boolean): Array<number | null> {
  const textTok: string[] = [];
  const sentenceOf: number[] = [];
  sentences.forEach((s, si) => {
    for (const t of matchTokens(s, charLevel)) {
      textTok.push(t);
      sentenceOf.push(si);
    }
  });
  const heardTok: Array<{ t: string; s: number; e: number }> = [];
  for (const w of heard) {
    const toks = matchTokens(w.w, charLevel);
    toks.forEach((t, i) => {
      const span = (w.e - w.s) / Math.max(1, toks.length);
      heardTok.push({ t, s: w.s + span * i, e: w.s + span * (i + 1) });
    });
  }
  const n = textTok.length;
  const m = heardTok.length;
  const out: Array<number | null> = new Array(Math.max(0, sentences.length - 1)).fill(null);
  if (n === 0 || m === 0 || n * m > 12_000_000) return out;
  // Longest common subsequence of the two token lists
  const W = m + 1;
  const L = new Uint16Array((n + 1) * W);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      L[i * W + j] = textTok[i] === heardTok[j].t ? L[(i + 1) * W + j + 1] + 1 : Math.max(L[(i + 1) * W + j], L[i * W + j + 1]);
    }
  }
  const matchOf = new Int32Array(n).fill(-1);
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (textTok[i] === heardTok[j].t) {
      matchOf[i] = j;
      i++;
      j++;
    } else if (L[(i + 1) * W + j] >= L[i * W + j + 1]) i++;
    else j++;
  }
  const reach = charLevel ? 4 : 2;
  for (let b = 0; b < out.length; b++) {
    let lastIdx = -1;
    let firstIdx = -1;
    for (let i = 0; i < n; i++) {
      if (sentenceOf[i] === b) lastIdx = i;
      if (sentenceOf[i] === b + 1 && firstIdx < 0) firstIdx = i;
    }
    if (lastIdx < 0 || firstIdx < 0) continue;
    let endT: number | null = null;
    for (let i = lastIdx; i >= Math.max(0, lastIdx - reach) && sentenceOf[i] === b; i--) {
      if (matchOf[i] >= 0) {
        endT = heardTok[matchOf[i]].e;
        break;
      }
    }
    let startT: number | null = null;
    for (let i = firstIdx; i < Math.min(n, firstIdx + reach + 1) && sentenceOf[i] === b + 1; i++) {
      if (matchOf[i] >= 0) {
        startT = heardTok[matchOf[i]].s;
        break;
      }
    }
    if (endT !== null && startT !== null && startT >= endT && startT - endT < 4) out[b] = (endT + startT) / 2;
    else if (endT !== null && startT === null) out[b] = endT + 0.2;
    else if (startT !== null && endT === null) out[b] = Math.max(0, startT - 0.2);
  }
  return out;
}

/** The middle of the silence (of at least 0.12 s) closest to `tSec`, within `maxDist` seconds; null when none */
export function snapToSilence(pcm: Int16Array, sampleRate: number, tSec: number, maxDist = 0.6): number | null {
  const win = Math.max(1, Math.round(sampleRate * 0.01));
  const frames = Math.floor(pcm.length / win);
  const level = activeRms(pcm) * 32768;
  const thr = Math.max(0.004 * 32768, level * 0.08);
  const quiet = (f: number) => {
    let sum = 0;
    for (let i = f * win; i < (f + 1) * win; i++) sum += pcm[i] * pcm[i];
    return Math.sqrt(sum / win) < thr;
  };
  const from = Math.max(1, Math.floor((tSec - maxDist - 1) * 100));
  const to = Math.min(frames - 1, Math.ceil((tSec + maxDist + 1) * 100));
  let best: number | null = null;
  let bestDist = Infinity;
  for (let f = from; f < to; ) {
    if (!quiet(f)) {
      f++;
      continue;
    }
    let g = f;
    while (g < to && quiet(g)) g++;
    if (g - f >= 12) {
      const mid = (f + g) / 2;
      // Distance from the point to the silence itself (0 when the point falls inside it)
      const d = tSec * 100 < f ? f - tSec * 100 : tSec * 100 > g ? tSec * 100 - g : 0;
      if (d <= maxDist * 100 && d < bestDist) {
        bestDist = d;
        best = Math.round(mid) * win;
      }
    }
    f = g;
  }
  return best;
}

/**
 * Where to cut a take that holds several paragraphs, so each one goes on its own Spanish second (12/06/2026).
 * The narrator pauses about as long between sentences as between paragraphs, so the longest silence of the whole
 * take is not the answer (one cut in four landed a sentence away, measured 12/04/2026). The text says where each
 * boundary should be: if the first paragraph has 30% of the letters, its end is near 30% of the take. Only the
 * silences near that point are looked at, and the longest one closest to it wins. When no clear silence is there,
 * that boundary is not cut (those paragraphs stay together, as before). Answers one sample index (or null) per
 * boundary, in order.
 */
export function findParagraphCuts(pcm: Int16Array, sampleRate: number, weights: number[]): Array<number | null> {
  const n = weights.length;
  if (n < 2) return [];
  const win = Math.max(1, Math.round(sampleRate * 0.01));
  const frames = Math.floor(pcm.length / win);
  if (frames < 100) return new Array(n - 1).fill(null);
  const level = activeRms(pcm) * 32768;
  const thr = Math.max(0.004 * 32768, level * 0.08);
  const silent: boolean[] = new Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = f * win; i < (f + 1) * win; i++) sum += pcm[i] * pcm[i];
    silent[f] = Math.sqrt(sum / win) < thr;
  }
  // Runs of silence of at least 0.15 s: [first frame, frame after the last]
  const runs: Array<[number, number]> = [];
  for (let f = 0; f < frames; ) {
    if (!silent[f]) {
      f++;
      continue;
    }
    let g = f;
    while (g < frames && silent[g]) g++;
    if (g - f >= 15) runs.push([f, g]);
    f = g;
  }
  const total = weights.reduce((a, b) => a + Math.max(1, b), 0);
  const cuts: Array<number | null> = [];
  let cum = 0;
  let prevCut = 0;
  for (let k = 0; k < n - 1; k++) {
    const here = Math.max(1, weights[k]);
    const next = Math.max(1, weights[k + 1]);
    cum += here;
    const expected = (frames * cum) / total;
    // Room to look around the expected point: a third of the shorter of the two paragraphs, at least 1.5 s
    const half = Math.max(150, (Math.min(here, next) / total) * frames * 0.35);
    let best: { mid: number; score: number; len: number } | null = null;
    for (const [a, b] of runs) {
      const mid = (a + b) / 2;
      if (mid < prevCut + 50 || Math.abs(mid - expected) > half) continue;
      const len = b - a;
      const score = len - 0.15 * Math.abs(mid - expected);
      if (!best || score > best.score) best = { mid, score, len };
    }
    if (!best || best.len < 25) {
      cuts.push(null);
      continue;
    }
    const at = Math.round(best.mid) * win;
    cuts.push(at);
    prevCut = Math.round(best.mid);
  }
  return cuts;
}

// One recording can hold several consecutive paragraphs: the daily voice quota counts recordings, not minutes.
// The whole take is then placed on the second its first paragraph starts in Spanish, so the clock is set again
// at every take. (Cutting a take back into its paragraphs was measured on real takes on 12/04/2026: the narrator
// pauses as long between sentences as between paragraphs, and one cut in four landed a sentence away.)
/** Longest stretch of the video one take covers (12/06/2026: from 150 s / 6 paragraphs / 5 s to the user's "middle
 *  ground" — gemini-3.8-flash-tts takes 8,192 input tokens and returns up to ~11 min of audio per call; on Video 33
 *  this halves the recordings per language, 17 -> 9, still cutting at every long silence of the video) */
export const VOICE_BLOCK_MAX_SEC = 270;
export const VOICE_BLOCK_MAX_PARAGRAPHS = 15;
/** Most seconds of Spanish pauses a take may swallow: inside a take the voice can run that far from its paragraph */
export const VOICE_BLOCK_MAX_INNER_PAUSE_SEC = 8;

export function buildVoiceBlocks<T extends { start: number; end: number }>(segments: T[]): T[][] {
  const blocks: T[][] = [];
  let cur: T[] = [];
  let innerPause = 0;
  for (const seg of segments) {
    const first = cur[0];
    const last = cur[cur.length - 1];
    const gap = last ? Math.max(0, seg.start - last.end) : 0;
    const fits =
      cur.length > 0 &&
      cur.length < VOICE_BLOCK_MAX_PARAGRAPHS &&
      seg.end - first.start <= VOICE_BLOCK_MAX_SEC &&
      // (a long silence of the video — an Intro, the gancho — always starts a new take)
      gap < 3 &&
      innerPause + gap <= VOICE_BLOCK_MAX_INNER_PAUSE_SEC;
    if (cur.length > 0 && !fits) {
      blocks.push(cur);
      cur = [];
      innerPause = 0;
    }
    if (cur.length > 0) innerPause += gap;
    cur.push(seg);
  }
  if (cur.length > 0) blocks.push(cur);
  return blocks;
}

/** Seconds of a piece in which the voice is heard (its pauses left out) */
function voicedSeconds(pcm: Int16Array, sampleRate: number): number {
  const win = Math.max(1, Math.round(sampleRate * 0.02));
  const thr = 0.006 * 32768;
  let frames = 0;
  for (let from = 0; from < pcm.length; from += win) {
    const to = Math.min(pcm.length, from + win);
    let sum = 0;
    for (let i = from; i < to; i++) sum += pcm[i] * pcm[i];
    if (Math.sqrt(sum / Math.max(1, to - from)) > thr) frames++;
  }
  return (frames * win) / sampleRate;
}

/**
 * One pace for the whole voice (12/11/2026, the user's rule): the narrator's engine speeds up along a long
 * recording (Reel 65 in English: 12.5 letters a second at the start of a take, 17.9 at its end, and back to 13 when
 * the next take began; a viral clip that fell on that join said its first sentence fast and the rest slowly). Each
 * sentence is played faster or slower, at its own pitch, by what the voice around it (the sentences of its own
 * recording within `windowSec` of it) differs from the pace of the whole voice. A sentence said a little faster
 * or slower than its neighbours keeps that; only the drift goes. Answers one tempo per piece (1 = as recorded).
 */
export function planPaceEvening(
  pieces: Array<{ take: number; at: number; chars: number; voicedSec: number }>,
  opts: { windowSec?: number; minTempo?: number; maxTempo?: number } = {}
): number[] {
  const windowSec = opts.windowSec ?? 20;
  const minTempo = opts.minTempo ?? 0.82;
  const maxTempo = opts.maxTempo ?? 1.25;
  const pace = (list: Array<{ chars: number; voicedSec: number }>) => {
    const sec = list.reduce((n, x) => n + x.voicedSec, 0);
    return sec > 0 ? list.reduce((n, x) => n + x.chars, 0) / sec : 0;
  };
  const whole = pace(pieces);
  if (!(whole > 0)) return pieces.map(() => 1);
  return pieces.map((p) => {
    const sameTake = pieces.filter((x) => x.take === p.take);
    let near = sameTake.filter((x) => Math.abs(x.at - p.at) <= windowSec);
    // (too little voice around it to tell a pace: the whole recording's)
    if (near.reduce((n, x) => n + x.voicedSec, 0) < 8) near = sameTake;
    const local = pace(near);
    if (!(local > 0)) return 1;
    const tempo = Math.max(minTempo, Math.min(maxTempo, whole / local));
    return Math.abs(tempo - 1) < 0.03 ? 1 : Number(tempo.toFixed(4));
  });
}

/**
 * Where each recorded sentence goes on the video's clock (12/07/2026, the user's rules): it starts on the second
 * its Spanish sentence starts and is never slowed down to fill its room (the pauses that are left do the
 * documentary good; planPaceEvening, before this, is what may slow a sentence the engine said too fast). When it
 * is longer than the room until the next sentence it is played faster, up to `maxTempo` (15%); only what still
 * does not fit pushes the next sentence a little later, and that one catches up in its own pause.
 */
export function planVoicePlacement(
  segs: Array<{ start: number; dur: number }>,
  opts: { maxTempo?: number; gapSec?: number; endSec?: number } = {}
): Array<{ at: number; tempo: number; outDur: number; lateSec: number }> {
  const maxTempo = opts.maxTempo ?? 1.15;
  // Shortest breath left between two sentences when one has to eat into the pause of the next
  const gapSec = opts.gapSec ?? 0.25;
  const out: Array<{ at: number; tempo: number; outDur: number; lateSec: number }> = [];
  let prevEnd = 0;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const at = i > 0 ? Math.max(s.start, prevEnd + gapSec) : s.start;
    const next = segs[i + 1];
    // The last sentence has the end of the video as its limit: with no limit the Japanese closing paragraph ran
    // 4 s past the last frame (12/07/2026)
    const room = next ? next.start - gapSec - at : opts.endSec && opts.endSec > at ? opts.endSec - at : Infinity;
    let tempo = 1;
    if (Number.isFinite(room) && s.dur > room) tempo = Math.min(maxTempo, s.dur / Math.max(0.3, room));
    const outDur = s.dur / tempo;
    out.push({ at, tempo, outDur, lateSec: Math.max(0, at - s.start) });
    prevEnd = at + outDur;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Routes and jobs
// ---------------------------------------------------------------------------------------------------------

/** A rectangle in fractions of the frame (0..1 on each axis) */
export interface FrameRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Small greyscale mask (PGM) used to bring the logo and the badge back from the official thumbnail: white over each
 * mark plus a safety margin, fading to black around it. Gemini redraws both marks a few pixels off when it edits the
 * picture, so stamping them again leaves a double outline; copying those two corners from the official one does not.
 */
export function buildBrandCornerMaskPgm(rects: FrameRect[], frameW: number, frameH: number): { pgm: Buffer; width: number; height: number } {
  const landscape = frameW >= frameH;
  const width = landscape ? 960 : Math.max(2, Math.round((960 * frameW) / frameH));
  const height = landscape ? Math.max(2, Math.round((960 * frameH) / frameW)) : 960;
  // Margins measured against the frame width: the redrawn marks sit within ~0.5% of where the real ones are
  const feather = 0.014 * width;
  const boxes = (rects || [])
    .filter((r) => r && r.w > 0 && r.h > 0)
    .map((r) => ({
      x0: r.x * width,
      y0: r.y * height,
      x1: (r.x + r.w) * width,
      y1: (r.y + r.h) * height,
      solid: Math.max(0.14 * r.w, 0.013) * width,
    }));
  const data = Buffer.alloc(width * height, 0);
  for (const b of boxes) {
    const reach = b.solid + feather;
    const yFrom = Math.max(0, Math.floor(b.y0 - reach));
    const yTo = Math.min(height - 1, Math.ceil(b.y1 + reach));
    const xFrom = Math.max(0, Math.floor(b.x0 - reach));
    const xTo = Math.min(width - 1, Math.ceil(b.x1 + reach));
    for (let y = yFrom; y <= yTo; y++) {
      const py = y + 0.5;
      const dy = Math.max(b.y0 - py, 0, py - b.y1);
      for (let x = xFrom; x <= xTo; x++) {
        const px = x + 0.5;
        const dx = Math.max(b.x0 - px, 0, px - b.x1);
        const d = Math.hypot(dx, dy);
        let a = 0;
        if (d <= b.solid) a = 1;
        else if (d < reach) {
          const t = 1 - (d - b.solid) / feather;
          a = t * t * (3 - 2 * t);
        }
        const v = Math.round(a * 255);
        const at = y * width + x;
        if (v > data[at]) data[at] = v;
      }
    }
  }
  return { pgm: Buffer.concat([Buffer.from(`P5\n${width} ${height}\n255\n`, 'ascii'), data]), width, height };
}

// -- the documentary's music and effects without the Spanish voice ------------------------------------------
// The exporter (server.ts, /api/editor/render-ffmpeg) leaves them here after every 16:9 export of a documentary.

const safeLangDocId = (docId: string) => String(docId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
const LANG_STEM_FILE = 'musica_efectos_sin_voz.m4a';
const LANG_STEM_HOOK_FILE = 'gancho_sin_voz.m4a';
const LANG_STEM_INFO_FILE = 'info.json';

export interface LangBaseStemInfo {
  version: 1;
  /** When the export that made it finished */
  at: number;
  videoFile: string;
  /** Seconds of gancho in front of the documentary in the finished video (0 = none) */
  hookSec: number;
  hasHookStem: boolean;
  /** Fixed gain the export applied to its finished mix to reach -14 LUFS */
  finalGainDb: number;
  /** Linear gain the export gave the Spanish voice file */
  voiceGain: number;
  /** The Spanish voice file that export mixed (its name changes from one documentary to another) */
  voiceFile?: string;
  /** Montage these sounds were made from (the same key as the timing's: see saveLangBaseTiming) */
  montageSig?: string;
  /** Seconds of the finished sound, gancho included */
  totalSec?: number;
  /** Set when that montage is not the one of the video in 06_Video_Final (what differs) */
  differsFromExport?: string;
}

export const langBaseStemDir = (dataDir: string, docId: string) => path.join(dataDir, 'lang-versions', safeLangDocId(docId), 'base');

export function clearLangBaseStem(dataDir: string, docId: string): void {
  const dir = langBaseStemDir(dataDir, docId);
  for (const n of [LANG_STEM_INFO_FILE, LANG_STEM_FILE, LANG_STEM_HOOK_FILE]) {
    try {
      fs.unlinkSync(path.join(dir, n));
    } catch {}
  }
}

export function saveLangBaseStem(
  dataDir: string,
  opts: {
    docId: string;
    stemFile: string;
    hookStemFile?: string;
    hookSec?: number;
    finalGainDb?: number;
    voiceGain?: number;
    videoFile?: string;
    voiceFile?: string;
    montageSig?: string;
    totalSec?: number;
    differsFromExport?: string;
  }
): LangBaseStemInfo {
  const dir = langBaseStemDir(dataDir, opts.docId);
  fs.mkdirSync(dir, { recursive: true });
  // The description goes first out and last in: the sound files are never read with another export's numbers
  clearLangBaseStem(dataDir, opts.docId);
  fs.copyFileSync(opts.stemFile, path.join(dir, LANG_STEM_FILE));
  const hookSec = Math.max(0, Number(opts.hookSec) || 0);
  const hasHookStem = Boolean(hookSec > 0 && opts.hookStemFile && fs.existsSync(opts.hookStemFile));
  if (hasHookStem) fs.copyFileSync(String(opts.hookStemFile), path.join(dir, LANG_STEM_HOOK_FILE));
  const info: LangBaseStemInfo = {
    version: 1,
    at: Date.now(),
    videoFile: String(opts.videoFile || ''),
    hookSec,
    hasHookStem,
    finalGainDb: Number.isFinite(Number(opts.finalGainDb)) ? Number(opts.finalGainDb) : 0,
    voiceGain: Number(opts.voiceGain) > 0 ? Number(opts.voiceGain) : 1,
    // (never a file of the export's own work folder, which is gone by now)
    ...(opts.voiceFile && !String(opts.voiceFile).startsWith(os.tmpdir()) ? { voiceFile: String(opts.voiceFile) } : {}),
    ...(opts.montageSig ? { montageSig: String(opts.montageSig) } : {}),
    ...(Number(opts.totalSec) > 0 ? { totalSec: Number(opts.totalSec) } : {}),
    ...(opts.differsFromExport ? { differsFromExport: String(opts.differsFromExport).slice(0, 400) } : {}),
  };
  fs.writeFileSync(path.join(dir, LANG_STEM_INFO_FILE), JSON.stringify(info), 'utf8');
  return info;
}

/** Puts a new gancho sound in place beside the documentary's (12/07/2026: the ones made until then had no music),
 *  leaving the rest of the description as the export left it */
export function replaceLangBaseHookStem(dataDir: string, docId: string, hookStemFile: string): LangBaseStemInfo | null {
  const dir = langBaseStemDir(dataDir, docId);
  const infoFile = path.join(dir, LANG_STEM_INFO_FILE);
  let info: LangBaseStemInfo;
  try {
    info = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
  } catch {
    return null;
  }
  if (!(info.hookSec > 0) || !fs.existsSync(hookStemFile)) return null;
  const tmp = path.join(dir, `${LANG_STEM_HOOK_FILE}.${process.pid}.tmp`);
  fs.copyFileSync(hookStemFile, tmp);
  fs.renameSync(tmp, path.join(dir, LANG_STEM_HOOK_FILE));
  info.hasHookStem = true;
  fs.writeFileSync(infoFile, JSON.stringify(info), 'utf8');
  return info;
}

// -- the clock of the other languages -------------------------------------------------------------------------

/**
 * Key of a montage's sound and clock, from what the editor sends to export it: clips with their cuts, speeds and
 * volumes, music, voice, Intro / Outro left out and subtitles, plus the gancho's version when it goes in front
 * ('' = no gancho). Links (they change with the tunnel and the proxies) are left out and numbers are rounded to
 * the millisecond, so the same montage always gives the same key.
 */
export function langMontageKey(body: any, hookVersion: string): string {
  const clean = (v: any): any => {
    if (Array.isArray(v)) return v.map(clean);
    if (v && typeof v === 'object') {
      const out: Record<string, any> = {};
      for (const k of Object.keys(v).sort()) {
        const x = v[k];
        if (/url|src/i.test(k) || x === undefined) continue;
        if (typeof x === 'string' && /^(https?:|data:|blob:)/i.test(x)) continue;
        out[k] = clean(x);
      }
      return out;
    }
    if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 1000) / 1000 : 0;
    return v;
  };
  const key = JSON.stringify(
    clean({
      clips: Array.isArray(body?.clips) ? body.clips : [],
      musicTracks: Array.isArray(body?.musicTracks) ? body.musicTracks : [],
      voiceoverStartSec: Number(body?.voiceoverStartSec) || 0,
      voiceoverVolume: Number(body?.voiceoverVolume) || 0,
      voiceoverGainDb: Number(body?.voiceoverGainDb) || 0,
      sunoSilenceGapSec: Number(body?.sunoSilenceGapSec) || 0,
      sunoMasterVolume: Number(body?.sunoMasterVolume) || 0,
      hiddenBrandRanges: Array.isArray(body?.hiddenBrandRanges) ? body.hiddenBrandRanges : [],
      srt: String(body?.srtContent || '').replace(/\r/g, '').trim(),
      hook: hookVersion || 'sin-gancho',
    })
  );
  return crypto.createHash('sha1').update(key, 'utf8').digest('hex');
}
// The subtitles of the documentary as it is montado NOW, on the finished video's clock (Intro / Outro left out,
// the gancho in front when it is on). The editor sends them whenever the languages panel makes something, and
// every 16:9 export and "solo audio" run leaves them too, so the other languages never depend on an export.

const LANG_TIMING_SRT = 'subtitulos_montaje.srt';
const LANG_TIMING_INFO = 'tiempos.json';

export interface LangBaseTimingInfo {
  version: 1;
  /** When this clock was saved (it is only rewritten when the montage changes) */
  at: number;
  /** Key of the montage's sound and clock: subtitles, clips, music, voice, Intro / Outro and gancho */
  sig: string;
  /** Seconds of gancho in front (0 = none) */
  hookSec: number;
  /** Seconds of the whole finished video, gancho included */
  totalSec: number;
  source: 'editor' | 'export' | 'solo-audio' | 'final-video';
  /**
   * The clock of the published video itself (a CapCut import's corrected subtitles, or the voice's real times
   * the Viral Clips use), set by hand on 12/09/2026: the editor and the exporter never replace it, so the
   * tracks in other languages made on it stay valid when the documentary is opened in the editor again.
   */
  fixed?: boolean;
  /**
   * Ranges of the documentary's clock left out of the finished video (hidden Intro / Outro), saved since
   * 12/08/2026: with them and hookSec a second of the finished video can be taken back to the documentary's clock
   * (an English documentary's Spanish track for its Viral Clips).
   */
  hiddenRanges?: Array<{ start: number; end: number }>;
}

export function saveLangBaseTiming(
  dataDir: string,
  opts: {
    docId: string;
    srt: string;
    sig: string;
    hookSec: number;
    totalSec: number;
    source: LangBaseTimingInfo['source'];
    hiddenRanges?: Array<{ start: number; end: number }>;
    fixed?: boolean;
  }
): LangBaseTimingInfo {
  // A fixed clock (the published video's own) is only replaced by another fixed one
  const kept = readLangBaseTiming(dataDir, opts.docId);
  if (kept && kept.info.fixed === true && opts.fixed !== true) return kept.info;
  const dir = langBaseStemDir(dataDir, opts.docId);
  fs.mkdirSync(dir, { recursive: true });
  const info: LangBaseTimingInfo = {
    version: 1,
    at: Date.now(),
    sig: String(opts.sig || ''),
    hookSec: Math.max(0, Number(opts.hookSec) || 0),
    totalSec: Math.max(0, Number(opts.totalSec) || 0),
    source: opts.source,
    ...(opts.fixed === true ? { fixed: true } : {}),
    ...(Array.isArray(opts.hiddenRanges) && opts.hiddenRanges.length
      ? {
          hiddenRanges: opts.hiddenRanges
            .map((r) => ({ start: Number(r.start) || 0, end: Number(r.end) || 0 }))
            .filter((r) => r.end > r.start),
        }
      : {}),
  };
  // Both files whole or not at all; the description last (it is what says the subtitles are there)
  const put = (name: string, data: string) => {
    const tmp = path.join(dir, `.${name}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, data, 'utf8');
    fs.renameSync(tmp, path.join(dir, name));
  };
  put(LANG_TIMING_SRT, String(opts.srt || ''));
  put(LANG_TIMING_INFO, JSON.stringify(info));
  return info;
}

export function readLangBaseTiming(dataDir: string, docId: string): { info: LangBaseTimingInfo; srtFile: string } | null {
  try {
    const dir = langBaseStemDir(dataDir, docId);
    const info = JSON.parse(fs.readFileSync(path.join(dir, LANG_TIMING_INFO), 'utf8')) as LangBaseTimingInfo;
    const srtFile = path.join(dir, LANG_TIMING_SRT);
    if (!info || !(Number(info.at) > 0) || !fs.existsSync(srtFile) || fs.statSync(srtFile).size < 10) return null;
    return { info, srtFile };
  } catch {
    return null;
  }
}

export function readLangBaseStem(dataDir: string, docId: string): { info: LangBaseStemInfo; stemFile: string; hookStemFile: string } | null {
  try {
    const dir = langBaseStemDir(dataDir, docId);
    const info = JSON.parse(fs.readFileSync(path.join(dir, LANG_STEM_INFO_FILE), 'utf8')) as LangBaseStemInfo;
    const stemFile = path.join(dir, LANG_STEM_FILE);
    if (!info || !(Number(info.at) > 0) || !fs.existsSync(stemFile) || fs.statSync(stemFile).size < 2000) return null;
    const hookStemFile = info.hasHookStem && fs.existsSync(path.join(dir, LANG_STEM_HOOK_FILE)) ? path.join(dir, LANG_STEM_HOOK_FILE) : '';
    return { info, stemFile, hookStemFile };
  } catch {
    return null;
  }
}

export function registerLangVersionRoutes(app: any, deps: LangVersionDeps) {
  const WORK_DIR = path.join(deps.dataDir, 'lang-versions');
  const jobs = new Map<string, LangJob>();
  const jobKey = (docId: string, lang: string, kind: LangKind | 'translate') => `${docId}|${lang}|${kind}`;
  const pendingThumbs = new Map<string, { docId: string; lang: string; orientation: 'horizontal' | 'vertical'; text: string; at: number }>();
  /** How the last thumbnail order of a language ended (set when the extension brings the image, or its failure) */
  const thumbOutcome = new Map<string, { ok: boolean; error?: string; at: number }>();

  const safeId = safeLangDocId;
  const docWorkDir = (docId: string) => path.join(WORK_DIR, safeId(docId));
  const cacheFile = (docId: string, lang: string) => path.join(docWorkDir(docId), `${lang}.json`);

  const readCache = (docId: string, lang: string): LangCache => {
    try {
      const raw = JSON.parse(fs.readFileSync(cacheFile(docId, lang), 'utf8'));
      if (raw && typeof raw === 'object' && raw.sentences && typeof raw.sentences === 'object') {
        return { ...raw, version: 1, lang } as LangCache;
      }
    } catch {}
    return { version: 1, lang, sentences: {}, updatedAt: 0 };
  };
  const writeCache = (docId: string, cache: LangCache) => {
    const file = cacheFile(docId, cache.lang);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...cache, updatedAt: Date.now() }), 'utf8');
    fs.renameSync(tmp, file);
  };
  /** Read, change and save in one go (two jobs of the same language never overwrite each other's part) */
  const patchCache = (docId: string, lang: string, fn: (c: LangCache) => void): LangCache => {
    const c = readCache(docId, lang);
    fn(c);
    writeCache(docId, c);
    return c;
  };

  const findDoc = (docId: string) => deps.readDocumentaries().find((d: any) => d && d.id === docId) || null;
  const docRoot = (doc: any): string => {
    try {
      const root = deps.resolveDocFolder(doc);
      return root && fs.existsSync(root) ? root : '';
    } catch {
      return '';
    }
  };
  const langFolder = (root: string, lang: LangVersionDef) => langDir(root, lang.code);
  const outFile = (root: string, lang: LangVersionDef, kind: LangKind, orientation: 'horizontal' | 'vertical' = 'horizontal') => {
    const dir = langFolder(root, lang);
    if (kind === 'srt') return path.join(dir, `Subtitulos_${lang.code}.srt`);
    if (kind === 'voice') return path.join(dir, `Voz_Narrativa_${lang.code}.mp3`);
    if (kind === 'seo') return path.join(dir, `Titulo_y_Descripcion_${lang.code}.txt`);
    return path.join(dir, orientation === 'vertical' ? `Miniatura_Vertical_9x16_${lang.code}.png` : `Miniatura_Horizontal_16x9_${lang.code}.png`);
  };
  /** The audio to upload to YouTube: the translated voice over the documentary's music and effects */
  const mixOutFile = (root: string, lang: LangVersionDef) => path.join(langFolder(root, lang), `Audio_completo_${lang.code}.mp3`);
  const statOrNull = (file: string) => {
    try {
      return fs.statSync(file);
    } catch {
      return null;
    }
  };
  /** Written whole or not at all (the folder is in iCloud: a half-written file would be uploaded) */
  const writeFileWhole = (dest: string, data: Buffer | string) => {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = path.join(path.dirname(dest), `.__incoming_${process.pid}_${Date.now()}_${path.basename(dest)}.part`);
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, dest);
    unhideFileLater(dest);
  };

  // -- the video's clock -----------------------------------------------------------------------------------

  /** The gancho's spoken lines (on its own clock, which is the finished video's: it goes first), in order */
  const hookVoiceLines = (doc: any): Cue[] => {
    if (!deps.readHookBlock) return [];
    try {
      const hook = deps.readHookBlock(doc.id);
      const lines: Cue[] = [];
      for (const p of Array.isArray(hook?.audio) ? hook.audio : []) {
        if (p?.kind !== 'voice' || !(Number(p.volume) > 0.001) || !(Number(p.durSec) > 0.2)) continue;
        // (numbers as in the documentary's captions, the same text the export writes at the head of its .srt)
        const text = normText(spellOutCaptionTextNumbers(normText(p.display || p.text || ''), primaryCodeOf(doc) === 'es' ? 'es' : 'en', { sentenceStart: true, heardKnown: true }));
        if (!text) continue;
        const start = Math.max(0, Number(p.startSec) || 0);
        lines.push({ start, end: start + Number(p.durSec), text });
      }
      return lines.sort((a, b) => a.start - b.start);
    } catch {
      return [];
    }
  };
  /** True when the subtitles already start with the gancho's spoken lines (same text, same times) */
  const hookLinesAlreadyIn = (lines: Cue[], cues: Cue[]) =>
    lines.length > 0 &&
    cues.length >= lines.length &&
    lines.every((l, i) => Math.abs(cues[i].start - l.start) < 0.5 && normText(cues[i].text) === l.text);
  /** Sentences of a clock whose first `hookLines` cues are the gancho's lines (each one a sentence of its own) */
  const baseFromCues = (cues: Cue[], hookLines: number) => {
    const hookCueSet = new Set(cues.slice(0, hookLines));
    return [
      ...cues.slice(0, hookLines).map((c) => ({ start: c.start, end: c.end, text: c.text, cues: [c] })),
      ...groupCuesIntoSentences(cues.filter((c) => !hookCueSet.has(c))),
    ].map((s, idx) => ({ idx, start: s.start, end: s.end, text: s.text, key: sentenceKey(s.text), cues: s.cues }));
  };

  const loadBase = (doc: any): { base: BaseTiming | null; error: string } => {
    const root = docRoot(doc);
    if (!root) return { base: null, error: 'No se encontró la carpeta del documental en este Mac.' };
    // 1. The montage's own clock (the editor's current montage, or the last export / "solo audio" run that left it)
    const timing = readLangBaseTiming(deps.dataDir, doc.id);
    if (timing) {
      let cues: Cue[] = [];
      try {
        cues = parseSrtCues(fs.readFileSync(timing.srtFile, 'utf8'));
      } catch {}
      if (cues.length > 0) {
        let hookLines = 0;
        if (timing.info.hookSec > 0) {
          const lines = hookVoiceLines(doc);
          if (hookLinesAlreadyIn(lines, cues)) hookLines = lines.length;
          else if (lines.length > 0 && lines[lines.length - 1].end <= cues[0].start + 0.5) {
            hookLines = lines.length;
            cues = [...lines, ...cues];
          }
        }
        return {
          base: {
            file: timing.srtFile,
            fileName: 'Montaje actual',
            mtimeMs: timing.info.at,
            cues,
            sentences: baseFromCues(cues, hookLines),
            hookLines,
            fromMontage: true,
            sig: timing.info.sig,
            totalSec: timing.info.totalSec,
          },
          error: '',
        };
      }
    }
    // 2. A documentary exported before the montage's clock was kept: the subtitles that export left
    const find = (name: string) => {
      for (const dir of [path.join(root, '01_Guion_y_SEO'), root]) {
        const f = path.join(dir, name);
        if (fs.existsSync(f)) return f;
      }
      return '';
    };
    const plain = find('Subtitulos.srt');
    const mt = (f: string) => (f ? statOrNull(f)?.mtimeMs || 0 : 0);
    // The exporter writes Subtitulos.srt first (the documentary's own clock) and, when the finished video does
    // not follow that clock (a gancho in front, Intro/Outro left out), the file that does at the end. One left
    // by an older export is older than Subtitulos.srt and is not taken.
    const finals = ['Subtitulos_video_final.srt', 'Subtitulos_con_gancho.srt']
      .map(find)
      .filter((f) => f && mt(f) >= mt(plain) - 2000);
    const file = finals[0] || plain;
    if (!file) {
      return {
        base: null,
        error:
          'Todavía no hay tiempos del montaje. Pulsa «Crear .srt» o «Crear audio completo» en un idioma: se toman del montaje que tiene ahora el editor (no hace falta exportar el video).',
      };
    }
    let cues: Cue[] = [];
    try {
      cues = parseSrtCues(fs.readFileSync(file, 'utf8'));
    } catch (e: any) {
      return { base: null, error: `No se pudo leer ${path.basename(file)}: ${e?.message || e}` };
    }
    if (cues.length === 0) return { base: null, error: `${path.basename(file)} está vacío.` };

    // Opción C: the gancho's spoken lines are in front of the documentary and are not in its subtitles file.
    // Only when the last export really carried the gancho (it then leaves a fresh Subtitulos_con_gancho.srt);
    // a gancho switched off, or turned on after that export, is not in the video, its music or its clock.
    let hookLines = 0;
    const exportHadHook = finals.some((f) => path.basename(f) === 'Subtitulos_con_gancho.srt');
    if (path.basename(file) !== 'Subtitulos.srt' && exportHadHook) {
      const lines = hookVoiceLines(doc);
      // (exports since 12/19/2026 already write them at the head of the file)
      if (hookLinesAlreadyIn(lines, cues)) hookLines = lines.length;
      else if (lines.length > 0 && lines[lines.length - 1].end <= cues[0].start + 0.5) {
        hookLines = lines.length;
        cues = [...lines, ...cues];
      }
    }
    // Each gancho line is a sentence of its own, whatever its punctuation
    const sentences = baseFromCues(cues, hookLines);
    return {
      base: { file, fileName: path.basename(file), mtimeMs: mt(file), cues, sentences, hookLines },
      error: '',
    };
  };

  // -- Gemini ----------------------------------------------------------------------------------------------

  // One order at a time, and always in the documentary's own Gemini chat (the thumbnail image is the exception:
  // the extension makes every image in a clean chat, like the Spanish one)
  let geminiChain: Promise<any> = Promise.resolve();
  const inGeminiTurn = <T,>(fn: () => Promise<T>): Promise<T> => {
    const run = geminiChain.then(fn);
    geminiChain = run.catch(() => null);
    return run;
  };
  const askGeminiQueued = (prompt: string, timeoutMs: number, docId: string) =>
    inGeminiTurn(() => deps.askGemini(prompt, timeoutMs, docId));
  // One line: a line break in Gemini's box can send the order half written
  const oneLine = (parts: string[]) =>
    parts
      .map((p) => normText(p))
      .filter(Boolean)
      .join('   |   ');
  const parseMarked = (raw: string): Map<number, string> => {
    const out = new Map<number, string>();
    const re = /\[\[\s*(\d+)\s*\]\]\s*([\s\S]*?)(?=\[\[\s*\d+\s*\]\]|$)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(String(raw || ''))) !== null) {
      const text = normText(m[2].replace(/\s*\|\s*$/g, '').replace(/^[\s:：\-–—|]+/, ''));
      if (text) out.set(Number(m[1]), text);
    }
    return out;
  };

  const translatePrompt = (lang: LangVersionDef, docTitle: string, lines: string[], sourceName = 'Spanish') =>
    oneLine([
      `You are a professional documentary translator and subtitler. Translate into ${lang.english} the numbered lines below: consecutive sentences of the ${sourceName} narration of the history documentary "${docTitle}".`,
      `RULES: (1) Answer ONLY with the translations, each one after its own marker exactly as given ([[1]], [[2]], ...), in the same order: no notes, no titles, no markdown, no line of your own.`,
      `(2) One translation per marker with the full meaning of that line only: never merge, split, drop or reorder lines.`,
      `(3) It is read aloud by a narrator over the same video, so each translation must take about the same time to say as the ${sourceName} line: natural, fluent and concise, never longer than the original.`,
      `(4) ${properNamesRule(lang.english)} The channel name "Huellas de la Humanidad" stays in Spanish.`,
      lang.code === 'en'
        ? // English (12/11/2026, the user's choice): a number reads better in words on the subtitles; years and dates stay in digits
          `(5) Years and dates in digits ("1976", "September 11, 2001"); every other number written out in words ("five hundred thousand", "thirteen hundred feet", "sixty miles per hour", "ten twenty-eight in the morning"). Sentence case with the normal punctuation of English.`
        : `(5) Years, dates and figures in digits${lang.rtl ? ' (Western digits 0-9)' : ''}. Sentence case with the normal punctuation of ${lang.english}.`,
      sloganRule(lang.code) ? `(6)${sloganRule(lang.code)}` : '',
      `LINES:`,
      ...lines.map((t, i) => `[[${i + 1}]] ${t}`),
    ]);

  /** The channel's slogan is fixed in Spanish and in English (CHANNEL_SLOGAN), and asking for it is not enough: Gemini
   * wrote «Aquí, seguimos su rastro» for the English «Here, we follow its trail» (Video 35, 12/20/2026; the user wants
   * «sus rastros») and «Every story leaves a mark… its traces» in the English Titanic (12/25/2026). So wherever the
   * original line has it, its translation gets the official words: each translated sentence and the description. The
   * other languages have no official slogan: their text is left as it comes. */
  const withOfficialSlogan = (source: string, text: string, code: string): { text: string; placed: boolean } => {
    const to = sloganLangOf(code);
    return to ? officialSloganTranslation(source, text, to) : { text, placed: true };
  };
  /** The rule of the order to Gemini, only for the two languages with an official slogan */
  const sloganRule = (code: string): string => {
    const to = sloganLangOf(code);
    return to
      ? ` The channel's slogan is never translated freely: wherever a line has it ("${CHANNEL_SLOGAN[to === 'en' ? 'es' : 'en']}"), write exactly "${CHANNEL_SLOGAN[to]}" (only the first or the second sentence of it when the line has only that one).`
      : '';
  };

  /** Makes sure every sentence has its translation (only the missing ones are asked). */
  const ensureTranslation = async (
    doc: any,
    lang: LangVersionDef,
    base: BaseTiming,
    job: LangJob,
    forVoice = false
  ): Promise<Record<string, string>> => {
    const wanted = new Map<string, string>();
    for (const s of base.sentences) if (!wanted.has(s.key)) wanted.set(s.key, s.text);
    let cache = readCache(doc.id, lang.code);
    const missingKeys = () => Array.from(wanted.keys()).filter((k) => !normText(cache.sentences[k] || ''));
    // Translations made before the slogan rule are put right without asking Gemini again, but never under a voice of
    // this montage when only the subtitles are asked for: they would say one thing and the voice another, and lose its
    // clock. The page warns about that voice, and making it again puts both right (only those takes are recorded).
    if (forVoice || !cache.voiceCues || cache.voiceCues.baseMtimeMs !== base.mtimeMs) {
      const changed = Array.from(wanted, ([k, src]) => [k, withOfficialSlogan(src, cache.sentences[k] || '', lang.code).text]).filter(
        ([k, t]) => t !== (cache.sentences[k] || '')
      );
      if (changed.length > 0) {
        cache = patchCache(doc.id, lang.code, (c) => {
          for (const [k, t] of changed) c.sentences[k] = t;
        });
      }
    }
    const totalMissing = missingKeys().length;
    if (totalMissing === 0) return cache.sentences;
    job.total = totalMissing;
    job.done = 0;
    for (let round = 0; round < 3; round++) {
      const pending = missingKeys();
      if (pending.length === 0) break;
      const batches: string[][] = [];
      let cur: string[] = [];
      let chars = 0;
      for (const k of pending) {
        const len = (wanted.get(k) || '').length;
        if (cur.length >= 60 || (cur.length > 0 && chars + len > 6000)) {
          batches.push(cur);
          cur = [];
          chars = 0;
        }
        cur.push(k);
        chars += len;
      }
      if (cur.length > 0) batches.push(cur);
      for (let b = 0; b < batches.length; b++) {
        if (job.cancel) throw new Error('Cancelado.');
        const keys = batches[b];
        job.step = `Traduciendo a ${lang.name} (${totalMissing - missingKeys().length}/${totalMissing} frases)…`;
        const prompt = translatePrompt(
          lang,
          String(doc.title || doc.topic || ''),
          keys.map((k) => wanted.get(k) || ''),
          sourceLanguageName(doc)
        );
        const outcome = await askGeminiQueued(prompt, 300000, doc.id);
        if (!outcome.ok || !String(outcome.response || '').trim()) {
          // The whole round fails when Gemini cannot be reached at all; a batch that came back short is asked again
          if (round === 2 || /sesi[oó]n|login|wrong_browser|Timeout/i.test(String(outcome.error || ''))) {
            throw new Error(outcome.error || 'Gemini Web no respondió a la traducción.');
          }
          continue;
        }
        const got = parseMarked(String(outcome.response));
        // A translation far shorter than its Spanish line is a cut answer (Korean got "15" for a 250-character
        // sentence, German stopped at "süd"): asked again in the next round; the last round keeps it with a warning
        // (shares measured on Video 33: zh/ja ≥ 0.19, ko ≥ 0.29, ar/hi ≥ 0.55, the rest ≥ 0.65)
        const minShare = lang.cjk ? 0.1 : lang.code === 'ko' ? 0.15 : COMPACT_SCRIPT_LANGS.has(lang.code) ? 0.35 : 0.5;
        cache = patchCache(doc.id, lang.code, (c) => {
          keys.forEach((k, i) => {
            const t = got.get(i + 1);
            if (!t) return;
            const src = wanted.get(k) || '';
            if (src.length >= 25 && t.length < src.length * minShare) {
              console.warn(
                `[LangVersions] ${lang.code}: traducción demasiado corta (${t.length} de ${src.length} caracteres)${round < 2 ? ', se pide otra vez' : ', se queda (última vuelta)'}: «${t.slice(0, 60)}»`
              );
              if (round < 2) return;
            }
            const official = withOfficialSlogan(src, t, lang.code);
            if (!official.placed) {
              console.warn(
                `[LangVersions] ${lang.code}: la traducción no trae el eslogan del canal${round < 2 ? ', se pide otra vez' : ', se queda (última vuelta)'}: «${t.slice(0, 80)}»`
              );
              if (round < 2) return;
            }
            c.sentences[k] = official.text;
          });
        });
        job.done = totalMissing - missingKeys().length;
      }
    }
    const left = missingKeys().length;
    if (left > 0) {
      throw new Error(`Gemini dejó ${left} frase(s) sin traducir. Vuelve a pulsar: solo se piden las que faltan.`);
    }
    return cache.sentences;
  };

  // -- jobs ------------------------------------------------------------------------------------------------

  const startJob = (key: string, total: number, run: (job: LangJob) => Promise<void>): LangJob => {
    const existing = jobs.get(key);
    if (existing && (existing.status === 'running' || existing.status === 'queued')) return existing;
    const job: LangJob = { status: 'running', step: 'Preparando…', done: 0, total, startedAt: Date.now() };
    jobs.set(key, job);
    run(job)
      .then(() => {
        job.status = 'done';
        job.finishedAt = Date.now();
      })
      .catch((e: any) => {
        job.status = job.cancel ? 'cancelled' : 'error';
        job.error = String(e?.message || e || 'Error').slice(0, 500);
        job.finishedAt = Date.now();
        console.warn(`[LangVersions] ${key}: ${job.error}`);
      });
    return job;
  };

  const runSrt = async (doc: any, lang: LangVersionDef, job: LangJob) => {
    const { base, error } = loadBase(doc);
    if (!base) throw new Error(error);
    const translations = await ensureTranslation(doc, lang, base, job);
    job.total = base.sentences.length;
    job.step = 'Escribiendo el .srt…';
    let cues = buildTranslatedCues(base.sentences, translations, Boolean(lang.cjk));
    // Once the voice of this language exists, the captions follow it (12/07/2026) while their texts and the
    // montage are still the ones it was made from; otherwise they keep the Spanish times until the voice is made
    const timed = readCache(doc.id, lang.code).voiceCues;
    const timedToVoice = Boolean(
      timed &&
        timed.baseMtimeMs === base.mtimeMs &&
        timed.cues.length === cues.length &&
        timed.cues.every((c, i) => c.text === cues[i].text)
    );
    if (timedToVoice && timed) cues = timed.cues;
    const root = docRoot(doc);
    writeFileWhole(outFile(root, lang, 'srt'), serializeSrtCues(shownCues(lang, cues)));
    patchCache(doc.id, lang.code, (c) => {
      c.srt = { cues: cues.length, baseFile: base.fileName, baseMtimeMs: base.mtimeMs, at: Date.now(), timedToVoice };
    });
    job.done = job.total;
    const sloganNote = trackSloganWarning(doc, lang, base);
    job.step = `Listo: ${cues.length} subtítulos con los tiempos ${base.fromMontage ? 'del montaje actual' : `de ${base.fileName}`}.${sloganNote ? ` ⚠️ ${sloganNote}` : ''}`;
  };

  /** Length of the finished video, when its file is on this Mac (never asks iCloud for a file it has evicted) */
  const probeFinalVideoSec = async (root: string): Promise<number> => {
    try {
      const dir = path.join(root, '06_Video_Final');
      const files = fs
        .readdirSync(dir)
        .filter((n) => /\.(mp4|mov)$/i.test(n) && !n.startsWith('.') && !/9x16/i.test(n))
        .map((n) => ({ f: path.join(dir, n), st: statOrNull(path.join(dir, n)) }))
        .filter((x) => x.st && x.st.size > 1e6 && x.st.blocks * 512 >= x.st.size * 0.9)
        .sort((a, b) => (b.st!.mtimeMs || 0) - (a.st!.mtimeMs || 0));
      if (files.length === 0) return 0;
      const stderr = await new Promise<string>((resolve) => {
        execFile(deps.ffmpegPath(), ['-hide_banner', '-i', files[0].f], { timeout: 20000 }, (_e, _o, se) => resolve(String(se || '')));
      });
      const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
    } catch {
      return 0;
    }
  };

  const changeTempo = async (pcm: Int16Array, tempo: number): Promise<Int16Array> => {
    const tmpIn = path.join(os.tmpdir(), `huellas_lang_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.wav`);
    try {
      fs.writeFileSync(tmpIn, pcmToWavBuffer(pcm));
      const out = await execFileBuffer(
        deps.ffmpegPath(),
        ['-loglevel', 'error', '-i', tmpIn, '-filter:a', `atempo=${tempo.toFixed(4)}`, '-ar', String(SR), '-ac', '1', '-f', 's16le', '-'],
        { maxBuffer: 512 * 1024 * 1024, timeout: 600000 }
      );
      const n = out.length >> 1;
      const res = new Int16Array(n);
      for (let i = 0; i < n; i++) res[i] = out.readInt16LE(i * 2);
      return res;
    } finally {
      try {
        fs.unlinkSync(tmpIn);
      } catch {}
    }
  };

  // -- the full mix ----------------------------------------------------------------------------------------

  // (12/13/2026: longer limits so a Mac under heavy load finishes instead of cutting the work)
  const runFfmpegText = (args: string[], timeoutMs = 1800000) =>
    new Promise<{ ok: boolean; stderr: string }>((resolve) => {
      execFile(deps.ffmpegPath(), args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, _so, se) =>
        resolve({ ok: !err, stderr: String(se || err?.message || '') })
      );
    });
  /** Integrated loudness (LUFS) of what a filter chain gives; NaN when it could not be measured */
  const measureLufs = async (inputArgs: string[], graph: string, outLabel: string): Promise<number> => {
    const r = await runFfmpegText(['-hide_banner', '-nostats', ...inputArgs, '-filter_complex', `${graph};[${outLabel}]ebur128[m_out]`, '-map', '[m_out]', '-f', 'null', '-']);
    const m = r.stderr.slice(r.stderr.lastIndexOf('Summary:')).match(/I:\s*(-?\d+(?:\.\d+)?) LUFS/);
    return m ? Number(m[1]) : NaN;
  };
  const STEREO = 'aresample=44100,aformat=sample_fmts=fltp,pan=stereo|FL=FL+FC|FR=FR+FC';
  const spanishVoiceFile = (root: string, usedByExport = ''): string => {
    for (const f of [usedByExport, path.join(root, '02_Audio', 'Voz_Narrativa.mp3'), path.join(root, 'Audio', 'Voz_Narrativa.mp3')]) {
      if (!f) continue;
      const st = statOrNull(f);
      // (a file iCloud has taken off this Mac is not asked for)
      if (st && st.size > 20000 && st.blocks * 512 >= st.size * 0.9) return f;
    }
    return '';
  };
  /** Why this documentary has no usable music-and-effects track ('' = it has one) */
  const baseStemProblem = (docId: string, base: BaseTiming | null): string => {
    const stem = readLangBaseStem(deps.dataDir, docId);
    if (!stem) {
      return 'Todavía no están guardados la música y los efectos de este montaje sin la voz en español. Pulsa «Crear audio completo» en el idioma: se preparan solos (unos minutos, sin exportar el video) y después se mezcla la voz.';
    }
    // The montage's own clock: the music and effects belong to it only if they were made from that same montage
    if (base?.fromMontage) {
      if (stem.info.montageSig && stem.info.montageSig === base.sig) return '';
      return 'El montaje cambió desde que se prepararon la música y los efectos sin voz (clips, música, voz, Intro / Outro o gancho). Pulsa «Crear audio completo» en el idioma: se preparan de nuevo solos (unos minutos) y después se mezcla la voz.';
    }
    // Subtitulos.srt is written when an export starts and this track when it ends: an older track is another export's
    if (base && stem.info.at < base.mtimeMs - 5000) {
      return 'La música y los efectos guardados son de una exportación anterior a los subtítulos actuales. Pulsa «Crear audio completo» en el idioma: se preparan de nuevo solos (unos minutos) y después se mezcla la voz.';
    }
    return '';
  };

  /**
   * The translated voice (already on the finished video's clock) over the documentary's own music and effects,
   * as loud against them as the Spanish voice is in the video, and the whole at -14 LUFS like the export.
   */
  const buildFullMix = async (doc: any, lang: LangVersionDef, root: string, base: BaseTiming, voiceWav: string, totalSec: number, job: LangJob): Promise<string> => {
    const problem = baseStemProblem(doc.id, base);
    const dest = mixOutFile(root, lang);
    if (problem) {
      // An older mix would no longer match the voice just made
      try {
        fs.unlinkSync(dest);
      } catch {}
      patchCache(doc.id, lang.code, (c) => {
        c.mix = { at: Date.now(), missing: problem };
      });
      return problem;
    }
    const stem = readLangBaseStem(deps.dataDir, doc.id)!;
    await waitForLoad(job);
    job.step = 'Mezclando la voz con la música y los efectos del video…';
    // 1. How loud the Spanish voice is inside the video's mix (before the export's final gain)
    const esFile = spanishVoiceFile(root, String(stem.info.voiceFile || ''));
    let target = -14.5;
    if (esFile) {
      const esLufs = await measureLufs(
        ['-i', esFile],
        `[0:a]${STEREO},volume=${stem.info.voiceGain.toFixed(4)},alimiter=limit=0.89:attack=3:release=150:level=disabled[es]`,
        'es'
      );
      if (Number.isFinite(esLufs) && esLufs > -40) target = esLufs;
    }
    const trLufs = await measureLufs(['-i', voiceWav], `[0:a]${STEREO}[tr]`, 'tr');
    const voiceGainDb = Number.isFinite(trLufs) && trLufs > -50 ? Math.max(-12, Math.min(18, target - trLufs)) : 0;
    // 2. The same sum the exporter makes: parts → limiter → the export's gain; the gancho's own sound in front
    const hookMs = Math.round(stem.info.hookSec * 1000);
    const inputs = ['-i', stem.stemFile, '-i', voiceWav, ...(stem.hookStemFile ? ['-i', stem.hookStemFile] : [])];
    const fmt = 'aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo';
    const parts = [
      `[0:a]${fmt}${hookMs > 0 ? `,adelay=${hookMs}|${hookMs}` : ''}[st]`,
      `[1:a]${STEREO},volume=${voiceGainDb.toFixed(2)}dB,alimiter=limit=0.89:attack=3:release=150:level=disabled[vo]`,
      `[st][vo]amix=inputs=2:duration=longest:dropout_transition=2:normalize=0,alimiter=limit=${STANDARD_PEAK_LIMITER_LINEAR}:attack=3:release=100:level=disabled:latency=1,volume=${stem.info.finalGainDb.toFixed(2)}dB[doc]`,
    ];
    if (stem.hookStemFile) {
      parts.push(`[2:a]${fmt}[hk]`, `[doc][hk]amix=inputs=2:duration=longest:dropout_transition=2:normalize=0[pre]`);
    } else {
      parts.push(`[doc]anull[pre]`);
    }
    const graph = parts.join(';');
    const mixLufs = await measureLufs(inputs, graph, 'pre');
    const finalGainDb = Number.isFinite(mixLufs) && mixLufs > -60 ? Math.max(-12, Math.min(12, -14 - mixLufs)) : 0;
    const tmpMp3 = path.join(os.tmpdir(), `huellas_lang_mix_${process.pid}_${Date.now()}.mp3`);
    try {
      const r = await runFfmpegText([
        '-hide_banner', '-loglevel', 'error', '-y', ...inputs,
        '-filter_complex',
        `${graph};[pre]volume=${finalGainDb.toFixed(2)}dB,alimiter=limit=0.841:attack=3:release=100:level=disabled:latency=1,apad=whole_dur=${totalSec.toFixed(3)},atrim=0:${totalSec.toFixed(3)},asetpts=N/SR/TB[out]`,
        '-map', '[out]', '-ar', '44100', '-ac', '2', '-codec:a', 'libmp3lame', '-b:a', '256k', tmpMp3,
      ]);
      if (!r.ok || !fs.existsSync(tmpMp3)) throw new Error(`No se pudo crear la mezcla completa: ${r.stderr.slice(-300)}`);
      writeFileWhole(dest, fs.readFileSync(tmpMp3));
    } finally {
      try {
        fs.unlinkSync(tmpMp3);
      } catch {}
    }
    patchCache(doc.id, lang.code, (c) => {
      c.mix = {
        at: Date.now(),
        stemAt: stem.info.at,
        voiceGainDb: Number(voiceGainDb.toFixed(2)),
        finalGainDb: Number(finalGainDb.toFixed(2)),
        withHook: Boolean(stem.hookStemFile),
      };
    });
    return '';
  };

  /** The recordings a language's voice needs: each one a block of consecutive paragraphs, with its kept take */
  const voiceBlocksFor = (
    docId: string,
    lang: LangVersionDef,
    segments: VoiceSegment[],
    translations: Record<string, string>,
    voice: string,
    style: string,
    speed: string
  ) => {
    const ttsDir = path.join(docWorkDir(docId), `${lang.code}_tts`);
    const spoken = segments
      .map((seg) => ({
        seg,
        start: seg.start,
        end: seg.end,
        text: seg.sentences
          .map((s) => normText(translations[s.key] || ''))
          .filter(Boolean)
          .join(lang.cjk ? '' : ' '),
      }))
      .filter((x) => x.text);
    return buildVoiceBlocks(spoken).map((parts) => {
      const text = parts.map((p) => p.text).join('\n\n');
      // (a block of one paragraph keeps the name its take had before blocks existed)
      const keyParts = parts.length > 1 ? [lang.code, voice, style, speed, 'bloque', text] : [lang.code, voice, style, speed, text];
      return { parts, text, takeFile: path.join(ttsDir, `${sha1(keyParts.join('|')).slice(0, 24)}.wav`) };
    });
  };
  const takeIsKept = (file: string) => (statOrNull(file)?.size || 0) >= 2000;

  /** A small text file of the documentary's folder, read once while it does not change ('' = not there, or macOS keeps
   *  it only in iCloud: it is never asked back just to look at it) */
  const smallTexts = new Map<string, { mtimeMs: number; size: number; text: string }>();
  const localText = (file: string): string => {
    const st = statOrNull(file);
    if (!st || st.size === 0 || st.size > 2_000_000 || st.blocks * 512 < st.size * 0.9) return '';
    const kept = smallTexts.get(file);
    if (kept && kept.mtimeMs === st.mtimeMs && kept.size === st.size) return kept.text;
    try {
      const text = fs.readFileSync(file, 'utf8');
      smallTexts.set(file, { mtimeMs: st.mtimeMs, size: st.size, text });
      return text;
    } catch {
      return '';
    }
  };
  /**
   * The channel's slogan in the track of a language that has an official one (12/25/2026: 18 of the 22 English dubs made
   * until then said «leaves a mark»): what its voice was recorded with, its .srt, its description and, when those are
   * right, what the recogniser heard in the takes that carry it. '' = nothing to say. It only warns: no file is changed.
   */
  const trackSloganWarning = (doc: any, lang: LangVersionDef, base: BaseTiming | null): string => {
    const code = sloganLangOf(lang.code);
    if (!code) return '';
    const root = docRoot(doc);
    const cache = readCache(doc.id, lang.code);
    const voiceIsThere = Boolean(root && cache.voiceCues && statOrNull(outFile(root, lang, 'voice')));
    const srt = root ? localText(outFile(root, lang, 'srt')) : '';
    const o = {
      lang: code,
      voice: voiceIsThere ? cache.voiceCues!.cues.map((c) => c.text).join(' ') : '',
      subtitles: srt ? parseSrtCues(srt).map((c) => c.text).join(' ') : '',
      description: cache.seo?.description || '',
      expected: Boolean(base && hasSlogan(base.sentences.map((s) => s.text).join(' '))),
    };
    const inText = sloganWarning(o);
    if (inText) return `${inText} Se corrige al volver a crear esa pieza (en el audio, solo se graban otra vez los trozos que lo llevan).`;
    if (!voiceIsThere || !base) return '';
    const heard = voiceBlocksFor(
      doc.id,
      lang,
      buildVoiceSegments(base.sentences),
      cache.sentences,
      String(doc.selectedVoice || 'Charon'),
      String(doc.selectedStyle || 'dramatic'),
      String(doc.selectedSpeed || 'medium')
    )
      .filter((b) => hasSlogan(b.text))
      .flatMap((b) => {
        try {
          return (JSON.parse(localText(`${b.takeFile}.palabras.json`))?.words || []).map((w: any) => String(w?.w || ''));
        } catch {
          return [];
        }
      });
    return sloganWarning({ ...o, heard });
  };

  /**
   * The words the recogniser hears in a take (its Vosk model for the language), with their times; null when the
   * language has no model or the recogniser fails (the cut then goes by the silences). Kept beside the take.
   */
  const heardWordsFor = async (takeFile: string, whole: Int16Array, lang: LangVersionDef): Promise<HeardWord[] | null> => {
    const model = VOSK_MODEL_BY_LANG[lang.code];
    if (!model) return null;
    const runtime = path.join(os.homedir(), '.huellas-runtime');
    const modelDir = path.join(runtime, 'models', model);
    const python = path.join(runtime, 'aligner-venv', 'bin', 'python');
    const script = path.join(process.cwd(), 'scripts', 'vosk_words.py');
    if (!fs.existsSync(modelDir) || !fs.existsSync(python) || !fs.existsSync(script)) return null;
    const cacheFile = `${takeFile}.palabras.json`;
    try {
      const kept = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (kept && kept.samples === whole.length && Array.isArray(kept.words)) return kept.words as HeardWord[];
    } catch {}
    const tmp = path.join(os.tmpdir(), `huellas_vosk_${process.pid}_${Date.now()}.wav`);
    try {
      fs.writeFileSync(tmp, pcmToWavBuffer(whole, SR));
      const outText = await new Promise<string>((resolve, reject) =>
        execFile(
          python,
          ['-I', script, '--audio', tmp, '--model-dir', modelDir, '--ffmpeg', deps.ffmpegPath()],
          // (the Vietnamese and Filipino models listen at about the take's own length: 10 minutes of room)
          { timeout: 600000, maxBuffer: 64 * 1024 * 1024 },
          (err, stdout) => (err ? reject(err) : resolve(String(stdout || '')))
        )
      );
      const words = (JSON.parse(outText)?.words || []) as HeardWord[];
      fs.writeFileSync(cacheFile, JSON.stringify({ samples: whole.length, words }), 'utf8');
      return words;
    } catch (e: any) {
      console.warn(`[LangVersions] El reconocedor de ${lang.name} no pudo escuchar la toma; se corta por los silencios:`, String(e?.message || e).slice(0, 200));
      return null;
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  };

  // Voices recorded at once (12/13/2026: the voice keys allow 1,000 calls a minute, so two languages record side
  // by side, each one asking for up to TAKES_AT_ONCE takes in parallel; the cutting and mixing stays on this Mac)
  const VOICE_LANGS_AT_ONCE = 2;
  const TAKES_AT_ONCE = 4;
  let voiceSlotsBusy = 0;
  const voiceSlotWaiters: Array<() => void> = [];
  const takeVoiceSlot = async () => {
    for (;;) {
      while (voiceSlotsBusy >= VOICE_LANGS_AT_ONCE) await new Promise<void>((r) => voiceSlotWaiters.push(r));
      if (voiceSlotsBusy === 0 || os.loadavg()[0] <= SECOND_VOICE_LOAD) break;
      await new Promise((r) => setTimeout(r, 15000));
    }
    voiceSlotsBusy++;
    let freed = false;
    return () => {
      if (freed) return;
      freed = true;
      voiceSlotsBusy--;
      voiceSlotWaiters.shift()?.();
    };
  };
  // The Mac's load (tasks wanting its 4 cores) is kept under MAX_LOAD: a voice waits before each heavy step while
  // the load is above it, and a second language only starts when it is below SECOND_VOICE_LOAD (12/13/2026: at a
  // load of ~700 the Arabic MP3 ran out of time). Other work on the Mac (exports, imports) is not held back here.
  const MAX_LOAD = 150;
  const SECOND_VOICE_LOAD = 100;
  const loadNow = () => os.loadavg()[0];
  const waitForLoad = async (job: LangJob, limit = MAX_LOAD) => {
    let said = '';
    while (!job.cancel && loadNow() > limit) {
      if (!said) said = job.step;
      job.step = `La Mac está muy cargada (carga ${Math.round(loadNow())}, tope ${limit}): espero a que baje…`;
      await new Promise((r) => setTimeout(r, 15000));
    }
    if (said) job.step = said;
  };

  /**
   * Paragraphs that do not fit their room in the video even at the fastest tempo (spoken Japanese runs longer than
   * the Spanish and pushed one paragraph 7 s late, 12/07/2026): Gemini shortens their sentences to the share that
   * fits. Returns how many sentences changed (0 = none, or Gemini could not).
   */
  const shortenOverflowing = async (
    doc: any,
    lang: LangVersionDef,
    over: Array<{ seg: VoiceSegment; share: number }>,
    job: LangJob
  ): Promise<number> => {
    let cache = readCache(doc.id, lang.code);
    const shortened = cache.shortened || {};
    const lines: Array<{ key: string; source: string; text: string; share: number }> = [];
    for (const o of over) {
      for (const se of o.seg.sentences) {
        const text = cache.sentences[se.key];
        // (the channel's slogan is said whole, never shorter)
        if (sloganLangOf(lang.code) && isOnlySlogan(se.text)) continue;
        if (text && (shortened[se.key] || 0) < 2 && !lines.some((l) => l.key === se.key)) lines.push({ key: se.key, source: se.text, text, share: o.share });
      }
    }
    if (lines.length === 0) return 0;
    job.step = `${lines.length} frase(s) en ${lang.name} no caben en su sitio del video: Gemini las acorta…`;
    const prompt = oneLine([
      `You edit the ${lang.english} voice-over of the history documentary "${String(doc.title || doc.topic || '')}". The numbered lines below are read aloud over the video and take too long to say.`,
      `Rewrite each line SHORTER so it takes about the percentage of its current length shown in its brackets, keeping its meaning, names, dates and figures; natural ${lang.english} narration, never a summary of several lines.`,
      `Answer ONLY with the shortened lines, each one after its own marker exactly as given ([[1]], [[2]], ...), in the same order: no notes, no titles, no markdown.`,
      `LINES:`,
      ...lines.map((l, i) => `[[${i + 1}]] (${Math.round(l.share * 100)}%) ${l.text}`),
    ]);
    const outcome = await askGeminiQueued(prompt, 300000, doc.id);
    if (!outcome.ok || !String(outcome.response || '').trim()) {
      console.warn(`[LangVersions] ${lang.code}: no se pudieron acortar las frases (${outcome.error || 'sin respuesta'}).`);
      return 0;
    }
    const got = parseMarked(String(outcome.response));
    let changed = 0;
    cache = patchCache(doc.id, lang.code, (c) => {
      c.shortened = c.shortened || {};
      lines.forEach((l, i) => {
        const official = withOfficialSlogan(l.source, normText((got.get(i + 1) || '').replace(/^\(\s*\d+\s*%\s*\)\s*/, '')), lang.code);
        const t = official.text;
        // Shorter, but not a stub (nor without the slogan it had)
        if (!t || !official.placed || t.length >= l.text.length || t.length < l.text.length * 0.4) return;
        c.sentences[l.key] = t;
        c.shortened![l.key] = (c.shortened![l.key] || 0) + 1;
        changed++;
      });
    });
    console.log(`[LangVersions] ${lang.code}: ${changed} de ${lines.length} frase(s) acortadas para caber en el video.`);
    return changed;
  };

  const runVoice = async (doc: any, lang: LangVersionDef, job: LangJob, shortenPass = 0, preview = false): Promise<void> => {
    const { base, error } = loadBase(doc);
    if (!base) throw new Error(error);
    const translations = await ensureTranslation(doc, lang, base, job, !preview);
    const segments = buildVoiceSegments(base.sentences);
    const root = docRoot(doc);
    const ttsDir = path.join(docWorkDir(doc.id), `${lang.code}_tts`);
    fs.mkdirSync(ttsDir, { recursive: true });
    const voice = String(doc.selectedVoice || 'Charon');
    const style = String(doc.selectedStyle || 'dramatic');
    const speed = String(doc.selectedSpeed || 'medium');
    const blocks = voiceBlocksFor(doc.id, lang, segments, translations, voice, style, speed);
    job.total = blocks.length;
    job.done = 0;

    const takes: Array<{
      pcm: Int16Array;
      seg: VoiceSegment;
      t0: number;
      level: number;
      cues: Array<{ text: string; t0: number; t1: number }>;
      /** The recording it was cut from, and its letters (for planPaceEvening) */
      take: number;
      chars: number;
    }> = [];
    let cutsMade = 0;
    let cutsMissed = 0;
    let cutsByWords = 0;
    job.step = 'Esperando a que termine otra voz…';
    const release = await takeVoiceSlot();
    try {
      // The missing takes are asked for first, TAKES_AT_ONCE at a time; the loop below then finds them kept and
      // cuts and places them one after another, as before
      const missing = preview ? [] : blocks.filter((b) => !takeIsKept(b.takeFile));
      if (missing.length) {
        let next = 0;
        let recorded = 0;
        let firstError: any = null;
        job.step = `Grabando la voz en ${lang.name}: ${missing.length} grabaciones, ${Math.min(TAKES_AT_ONCE, missing.length)} a la vez…`;
        const worker = async () => {
          while (!job.cancel && !firstError && next < missing.length) {
            const block = missing[next++];
            try {
              const esWords = block.parts.reduce((n, p) => n + p.seg.sentences.reduce((k, s) => k + wordCount(s.text), 0), 0);
              const result = await deps.synthesize({
                text: block.text,
                voice,
                style,
                speed,
                language: lang.code,
                languageInstruction: lang.ttsInstruction,
                paceWordCount: Math.round(esWords * (block.parts.length > 1 ? 1.15 : 1)),
              });
              const tmp = `${block.takeFile}.${process.pid}.${next}.tmp`;
              fs.writeFileSync(tmp, result.buffer);
              fs.renameSync(tmp, block.takeFile);
              recorded++;
              job.step = `Grabando la voz en ${lang.name}: ${recorded} de ${missing.length} grabaciones listas (${TAKES_AT_ONCE} a la vez)…`;
            } catch (e) {
              firstError = firstError || e;
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(TAKES_AT_ONCE, missing.length) }, worker));
        if (job.cancel) throw new Error('Cancelado.');
        if (firstError) throw firstError;
      }
      for (let bi = 0; bi < blocks.length; bi++) {
        const block = blocks[bi];
        await waitForLoad(job);
        if (job.cancel) throw new Error('Cancelado.');
        const takeFile = block.takeFile;
        job.step = `Grabando la voz en ${lang.name}: grabación ${bi + 1} de ${blocks.length} (${block.parts.length} párrafo${block.parts.length === 1 ? '' : 's'})…`;
        if (!takeIsKept(takeFile)) {
          // (a preview never records: it says which recordings are missing)
          if (preview) throw new Error(`Prueba: falta la grabación ${bi + 1} de ${blocks.length}; la prueba solo usa las ya grabadas.`);
          const esWords = block.parts.reduce((n, p) => n + p.seg.sentences.reduce((k, s) => k + wordCount(s.text), 0), 0);
          const many = block.parts.length > 1;
          const result = await deps.synthesize({
            text: block.text,
            voice,
            style,
            speed,
            language: lang.code,
            languageInstruction: lang.ttsInstruction,
            // The check for a take recorded twice compares its length with the Spanish paragraphs' pace (with
            // room for the pauses between the paragraphs of a block)
            paceWordCount: Math.round(esWords * (many ? 1.15 : 1)),
          });
          const tmp = `${takeFile}.${process.pid}.tmp`;
          fs.writeFileSync(tmp, result.buffer);
          fs.renameSync(tmp, takeFile);
        }
        const read = readWavPcm(fs.readFileSync(takeFile));
        let pcm = read.pcm;
        if (read.sampleRate !== SR) {
          // (the narrator's engine answers at 24 kHz; anything else is brought to it)
          const tmpIn = `${takeFile}.rs.wav`;
          fs.writeFileSync(tmpIn, pcmToWavBuffer(pcm, read.sampleRate));
          try {
            const out = await execFileBuffer(deps.ffmpegPath(), ['-loglevel', 'error', '-i', tmpIn, '-ar', String(SR), '-ac', '1', '-f', 's16le', '-'], {
              maxBuffer: 512 * 1024 * 1024,
            });
            pcm = new Int16Array(out.length >> 1);
            for (let i = 0; i < pcm.length; i++) pcm[i] = out.readInt16LE(i * 2);
          } finally {
            try {
              fs.unlinkSync(tmpIn);
            } catch {}
          }
        }
        // The take is cut back into its sentences, and each one starts on the second its Spanish sentence starts
        // (12/07/2026: placed by paragraphs, the Italian voice of Video 33 ran up to 16 s ahead of its captions
        // inside a long paragraph). 1st, the words the recogniser heard (exact); then every sentence fitted to the
        // silences. A boundary with neither keeps those two sentences together.
        const whole = trimSilence(pcm, SR);
        const cjk = Boolean(lang.cjk);
        // (one loudness per recording: matching every sentence on its own made the level jump between them)
        const takeLevel = activeRms(whole);
        const flat = block.parts.flatMap((p) => p.seg.sentences.filter((s) => normText(translations[s.key] || '')));
        if (flat.length === 0) {
          job.done = bi + 1;
          continue;
        }
        const flatTexts = flat.map((s) => normText(translations[s.key] || ''));
        const heard = await heardWordsFor(takeFile, whole, lang);
        const anchors = heard ? anchorSentenceEnds(flatTexts, heard, cjk) : null;
        const lastOfPart = new Set(block.parts.slice(0, -1).map((p) => p.seg.sentences[p.seg.sentences.length - 1]?.key));
        const sentenceCuts = alignSentenceBoundaries(
          whole,
          SR,
          flatTexts.map((t) => t.length),
          flat.map((s, i) => i < flat.length - 1 && lastOfPart.has(s.key))
        );
        // The captions of each sentence (the same pieces the .srt shows) and where the voice moves from one to the next
        const cueTexts = flat.map((s) => buildTranslatedCues([s], translations, cjk).map((c) => c.text));
        const cueFirst: number[] = [];
        cueTexts.reduce((n, list) => (cueFirst.push(n), n + list.length), 0);
        const cueFlat = cueTexts.flat();
        // (Chinese, Japanese, Korean: the recogniser hears too little to place captions inside a sentence; they are
        // shared out by their letters within it)
        const cueBounds = heard && cueFlat.length > 1 && !cjk ? anchorSentenceEnds(cueFlat, heard, cjk) : null;
        // Every cut must leave pieces that last about what their letters say at this take's own pace (12/07/2026:
        // the Japanese recogniser hears little of the text, and a short heading like «1637年、パナマのポルトベロ。»
        // got its end matched 40 s later; it was placed as a 46 s sentence and pushed the rest up to 41 s late).
        // A heard cut that does not is replaced by the silences fit, then by the letters' estimate on the nearest
        // silence; with none of them, the two sentences stay together.
        const lens = flatTexts.map((t) => Math.max(1, t.length));
        const totalChars = lens.reduce((a, b) => a + b, 0);
        const perChar = whole.length / totalChars;
        const cutAt: Array<number | null> = [];
        let lastCut = 0;
        let charsSince = 0;
        let charsDone = 0;
        for (let k = 0; k < flat.length - 1; k++) {
          charsSince += lens[k];
          charsDone += lens[k];
          const restChars = totalChars - charsDone;
          const sane = (c: number | null): c is number => {
            if (c === null || c <= lastCut + SR * 0.3 || c >= whole.length - SR * 0.3) return false;
            const here = (c - lastCut) / (charsSince * perChar);
            const rest = (whole.length - c) / (restChars * perChar);
            return here >= 0.4 && here <= 2.6 && rest >= 0.4 && rest <= 2.6;
          };
          const heardAt = anchors ? anchors[k] : null;
          const byWords = heardAt !== null && heardAt !== undefined ? snapToSilence(whole, SR, heardAt) : null;
          const bySilences = sentenceCuts ? (sentenceCuts[k] ?? null) : null;
          const byLetters = snapToSilence(whole, SR, (lastCut + charsSince * perChar) / SR, 1.2);
          // How far a piece is from what its letters say (0 = exactly): the recogniser's cut wins while it is
          // within ×1.5 either way; otherwise the candidate closest to the letters (Japanese 12/07/2026: heard
          // cuts 15–25 s late passed the wide check and made 45 s "sentences")
          const off = (c: number) => Math.abs(Math.log((c - lastCut) / (charsSince * perChar)));
          // (only where the recogniser is matched letter by letter — Chinese, Japanese, Korean — and hears little:
          // in Italian, Portuguese or Arabic its cut was better than the letters', so the wide check stays)
          let cut: number | null = null;
          if (!cjk) cut = sane(byWords) ? byWords : sane(bySilences) ? bySilences : sane(byLetters) ? byLetters : null;
          else if (sane(byWords) && off(byWords) <= Math.log(1.5)) cut = byWords;
          else {
            const byLettersFar = snapToSilence(whole, SR, (lastCut + charsSince * perChar) / SR, 3);
            const cands = [byWords, bySilences, byLetters, byLettersFar].filter(sane);
            if (cands.length) cut = cands.reduce((a, b) => (off(b) < off(a) ? b : a));
          }
          if (cut === null) cutsMissed++;
          else {
            cutsMade++;
            if (cut === byWords) cutsByWords++;
            lastCut = cut;
            charsSince = 0;
          }
          cutAt.push(cut);
        }
        let groupStart = 0;
        let fromSample = 0;
        for (let k = 0; k < flat.length; k++) {
          const isLast = k === flat.length - 1;
          if (!isLast && cutAt[k] === null) continue;
          const toSample = isLast ? whole.length : (cutAt[k] as number);
          const span = whole.subarray(fromSample, toSample);
          const piece = trimSilence(span, SR);
          const pieceFrom = fromSample + Math.round((piece.byteOffset - span.byteOffset) / 2);
          const t0 = pieceFrom / SR;
          const t1 = (pieceFrom + piece.length) / SR;
          // Caption times inside the piece (seconds of the take): where the recogniser heard the voice move on,
          // and the ones it did not hear shared out by their letters between their known neighbours
          const cues: Array<{ text: string; t: number | null; w: number }> = [];
          for (let si = groupStart; si <= k; si++) {
            cueTexts[si].forEach((text, ci) => {
              const g = cueFirst[si] + ci;
              let t: number | null = null;
              if (si === groupStart && ci === 0) t = t0;
              else if (cueBounds && cueBounds[g - 1] !== null && cueBounds[g - 1] !== undefined) t = cueBounds[g - 1] as number;
              cues.push({ text, t: t !== null && t > t0 && t < t1 ? t : si === groupStart && ci === 0 ? t0 : null, w: Math.max(1, text.length) });
            });
          }
          for (let i = 1; i < cues.length; i++) {
            const prev = cues[i - 1].t as number;
            if (cues[i].t !== null && (cues[i].t as number) > prev + 0.2) continue;
            let j = i;
            while (j < cues.length && (cues[j].t === null || (cues[j].t as number) <= prev + 0.2)) j++;
            const endT = j < cues.length ? (cues[j].t as number) : t1;
            const totalW = cues.slice(i - 1, j).reduce((n, c) => n + c.w, 0);
            let acc = cues[i - 1].w;
            for (let q = i; q < j; q++) {
              cues[q].t = prev + ((endT - prev) * acc) / totalW;
              acc += cues[q].w;
            }
          }
          const group = flat.slice(groupStart, k + 1);
          takes.push({
            pcm: piece,
            seg: { idx: group[0].idx, start: group[0].start, end: group[group.length - 1].end, sentences: group },
            t0,
            level: takeLevel,
            cues: cues.map((c, i) => ({ text: c.text, t0: c.t as number, t1: i + 1 < cues.length ? (cues[i + 1].t as number) : t1 })),
            take: bi,
            chars: lens.slice(groupStart, k + 1).reduce((a, b) => a + b, 0),
          });
          groupStart = k + 1;
          fromSample = toSample;
        }
        job.done = bi + 1;
      }
    } finally {
      release();
    }
    if (takes.length === 0) throw new Error('No hay texto traducido que grabar.');

    job.step = 'Colocando cada tramo en su segundo del video…';
    // Same loudness for every recording (within ±6 dB of the middle one)
    const levels = takes.map((t) => t.level).filter((v) => v > 0).sort((a, b) => a - b);
    const midLevel = levels.length > 0 ? levels[Math.floor(levels.length / 2)] : 0;
    // The montage's own length when it is known (gancho included); otherwise the exported video's
    const videoSec = base.totalSec && base.totalSec > 0 ? base.totalSec : await probeFinalVideoSec(root);
    const lastEsEnd = takes.length > 0 ? takes[takes.length - 1].seg.end : 0;
    const endSec = videoSec > 0 ? Math.max(lastEsEnd, videoSec - 0.3) : lastEsEnd > 0 ? lastEsEnd + 1 : undefined;
    // One pace for the whole voice (planPaceEvening); what it leaves too long for its room is still played up to
    // 15% faster by the placement, as before
    const paceTempo = planPaceEvening(
      takes.map((t) => ({ take: t.take, at: t.t0 + t.pcm.length / SR / 2, chars: t.chars, voicedSec: voicedSeconds(t.pcm, SR) }))
    );
    const placeSegs = takes.map((t, i) => ({ start: t.seg.start, dur: t.pcm.length / SR / paceTempo[i] }));
    let plan = planVoicePlacement(placeSegs, { endSec });
    // Once per run: a paragraph whose sentences, even 15% faster and pushing one another inside it, still reach the
    // next paragraph more than 2 s late (or leave any sentence more than 5 s late) is shortened; the .srt follows
    // the new text, and the voice is made again (only the recordings whose text changed are asked again).
    // (12/07/2026: shortening every sentence that pushed the next one 2 s rewrote 27 Japanese sentences, a language
    // longer than Spanish; inside a paragraph the pauses absorb the pushes, as the user asked)
    if (shortenPass === 0) {
      const paraStart = new Set(segments.map((sg) => sg.sentences[0]?.key).filter(Boolean));
      const over: Array<{ seg: VoiceSegment; share: number }> = [];
      let from = 0;
      for (let i = 0; i < takes.length; i++) {
        const last = i + 1 >= takes.length || paraStart.has(takes[i + 1].seg.sentences[0]?.key);
        if (!last) continue;
        const group = takes.slice(from, i + 1);
        const plans = plan.slice(from, i + 1);
        const late =
          i + 1 < plan.length ? plan[i + 1].lateSec : plan[i].at + plan[i].outDur - (endSec ?? Infinity);
        const worst = Math.max(...plans.map((p) => p.lateSec));
        if (late > 2 || worst > 5) {
          const raw = group.reduce((n, t) => n + t.pcm.length / SR, 0);
          const excess = Math.max(late, worst, 0) * 1.15;
          const share = Math.max(0.6, Math.min(0.92, (raw - excess) / raw));
          for (const t of group) over.push({ seg: t.seg, share });
        }
        from = i + 1;
      }
      if (preview) {
        const lateList = plan.map((p) => p.lateSec);
        job.step =
          `Prueba: ${takes.length} frases; ${paceTempo.filter((x) => x !== 1).length} llevadas al ritmo medio (×${Math.min(...paceTempo).toFixed(2)}–×${Math.max(...paceTempo).toFixed(2)}), ` +
          `${plan.filter((p) => Math.abs(p.tempo - 1) > 0.012).length} aceleradas para caber, ` +
          `${lateList.filter((x) => x > 0.05).length} empujadas (máx. ${Math.max(...lateList).toFixed(2)} s), ` +
          `${new Set(over.map((o) => o.seg.idx)).size} frase(s) a acortar en ${over.length ? new Set(over.map((o) => o.share)).size : 0} párrafo(s); ` +
          `cortes ${cutsMade} hechos, ${cutsMissed} sin hacer (${cutsByWords} por palabras).`;
        console.log(`[LangVersions] ${lang.code} ${job.step}`);
        // (each sentence's place, for checking: next to the language's cache)
        try {
          fs.writeFileSync(
            path.join(docWorkDir(doc.id), `${lang.code}_prueba_colocacion.json`),
            JSON.stringify(
              takes.map((t, i) => ({
                i,
                es: Number(t.seg.start.toFixed(2)),
                esEnd: Number(t.seg.end.toFixed(2)),
                dur: Number((t.pcm.length / SR).toFixed(2)),
                at: Number(plan[i].at.toFixed(2)),
                tempo: Number(plan[i].tempo.toFixed(3)),
                pace: Number(paceTempo[i].toFixed(3)),
                late: Number(plan[i].lateSec.toFixed(2)),
                para: paraStart.has(t.seg.sentences[0]?.key),
                n: t.seg.sentences.length,
                chars: t.seg.sentences.reduce((m, x) => m + normText(translations[x.key] || '').length, 0),
                text: t.seg.sentences.map((x) => translations[x.key] || '').join(' ').slice(0, 80),
              })),
              null,
              1
            )
          );
        } catch {}
        return;
      }
      if (over.length > 0 && (await shortenOverflowing(doc, lang, over, job)) > 0) {
        await runSrt(doc, lang, { status: 'running', step: '', done: 0, total: 0, error: '', startedAt: Date.now() } as LangJob);
        return runVoice(doc, lang, job, 1);
      }
    }
    // A voice that, once shortened, still runs past the end of the video plays the sentences that do not fit
    // faster, step by step up to 30%, until it ends with the video (12/19/2026: the Arabic of the Video 35 ran 84 s
    // long at 15% and YouTube refused the track; the user asked to speed the voice up a little)
    if (videoSec > 0) {
      const overEnd = () => plan[plan.length - 1].at + plan[plan.length - 1].outDur - videoSec;
      for (const maxTempo of [1.2, 1.25, 1.3]) {
        if (overEnd() <= 0.5) break;
        plan = planVoicePlacement(placeSegs, { endSec, maxTempo });
        console.log(`[LangVersions] ${lang.code}: la voz no cabía en el video; frases hasta ×${maxTempo} (sobran ${Math.max(0, overEnd()).toFixed(1)} s).`);
      }
    }
    const lastEnd = plan[plan.length - 1].at + plan[plan.length - 1].outDur;
    // Exactly the video's length (YouTube lines the track up with the picture: the Portuguese one ran 3 s longer,
    // 12/07/2026); longer only when the last words would be cut, and then by a breath
    const totalSec = videoSec > 0 ? (lastEnd <= videoSec ? videoSec : lastEnd + 0.15) : lastEnd + 0.5;
    const master = new Float32Array(Math.ceil(totalSec * SR));
    let spedUp = 0;
    let slowed = 0;
    let paceEvened = 0;
    let maxLate = 0;
    let pushed = 0;
    let pushedInChain = 0;
    // The captions on this voice's own clock
    const voiceCues: Cue[] = [];
    for (let i = 0; i < takes.length; i++) {
      const t = takes[i];
      const p = plan[i];
      let pcm = t.pcm;
      // (the pace of the whole voice and the squeeze into its room, in one change)
      const tempo = paceTempo[i] * p.tempo;
      if (Math.abs(tempo - 1) > 0.012) pcm = await changeTempo(pcm, tempo);
      if (Math.abs(p.tempo - 1) > 0.012) spedUp++;
      if (paceTempo[i] !== 1) paceEvened++;
      if (tempo < 0.988) slowed++;
      maxLate = Math.max(maxLate, p.lateSec);
      if (p.lateSec > 0.05) {
        pushed++;
        if (i > 0 && plan[i - 1].lateSec > 0.05) pushedInChain++;
      }
      const gain = midLevel > 0 && t.level > 0 ? Math.max(0.5, Math.min(2, midLevel / t.level)) : 1;
      const off = Math.round(p.at * SR);
      const fade = Math.round(SR * 0.012);
      for (let k = 0; k < pcm.length && off + k < master.length; k++) {
        let g = gain;
        if (k < fade) g *= k / fade;
        else if (pcm.length - k < fade) g *= (pcm.length - k) / fade;
        master[off + k] += (pcm[k] / 32768) * g;
      }
      const onClock = (sec: number) => Math.min(p.at + p.outDur, Math.max(p.at, p.at + (sec - t.t0) / tempo));
      for (const c of t.cues) {
        const start = onClock(c.t0);
        const end = onClock(c.t1);
        voiceCues.push({ start: Number(start.toFixed(3)), end: Number(Math.max(start + 0.3, end).toFixed(3)), text: c.text });
      }
    }
    // (a caption never runs into the next one)
    voiceCues.sort((a, b) => a.start - b.start);
    for (let i = 0; i + 1 < voiceCues.length; i++) {
      if (voiceCues[i].end > voiceCues[i + 1].start) voiceCues[i].end = Math.max(voiceCues[i].start + 0.1, voiceCues[i + 1].start);
    }
    // The whole track to -1.5 dBFS at its loudest point
    let peak = 0;
    for (let i = 0; i < master.length; i++) peak = Math.max(peak, Math.abs(master[i]));
    const norm = peak > 0 ? Math.min(4, 0.84 / peak) : 1;
    // Straight into the WAV bytes (a half-hour track is large: no second copy of it in memory)
    const wavBytes = Buffer.alloc(44 + master.length * 2);
    pcmToWavBuffer(new Int16Array(0)).copy(wavBytes, 0, 0, 44);
    wavBytes.writeUInt32LE(36 + master.length * 2, 4);
    wavBytes.writeUInt32LE(master.length * 2, 40);
    for (let i = 0; i < master.length; i++) {
      wavBytes.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(master[i] * norm * 32767))), 44 + i * 2);
    }

    await waitForLoad(job);
    job.step = 'Guardando el MP3…';
    let mixProblem = '';
    const tmpWav = path.join(os.tmpdir(), `huellas_lang_voice_${process.pid}_${Date.now()}.wav`);
    const tmpMp3 = `${tmpWav}.mp3`;
    try {
      fs.writeFileSync(tmpWav, wavBytes);
      await new Promise<void>((resolve, reject) => {
        execFile(
          deps.ffmpegPath(),
          ['-loglevel', 'error', '-y', '-i', tmpWav, '-ar', '44100', '-ac', '2', '-codec:a', 'libmp3lame', '-b:a', '192k', tmpMp3],
          { timeout: 1200000 },
          (err) => (err ? reject(new Error(`No se pudo crear el MP3: ${err.message}`)) : resolve())
        );
      });
      writeFileWhole(outFile(root, lang, 'voice'), fs.readFileSync(tmpMp3));
      // The audio for YouTube: this voice over the documentary's music and effects (when the export left them)
      try {
        mixProblem = await buildFullMix(doc, lang, root, base, tmpWav, master.length / SR, job);
      } catch (mixErr: any) {
        mixProblem = String(mixErr?.message || mixErr || 'No se pudo crear la mezcla completa.');
        patchCache(doc.id, lang.code, (c) => {
          c.mix = { at: Date.now(), missing: mixProblem };
        });
      }
    } finally {
      for (const f of [tmpWav, tmpMp3]) {
        try {
          fs.unlinkSync(f);
        } catch {}
      }
    }
    const savedVoiceOut = outFile(root, lang, 'voice');
    let savedVoiceSha256 = '';
    try {
      savedVoiceSha256 = fileSha256Hex(savedVoiceOut);
    } catch {}
    patchCache(doc.id, lang.code, (c) => {
      c.voice = {
        durationSec: Number(totalSec.toFixed(2)),
        segments: takes.length,
        recordings: blocks.length,
        cutsMade,
        cutsMissed,
        cutsByWords,
        spedUp,
        slowed,
        paceEvened,
        maxLateSec: Number(maxLate.toFixed(2)),
        pushed,
        pushedInChain,
        placedBy: 'sentence',
        videoDurationSec: Number(videoSec.toFixed(2)),
        baseFile: base.fileName,
        baseMtimeMs: base.mtimeMs,
        at: Date.now(),
        ...(savedVoiceSha256 ? { sha256: savedVoiceSha256 } : {}),
      };
    });
    // The .srt on this voice's clock: each caption shows while the narrator says it
    writeFileWhole(outFile(root, lang, 'srt'), serializeSrtCues(shownCues(lang, voiceCues)));
    patchCache(doc.id, lang.code, (c) => {
      c.voiceCues = { at: Date.now(), baseMtimeMs: base.mtimeMs, cues: voiceCues };
      c.srt = { cues: voiceCues.length, baseFile: base.fileName, baseMtimeMs: base.mtimeMs, at: Date.now(), timedToVoice: true };
    });
    job.done = job.total;
    job.step =
      `Listo: ${blocks.length} grabaciones en ${takes.length} frases, cada una en el segundo de su frase en español${spedUp > 0 ? `, ${spedUp} algo más rápidas para caber` : ''}${paceEvened > 0 ? `, ${paceEvened} llevadas al ritmo medio de la voz` : ''}${pushed > 0 ? `, ${pushed} empujadas un poco` : ''}. Subtítulos al ritmo de la voz. ` +
      (mixProblem ? 'Por ahora solo la voz: el audio completo saldrá cuando el video 16:9 se exporte otra vez.' : 'Audio completo con la música y los efectos guardado.');
    const sloganNote = trackSloganWarning(doc, lang, base);
    if (sloganNote) job.step += ` ⚠️ ${sloganNote}`;
  };

  // -- YouTube title and description ---------------------------------------------------------------------

  /** The Spanish title and description of the video, as Etapa 9 has them */
  const seoSource = (doc: any): { title: string; description: string; key: string } => {
    const firstLine = (raw: any) =>
      String(raw || '')
        .split(/\r?\n/)
        .map((l) => l.replace(/^[⠀\s]+|[⠀\s]+$/g, ''))
        .find(Boolean) || '';
    // With a YouTube A/B test the translated title is one of its pairs: the main title when it is one of them (the
    // user picks it in Etapa 9), else the first pair (12/16/2026)
    const abTitles = (Array.isArray(doc?.abTestPairs) ? doc.abTestPairs : [])
      .filter((p: any) => p && p.option && String(p.title || '').trim())
      .map((p: any) => normText(p.title));
    const mainTitle = normText(doc?.publishTitle || '');
    const title =
      (abTitles.length > 0 ? (abTitles.includes(mainTitle) ? mainTitle : abTitles[0]) : mainTitle) ||
      normText(firstLine(doc?.rawFacebookMetadata));
    // (without the membership closing: it is fixed text added to every language by itself, never translated, and
    // adding it to the original must not make the translations look out of date)
    const description = stripMemberFooter(String(doc?.rawYoutubeMetadata ?? doc?.rawMetadataText ?? '')).trim();
    return { title, description, key: sha1(`${title}\n${description}`) };
  };
  const isBlankLine = (l: string) => !l.replace(/[⠀\s]/g, '');
  /** The file of a language: its title, and its description closed with the membership invitation in that language */
  const seoFileText = (title: string, description: string, code: string) => `${title}\n\n${withMemberFooter(description, code)}\n`;
  const writeSeoFile = (doc: any, lang: LangVersionDef, title: string, description: string) => {
    const root = docRoot(doc);
    if (root) writeFileWhole(outFile(root, lang, 'seo'), seoFileText(title, description, lang.code));
  };
  /** A file written before the membership closing existed gets it (once: afterwards the link is in the file). */
  const refreshSeoFile = (doc: any, lang: LangVersionDef, kept: { title: string; description: string } | undefined) => {
    const root = docRoot(doc);
    if (!root || !kept) return;
    try {
      const f = outFile(root, lang, 'seo');
      if (fs.existsSync(f) && !fs.readFileSync(f, 'utf8').includes(MEMBER_JOIN_URL)) writeSeoFile(doc, lang, kept.title, kept.description);
    } catch {}
  };

  const runSeo = async (doc: any, lang: LangVersionDef, job: LangJob) => {
    const src = seoSource(doc);
    if (!src.title) throw new Error('El documental no tiene título de YouTube; elígelo primero en la Etapa 9.');
    if (!src.description) throw new Error('El documental no tiene descripción de YouTube; créala primero en la Etapa 9.');
    job.total = 2;
    job.step = `Traduciendo el título y la descripción a ${lang.name}…`;
    const descLines = src.description.split('\n');
    // The title is line 1; then every line of the description that has text (the blank ones keep their place)
    const wanted: string[] = [src.title, ...descLines.filter((l) => !isBlankLine(l)).map((l) => normText(l))];
    const prompt = oneLine([
      `You are a professional translator and YouTube editor. Translate into ${lang.english} the title and the description of the ${sourceLanguageName(doc)} history documentary "${String(doc.title || doc.topic || '')}" (the one of this chat), given below as numbered lines.`,
      `RULES: (1) Answer ONLY with the translations, each one after its own marker exactly as given ([[1]], [[2]], ...), in the same order, one marker per line: no notes, no headings of your own, no markdown.`,
      `(2) [[1]] is the video TITLE: a natural, compelling YouTube title in ${lang.english} with the same meaning and hook, at most 100 characters; if it ends with a label after a vertical bar (like "Documental Completo"), keep the bar and translate the label.`,
      `(3) The other lines are the description, line by line: never merge, split, drop or reorder lines. Natural, fluent ${lang.english}, as written by a native speaker.`,
      `(4) A line that starts with a time (like 00:00 or 1:02:30) is a chapter: keep the time exactly as it is and translate only the chapter title.`,
      `(5) A line of hashtags stays a line of hashtags: the same number of them and in the same order, each translated into ${lang.english}, each starting with # and written without spaces. #DocumentalEnEspañol (or #HistoryDocumentary) becomes the hashtag for "documentary in ${lang.english}", written in ${lang.english}, and stays first.`,
      `(6) ${properNamesRule(lang.english)} The channel name "Huellas de la Humanidad" stays in Spanish. Years, dates and figures in digits${lang.rtl ? ' (Western digits 0-9)' : ''}.${sloganRule(lang.code)}`,
      `LINES:`,
      ...wanted.map((t, i) => `[[${i + 1}]] ${t}`),
    ]);
    let got = new Map<number, string>();
    for (let round = 0; round < 2; round++) {
      if (job.cancel) throw new Error('Cancelado.');
      const outcome = await askGeminiQueued(prompt, 300000, doc.id);
      if (!outcome.ok || !String(outcome.response || '').trim()) {
        if (round === 1 || /sesi[oó]n|login|wrong_browser|Timeout/i.test(String(outcome.error || ''))) {
          throw new Error(outcome.error || 'Gemini Web no respondió a la traducción del título y la descripción.');
        }
        continue;
      }
      got = parseMarked(String(outcome.response));
      if (wanted.every((_, i) => got.get(i + 1))) break;
    }
    const missing = wanted.filter((_, i) => !got.get(i + 1)).length;
    if (missing > 0) throw new Error(`Gemini dejó ${missing} línea(s) del título o la descripción sin traducir. Vuelve a pulsar.`);
    job.done = 1;
    const title = String(got.get(1) || '');
    let n = 1;
    const description = descLines
      .map((l) => (isBlankLine(l) ? l : withOfficialSlogan(normText(l), String(got.get(++n) || ''), lang.code).text))
      .join('\n');
    patchCache(doc.id, lang.code, (c) => {
      c.seo = { source: src.key, title, description, at: Date.now() };
    });
    writeSeoFile(doc, lang, title, description);
    job.done = 2;
    job.step = 'Listo: título y descripción traducidos.';
  };

  // -- thumbnail -------------------------------------------------------------------------------------------

  const thumbSourceText = (doc: any) =>
    String(doc?.thumbnailTextOverlay || '')
      .split(/\r?\n/)
      .map((l: string) => normText(l))
      .filter(Boolean);

  const ensureThumbText = async (doc: any, lang: LangVersionDef, job: LangJob | null): Promise<string> => {
    const lines = thumbSourceText(doc);
    if (lines.length === 0) throw new Error('El documental no tiene «Texto en Pantalla» en la Etapa 3; escríbelo primero.');
    const source = lines.join('\n');
    const cached = readCache(doc.id, lang.code).thumb;
    if (cached && cached.source === source && normText(cached.text)) return cached.text;
    if (job) job.step = `Traduciendo el texto de la miniatura a ${lang.name}…`;
    const prompt = oneLine([
      `Translate into ${lang.english} the headline written on the YouTube thumbnail of the ${sourceLanguageName(doc)} history documentary "${String(doc.title || doc.topic || '')}".`,
      `It has ${lines.length} line(s) of big text. Keep exactly ${lines.length} line(s), as short and striking as the original (a thumbnail hook, never a full sentence, never more words than the original needs), in capital letters where the script has them. Proper names stay as they are usually written in ${lang.english}.`,
      properNamesRule(lang.english),
      `Answer ONLY with the lines, each one after its marker: ${lines.map((_, i) => `[[${i + 1}]]`).join(' ')}. No notes.`,
      `TEXT:`,
      ...lines.map((l, i) => `[[${i + 1}]] ${l}`),
    ]);
    const outcome = await askGeminiQueued(prompt, 180000, doc.id);
    if (!outcome.ok || !String(outcome.response || '').trim()) {
      throw new Error(outcome.error || 'Gemini Web no respondió a la traducción del texto de la miniatura.');
    }
    const got = parseMarked(String(outcome.response));
    const out = lines.map((_, i) => got.get(i + 1) || '').filter(Boolean);
    if (out.length !== lines.length) throw new Error('Gemini no devolvió todas las líneas del texto de la miniatura. Vuelve a pulsar.');
    const text = out.join('\n');
    patchCache(doc.id, lang.code, (c) => {
      c.thumb = { source, text };
    });
    return text;
  };

  /** The official (Spanish) thumbnail, small enough to hand to Gemini as the picture to edit */
  const officialThumbAsDataUrl = async (root: string, orientation: 'horizontal' | 'vertical'): Promise<string> => {
    const src = officialThumbFile(root, orientation);
    if (!fs.existsSync(src)) return '';
    const tmpOut = path.join(os.tmpdir(), `huellas_lang_thumb_${process.pid}_${Date.now()}.jpg`);
    try {
      await execFileBuffer('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '88', '-Z', '2048', src, '--out', tmpOut], {
        timeout: 120000,
      });
      const buf = fs.readFileSync(tmpOut);
      return buf.length > 5000 ? `data:image/jpeg;base64,${buf.toString('base64')}` : '';
    } catch {
      return '';
    } finally {
      try {
        fs.unlinkSync(tmpOut);
      } catch {}
    }
  };

  const officialThumbFile = (root: string, orientation: 'horizontal' | 'vertical') =>
    path.join(root, '03_Miniaturas', orientation === 'vertical' ? 'Miniatura_Vertical_9x16.png' : 'Miniatura_Horizontal_16x9.png');

  /**
   * The picture Gemini returned, enlarged to 8K, with the two branded corners copied from the official thumbnail
   * through a soft-edged mask: the logo and the badge end up identical to the Spanish one, with no second outline.
   * Returns null when it could not be done.
   */
  const composeWithOfficialCorners = async (
    raw: Buffer,
    officialFile: string,
    orientation: 'horizontal' | 'vertical',
    logoOnly = false,
    noCorners = false
  ): Promise<Buffer | null> => {
    const allRects = deps.thumbMarkRects ? deps.thumbMarkRects(orientation) : [];
    // Thumbnails made outside the app can have no badge and their headline where the badge would go: copying that
    // corner back would bring pieces of the Spanish headline over the translated one. Those keep only the logo.
    // With neither the app's logo nor its badge (headline in the top-left corner, own emblem: Ep. 03 La Habana,
    // 12/15/2026) no corner is copied: Gemini's picture is only enlarged to 8K.
    const rects = noCorners ? [] : logoOnly ? allRects.slice(0, 1) : allRects;
    if (!noCorners && !rects.length) return null;
    const [outW, outH] = orientation === 'vertical' ? [4320, 7680] : [7680, 4320];
    const tmpBase = path.join(os.tmpdir(), `huellas_lang_corner_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
    const tmpIn = `${tmpBase}_in`;
    const tmpMask = `${tmpBase}_mask.pgm`;
    const tmpOut = `${tmpBase}_out.png`;
    try {
      fs.writeFileSync(tmpIn, raw);
      // Same enlargement as the official thumbnail: fill the 8K frame, trim the few pixels of aspect difference
      const enlarge = `[0:v]scale=${outW}:${outH}:force_original_aspect_ratio=increase:flags=lanczos,crop=${outW}:${outH},setsar=1`;
      if (noCorners) {
        await execFileBuffer(
          deps.ffmpegPath(),
          ['-loglevel', 'error', '-y', '-i', tmpIn, '-filter_complex', `${enlarge},format=rgb24[out]`, '-map', '[out]', '-frames:v', '1', tmpOut],
          { timeout: 240000 }
        );
      } else {
        fs.writeFileSync(tmpMask, buildBrandCornerMaskPgm(rects, outW, outH).pgm);
        const filter = [
          `${enlarge},format=rgba[base]`,
          `[1:v]scale=${outW}:${outH}:flags=lanczos,setsar=1,format=rgba[off]`,
          `[2:v]scale=${outW}:${outH}:flags=bicubic,format=gray[mask]`,
          `[off][mask]alphamerge[offa]`,
          `[base][offa]overlay=format=rgb,format=rgb24[out]`,
        ].join(';');
        await execFileBuffer(
          deps.ffmpegPath(),
          ['-loglevel', 'error', '-y', '-i', tmpIn, '-i', officialFile, '-i', tmpMask, '-filter_complex', filter, '-map', '[out]', '-frames:v', '1', tmpOut],
          { timeout: 240000 }
        );
      }
      const out = fs.existsSync(tmpOut) ? fs.readFileSync(tmpOut) : null;
      return out && out.length > 1000 ? out : null;
    } catch (e: any) {
      console.warn('[LangVersions] No se pudieron copiar el logo y el sello de la miniatura oficial:', e?.message || e);
      return null;
    } finally {
      for (const f of [tmpIn, tmpMask, tmpOut]) {
        try {
          fs.unlinkSync(f);
        } catch {}
      }
    }
  };

  /**
   * iCloud keeps only the name of a file it has moved to the cloud ("dataless"): nothing can read it until it is
   * brought back. Asks iCloud for it and waits. True when the file's content is on this Mac.
   */
  const bringFromICloud = async (file: string, maxMs = 120000): Promise<boolean> => {
    const onDisk = () => {
      const st = statOrNull(file);
      return Boolean(st && st.size > 0 && st.blocks > 0);
    };
    if (onDisk()) return true;
    if (!statOrNull(file)) return false;
    try {
      execFile('/usr/bin/brctl', ['download', file], { timeout: 30000 }, () => {});
    } catch {}
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000));
      if (onDisk()) return true;
    }
    return false;
  };

  // The official thumbnail was saved without the logo and the badge (Etapa 3 logo switch off): no corner is copied
  // and Gemini is not told about marks. Thumbnails saved before the switch have no key and keep the old behaviour.
  const officialHasNoMarks = (doc: any, orientation: 'horizontal' | 'vertical'): boolean =>
    isOfficialThumbnailMarksOff(doc, orientation);

  const runThumbnail = async (doc: any, lang: LangVersionDef, orientation: 'horizontal' | 'vertical', job: LangJob) => {
    const root = docRoot(doc);
    if (!root) throw new Error('No se encontró la carpeta del documental en este Mac.');
    job.total = 3;
    job.step = 'Preparando la miniatura oficial…';
    const orientationLabel = orientation === 'vertical' ? 'vertical (9:16)' : 'horizontal (16:9)';
    const officialFile = officialThumbFile(root, orientation);
    if (!statOrNull(officialFile)) {
      throw new Error(`No está la miniatura oficial ${orientationLabel} en 03_Miniaturas. Créala primero en español.`);
    }
    if (!(statOrNull(officialFile)!.blocks > 0)) job.step = 'Bajando la miniatura oficial de iCloud…';
    if (!(await bringFromICloud(officialFile))) {
      throw new Error(
        `La miniatura oficial ${orientationLabel} está solo en iCloud y no terminó de bajar a la Mac. Comprueba la conexión y vuelve a pulsar el botón.`
      );
    }
    job.step = 'Preparando la miniatura oficial…';
    const baseDataUrl = await officialThumbAsDataUrl(root, orientation);
    if (!baseDataUrl) {
      throw new Error(`No se pudo leer la miniatura oficial ${orientationLabel} de 03_Miniaturas. Vuelve a crearla en español.`);
    }
    const text = await ensureThumbText(doc, lang, job);
    job.done = 1;
    const lines = text.split('\n').map((l) => normText(l)).filter(Boolean);
    const prompt = oneLine([
      `Edit the attached image and return the edited image. It is a YouTube thumbnail.`,
      doc?.langThumbNoCorners === true || officialHasNoMarks(doc, orientation)
        ? `Keep the picture exactly as it is: the same scene, composition, framing, people, objects, colours, lighting and any emblem or logo it shows, untouched.`
        : doc?.langThumbNoBadge === true
        ? `Keep the picture exactly as it is: the same scene, composition, framing, people, objects, colours and lighting, and also the small channel logo in the top-left corner, untouched.`
        : `Keep the picture exactly as it is: the same scene, composition, framing, people, objects, colours and lighting, and also the small channel logo in the top-left corner and the gold badge in the top-right corner, untouched.`,
      `Change ONLY the large headline text: replace it with this text in ${lang.english}, written exactly as given in ${lines.length} line(s), with the same lettering style, colour, size, effects and position as the original headline: ${lines.map((l) => `"${l}"`).join(' / ')}.`,
      lang.rtl ? `It is Arabic script: written right to left with correctly joined letters.` : `Spell every character exactly as given.`,
      `Do not add any other text, subtitles, watermarks or borders. Same aspect ratio (${orientation === 'vertical' ? '9:16' : '16:9'}), 8k resolution, sharp focus.`,
      `Generate this image with the Nano Banana 3 image model.`,
    ]);
    // (its turn with Gemini: no other order of these languages is sent while this picture is being made)
    let releaseTurn: () => void = () => {};
    await new Promise<void>((taken) => {
      void inGeminiTurn(() => new Promise<void>((done) => { releaseTurn = done; taken(); }));
    });
    try {
    const now = Date.now();
    const commandId = `langthumb-${now}-${Math.random().toString(36).slice(2, 7)}`;
    const markedId = `${doc.id}${THUMB_ID_MARK}${lang.code}_${orientation === 'vertical' ? 'v' : 'h'}`;
    // A newer order for the same thumbnail replaces the one still waiting
    for (const [k, v] of pendingThumbs.entries()) {
      if ((v.docId === doc.id && v.lang === lang.code && v.orientation === orientation) || now - v.at > 60 * 60 * 1000) pendingThumbs.delete(k);
    }
    pendingThumbs.set(markedId, { docId: doc.id, lang: lang.code, orientation, text, at: now });
    deps.enqueueGeminiOrder({
      commandId,
      docId: markedId,
      action: 'SEND_PROMPT',
      prompt,
      // The picture to edit travels where the logo used to (the extension attaches it to the order)
      logoDataUrl: baseDataUrl,
      aspectRatio: orientation === 'vertical' ? '9:16' : '16:9',
      stageNumber: 505,
      taskType: 'THUMBNAIL_IMAGE_GENERATION',
      enableHighModel: true,
      enableArgonLow: false,
      enableCarbonLow: false,
      preferredModel: 'HELIUM',
      thinkingLevel: 'HIGH',
      enableDeepResearch: false,
      enableCreateImage: true,
      standaloneNewChat: true,
      noNotebook: true,
      mediaType: 'THUMBNAILS',
      option: 'A',
      optionLabel: 'A',
      skipModelSwitch: false,
      autoSubmit: true,
      focusTab: false,
      videoName: '',
      deepResearchVideoName: '',
      geminiChatUrl: '',
      geminiDeepResearchChatUrl: '',
      notebookName: '',
      createdAt: now,
      remoteStage: false,
      noReclaim: true,
      remoteCommandId: commandId,
    });
    job.done = 2;
    job.step = `Gemini está cambiando el texto de la miniatura a ${lang.name}…`;
    // The image comes back through the extension (handleCapturedThumbnail); the job waits for it here
    const key = jobKey(doc.id, lang.code, 'thumbnail');
    const deadline = Date.now() + 9 * 60 * 1000;
    // Gemini can finish the picture while the extension's watch has stopped (Turkish, Cubano 1910, 12/14/2026):
    // the picture stays in the tab, which keeps this order's chat open while the turn is held. The extension is
    // asked to take it from there at these minutes, until the outcome arrives.
    const rescueAtMin = [4, 6, 8];
    let rescuesSent = 0;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1500));
      if (rescuesSent < rescueAtMin.length && Date.now() - now >= rescueAtMin[rescuesSent] * 60 * 1000) {
        rescuesSent++;
        deps.enqueueGeminiOrder({
          commandId: `${commandId}-rescue${rescuesSent}`,
          docId: markedId,
          action: 'SCAN_GEMINI_THUMBNAILS',
          optionLabel: 'A',
          createdAt: Date.now(),
        });
        job.step = `Gemini está cambiando el texto de la miniatura a ${lang.name}… (buscando la imagen en la pestaña de Gemini)`;
      }
      if (job.cancel) {
        pendingThumbs.delete(markedId);
        throw new Error('Cancelado.');
      }
      const state = thumbOutcome.get(key);
      if (state && state.at >= now) {
        thumbOutcome.delete(key);
        if (!state.ok) throw new Error(state.error || 'Gemini Web no devolvió la imagen de la miniatura.');
        job.done = 3;
        job.step = 'Listo: miniatura guardada con el logo y el sello.';
        return;
      }
    }
    pendingThumbs.delete(markedId);
    throw new Error('Gemini Web no devolvió la miniatura en 9 minutos. Comprueba que Chrome está abierto en la Mac y vuelve a pulsar.');
    } finally {
      releaseTurn();
    }
  };

  const parseMarkedDocId = (raw: string): { docId: string; lang: LangVersionDef; orientation: 'horizontal' | 'vertical'; markedId: string } | null => {
    const markedId = String(raw || '').trim();
    const at = markedId.lastIndexOf(THUMB_ID_MARK);
    if (at <= 0) return null;
    const m = markedId.slice(at + THUMB_ID_MARK.length).match(/^([a-z]{2,8})_(h|v)$/);
    const lang = m ? langByCodeFor(findDoc(markedId.slice(0, at)), m[1]) : null;
    if (!m || !lang) return null;
    return { docId: markedId.slice(0, at), lang, orientation: m[2] === 'v' ? 'vertical' : 'horizontal', markedId };
  };

  /**
   * A thumbnail captured from Gemini that belongs to another language (its documentary id carries the mark).
   * Returns the answer for the extension, or null when the capture is the official thumbnail's.
   */
  const handleCapturedThumbnail = async (body: any): Promise<Record<string, any> | null> => {
    const parsed = parseMarkedDocId(body?.docId);
    if (!parsed) return null;
    const key = jobKey(parsed.docId, parsed.lang.code, 'thumbnail');
    const fail = (error: string) => {
      thumbOutcome.set(key, { ok: false, error, at: Date.now() });
      return { ok: false, error, langVersion: parsed.lang.code };
    };
    try {
      const pending = pendingThumbs.get(parsed.markedId);
      pendingThumbs.delete(parsed.markedId);
      const imageDataUrl = String(body?.imageDataUrl || '').trim();
      if (!imageDataUrl.startsWith('data:image/')) return fail('La imagen de la miniatura llegó vacía.');
      const doc = findDoc(parsed.docId);
      const root = doc ? docRoot(doc) : '';
      if (!root) return fail('No se encontró la carpeta del documental en este Mac.');
      const raw = Buffer.from(imageDataUrl.replace(/^data:[^;]+;base64,/, ''), 'base64');
      // Gemini keeps the logo and the badge of the picture it edited, but redraws them slightly off: both corners
      // are copied from the official thumbnail instead of stamping the marks a second time on top.
      const officialFile = officialThumbFile(root, parsed.orientation);
      let stamped: Buffer | null = null;
      if (fs.existsSync(officialFile)) {
        stamped = await composeWithOfficialCorners(
          raw,
          officialFile,
          parsed.orientation,
          doc?.langThumbNoBadge === true,
          doc?.langThumbNoCorners === true || officialHasNoMarks(doc, parsed.orientation)
        );
        if (!stamped) return fail('La miniatura llegó, pero no se le pudieron poner el logo y el sello de la miniatura oficial.');
      } else {
        // Same marks as the Spanish thumbnail was saved with (documentaries from before the switch: with them)
        stamped = await deps.stampThumbnail(
          raw,
          parsed.orientation,
          !(doc?.langThumbNoCorners === true || officialHasNoMarks(doc, parsed.orientation))
        );
        // The stamping returns the same buffer when it could not finish: nothing is saved then
        if (stamped === raw) return fail('La miniatura llegó, pero no se le pudieron poner el logo y el sello.');
      }
      const dest = outFile(root, parsed.lang, 'thumbnail', parsed.orientation);
      writeFileWhole(dest, stamped);
      patchCache(parsed.docId, parsed.lang.code, (c) => {
        c.thumbFiles = { ...(c.thumbFiles || {}), [parsed.orientation]: { at: Date.now(), text: pending?.text || c.thumb?.text || '' } };
      });
      thumbOutcome.set(key, { ok: true, at: Date.now() });
      console.log(`[LangVersions] Miniatura ${parsed.lang.name} guardada: ${dest}`);
      return { ok: true, langVersion: parsed.lang.code, savedPaths: [dest] };
    } catch (e: any) {
      return fail(String(e?.message || e || 'No se pudo guardar la miniatura.'));
    }
  };
  /** Gemini refused or failed a thumbnail of another language. True when the failure was one of these. */
  const handleFailedThumbnail = (body: any): boolean => {
    const parsed = parseMarkedDocId(body?.docId);
    if (!parsed) return false;
    pendingThumbs.delete(parsed.markedId);
    thumbOutcome.set(jobKey(parsed.docId, parsed.lang.code, 'thumbnail'), {
      ok: false,
      error: String(body?.error || body?.errorText || 'Gemini Web no devolvió la imagen de la miniatura.').slice(0, 320),
      at: Date.now(),
    });
    return true;
  };

  // -- routes ----------------------------------------------------------------------------------------------

  const publicJob = (j: LangJob | undefined) =>
    j
      ? {
          status: j.status,
          step: j.step,
          done: j.done,
          total: j.total,
          error: j.error || '',
          startedAt: j.startedAt,
          finishedAt: j.finishedAt || 0,
        }
      : null;

  // -- «Crear todo» / «Retomar»: every piece of every language in one go ------------------------------------
  // Two lines of work run at once: Gemini (subtitles translation, title and description, thumbnail; language after
  // language) and the voice (one language after another, each one once its subtitles are translated, so its
  // recordings only spend the voice quota). A line stops at its first failure and leaves the rest pending; the list
  // is kept on disk, so «Retomar» goes on from there, also after the Mac restarts. «Retomar» redoes whatever is not
  // made and up to date; «Crear todo» makes every piece again (a title and description corrected by hand is kept).
  interface BatchStep {
    lang: string;
    kind: LangKind;
    orientation: 'horizontal' | 'vertical';
    status: 'pending' | 'running' | 'done' | 'error' | 'skipped';
    error?: string;
    note?: string;
    finishedAt?: number;
  }
  interface LangBatch {
    docId: string;
    mode: 'all' | 'resume';
    status: 'running' | 'done' | 'stopped' | 'error';
    createdAt: number;
    finishedAt: number;
    steps: BatchStep[];
    /** The page makes the music and effects without the Spanish voice; the voices wait for it */
    stem: 'not_needed' | 'waiting' | 'ready' | 'failed';
    stemMessage: string;
    stopReason: string;
    cancel?: boolean;
  }
  const BATCH_KIND_ORDER: LangKind[] = ['srt', 'seo', 'thumbnail', 'voice'];
  const batches = new Map<string, LangBatch>();
  const batchFile = (docId: string) => path.join(docWorkDir(docId), 'lote_todos_los_idiomas.json');
  const saveBatch = (b: LangBatch) => {
    try {
      const file = batchFile(b.docId);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      const { cancel: _cancel, ...kept } = b;
      fs.writeFileSync(tmp, JSON.stringify(kept), 'utf8');
      fs.renameSync(tmp, file);
    } catch {}
  };
  const readBatch = (docId: string): LangBatch | null => {
    const live = batches.get(docId);
    if (live) return live;
    try {
      const raw = JSON.parse(fs.readFileSync(batchFile(docId), 'utf8'));
      if (!raw || !Array.isArray(raw.steps)) return null;
      // Read back after a restart: what was running then was cut off
      if (raw.status === 'running') {
        raw.status = 'stopped';
        raw.stopReason = 'La Mac se reinició mientras trabajaba.';
        for (const s of raw.steps) if (s.status === 'running') s.status = 'pending';
        if (raw.stem === 'waiting') raw.stem = 'failed';
      }
      return raw as LangBatch;
    } catch {
      return null;
    }
  };
  const publicBatch = (b: LangBatch | null) =>
    b
      ? {
          mode: b.mode,
          status: b.status,
          createdAt: b.createdAt,
          finishedAt: b.finishedAt,
          total: b.steps.length,
          done: b.steps.filter((s) => s.status === 'done').length,
          skipped: b.steps.filter((s) => s.status === 'skipped').length,
          failed: b.steps.filter((s) => s.status === 'error').length,
          steps: b.steps.map((s) => ({
            lang: s.lang,
            kind: s.kind,
            orientation: s.orientation,
            status: s.status,
            error: s.error || '',
            note: s.note || '',
          })),
          stem: b.stem,
          stemMessage: b.stemMessage,
          stopReason: b.stopReason,
        }
      : null;

  /** The piece exists and was made from what the documentary has now */
  const pieceIsCurrent = (doc: any, lang: LangVersionDef, kind: LangKind, orientation: 'horizontal' | 'vertical', base: BaseTiming | null) => {
    const root = docRoot(doc);
    if (!root) return false;
    const cache = readCache(doc.id, lang.code);
    // A title or description changed afterwards does not send every language to be translated again (12/13/2026:
    // picking other title options for YouTube's A/B test did): «Retomar» keeps the translation, and the page
    // shows its warning on that language; it is translated again by hand there, or with «Crear todo».
    if (kind === 'seo') return Boolean(cache.seo);
    if (kind === 'thumbnail') return Boolean(statOrNull(outFile(root, lang, 'thumbnail', orientation)));
    if (kind === 'srt') {
      return Boolean(statOrNull(outFile(root, lang, 'srt')) && base && cache.srt && cache.srt.baseMtimeMs === base.mtimeMs);
    }
    // The audio: the full mix, with the voice of this montage
    return Boolean(statOrNull(mixOutFile(root, lang)) && base && cache.voice && cache.voice.baseMtimeMs === base.mtimeMs);
  };
  /** Why a piece cannot be made now ('' = it can) */
  const stepBlockedBy = (doc: any, step: BatchStep, base: BaseTiming | null): string => {
    const root = docRoot(doc);
    if (!root) return 'el documental no tiene su carpeta en la Mac (Etapa 1)';
    if (step.kind === 'seo') {
      const src = seoSource(doc);
      if (!src.title || !src.description) return `falta el título o la descripción de YouTube en ${primaryCodeOf(doc) === 'en' ? 'inglés' : 'español'} (Etapa 9)`;
    }
    if (step.kind === 'thumbnail') {
      if (!thumbSourceText(doc).join('').trim()) return `falta el «Texto en Pantalla» en ${primaryCodeOf(doc) === 'en' ? 'inglés' : 'español'} (Etapa 3)`;
      if (!fs.existsSync(officialThumbFile(root, step.orientation))) {
        return `falta la miniatura oficial ${step.orientation === 'vertical' ? '9:16' : '16:9'} en ${primaryCodeOf(doc) === 'en' ? 'inglés' : 'español'} (Etapa 3)`;
      }
    }
    if ((step.kind === 'srt' || step.kind === 'voice') && !base) return 'faltan los tiempos del montaje (abre el documental en el editor)';
    return '';
  };
  const batchSleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const runBatchStep = async (b: LangBatch, doc: any, lang: LangVersionDef, step: BatchStep) => {
    const key = jobKey(doc.id, lang.code, step.kind);
    const job =
      step.kind === 'srt'
        ? startJob(key, 0, (j) => runSrt(doc, lang, j))
        : step.kind === 'seo'
          ? startJob(key, 2, (j) => runSeo(doc, lang, j))
          : step.kind === 'voice'
            ? startJob(key, 0, (j) => runVoice(doc, lang, j))
            : startJob(key, 3, (j) => runThumbnail(doc, lang, step.orientation, j));
    // (a piece already being made by its own button is waited for, not started twice)
    while (job.status === 'running' || job.status === 'queued') {
      if (b.cancel) job.cancel = true;
      await batchSleep(1000);
    }
    if (job.status !== 'done') throw new Error(job.error || (job.status === 'cancelled' ? 'Cancelado.' : 'No se pudo crear.'));
  };

  const runBatch = async (b: LangBatch) => {
    const stopped = { gemini: false, voice: false };
    // Gemini fails one order now and then (an answer that never shows): its line goes on with the next piece and
    // only stops after two failures in a row. The voice line stops at its first (usually the daily quota).
    let geminiFailsInRow = 0;
    const doStep = async (step: BatchStep, line: 'gemini' | 'voice') => {
      if (b.cancel || stopped[line] || step.status === 'done' || step.status === 'skipped') return;
      const doc = findDoc(b.docId);
      const lang = langByCodeFor(doc, step.lang);
      if (!doc || !lang) {
        step.status = 'skipped';
        step.note = 'ya no existe';
        saveBatch(b);
        return;
      }
      const { base } = loadBase(doc);
      const blocked = stepBlockedBy(doc, step, base);
      if (blocked) {
        step.status = 'skipped';
        step.note = blocked;
        step.finishedAt = Date.now();
        saveBatch(b);
        return;
      }
      if (step.kind === 'seo') {
        const cache = readCache(doc.id, lang.code);
        if (cache.seo?.edited && cache.seo.source === seoSource(doc).key) {
          step.status = 'done';
          step.note = 'Corregido a mano: se conserva.';
          step.finishedAt = Date.now();
          saveBatch(b);
          return;
        }
      }
      step.status = 'running';
      step.error = '';
      step.note = '';
      saveBatch(b);
      try {
        await runBatchStep(b, doc, lang, step);
        step.status = 'done';
        if (line === 'gemini') geminiFailsInRow = 0;
        if (step.kind === 'voice') {
          const root = docRoot(doc);
          if (!root || !statOrNull(mixOutFile(root, lang))) {
            step.note = 'Solo la voz: falta mezclarla con la música y los efectos (se hace al pulsar «Retomar»).';
          }
        }
      } catch (e: any) {
        if (b.cancel) {
          step.status = 'pending';
        } else {
          step.status = 'error';
          step.error = String(e?.message || e || 'Error').slice(0, 500);
          if (line === 'voice') stopped.voice = true;
          else if (++geminiFailsInRow >= 2) stopped.gemini = true;
          console.warn(`[LangVersions] Crear todo (${b.docId}): ${lang.name} · ${step.kind} falló: ${step.error}`);
        }
      }
      step.finishedAt = Date.now();
      saveBatch(b);
    };
    const geminiLine = (async () => {
      for (const step of b.steps.filter((s) => s.kind !== 'voice')) await doStep(step, 'gemini');
    })();
    const voiceQueue = b.steps.filter((s) => s.kind === 'voice');
    const voiceWorker = async () => {
      for (let step = voiceQueue.shift(); step; step = voiceQueue.shift()) {
        if (b.cancel || stopped.voice) break;
        // Its translation first (the subtitles of the same language ask Gemini for it), then the music and effects
        const srt = b.steps.find((s) => s.lang === step.lang && s.kind === 'srt');
        while (!b.cancel && !stopped.gemini && srt && (srt.status === 'pending' || srt.status === 'running')) await batchSleep(1500);
        // (forty minutes without the Mac working on it: with the scenes only in iCloud it can take longer than that)
        let lastBusy = Date.now();
        while (!b.cancel && b.stem === 'waiting' && Date.now() - lastBusy < 40 * 60 * 1000) {
          if (deps.exportBusy?.(b.docId)) lastBusy = Date.now();
          await batchSleep(1500);
        }
        if (b.stem === 'waiting') {
          b.stem = 'failed';
          b.stemMessage = 'La página no avisó en 40 minutos de la música y los efectos sin voz.';
        }
        await doStep(step, 'voice');
      }
    };
    const voiceLine = Promise.all(Array.from({ length: VOICE_LANGS_AT_ONCE }, voiceWorker));
    await Promise.all([geminiLine, voiceLine]);
    b.finishedAt = Date.now();
    const failed = b.steps.find((s) => s.status === 'error');
    b.status = b.cancel ? 'stopped' : failed ? 'error' : 'done';
    if (b.cancel) b.stopReason = 'Detenido a mano.';
    saveBatch(b);
    console.log(
      `[LangVersions] Crear todo (${b.docId}): ${b.status} — ${b.steps.filter((s) => s.status === 'done').length}/${b.steps.length} piezas hechas.`
    );
  };

  app.post('/api/lang-versions/batch/start', (req: any, res: any) => {
    try {
      const docId = String(req.body?.docId || '').trim();
      const mode: LangBatch['mode'] = req.body?.mode === 'resume' ? 'resume' : 'all';
      const doc = findDoc(docId);
      if (!doc) return res.status(404).json({ ok: false, error: 'No se encontró el documental.' });
      if (!docRoot(doc)) return res.status(400).json({ ok: false, error: 'Este documental no tiene su carpeta en la Mac; elígela primero en la Etapa 1.' });
      const live = batches.get(docId);
      if (live && live.status === 'running') return res.json({ ok: true, already: true, batch: publicBatch(live) });
      const prev = readBatch(docId);
      const { base } = loadBase(doc);
      const asked = req.body?.orientations && typeof req.body.orientations === 'object' ? req.body.orientations : {};
      // «Crear todo»: the format chosen on the page; «Retomar»: the one of the list it goes on with
      const orientationOf = (code: string): 'horizontal' | 'vertical' => {
        const before = prev?.steps.find((s) => s.lang === code && s.kind === 'thumbnail')?.orientation;
        if (mode === 'resume' && before) return before;
        return asked[code] === 'vertical' ? 'vertical' : 'horizontal';
      };
      const steps: BatchStep[] = [];
      for (const lang of langVersionsFor(doc)) {
        // YouTube makes these by itself from an English video: they are made by hand only, one at a time
        if (isYoutubeAutoLang(doc, lang.code)) continue;
        for (const kind of BATCH_KIND_ORDER) {
          if (!lang.kinds.includes(kind)) continue;
          // New documentaries: their thumbnail already reads the same in every language
          if (kind === 'thumbnail' && !autoThumbnailsFor(doc)) continue;
          const orientation = orientationOf(lang.code);
          const current = mode === 'resume' && pieceIsCurrent(doc, lang, kind, orientation, base);
          steps.push({ lang: lang.code, kind, orientation, status: current ? 'done' : 'pending', note: current ? 'Ya estaba hecho.' : '' });
        }
      }
      if (mode === 'resume' && steps.every((s) => s.status === 'done')) {
        return res.json({ ok: true, nothingToDo: true, batch: publicBatch(prev) });
      }
      const b: LangBatch = {
        docId,
        mode,
        status: 'running',
        createdAt: Date.now(),
        finishedAt: 0,
        steps,
        // The page is making the music and effects without the Spanish voice: the voices wait for it
        stem: req.body?.stemPending === true ? 'waiting' : 'not_needed',
        stemMessage: '',
        stopReason: '',
      };
      batches.set(docId, b);
      saveBatch(b);
      console.log(
        `[LangVersions] ${mode === 'all' ? 'Crear todo' : 'Retomar'} (${docId}): ${steps.filter((s) => s.status === 'pending').length} pieza(s) por hacer.`
      );
      runBatch(b).catch((e: any) => {
        b.status = 'error';
        b.stopReason = String(e?.message || e || 'Error').slice(0, 300);
        b.finishedAt = Date.now();
        saveBatch(b);
      });
      res.json({ ok: true, batch: publicBatch(b) });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'No se pudo empezar.' });
    }
  });

  // The page finished (or could not make) the music and effects without the Spanish voice
  app.post('/api/lang-versions/batch/stem', (req: any, res: any) => {
    const b = batches.get(String(req.body?.docId || '').trim());
    if (b && b.stem === 'waiting') {
      b.stem = req.body?.ok === true ? 'ready' : 'failed';
      b.stemMessage = String(req.body?.message || '').slice(0, 300);
      saveBatch(b);
    }
    res.json({ ok: true });
  });

  app.post('/api/lang-versions/batch/stop', (req: any, res: any) => {
    const docId = String(req.body?.docId || '').trim();
    const b = batches.get(docId);
    if (b && b.status === 'running') {
      b.cancel = true;
      for (const s of b.steps) {
        if (s.status !== 'running') continue;
        const job = jobs.get(jobKey(docId, s.lang, s.kind));
        if (job && job.status === 'running') job.cancel = true;
      }
    }
    res.json({ ok: true });
  });

  app.get('/api/lang-versions', (req: any, res: any) => {
    try {
      const docId = String(req.query.docId || '').trim();
      const doc = findDoc(docId);
      if (!doc) return res.status(404).json({ ok: false, error: 'No se encontró el documental.' });
      const root = docRoot(doc);
      const { base, error: baseError } = loadBase(doc);
      const segments = base ? buildVoiceSegments(base.sentences) : [];
      const voiceBlockCount = buildVoiceBlocks(segments).length;
      const voice = String(doc.selectedVoice || 'Charon');
      const style = String(doc.selectedStyle || 'dramatic');
      const speed = String(doc.selectedSpeed || 'medium');
      const thumbLines = thumbSourceText(doc);
      const seo = seoSource(doc);
      const officialThumb = (o: 'horizontal' | 'vertical') =>
        Boolean(root) && fs.existsSync(path.join(root, '03_Miniaturas', o === 'vertical' ? 'Miniatura_Vertical_9x16.png' : 'Miniatura_Horizontal_16x9.png'));
      const languages = langVersionsFor(doc).map((lang) => {
        const cache = readCache(docId, lang.code);
        const fileInfo = (kind: LangKind, o: 'horizontal' | 'vertical' = 'horizontal') => {
          if (!root) return null;
          const f = outFile(root, lang, kind, o);
          const st = statOrNull(f);
          return st ? { name: path.basename(f), size: st.size, mtimeMs: st.mtimeMs } : null;
        };
        const translated = base ? base.sentences.filter((s) => normText(cache.sentences[s.key] || '')).length : 0;
        // Recordings still to make: the stretches whose take is not kept yet (only known once translated)
        let voiceCallsLeft = voiceBlockCount;
        if (base && translated === base.sentences.length) {
          voiceCallsLeft = voiceBlocksFor(docId, lang, segments, cache.sentences, voice, style, speed).filter((b) => !takeIsKept(b.takeFile)).length;
        }
        refreshSeoFile(doc, lang, cache.seo);
        const srtFile = fileInfo('srt');
        const voiceFile = fileInfo('voice');
        const mixStat = root ? statOrNull(mixOutFile(root, lang)) : null;
        return {
          code: lang.code,
          name: lang.name,
          kinds: lang.kinds,
          rtl: Boolean(lang.rtl),
          youtubeName: lang.youtubeName || '',
          // YouTube dubs and translates it by itself (English documentaries): shown apart, left out of «Crear todo»
          youtubeAuto: isYoutubeAutoLang(doc, lang.code),
          folder: root ? path.join(path.basename(root), path.relative(root, langDir(root, lang.code))) : '',
          translated,
          srt: srtFile
            ? { ...srtFile, cues: cache.srt?.cues || 0, stale: Boolean(base && cache.srt && cache.srt.baseMtimeMs !== base.mtimeMs) }
            : null,
          voice: voiceFile
            ? {
                ...voiceFile,
                durationSec: cache.voice?.durationSec || 0,
                segments: cache.voice?.segments || 0,
                spedUp: cache.voice?.spedUp || 0,
                maxLateSec: cache.voice?.maxLateSec || 0,
                videoDurationSec: cache.voice?.videoDurationSec || 0,
                stale: Boolean(base && cache.voice && cache.voice.baseMtimeMs !== base.mtimeMs),
              }
            : null,
          mix: mixStat
            ? { name: path.basename(mixOutFile(root, lang)), size: mixStat.size, mtimeMs: mixStat.mtimeMs }
            : null,
          mixMissing: !mixStat && cache.mix && 'missing' in cache.mix ? cache.mix.missing : '',
          // The voice, the subtitles or the description already made do not carry the channel's official slogan
          sloganWarning: trackSloganWarning(doc, lang, base),
          voiceCallsLeft,
          thumbText: cache.thumb && cache.thumb.source === thumbLines.join('\n') ? cache.thumb.text : '',
          thumbnail: { horizontal: fileInfo('thumbnail', 'horizontal'), vertical: fileInfo('thumbnail', 'vertical') },
          seo: cache.seo
            ? {
                title: cache.seo.title,
                // as it is uploaded: closed with the membership invitation in this language
                description: withMemberFooter(cache.seo.description, lang.code),
                at: cache.seo.at,
                edited: Boolean(cache.seo.edited),
                // The Spanish title or description changed after this translation was made
                stale: cache.seo.source !== seo.key,
                fileName: path.basename(outFile(root || '.', lang, 'seo')),
              }
            : null,
          jobs: {
            seo: publicJob(jobs.get(jobKey(docId, lang.code, 'seo'))),
            srt: publicJob(jobs.get(jobKey(docId, lang.code, 'srt'))),
            voice: publicJob(jobs.get(jobKey(docId, lang.code, 'voice'))),
            thumbnail: publicJob(jobs.get(jobKey(docId, lang.code, 'thumbnail'))),
          },
        };
      });
      res.json({
        ok: true,
        docId,
        hasFolder: Boolean(root),
        base: base
          ? {
              fileName: base.fileName,
              mtimeMs: base.mtimeMs,
              cues: base.cues.length,
              sentences: base.sentences.length,
              segments: segments.length,
              voiceBlocks: voiceBlockCount,
              hookLines: base.hookLines,
              endSec: base.cues[base.cues.length - 1].end,
              fromMontage: Boolean(base.fromMontage),
              totalSec: base.totalSec || 0,
            }
          : null,
        baseError,
        // '' = the export left the music and effects without voice, so a voice comes out as a full mix too
        baseStemProblem: baseStemProblem(docId, base),
        // The music and effects were made from a montage that is not the one of the exported video
        stemDiffersFromExport: (() => {
          const stem = readLangBaseStem(deps.dataDir, docId);
          return stem && !baseStemProblem(docId, base) ? String(stem.info.differsFromExport || '') : '';
        })(),
        thumbSource: thumbLines.join('\n'),
        seoSource: { title: seo.title, descriptionChars: seo.description.length },
        // Where the Spanish pieces are in the documentary's folder (they stay in their own folders)
        spanishFiles: root
          ? {
              srt: base && !base.fromMontage ? path.join(path.basename(root), path.relative(root, base.file)) : '',
              thumbnails: (['horizontal', 'vertical'] as const)
                .filter((o) => officialThumb(o))
                .map((o) => path.join(path.basename(root), path.relative(root, officialThumbFile(root, o)))),
            }
          : null,
        officialThumb: { horizontal: officialThumb('horizontal'), vertical: officialThumb('vertical') },
        extensionSeenAgoMs: deps.extensionSeenAgoMs(),
        // «Crear todo» / «Retomar»: the last list of pieces of every language, and how it went
        batch: publicBatch(readBatch(docId)),
        // The documentary's own language ('en' for English documentaries: Spanish is then one of the versions)
        primaryLanguage: primaryCodeOf(doc),
        // New documentaries: «Crear todo» makes no per-language thumbnail (theirs reads the same in every language)
        autoThumbnails: autoThumbnailsFor(doc),
        languages,
      });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'No se pudo leer el estado de los idiomas.' });
    }
  });

  app.post('/api/lang-versions/start', (req: any, res: any) => {
    try {
      const docId = String(req.body?.docId || '').trim();
      const lang = langByCodeFor(findDoc(docId), req.body?.lang);
      const kind = String(req.body?.kind || '') as LangKind;
      const orientation: 'horizontal' | 'vertical' = String(req.body?.orientation || '') === 'vertical' ? 'vertical' : 'horizontal';
      const doc = findDoc(docId);
      if (!doc) return res.status(404).json({ ok: false, error: 'No se encontró el documental.' });
      if (!lang || !lang.kinds.includes(kind)) return res.status(400).json({ ok: false, error: 'Ese idioma no lleva esa pieza.' });
      const key = jobKey(docId, lang.code, kind);
      const job =
        kind === 'srt'
          ? startJob(key, 0, (j) => runSrt(doc, lang, j))
          : kind === 'seo'
            ? startJob(key, 2, (j) => runSeo(doc, lang, j))
          : kind === 'voice'
            ? startJob(key, 0, (j) => runVoice(doc, lang, j, 0, req.body?.preview === true))
            : startJob(key, 3, (j) => runThumbnail(doc, lang, orientation, j));
      res.json({ ok: true, job: publicJob(job) });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'No se pudo empezar.' });
    }
  });

  app.post('/api/lang-versions/cancel', (req: any, res: any) => {
    const docId = String(req.body?.docId || '').trim();
    const lang = langByCodeFor(findDoc(docId), req.body?.lang);
    const kind = String(req.body?.kind || '') as LangKind;
    const job = lang ? jobs.get(jobKey(docId, lang.code, kind)) : undefined;
    if (job && job.status === 'running') job.cancel = true;
    res.json({ ok: true });
  });

  // The translated thumbnail text, written or corrected by hand (it is what the next thumbnail will carry)
  app.post('/api/lang-versions/thumb-text', (req: any, res: any) => {
    try {
      const docId = String(req.body?.docId || '').trim();
      const doc = findDoc(docId);
      const lang = langByCodeFor(doc, req.body?.lang);
      if (!doc || !lang) return res.status(400).json({ ok: false, error: 'Faltan datos.' });
      const text = String(req.body?.text || '')
        .split(/\r?\n/)
        .map((l: string) => normText(l))
        .filter(Boolean)
        .join('\n')
        .slice(0, 300);
      const source = thumbSourceText(doc).join('\n');
      patchCache(docId, lang.code, (c) => {
        if (text) c.thumb = { source, text, edited: true };
        else delete c.thumb;
      });
      res.json({ ok: true, text });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'No se pudo guardar el texto.' });
    }
  });

  // The translated title and description, corrected by hand
  app.post('/api/lang-versions/seo-text', (req: any, res: any) => {
    try {
      const docId = String(req.body?.docId || '').trim();
      const doc = findDoc(docId);
      const lang = langByCodeFor(doc, req.body?.lang);
      if (!doc || !lang) return res.status(400).json({ ok: false, error: 'Faltan datos.' });
      const title = normText(req.body?.title || '').slice(0, 300);
      // (kept without the membership closing the page shows: it is added again wherever the text goes out)
      const description = stripMemberFooter(String(req.body?.description || '')).trim().slice(0, 12000);
      if (!title && !description) return res.status(400).json({ ok: false, error: 'El título y la descripción están vacíos.' });
      const cache = patchCache(docId, lang.code, (c) => {
        c.seo = { source: c.seo?.source || seoSource(doc).key, title, description, edited: true, at: Date.now() };
      });
      writeSeoFile(doc, lang, title, description);
      res.json({ ok: true, seo: cache.seo ? { ...cache.seo, description: withMemberFooter(cache.seo.description, lang.code) } : cache.seo });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'No se pudo guardar el texto.' });
    }
  });

  // Nothing is downloaded on the Mac and no window is opened: every piece already lives in its folder, and this
  // only says where. Spanish has no pieces of its own here, so its subtitles (and title and description) are
  // written to its folder in 08_Idiomas.
  app.post('/api/lang-versions/reveal', (req: any, res: any) => {
    try {
      const docId = String(req.body?.docId || '').trim();
      const code = String(req.body?.lang || '').trim().toLowerCase();
      const kind = String(req.body?.kind || '');
      const orientation: 'horizontal' | 'vertical' = String(req.body?.orientation || '') === 'vertical' ? 'vertical' : 'horizontal';
      const doc = findDoc(docId);
      const root = doc ? docRoot(doc) : '';
      if (!doc || !root) return res.status(404).json({ ok: false, error: 'No se encontró la carpeta del documental en este Mac.' });
      let file = '';
      // The documentary's own language (Spanish, or English for English documentaries): its original subtitles
      if (code === primaryCodeOf(doc)) {
        const dir = langDir(root, code);
        const { base, error } = loadBase(doc);
        if (!base) return res.status(400).json({ ok: false, error: error || 'No están los subtítulos del video exportado.' });
        file = path.join(dir, `Subtitulos_${code}.srt`);
        writeFileWhole(file, serializeSrtCues(base.cues));
        const src = seoSource(doc);
        if (src.title && src.description) writeFileWhole(path.join(dir, `Titulo_y_Descripcion_${code}.txt`), seoFileText(src.title, src.description, code));
      } else {
        const lang = langByCodeFor(doc, code);
        if (!lang || !['seo', 'srt', 'voice', 'thumbnail', 'mix'].includes(kind)) return res.status(400).json({ ok: false, error: 'Faltan datos.' });
        file = kind === 'mix' ? mixOutFile(root, lang) : outFile(root, lang, kind as LangKind, orientation);
        if (kind === 'seo' && !fs.existsSync(file)) {
          const kept = readCache(docId, lang.code).seo;
          if (kept) writeSeoFile(doc, lang, kept.title, kept.description);
        }
      }
      if (!fs.existsSync(file)) return res.status(404).json({ ok: false, error: 'Ese archivo todavía no está creado.' });
      res.json({ ok: true, path: path.join(path.basename(root), path.relative(root, file)) });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'No se pudo mostrar el archivo.' });
    }
  });

  app.get('/api/lang-versions/file', async (req: any, res: any) => {
    try {
      const docId = String(req.query.docId || '').trim();
      const lang = langByCodeFor(findDoc(docId), String(req.query.lang || ''));
      const kind = String(req.query.kind || '') as LangKind;
      const orientation: 'horizontal' | 'vertical' = String(req.query.orientation || '') === 'vertical' ? 'vertical' : 'horizontal';
      const doc = findDoc(docId);
      const root = doc ? docRoot(doc) : '';
      // Spanish: the subtitles of the finished video themselves (with the gancho's lines in front when it has one)
      if (doc && kind === 'srt' && String(req.query.lang || '') === primaryCodeOf(doc)) {
        const { base } = loadBase(doc);
        if (!base) return res.status(404).end();
        res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Disposition', `attachment; filename="Subtitulos_${primaryCodeOf(doc)}.srt"`);
        return res.end(serializeSrtCues(base.cues));
      }
      // Title and description: served from what is kept, also when the documentary's folder is not on this Mac
      if (doc && lang && kind === 'seo') {
        const kept = readCache(docId, lang.code).seo;
        if (!kept) return res.status(404).end();
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Disposition', `attachment; filename="Titulo_y_Descripcion_${lang.code}.txt"`);
        return res.end(seoFileText(kept.title, kept.description, lang.code));
      }
      if (!doc || !lang || !root || !['srt', 'voice', 'thumbnail', 'mix'].includes(kind)) return res.status(404).end();
      const file = (kind as string) === 'mix' ? mixOutFile(root, lang) : outFile(root, lang, kind, orientation);
      if (!fs.existsSync(file)) return res.status(404).end();
      if (String(req.query.preview || '') === '1' && kind === 'thumbnail') {
        // A light copy for the page (the file itself is an 8K PNG of tens of MB)
        const tmpOut = path.join(os.tmpdir(), `huellas_lang_prev_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.jpg`);
        try {
          await execFileBuffer('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '70', '-Z', '960', file, '--out', tmpOut], {
            timeout: 60000,
          });
          res.setHeader('Content-Type', 'image/jpeg');
          res.setHeader('Cache-Control', 'no-store');
          return res.end(fs.readFileSync(tmpOut));
        } finally {
          try {
            fs.unlinkSync(tmpOut);
          } catch {}
        }
      }
      res.setHeader('Cache-Control', 'no-store');
      if (String(req.query.download || '') === '1') return res.download(file, path.basename(file));
      res.sendFile(file);
    } catch {
      res.status(500).end();
    }
  });

  return {
    handleCapturedThumbnail,
    handleFailedThumbnail,
    /** For an export that carries the saved track of that language ('' = nothing to say) */
    savedTrackSloganWarning: (doc: any, code: string): string => {
      const lang = [SPANISH_LANG_VERSION, ...LANG_VERSIONS].find((l) => l.code === code);
      return doc?.id && lang ? trackSloganWarning(doc, lang, loadBase(doc).base) : '';
    },
    /** Structured status distinguishing missing/unmatched track vs checked-ok vs warning for pre-ready verification. */
    savedTrackSloganStatus: (
      doc: any,
      code: string,
      expectedVoiceFilePath?: string
    ): {
      state: 'ok' | 'warning' | 'missing';
      warning: string;
      checked: { voice: boolean; subtitles: boolean; description: boolean };
    } => {
      const lang = [SPANISH_LANG_VERSION, ...LANG_VERSIONS].find((l) => l.code === code);
      if (!doc?.id || !lang) {
        return { state: 'missing', warning: '', checked: { voice: false, subtitles: false, description: false } };
      }
      const root = docRoot(doc);
      const cache = readCache(doc.id, lang.code);
      const savedVoicePath = root ? outFile(root, lang, 'voice') : '';
      const voiceFileExists = Boolean(savedVoicePath && cache.voiceCues && statOrNull(savedVoicePath));
      const fpCheck = voiceFileExists
        ? verifySavedVoiceFileFingerprint({
            savedVoicePath,
            expectedVoiceFilePath,
            cachedSha256: cache.voice?.sha256,
            cachedAtMs: cache.voice?.at,
          })
        : { ok: false, reason: expectedVoiceFilePath ? 'El archivo de voz seleccionado no corresponde a una pista guardada verificada.' : undefined };
      const hasVoice = voiceFileExists && fpCheck.ok;
      const hasSubtitles = Boolean(root && localText(outFile(root, lang, 'srt')).trim());
      const hasDescription = Boolean(String(cache.seo?.description || '').trim());
      if (voiceFileExists && !fpCheck.ok) {
        return {
          state: 'warning',
          warning: fpCheck.reason || 'El archivo de voz en disco no coincide con la versión verificada.',
          checked: { voice: false, subtitles: hasSubtitles, description: hasDescription },
        };
      }
      if (expectedVoiceFilePath && !voiceFileExists) {
        return {
          state: 'warning',
          warning: fpCheck.reason || 'El archivo de voz seleccionado no tiene pista guardada verificada en ese idioma.',
          checked: { voice: false, subtitles: hasSubtitles, description: hasDescription },
        };
      }
      if (!hasVoice && !hasSubtitles && !hasDescription) {
        return { state: 'missing', warning: '', checked: { voice: false, subtitles: false, description: false } };
      }
      const warning = trackSloganWarning(doc, lang, loadBase(doc).base);
      return {
        state: warning ? 'warning' : 'ok',
        warning,
        checked: { voice: hasVoice, subtitles: hasSubtitles, description: hasDescription },
      };
    },
  };
}

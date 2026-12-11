#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const DATA_DOCS_PATH = path.join(ROOT, 'data', 'documentaries.json');
const PUBLIC_DOCS_PATH = path.join(ROOT, 'docs', 'data', 'documentaries.json');

let atomicCounter = 0; // used by the tts sidecar copies below
function writeFileAtomicUtf8(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `${path.basename(targetPath)}.tmp.${process.pid}.${Date.now()}.${++atomicCounter}`
  );
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, targetPath);
}

function normalizeProductionType(raw, promptConfig) {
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
  if (promptConfig && promptConfig.SUB_OPCION_REELS === '9X16') return 'REEL_9X16';
  return 'DOCUMENTAL_16X9';
}

function normalizeFolderServedMediaUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return rawUrl;
  const trimmed = rawUrl.trim();
  if (!trimmed) return rawUrl;
  return trimmed.replace(
    /^https?:\/\/(?:(?:localhost|127\.0\.0\.1)(?::\d+)?|[a-z0-9-]+\.trycloudflare\.com)(\/api\/flow\/serve-folder-file(?:[/?#].*)?)$/i,
    '$1'
  );
}

function normalizeNanoBananaCasing(text) {
  if (typeof text !== 'string') return text;
  return text.replace(/\buse nano banana (?:2\.1|3)\b/g, 'use Nano Banana 3');
}

function sanitizeDoc(doc, { stripHeavyMedia }) {
  if (!doc || typeof doc !== 'object') return doc;
  const next = { ...doc };
  next.productionType = normalizeProductionType(doc.productionType, doc.promptConfig);
  if (typeof doc.operationalHeader === 'string') {
    next.operationalHeader = normalizeNanoBananaCasing(doc.operationalHeader);
  }
  if (typeof doc.rawClipsText === 'string') {
    next.rawClipsText = normalizeNanoBananaCasing(doc.rawClipsText);
  }
  if (Array.isArray(doc.references)) {
    next.references = doc.references.map((r) => {
      if (!r || typeof r !== 'object') return r;
      let url = normalizeFolderServedMediaUrl(r.imageUrl);
      if (stripHeavyMedia && typeof url === 'string' && url.startsWith('data:') && url.length > 60000) {
        url = '';
      }
      return url !== r.imageUrl ? { ...r, imageUrl: url } : r;
    });
  }
  if (Array.isArray(doc.clips)) {
    next.clips = doc.clips.map((c) => {
      if (!c || typeof c !== 'object') return c;
      let previewUrl = normalizeFolderServedMediaUrl(c.imagePreviewUrl);
      if (
        stripHeavyMedia &&
        typeof previewUrl === 'string' &&
        previewUrl.startsWith('data:') &&
        previewUrl.length > 60000
      ) {
        previewUrl = '';
      }
      if (stripHeavyMedia && 'videoFrames' in c) {
        const { videoFrames: _dropped, ...rest } = c;
        return previewUrl !== c.imagePreviewUrl ? { ...rest, imagePreviewUrl: previewUrl } : rest;
      }
      return previewUrl !== c.imagePreviewUrl ? { ...c, imagePreviewUrl: previewUrl } : c;
    });
  }
  return next;
}

if (!fs.existsSync(DATA_DOCS_PATH)) {
  console.error(`[sync-public-docs] ERROR: Missing ${DATA_DOCS_PATH}`);
  process.exit(1);
}

const rawDataText = fs.readFileSync(DATA_DOCS_PATH, 'utf8');
let docs;
try {
  docs = JSON.parse(rawDataText);
} catch (err) {
  console.error(`[sync-public-docs] ERROR: Invalid JSON in ${DATA_DOCS_PATH}: ${err.message}`);
  process.exit(1);
}

if (!Array.isArray(docs) || docs.length === 0) {
  console.error(`[sync-public-docs] ERROR: ${DATA_DOCS_PATH} must be a non-empty array.`);
  process.exit(1);
}

// Since the sync plan's phase P0.3 this script never writes data/documentaries.json or
// docs/data/documentaries.json: the Mac's server owns both (it writes the public copy with the same bytes it
// pushes to GitHub). Rewriting them here made every build re-pull the whole list and let worktree builds commit
// stale copies. It only reports what the old normalization would have changed (a drift report).
const drift = [];
for (const d of docs) {
  const clean = sanitizeDoc(d, { stripHeavyMedia: false });
  if (JSON.stringify(clean) !== JSON.stringify(d)) drift.push(`data/: ${d?.id} (${d?.title || ''})`);
}
if (fs.existsSync(PUBLIC_DOCS_PATH)) {
  try {
    const publicDocs = JSON.parse(fs.readFileSync(PUBLIC_DOCS_PATH, 'utf8'));
    if (!Array.isArray(publicDocs)) {
      drift.push('docs/data/documentaries.json is not a list');
    } else {
      const ids = (list) => list.map((d) => d?.id).join(',');
      if (ids(publicDocs) !== ids(docs)) drift.push('docs/data/documentaries.json has other documentaries than data/');
      // An empty videoFrames list is harmless (Gate 5 J4 only refuses non-empty ones): not reported.
      const withoutEmptyFrames = (doc) => ({
        ...doc,
        clips: Array.isArray(doc?.clips)
          ? doc.clips.map((c) => {
              if (!c || !Array.isArray(c.videoFrames) || c.videoFrames.length > 0) return c;
              const { videoFrames: _empty, ...rest } = c;
              return rest;
            })
          : doc?.clips,
      });
      for (const d of publicDocs) {
        const clean = sanitizeDoc(d, { stripHeavyMedia: true });
        if (JSON.stringify(clean) !== JSON.stringify(withoutEmptyFrames(d))) {
          drift.push(`docs/data/: ${d?.id} (${d?.title || ''})`);
        }
      }
    }
  } catch (err) {
    drift.push(`docs/data/documentaries.json unreadable: ${err.message}`);
  }
}
if (drift.length > 0) {
  console.log(
    `[sync-public-docs] Not rewritten (the server owns these files). Differences with the old normalization:\n  ${drift
      .slice(0, 20)
      .join('\n  ')}`
  );
} else {
  console.log(`[sync-public-docs] data/ and docs/data/ documentaries.json look normalized (${docs.length} projects).`);
}

const DATA_TTS_DIR = path.join(ROOT, 'data', 'tts-files');
const PUBLIC_TTS_DIR = path.join(ROOT, 'docs', 'tts-files');
if (fs.existsSync(DATA_TTS_DIR)) {
  fs.mkdirSync(PUBLIC_TTS_DIR, { recursive: true });
  let syncedSidecars = 0;
  for (const entry of fs.readdirSync(DATA_TTS_DIR, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.(?:align\.json|srt)$/i.test(entry.name)) continue;
    const srcPath = path.join(DATA_TTS_DIR, entry.name);
    const dstPath = path.join(PUBLIC_TTS_DIR, entry.name);
    const srcText = fs.readFileSync(srcPath, 'utf8');
    const dstText = fs.existsSync(dstPath) ? fs.readFileSync(dstPath, 'utf8') : '';
    if (srcText !== dstText) {
      writeFileAtomicUtf8(dstPath, srcText);
      syncedSidecars++;
    }
  }
  if (syncedSidecars > 0) {
    console.log(`[sync-public-docs] Synced ${syncedSidecars} tts-files sidecar(s) (.align.json/.srt) to docs/tts-files/.`);
  }
}

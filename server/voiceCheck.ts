import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFile } from './childPriority';

// Voice check (12/11/2026). The recorded narration is listened to on the Mac (Vosk, free and offline) and lined
// up word by word with the voiceover script: every stretch where the voice does not say the text is reported
// (a year or figure read differently, words skipped or added). On Video 34 the voice said "1969" for 1973
// (clip 37) and "1974" for 1975 (clip 122) while the script, the subtitles and the research agreed.
//
// "Corregir frase" re-records only the clause of one issue with the documentary's own voice, fits it into the
// exact length of the old clause (nothing after it moves) and leaves a before/after preview. The voice is
// replaced only when the producer approves, after a copy of the old one is kept in doc-backups/.
//
// Python side: scripts/voice_check_vosk.py (listen + compare) and scripts/voice_fix_vosk.py (plan + splice).
// Everything this module keeps lives in <store>/voice-checks/<docId>/ (outside git).

export interface VoiceCheckDeps {
  storeRoot: string;
  ttsDir: string;
  docsTtsDir: string;
  scriptsDir: string;
  readDocumentaries: () => any[];
  /** Python of the Vosk venv and the Spanish model folder (the English one sits next to it) */
  ensureVosk: () => Promise<{ pythonBin: string; modelDir: string }>;
  englishModelName: string;
  docLanguage: (doc: any) => 'es' | 'en';
  synthesize: (opts: {
    text: string;
    voice?: string;
    style?: string;
    speed?: string;
    language?: string;
    customStyleDescription?: string;
  }) => Promise<{ buffer: Buffer; providerUsed: string }>;
  resolveDocFolder: (doc: any) => string;
  /** The voice file changed under the same name: upload it to GitHub again on the next push */
  reuploadVoiceFiles: (names: string[]) => void;
  ffmpegPath: () => string;
}

export interface VoiceIssue {
  key: string;
  kind: 'changed' | 'missing' | 'extra';
  severity: 'error' | 'review';
  reason?: string;
  expected: string;
  heard: string;
  startSec: number;
  endSec: number;
  tokenFrom: number;
  tokenTo: number;
  sentence: string;
  heardConf: number | null;
  /** Clip whose narration holds the issue (from the clips' narration segments) */
  clipNumber?: number | null;
  dismissed?: boolean;
  fixed?: boolean;
}

interface VoiceReport {
  version: 1;
  docId: string;
  stem: string;
  audioKey: string;
  scriptHash: string;
  language: 'es' | 'en';
  createdAt: number;
  matchRate: number;
  scriptWords: number;
  heardWords: number;
  audioDurationSec: number;
  issues: VoiceIssue[];
}

/** One figure the voice read in a form other than the usual one ("2,500" heard "twenty five hundred"). */
export interface VoiceNumberReading {
  /** The figure as the script writes it, punctuation included ("2,500", "1,500.") */
  text: string;
  /** The number words heard ("twenty five hundred") */
  heard: string;
  /** Where in the voice (seconds of the voice file) */
  startSec: number;
  endSec: number;
}

interface NumberReadingsFile {
  stem: string;
  audioKey: string;
  scriptHash: string;
  createdAt: number;
  readings: VoiceNumberReading[];
  error?: string;
}

interface FixState {
  fixId: string;
  issueKey: string;
  status: 'running' | 'ready' | 'failed' | 'applied';
  step: string;
  error?: string;
  createdAt: number;
  audioKeyAtStart: string;
  clauseText?: string;
  takeText?: string;
  heardInTake?: string;
  takeSaysIt?: boolean;
  attempts?: number;
  masterStartSec?: number;
  masterEndSec?: number;
  stretchRatio?: number;
  appliedAt?: number;
  backupDir?: string;
}

interface JobState {
  kind: 'check' | 'fix';
  status: 'queued' | 'running' | 'done' | 'failed';
  step: string;
  startedAt: number;
  error?: string;
  fixId?: string;
}

const MAX_TAKE_ATTEMPTS = 3;

function sha1(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex');
}

/**
 * An id as a name of one folder: letters, digits, «.», «_», «-». Never «.» or «..» (12/22/2026): an id made of dots
 * alone turned «the folder of this correction» into the folder above — up to the root of the whole store, which
 * POST /api/voice-check/discard then deleted.
 */
export function safeId(raw: unknown): string {
  const id = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '')
    .slice(0, 120);
  return /^\.+$/.test(id) ? '' : id;
}

function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || '').trim();
        let msg = detail;
        try {
          const lastLine = detail.split('\n').filter(Boolean).pop() || '';
          const parsed = JSON.parse(lastLine);
          if (parsed?.error) msg = String(parsed.error);
        } catch {}
        reject(new Error(msg || err.message));
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function lastJsonLine(stdout: string): any {
  const line = stdout.split('\n').map((l) => l.trim()).filter(Boolean).pop() || '';
  return JSON.parse(line);
}

/** The voice the documentary plays: its stem and the files of it on this Mac. */
function voiceFilesOf(doc: any, deps: VoiceCheckDeps): { stem: string; mp3: string; wav: string } | null {
  const url =
    (typeof doc?.masterAudioUrl === 'string' && doc.masterAudioUrl.trim()) ||
    (Array.isArray(doc?.audioTracks) && typeof doc.audioTracks[0]?.audioUrl === 'string' && doc.audioTracks[0].audioUrl) ||
    '';
  const stem = path
    .basename(String(url).replace(/[?#].*$/, ''))
    .replace(/\.(?:mp3|wav)$/i, '')
    .trim();
  if (!stem || stem.startsWith('.') || /^blob:/.test(url)) return null;
  const mp3 = [path.join(deps.ttsDir, `${stem}.mp3`), path.join(deps.docsTtsDir, `${stem}.mp3`)].find((p) => fs.existsSync(p)) || '';
  if (!mp3) return null;
  const wav = path.join(deps.ttsDir, `${stem}.wav`);
  return { stem, mp3, wav: fs.existsSync(wav) ? wav : '' };
}

function audioKeyOf(file: string): string {
  try {
    const st = fs.statSync(file);
    return `${st.size}:${Math.floor(st.mtimeMs)}`;
  } catch {
    return '';
  }
}

/** Which clip's narration holds token index t of the script (clips' narration segments, in order). */
function clipForToken(doc: any, scriptTokens: string[], tokenIdx: number): number | null {
  if (!Array.isArray(doc?.clips) || tokenIdx < 0) return null;
  const norm = (s: string) => s.replace(/\[[^\]]*\]/g, ' ').split(/\s+/).filter(Boolean);
  // Words of the script before the token (without pause tags) = position in the clips' narration
  let pos = 0;
  for (let i = 0; i < Math.min(tokenIdx, scriptTokens.length); i++) if (!/^\[/.test(scriptTokens[i])) pos++;
  let acc = 0;
  for (const c of doc.clips) {
    const n = norm(String(c?.narrationSegment || '')).length;
    if (n === 0) continue;
    if (pos < acc + n) return Number(c.clipNumber) || null;
    acc += n;
  }
  return null;
}

export function registerVoiceCheckRoutes(app: any, deps: VoiceCheckDeps) {
  const rootDir = path.join(deps.storeRoot, 'voice-checks');
  const jobs = new Map<string, JobState>();
  let queue: Promise<unknown> = Promise.resolve();
  const docDir = (docId: string) => path.join(rootDir, safeId(docId));
  const reportFile = (docId: string) => path.join(docDir(docId), 'report.json');
  const dismissedFile = (docId: string) => path.join(docDir(docId), 'dismissed.json');
  const fixDir = (docId: string, fixId: string) => path.join(docDir(docId), 'fixes', safeId(fixId));
  const readingsFile = (docId: string) => path.join(docDir(docId), 'number-readings.json');
  const readingJobs = new Set<string>();
  const keepReadings = (docId: string, stem: string, audioKey: string, scriptHash: string, raw: any, error?: string) => {
    const readings: VoiceNumberReading[] = (Array.isArray(raw) ? raw : [])
      .map((r: any) => ({
        text: String(r?.text || ''),
        heard: String(r?.heard || ''),
        startSec: Number(r?.startSec),
        endSec: Number(r?.endSec),
      }))
      .filter((r: VoiceNumberReading) => r.text && r.heard && Number.isFinite(r.startSec) && Number.isFinite(r.endSec));
    const file: NumberReadingsFile = { stem, audioKey, scriptHash, createdAt: Date.now(), readings, ...(error ? { error } : {}) };
    writeJsonAtomic(readingsFile(docId), file);
  };

  const findDoc = (docId: string) => (deps.readDocumentaries() || []).find((d: any) => d && d.id === docId) || null;

  const modelFor = async (lang: 'es' | 'en') => {
    const { pythonBin, modelDir } = await deps.ensureVosk();
    if (lang === 'en') {
      const en = path.join(path.dirname(modelDir), deps.englishModelName);
      if (fs.existsSync(path.join(en, 'am', 'final.mdl'))) return { pythonBin, modelDir: en, lang: 'en' as const };
    }
    return { pythonBin, modelDir, lang: lang === 'en' ? ('es' as const) : lang };
  };

  // One listening job at a time on the Mac (Vosk uses a whole core for a few minutes), at low priority
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task);
    queue = next.catch(() => undefined);
    return next;
  };

  const python = (pythonBin: string, args: string[], timeoutMs: number) =>
    run('/usr/bin/nice', ['-n', '10', pythonBin, '-I', '-B', ...args], timeoutMs);

  const stateFor = (docId: string) => {
    const doc = findDoc(docId);
    const report = readJson<VoiceReport>(reportFile(docId));
    const dismissed = readJson<{ keys: Record<string, number> }>(dismissedFile(docId))?.keys || {};
    const files = doc ? voiceFilesOf(doc, deps) : null;
    const currentAudioKey = files ? audioKeyOf(files.mp3) : '';
    const currentScriptHash = sha1(String(doc?.voiceoverScript || ''));
    const stale = Boolean(
      report && (report.stem !== files?.stem || report.audioKey !== currentAudioKey || report.scriptHash !== currentScriptHash)
    );
    const fixes: FixState[] = [];
    try {
      for (const id of fs.readdirSync(path.join(docDir(docId), 'fixes'))) {
        const st = readJson<FixState>(path.join(fixDir(docId, id), 'state.json'));
        if (st) fixes.push(st);
      }
    } catch {}
    fixes.sort((a, b) => b.createdAt - a.createdAt);
    return {
      ok: true,
      hasVoice: Boolean(files),
      report: report
        ? { ...report, issues: report.issues.map((i) => ({ ...i, dismissed: Boolean(dismissed[i.key]) })) }
        : null,
      stale,
      reason: !doc ? 'no-doc' : !files ? 'no-voice' : !String(doc.voiceoverScript || '').trim() ? 'no-script' : '',
      job: jobs.get(docId) || null,
      fixes: fixes.slice(0, 20),
    };
  };

  const runCheck = async (docId: string) => {
    const doc = findDoc(docId);
    if (!doc) throw new Error('No existe ese documental.');
    const files = voiceFilesOf(doc, deps);
    if (!files) throw new Error('Este documental no tiene la voz grabada en la Mac.');
    const script = String(doc.voiceoverScript || '');
    if (!script.trim()) throw new Error('El documental no tiene el texto de la voz.');
    const lang = deps.docLanguage(doc);
    const { pythonBin, modelDir, lang: modelLang } = await modelFor(lang);
    const dir = docDir(docId);
    fs.mkdirSync(dir, { recursive: true });
    const scriptFile = path.join(dir, 'script.txt');
    fs.writeFileSync(scriptFile, script, 'utf8');
    const outFile = path.join(dir, 'check-out.json');
    const audioKey = audioKeyOf(files.mp3);
    jobs.set(docId, { kind: 'check', status: 'running', step: 'Escuchando la voz completa…', startedAt: Date.now() });
    await python(
      pythonBin,
      [
        path.join(deps.scriptsDir, 'voice_check_vosk.py'),
        '--audio',
        files.mp3,
        '--script-file',
        scriptFile,
        '--model-dir',
        modelDir,
        '--language',
        modelLang,
        '--output',
        outFile,
        '--stt-cache',
        path.join(dir, `stt-${files.stem}.json`),
      ],
      40 * 60 * 1000
    );
    const out = readJson<any>(outFile);
    if (!out || !Array.isArray(out.issues)) throw new Error('La revisión de la voz no dio resultado.');
    const tokens: string[] = Array.isArray(out.tokens) ? out.tokens : [];
    const issues: VoiceIssue[] = out.issues.map((i: any) => ({
      key: sha1(`${i.kind}|${i.expected}|${i.heard}|${Math.round(Number(i.startSec) || 0)}`).slice(0, 16),
      kind: i.kind,
      severity: i.severity,
      reason: i.reason,
      expected: String(i.expected || ''),
      heard: String(i.heard || ''),
      startSec: Number(i.startSec) || 0,
      endSec: Number(i.endSec) || 0,
      tokenFrom: Number(i.tokenFrom),
      tokenTo: Number(i.tokenTo),
      sentence: String(i.sentence || ''),
      heardConf: i.heardConf ?? null,
      clipNumber: clipForToken(doc, tokens, Number(i.tokenFrom) >= 0 ? Number(i.tokenFrom) : Number(i.tokenTo)),
    }));
    const report: VoiceReport = {
      version: 1,
      docId,
      stem: files.stem,
      audioKey,
      scriptHash: sha1(script),
      language: modelLang,
      createdAt: Date.now(),
      matchRate: Number(out.matchRate) || 0,
      scriptWords: Number(out.scriptWords) || 0,
      heardWords: Number(out.heardWords) || 0,
      audioDurationSec: Number(out.audioDurationSec) || 0,
      issues,
    };
    writeJsonAtomic(reportFile(docId), report);
    // The same listening says how the voice read each figure (the subtitles write them that way)
    if (Array.isArray(out.readings)) keepReadings(docId, files.stem, audioKey, sha1(script), out.readings);
    try {
      fs.unlinkSync(outFile);
    } catch {}
    console.log(
      `[VoiceCheck] ${doc.title || docId}: ${issues.filter((i) => i.severity === 'error').length} error(es), ` +
        `${issues.filter((i) => i.severity === 'review').length} para escuchar (coincidencia ${(report.matchRate * 100).toFixed(1)} %).`
    );
    return report;
  };

  const startCheck = (docId: string) => {
    const cur = jobs.get(docId);
    if (cur && (cur.status === 'running' || cur.status === 'queued')) return;
    jobs.set(docId, { kind: 'check', status: 'queued', step: 'En cola…', startedAt: Date.now() });
    enqueue(() => runCheck(docId))
      .then(() => jobs.set(docId, { kind: 'check', status: 'done', step: 'Revisión terminada', startedAt: Date.now() }))
      .catch((e: any) => {
        console.warn('[VoiceCheck] Revisión fallida:', e?.message || e);
        jobs.set(docId, { kind: 'check', status: 'failed', step: '', error: String(e?.message || e), startedAt: Date.now() });
      });
  };

  /**
   * How the voice read its figures, for the subtitles (user, 12/18/2026: Video 35 said "twenty-five hundred
   * sailors" under a "two thousand five hundred" subtitle). Listens to the voice once (the listening is kept for
   * the voice check too) without touching the voice check's report. English only: a Spanish narrator reads a
   * figure one way ("dos mil quinientos").
   */
  const runReadings = async (docId: string) => {
    const doc = findDoc(docId);
    const files = doc ? voiceFilesOf(doc, deps) : null;
    if (!doc || !files) return;
    const script = String(doc.voiceoverScript || '');
    const audioKey = audioKeyOf(files.mp3);
    const scriptHash = sha1(script);
    try {
      if (!script.trim()) throw new Error('El documental no tiene el texto de la voz.');
      const { pythonBin, modelDir, lang: modelLang } = await modelFor('en');
      if (modelLang !== 'en') throw new Error('Falta el modelo de Vosk en inglés.');
      const dir = docDir(docId);
      fs.mkdirSync(dir, { recursive: true });
      const scriptFile = path.join(dir, 'readings-script.txt');
      const outFile = path.join(dir, 'readings-out.json');
      let out: any = null;
      try {
        fs.rmSync(outFile, { force: true });
        fs.writeFileSync(scriptFile, script, 'utf8');
        await run(
          '/usr/sbin/taskpolicy',
          ['-b', pythonBin, '-I', '-B', path.join(deps.scriptsDir, 'voice_check_vosk.py'), '--audio', files.mp3, '--script-file', scriptFile,
            '--model-dir', modelDir, '--language', 'en', '--output', outFile, '--stt-cache', path.join(dir, `stt-${files.stem}.json`)],
          40 * 60 * 1000
        );
        out = readJson<any>(outFile);
      } finally {
        fs.rmSync(outFile, { force: true });
        fs.rmSync(scriptFile, { force: true });
      }
      if (!out || !Array.isArray(out.readings)) throw new Error('La escucha de la voz no dio resultado.');
      keepReadings(docId, files.stem, audioKey, scriptHash, out.readings);
      console.log(`[VoiceCheck] ${doc.title || docId}: ${out.readings.length} cifra(s) leída(s) de otra forma por la voz.`);
    } catch (e: any) {
      console.warn('[VoiceCheck] Lectura de cifras fallida:', e?.message || e);
      keepReadings(docId, files.stem, audioKey, scriptHash, [], String(e?.message || e));
    }
  };

  const saveFix = (docId: string, st: FixState) => writeJsonAtomic(path.join(fixDir(docId, st.fixId), 'state.json'), st);

  const runFix = async (docId: string, st: FixState) => {
    const doc = findDoc(docId);
    if (!doc) throw new Error('No existe ese documental.');
    const files = voiceFilesOf(doc, deps);
    if (!files) throw new Error('Este documental no tiene la voz grabada en la Mac.');
    const report = readJson<VoiceReport>(reportFile(docId));
    const issue = report?.issues.find((i) => i.key === st.issueKey);
    if (!report || !issue) throw new Error('Ese aviso ya no está en la revisión.');
    if (report.audioKey !== audioKeyOf(files.mp3)) throw new Error('La voz cambió desde la revisión: vuelve a revisarla primero.');
    const lang = deps.docLanguage(doc);
    const { pythonBin, modelDir, lang: modelLang } = await modelFor(lang);
    const dir = fixDir(docId, st.fixId);
    fs.mkdirSync(dir, { recursive: true });
    const scriptFile = path.join(dir, 'script.txt');
    fs.writeFileSync(scriptFile, String(doc.voiceoverScript || ''), 'utf8');
    const issueFile = path.join(dir, 'issue.json');
    writeJsonAtomic(issueFile, issue);

    // 1) What to re-record: the clause, with the sentence before it as context
    st.step = 'Preparando la frase…';
    saveFix(docId, st);
    const plan = lastJsonLine(
      (
        await python(
          pythonBin,
          [path.join(deps.scriptsDir, 'voice_fix_vosk.py'), 'plan', '--script-file', scriptFile, '--issue-json', issueFile, '--language', modelLang],
          60000
        )
      ).stdout
    );
    if (!plan?.ok || !plan.takeText) throw new Error('No se pudo preparar la frase.');
    st.clauseText = plan.clauseText;
    st.takeText = plan.takeText;
    const takeTextFile = path.join(dir, 'take.txt');
    fs.writeFileSync(takeTextFile, plan.takeText, 'utf8');

    // 2) The master voice as 16-bit mono WAV (the recorded WAV when the Mac kept it)
    const masterWav = files.wav || path.join(dir, 'master.wav');
    if (!files.wav) {
      st.step = 'Preparando la voz grabada…';
      saveFix(docId, st);
      await run(deps.ffmpegPath(), ['-v', 'error', '-nostdin', '-y', '-i', files.mp3, '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', masterWav], 300000);
    }
    const sttCache = path.join(docDir(docId), `stt-${files.stem}.json`);
    if (!fs.existsSync(sttCache)) throw new Error('Falta la escucha de la voz: vuelve a revisarla.');

    // 3) New takes with the documentary's own voice, until one says the clause as written
    const lead = Array.isArray(doc.audioTracks) ? doc.audioTracks[0] || {} : {};
    let result: any = null;
    for (let attempt = 1; attempt <= MAX_TAKE_ATTEMPTS; attempt++) {
      st.attempts = attempt;
      st.step = attempt === 1 ? 'Grabando la frase con la misma voz…' : `La toma ${attempt - 1} no decía bien la frase: grabando otra…`;
      saveFix(docId, st);
      const take = await deps.synthesize({
        text: plan.takeText,
        voice: lead.voice || doc.selectedVoice || 'Charon',
        style: lead.style || doc.selectedStyle || 'dramatic',
        speed: lead.speed || doc.selectedSpeed || 'medium',
        language: lead.language || doc.selectedLanguage || (lang === 'en' ? 'en' : 'es-la'),
        ...(lead.customStyleDescription ? { customStyleDescription: lead.customStyleDescription } : {}),
      });
      const isWav = take.buffer.slice(0, 4).toString('ascii') === 'RIFF';
      const takeFile = path.join(dir, `take${attempt}.${isWav ? 'wav' : 'mp3'}`);
      fs.writeFileSync(takeFile, take.buffer);
      st.step = 'Encajando la frase en la voz…';
      saveFix(docId, st);
      const out = await python(
        pythonBin,
        [
          path.join(deps.scriptsDir, 'voice_fix_vosk.py'),
          '--master',
          masterWav,
          '--script-file',
          scriptFile,
          '--stt-cache',
          sttCache,
          '--issue-json',
          issueFile,
          '--take',
          takeFile,
          '--take-text-file',
          takeTextFile,
          '--model-dir',
          modelDir,
          '--language',
          modelLang,
          '--out-dir',
          dir,
        ],
        10 * 60 * 1000
      ).catch((e) => ({ stdout: '', stderr: String(e?.message || e) }));
      if (!out.stdout) {
        if (attempt === MAX_TAKE_ATTEMPTS) throw new Error(out.stderr || 'No se pudo encajar la frase.');
        continue;
      }
      result = lastJsonLine(out.stdout);
      st.heardInTake = result.heardInTake;
      st.takeSaysIt = Boolean(result.takeSaysIt);
      if (result.takeSaysIt) break;
    }
    if (!result) throw new Error('No se pudo encajar la frase.');
    st.masterStartSec = result.masterStartSec;
    st.masterEndSec = result.masterEndSec;
    st.stretchRatio = result.stretchRatio;
    st.status = 'ready';
    st.step = result.takeSaysIt
      ? 'Lista para escuchar'
      : 'Lista, pero el reconocedor no oye la frase tal cual en la toma nueva: escúchala bien antes de aprobarla';
    saveFix(docId, st);
  };

  const applyFix = async (docId: string, st: FixState) => {
    const doc = findDoc(docId);
    if (!doc) throw new Error('No existe ese documental.');
    const files = voiceFilesOf(doc, deps);
    if (!files) throw new Error('Este documental no tiene la voz grabada en la Mac.');
    if (audioKeyOf(files.mp3) !== st.audioKeyAtStart) {
      throw new Error('La voz cambió desde que se preparó esta corrección: prepárala otra vez.');
    }
    const dir = fixDir(docId, st.fixId);
    const patchedWav = path.join(dir, 'patched.wav');
    if (!fs.existsSync(patchedWav)) throw new Error('Falta la voz corregida.');

    // Copy of the voice as it is now, before anything is replaced
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = path.join(deps.storeRoot, 'doc-backups', `voz-${safeId(docId)}-${stamp}`);
    fs.mkdirSync(backupDir, { recursive: true });
    fs.copyFileSync(files.mp3, path.join(backupDir, path.basename(files.mp3)));
    if (files.wav) fs.copyFileSync(files.wav, path.join(backupDir, path.basename(files.wav)));
    const folder = deps.resolveDocFolder(doc);
    const masterName = `Voz_Narrativa_Master_${String(doc.title || 'Documental').replace(/[^a-zA-Z0-9_-]/g, '_')}.mp3`;
    const folderVoice = folder ? path.join(folder, '02_Audio', masterName) : '';
    const oldMp3Size = fs.statSync(files.mp3).size;
    const folderHasSameVoice = Boolean(folderVoice && fs.existsSync(folderVoice) && fs.statSync(folderVoice).size === oldMp3Size);
    if (folderHasSameVoice) fs.copyFileSync(folderVoice, path.join(backupDir, masterName));

    // The new MP3 with the bitrate and rate of the old one
    let bitrate = '160k';
    let rate = '24000';
    try {
      const probe = await run(deps.ffmpegPath().replace(/ffmpeg$/, 'ffprobe'), ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=bit_rate,sample_rate', '-of', 'csv=p=0', files.mp3], 20000);
      const [sr, br] = probe.stdout.trim().split(',');
      if (Number(sr) > 0) rate = String(Number(sr));
      if (Number(br) > 0) bitrate = `${Math.round(Number(br) / 1000)}k`;
    } catch {}
    const newMp3 = path.join(dir, 'patched.mp3');
    await run(deps.ffmpegPath(), ['-v', 'error', '-nostdin', '-y', '-i', patchedWav, '-ac', '1', '-ar', rate, '-c:a', 'libmp3lame', '-b:a', bitrate, newMp3], 600000);

    const replaceFile = (src: string, dest: string) => {
      const tmp = `${dest}.tmp.${process.pid}`;
      fs.copyFileSync(src, tmp);
      fs.renameSync(tmp, dest);
    };
    replaceFile(newMp3, path.join(deps.ttsDir, `${files.stem}.mp3`));
    if (fs.existsSync(path.join(deps.docsTtsDir, `${files.stem}.mp3`)) || fs.existsSync(deps.docsTtsDir)) {
      replaceFile(newMp3, path.join(deps.docsTtsDir, `${files.stem}.mp3`));
    }
    replaceFile(patchedWav, path.join(deps.ttsDir, `${files.stem}.wav`));
    if (folderHasSameVoice) replaceFile(newMp3, folderVoice);
    deps.reuploadVoiceFiles([`${files.stem}.mp3`]);

    // The big working files go (the before / after previews stay to listen to)
    for (const f of fs.readdirSync(dir)) {
      if (/^(?:patched\.(?:wav|mp3)|master\.wav|piece\.wav|take\d+\.(?:wav|mp3))$/.test(f)) {
        try {
          fs.unlinkSync(path.join(dir, f));
        } catch {}
      }
    }
    st.status = 'applied';
    st.appliedAt = Date.now();
    st.backupDir = backupDir;
    st.step = folderHasSameVoice
      ? 'Voz reemplazada (Mac, GitHub Pages y carpeta 02_Audio)'
      : 'Voz reemplazada (Mac y GitHub Pages); la copia de 02_Audio no era la misma voz y no se tocó';
    saveFix(docId, st);
    // Mark the issue fixed in the report, then listen again to the whole voice
    const report = readJson<VoiceReport>(reportFile(docId));
    if (report) {
      report.issues = report.issues.map((i) => (i.key === st.issueKey ? { ...i, fixed: true } : i));
      writeJsonAtomic(reportFile(docId), report);
    }
    console.log(`[VoiceCheck] ${doc.title || docId}: frase corregida en la voz («${st.clauseText || ''}»). Copia previa en ${backupDir}`);
    startCheck(docId);
  };

  app.get('/api/voice-check/state', (req: any, res: any) => {
    const docId = safeId(req.query?.docId);
    if (!docId) {
      res.status(400).json({ ok: false, error: 'Falta docId.' });
      return;
    }
    res.json(stateFor(docId));
  });

  // How the voice read its figures (English documentaries): ready, pending (listening now) or not needed
  app.get('/api/voice-check/number-readings', (req: any, res: any) => {
    const docId = safeId(req.query?.docId);
    const doc = docId ? findDoc(docId) : null;
    if (!doc) {
      res.status(404).json({ ok: false, error: 'No existe ese documental.' });
      return;
    }
    const files = voiceFilesOf(doc, deps);
    if (deps.docLanguage(doc) !== 'en' || !files || !String(doc.voiceoverScript || '').trim()) {
      res.json({ ok: true, status: 'not-needed', readings: [] });
      return;
    }
    const audioKey = audioKeyOf(files.mp3);
    const scriptHash = sha1(String(doc.voiceoverScript || ''));
    res.setHeader('Cache-Control', 'no-store');
    const kept = readJson<NumberReadingsFile>(readingsFile(docId));
    const keptFits = Boolean(kept && kept.stem === files.stem && kept.audioKey === audioKey && kept.scriptHash === scriptHash);
    // A failed listening is tried again only after 6 hours (no loop on every visit)
    if (kept && keptFits && (!kept.error || Date.now() - (Number(kept.createdAt) || 0) < 6 * 3600 * 1000)) {
      res.json({ ok: true, status: kept.error ? 'failed' : 'ready', readings: kept.readings || [], ...(kept.error ? { error: kept.error } : {}) });
      return;
    }
    if (!readingJobs.has(docId)) {
      readingJobs.add(docId);
      enqueue(() => runReadings(docId))
        .catch((e: any) => console.warn('[VoiceCheck] Lectura de cifras fallida:', e?.message || e))
        .finally(() => readingJobs.delete(docId));
    }
    res.json({ ok: true, status: 'pending', readings: [] });
  });

  app.post('/api/voice-check/run', (req: any, res: any) => {
    const docId = safeId(req.body?.docId);
    if (!docId || !findDoc(docId)) {
      res.status(404).json({ ok: false, error: 'No existe ese documental.' });
      return;
    }
    startCheck(docId);
    res.json(stateFor(docId));
  });

  app.post('/api/voice-check/dismiss', (req: any, res: any) => {
    const docId = safeId(req.body?.docId);
    const key = String(req.body?.key || '').slice(0, 64);
    if (!docId || !key) {
      res.status(400).json({ ok: false, error: 'Faltan datos.' });
      return;
    }
    const file = dismissedFile(docId);
    const cur = readJson<{ keys: Record<string, number> }>(file) || { keys: {} };
    if (req.body?.undo) delete cur.keys[key];
    else cur.keys[key] = Date.now();
    writeJsonAtomic(file, cur);
    res.json(stateFor(docId));
  });

  app.post('/api/voice-check/fix', (req: any, res: any) => {
    const docId = safeId(req.body?.docId);
    const issueKey = String(req.body?.issueKey || '').slice(0, 64);
    const doc = docId ? findDoc(docId) : null;
    const files = doc ? voiceFilesOf(doc, deps) : null;
    if (!doc || !files || !issueKey) {
      res.status(400).json({ ok: false, error: 'Faltan datos o la voz.' });
      return;
    }
    const cur = jobs.get(docId);
    if (cur && (cur.status === 'running' || cur.status === 'queued')) {
      res.status(409).json({ ok: false, error: 'Ya hay una revisión o corrección en marcha para este documental.' });
      return;
    }
    const st: FixState = {
      fixId: `fix-${Date.now().toString(36)}`,
      issueKey,
      status: 'running',
      step: 'En cola…',
      createdAt: Date.now(),
      audioKeyAtStart: audioKeyOf(files.mp3),
    };
    saveFix(docId, st);
    jobs.set(docId, { kind: 'fix', status: 'queued', step: 'En cola…', startedAt: Date.now(), fixId: st.fixId });
    enqueue(async () => {
      jobs.set(docId, { kind: 'fix', status: 'running', step: 'Corrigiendo la frase…', startedAt: Date.now(), fixId: st.fixId });
      await runFix(docId, st);
    })
      .then(() => jobs.set(docId, { kind: 'fix', status: 'done', step: '', startedAt: Date.now(), fixId: st.fixId }))
      .catch((e: any) => {
        st.status = 'failed';
        st.error = String(e?.message || e);
        st.step = '';
        saveFix(docId, st);
        jobs.set(docId, { kind: 'fix', status: 'failed', step: '', error: st.error, startedAt: Date.now(), fixId: st.fixId });
      });
    res.json(stateFor(docId));
  });

  app.post('/api/voice-check/apply', async (req: any, res: any) => {
    const docId = safeId(req.body?.docId);
    const fixId = safeId(req.body?.fixId);
    const st = docId && fixId ? readJson<FixState>(path.join(fixDir(docId, fixId), 'state.json')) : null;
    if (!st || st.status !== 'ready') {
      res.status(400).json({ ok: false, error: 'Esa corrección no está lista.' });
      return;
    }
    try {
      await enqueue(() => applyFix(docId, st));
      res.json(stateFor(docId));
    } catch (e: any) {
      res.status(500).json({ ok: false, error: String(e?.message || e) });
    }
  });

  app.post('/api/voice-check/discard', (req: any, res: any) => {
    const docId = safeId(req.body?.docId);
    const fixId = safeId(req.body?.fixId);
    const dir = docId && fixId ? fixDir(docId, fixId) : '';
    // only ever the folder of one correction: directly inside this documentary's «fixes», under its own name
    const isOneFix = Boolean(dir) && path.dirname(dir) === path.join(rootDir, docId, 'fixes') && path.basename(dir) === fixId;
    if (isOneFix && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    res.json(stateFor(docId));
  });

  // Short pieces of audio to listen to on the page (the voice at one issue, or a fix's before / after)
  app.get('/api/voice-check/audio', async (req: any, res: any) => {
    const docId = safeId(req.query?.docId);
    const doc = docId ? findDoc(docId) : null;
    try {
      const fixId = safeId(req.query?.fixId);
      if (fixId) {
        const name = req.query?.which === 'after' ? 'after.mp3' : 'before.mp3';
        const file = path.join(fixDir(docId, fixId), name);
        if (!fs.existsSync(file)) {
          res.status(404).end();
          return;
        }
        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Cache-Control', 'no-store');
        fs.createReadStream(file).pipe(res);
        return;
      }
      const files = doc ? voiceFilesOf(doc, deps) : null;
      if (!files) {
        res.status(404).end();
        return;
      }
      const start = Math.max(0, Number(req.query?.start) || 0);
      const end = Math.max(start + 0.5, Number(req.query?.end) || start + 4);
      const pad = 1.5;
      const from = Math.max(0, start - pad);
      const dur = Math.min(25, end + pad - from);
      const out = await new Promise<Buffer>((resolve, reject) => {
        execFile(
          deps.ffmpegPath(),
          ['-v', 'error', '-nostdin', '-ss', from.toFixed(2), '-t', dur.toFixed(2), '-i', files.mp3, '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '96k', '-f', 'mp3', 'pipe:1'],
          { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, timeout: 30000 },
          (err, stdout) => (err ? reject(err) : resolve(stdout as unknown as Buffer))
        );
      });
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.end(out);
    } catch (e: any) {
      res.status(500).json({ ok: false, error: String(e?.message || e) });
    }
  });

  return { startCheck, stateFor };
}

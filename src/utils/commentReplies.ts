// Etapa 12: the replies to the viewers' comments, asked of Gemini web through the Mac (server/commentReplies.ts). They take
// from one to six minutes, and the page may be an iPhone behind the tunnel: the Mac keeps the question and the answer, and
// this asks for it every few seconds. What was asked is remembered here by documentary, so a reload, another documentary on
// screen or a phone that goes to sleep does not lose it.
import { useEffect, useRef, useState } from 'react';
import type { AudienceCommentReply, DocumentaryProject } from '../types';
import { getMediaBridgeSnapshot, getOrderedMediaBridgeBases, isLocalMediaRuntimeOrigin, verifyMediaBridgeHealthOrRefresh } from './mediaBridge';

const JOBS_KEY = 'huellas_comment_reply_jobs';
const LOOK_EVERY_MS = 4000;
export const NEEDS_MAC =
  '⚠️ No se pudo hablar con la Mac. Contestar comentarios necesita la Mac encendida, con Chrome abierto: Gemini web se usa desde allí.';

export interface CommentJob {
  id: string;
  /** what was typed, to give it back if it goes wrong */
  text: string;
  focus: string;
}

// (looked up each time: the tunnel gets another address when the Mac starts again)
function serverOrigin(): string {
  if (typeof window === 'undefined' || isLocalMediaRuntimeOrigin()) return '';
  const origin = String(getMediaBridgeSnapshot().activeOrigin || getOrderedMediaBridgeBases()[0] || '').replace(/\/+$/, '');
  return origin && origin !== window.location.origin ? origin : '';
}

// (the published page keeps the address of the Mac it found when it opened, and nothing on this screen looks for the new
// one: it is checked, dropped if it is dead and looked for again, as the Etapa 6 loader does. Never inside fromMac: one
// request there)
function findMacAgain(): void {
  if (typeof window === 'undefined' || isLocalMediaRuntimeOrigin()) return;
  void verifyMediaBridgeHealthOrRefresh().catch(() => '');
}

/** What the Mac says, or null when it is not there. */
export async function fromMac(route: string, init: RequestInit = {}, ms = 15000): Promise<any> {
  const origin = serverOrigin();
  // (the published page, and no address of the Mac: there is nobody to ask, Gemini web is only there)
  if (!origin && typeof window !== 'undefined' && /\.(?:github\.io|onrender\.com)$/.test(window.location.hostname)) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(`${origin}${route}`, { cache: 'no-store', ...init, signal: ctl.signal });
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** What Gemini needs to know of the documentary, and what was typed (the whole documentary is several MB). */
export function commentQuestion(doc: DocumentaryProject, typed: { text: string; focus: string; picture: string }) {
  const { publishTitle, topic, title, historicalTime, historicalLocation, primaryLanguage } = doc;
  const voiceoverScript = (doc.voiceoverScript || doc.sectionsStructure || doc.publishDescription || '').slice(0, 3500);
  return {
    documentary: { publishTitle, topic, title, historicalTime, historicalLocation, primaryLanguage, voiceoverScript },
    commentText: typed.text,
    customInstruction: typed.focus,
    imageBase64: typed.picture,
  };
}

/** Leaves the question on the Mac: `{ jobId, step }`, `{ error }`, or null when the Mac is not there. */
export async function leaveCommentQuestion(doc: DocumentaryProject, typed: { text: string; focus: string; picture: string }): Promise<any> {
  // A Mac whose server was not started again after 12/25/2026 would answer the POST with its route of before, which asked
  // the Gemini API: only a server that knows the look-up is asked. With an id nobody has, the new server says 'failed' and
  // the one of before 'Not found'
  const there = await fromMac('/api/ai/reply-comments/-');
  if (there?.status !== 'failed') {
    return there?.error === 'Not found' ? { error: 'La Mac sigue con el servidor anterior a esta página. Vuelve a pedirlo cuando se haya reiniciado.' } : there;
  }
  return fromMac(
    '/api/ai/reply-comments',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(commentQuestion(doc, typed)) },
    90000
  );
}

/** The replies as the documentary keeps them. Their ids come from the question: read twice, they go in once. */
export function commentReplyItems(job: CommentJob, replies: any[]): AudienceCommentReply[] {
  return replies.map((r, idx) => ({
    id: `reply-${job.id}-${idx}`,
    author: r.author || 'Audiencia',
    commentText: r.commentText || job.text || 'Comentario en captura',
    replyConcise: r.replyConcise || '',
    replyAlternative: r.replyAlternative || '',
    historicalContextNote: r.historicalContextNote || '',
    createdAt: new Date().toISOString(),
  }));
}

/** Looks at the Mac every few seconds until the replies are in, or there will be none. Answers how to stop looking. */
export function followCommentJob(
  job: CommentJob,
  on: {
    say: (text: string) => void;
    /** puts the replies in the documentary; false when it could not take them yet: they are asked for again */
    save: (items: AudienceCommentReply[]) => boolean;
    over: (ok: boolean) => void;
  }
): () => void {
  let stopped = false;
  let looking = false;
  let missed = 0;
  const stop = () => {
    stopped = true;
    clearInterval(timer);
  };
  const look = async () => {
    if (looking) return;
    looking = true;
    const data = await fromMac(`/api/ai/reply-comments/${job.id}`);
    looking = false;
    // (another documentary is on screen now: this answer waits on the Mac)
    if (stopped) return;
    if (data?.status === 'running') {
      missed = 0;
      on.say(`⏳ ${data.step}. Suele tardar de 1 a 6 minutos; puedes seguir con otra cosa.`);
    } else if (data?.status === 'done') {
      if (!on.save(commentReplyItems(job, data.replies))) return;
      stop();
      on.say('');
      on.over(true);
    } else if (data?.status === 'failed') {
      stop();
      on.say(`⚠️ ${data.error} Lo que escribiste sigue aquí.`);
      on.over(false);
    } else if (++missed >= 3) {
      // a phone that was asleep, a tunnel with a new address, a Mac that starts again: the answer waits, nothing is given up
      if (missed % 15 === 3) findMacAgain(); // (at the third miss, then about once a minute)
      on.say(data?.error ? `⚠️ ${data.error}` : '⏳ La Mac no responde. La respuesta se guarda allí y se sigue buscando sola cada pocos segundos.');
    }
  };
  const timer = setInterval(() => void look(), LOOK_EVERY_MS);
  void look();
  return stop;
}

function savedJobs(): Record<string, CommentJob> {
  try {
    return JSON.parse(localStorage.getItem(JOBS_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

export function useCommentReplies(opts: {
  docId: string;
  save: (docId: string, items: AudienceCommentReply[]) => boolean;
  /** what was typed goes once its replies are in, and stays when there are none */
  over: (job: CommentJob, ok: boolean) => void;
}) {
  const { docId } = opts;
  const [jobs, setJobs] = useState<Record<string, CommentJob>>(savedJobs);
  const [notices, setNotices] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const live = useRef(opts);
  live.current = opts; // (an answer that comes minutes later uses today's functions)
  const job = jobs[docId];

  const say = (id: string, text: string) => setNotices((prev) => (prev[id] === text ? prev : { ...prev, [id]: text }));
  const setJob = (id: string, next: CommentJob | null) =>
    setJobs((prev) => {
      const { [id]: _over, ...rest } = prev;
      const all = next ? { ...rest, [id]: next } : rest;
      try {
        localStorage.setItem(JOBS_KEY, JSON.stringify(all));
      } catch {}
      return all;
    });

  const ask = async (doc: DocumentaryProject, typed: { text: string; focus: string; picture: string }) => {
    if (sending || jobs[doc.id]) return;
    setSending(true);
    say(doc.id, '⏳ Dejando los comentarios en la Mac…');
    const data = await leaveCommentQuestion(doc, typed);
    setSending(false);
    if (data?.jobId) {
      setJob(doc.id, { id: String(data.jobId), text: typed.text.trim(), focus: typed.focus.trim() });
      say(doc.id, `⏳ ${data.step}.`);
    } else {
      if (!data) findMacAgain(); // (so that the next press finds the Mac at its new address)
      say(doc.id, data?.error ? `⚠️ ${data.error}` : NEEDS_MAC);
    }
  };

  useEffect(() => {
    if (!job) return;
    return followCommentJob(job, {
      say: (text) => say(docId, text),
      save: (items) => live.current.save(docId, items),
      over: (ok) => {
        setJob(docId, null);
        live.current.over(job, ok);
      },
    });
  }, [docId, job?.id]);

  return { busy: sending || Boolean(job), notice: notices[docId] || '', ask };
}

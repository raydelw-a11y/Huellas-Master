// Long questions to Gemini web (12/24/2026). The owner: «que se pueda usar Gemini web para investigaciones largas o códigos
// largos y después el agente lo revisa», and «se puede usar la misma cuenta en varias conversaciones a la vez, que sea en
// pestañas diferentes para cada una».
//
// The short route (POST /api/gemini-web/ask-external) keeps the caller waiting and gives up after six minutes. Here the
// question is written down, asked in a chat and a tab of its own, and the answer waits in a file. A restart of this server,
// of the extension or of Chrome does not lose it: the chat is found again and read, never asked twice.
//
// In <store>/gemini-long: <id>.json (how it goes), <id>.pedido.md (what was asked), <id>.md (the answer) and ajustes.json
// (how many at once). Finished ones are deleted after 14 days. The pictures of a question (<id>-1.png) go when it ends.
//
// The tabs are driven by chrome-extension/long-asks.js; the console command is scripts/gemini-largo.mjs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Express, Request, Response } from 'express';
import { writeAtomicDurable } from './docStore/fsx';

export type LongAskModel = 'NEON' | 'HELIUM' | 'DEEP_RESEARCH';
export type LongAskLevel = 'LOW' | 'HIGH';
/** waiting: Gemini said there were too many requests; it goes back to the queue by itself */
export type LongAskStatus = 'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'cancelled';

export interface LongAsk {
  id: string;
  title: string;
  /** who asked: the name of a session */
  from: string;
  model: LongAskModel;
  /** the model that answers now: Neon, or Helium when Neon does not get there; an investigation, always Helium */
  useModel: 'NEON' | 'HELIUM';
  /** optional for compatibility with older persisted JSON files */
  level?: LongAskLevel;
  status: LongAskStatus;
  /** what it is doing, for people */
  step: string;
  createdAt: number;
  updatedAt: number;
  startedAt: number;
  endedAt: number;
  /** the extension's last word about it */
  seenAt: number;
  /** every time the extension takes it: what an older try says late never spoils the newer one */
  attempt: number;
  /** times it got lost with nobody to blame (a closed tab, Chrome closed) */
  losses: number;
  /** given up for lost and not taken again yet: if whoever had it comes back, it goes on */
  strayed: boolean;
  limits: number;
  limitKind: '' | 'requests' | 'quota';
  waitUntil: number;
  chatUrl: string;
  answeredBy: string;
  error: string;
  note: string;
  promptChars: number;
  chars: number;
  /** the answer is only the part that was written when it ended */
  partial: boolean;
  /** how long that part is: a shorter one never takes its place */
  partialChars: number;
  /** since when Gemini has been saying there were too many requests */
  limitSince: number;
  /** times Gemini failed with the model it is using now */
  fails: number;
  /** its pictures, files of this same folder, until it ends */
  files?: string[];
}
/** A picture to go with a question. */
export interface LongAskPicture {
  ext: 'png' | 'jpg' | 'webp';
  data: Buffer;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
export const LONG_TEXT_MS = 30 * MIN;
export const LONG_RESEARCH_MS = 130 * MIN;
export const LONG_KEEP_MS = 14 * 24 * HOUR;
/** the extension says something every 20 seconds: after this long without a word, nobody has it any more */
export const LONG_SILENCE_MS = 12 * MIN;
/** nobody takes it (Chrome closed): it must not start by surprise days later */
export const LONG_QUEUE_MAX_MS = 48 * HOUR;
export const LONG_PROMPT_MAX = 400_000;
const REQUEST_WAITS = [5, 10, 20, 30, 60].map((m) => m * MIN);
const QUOTA_WAITS = [30, 60, 120].map((m) => m * MIN);
const LIMIT_MAX_MS = 24 * HOUR;
/** an Internet that is gone for a while must not use up every try in a row */
const LOST_WAITS = [1, 5, 20].map((m) => m * MIN);
const MAX_LOSSES = LOST_WAITS.length;
/** Google wants a person in front (a sign-in, a check that it is not a robot): it is the whole account */
const STOP_WAIT = 30 * MIN;
/** what is copied is the answer of the chat: a Canvas is another place, and Gemini likes to put long code there. The last
 *  line is how it is known to be whole: Gemini cuts a very long answer at its own limit without a word */
const lastLines = (id: string) =>
  `Contesta en el idioma del pedido, entero en este chat y sin usar Canvas; si hay código, completo y en bloques con su lenguaje. Al terminar del todo, y fuera de los bloques de código, escribe como última línea: ${endMark(id)}`;
const endMark = (id: string) => `FIN ${id}`;
/** Who is asked first. An investigation goes to Helium, with its level on High: with Neon on Low the two of 12/24/2026
 *  never got past «Starting research…», and the four of 12/25/2026 with Helium on High ended (the owner, that day) */
const firstModel = (m: LongAskModel): 'NEON' | 'HELIUM' => (m === 'NEON' ? 'NEON' : 'HELIUM');
const defaultLevel = (m: LongAskModel): LongAskLevel => (m === 'DEEP_RESEARCH' ? 'HIGH' : 'LOW');
const askLevel = (a: LongAsk): LongAskLevel => (a.level === 'HIGH' || a.level === 'LOW' ? a.level : defaultLevel(a.model));
const DEFAULT_TEXTS = 6;
const DEFAULT_RESEARCHES = 5;
const ID_RE = /^gl-[0-9]{8}-[0-9]{4}-[0-9a-f]{6}$/;

// ------------------------------------------------------------------ what never goes out

// What a secret looks like by itself; the third one, when there is, says whether what it found is one
const SECRET_SHAPES: Array<[string, RegExp, ((found: string) => boolean)?]> = [
  ['una clave de GitHub', /\b(?:gh[pousr]_[0-9A-Za-z]{20,}|github_pat_[0-9A-Za-z_]{20,})/],
  ['una clave de Google', /\b(?:AIza[0-9A-Za-z_-]{30,}|ya29\.[0-9A-Za-z_-]{20,}|GOCSPX-[0-9A-Za-z_-]{20,}|AQ\.[0-9A-Za-z_-]{30,})/],
  ['una clave de Anthropic', /\bsk-ant-[0-9A-Za-z_-]{20,}/],
  ['una clave de OpenAI', /\bsk-(?=[A-Za-z_-]{0,200}[0-9])[0-9A-Za-z_-]{20,}/],
  ['una clave de AWS', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['una clave de Slack', /\bxox[abeprs]-[0-9A-Za-z-]{10,}|hooks\.slack\.com\/services\/[0-9A-Za-z/]{20,}/],
  ['una clave de Stripe', /\b[rs]k_(?:live|test)_[0-9A-Za-z]{16,}/],
  ['una clave de npm', /\bnpm_[0-9A-Za-z]{30,}/],
  ['una clave de Hugging Face', /\bhf_[0-9A-Za-z]{30,}/],
  ['un token JWT', /\beyJ[0-9A-Za-z_-]{10,}\.[0-9A-Za-z_-]{10,}\.[0-9A-Za-z_-]{8,}/],
  ['una clave privada', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
  ['una dirección con usuario y contraseña', /\b[a-z][a-z0-9+.-]{1,12}:\/\/([^\s/:@"'`${}<>]{1,80}:[^\s/@"'`${}<>]{4,300})@/gi, (v) => isUserAndPassword(v)],
  ['un token de acceso', /\b(?:[Bb]earer|BEARER)[ \t]+((?=[0-9A-Za-z._~+/=-]{0,300}[0-9])[0-9A-Za-z._~+/=-]{16,3000})/g, (v) => !areWords(v)],
  // (in base64)
  ['un usuario y contraseña de una cabecera', /\bbasic[ \t]+([0-9A-Za-z+/]{8,2000}={0,2})/gi, (v) => isUserAndPassword(Buffer.from(v, 'base64').toString('utf8'))],
  [
    'un usuario y contraseña de una orden',
    /\bcurl\b(?:(?!&&)[^\n|;\\]|\\\r?\n|\\.){0,300}?[ \t](?:-u[ \t]{0,3}|--user[ \t=]{1,3})["']?([^\s:"'`${}<>]{1,80}:[^\s"'`${}<>]{4,200})/g,
    (v) => !/^\d+:\d+$/.test(v) && isUserAndPassword(v),
  ],
  [
    'la contraseña de una orden',
    /(?:\bmysql\w{0,8}\b[^\n|;&]{0,200}?[ \t]-p|\b(?:sshpass|docker[ \t]+login)\b[^\n|;&]{0,200}?[ \t]-p[ \t]?)([^\s"'`${}<>-][^\s"'`${}<>]{4,80})/g,
    (v) => /[a-z]/i.test(v) && isWrittenValue('password', v, false),
  ],
  [
    'una dirección con una clave',
    /[?&](?:api_?key|access_?token|token|key|auth|sig|signature)=((?=[\w%.~+-]{0,300}[0-9])(?=[\w%.~+-]{0,300}[A-Za-z])[\w%.~+-]{20,300})/gi,
    (v) => !areWords(v),
  ],
  // a table of notes, `| Contraseña | … |`, and what is written under «Contraseña:»
  ['una contraseña o clave escrita', /^[ \t]*\|[^\n]{0,200}?(?:contrase[ñn]a|password|clave|api[ _-]?key)[\W]{0,4}\|[ \t]*`?([^\s|`]{6,80})`?[ \t]*\|/gim, (v) => isWrittenValue('password', v, false)],
  [
    'una contraseña o clave escrita',
    /(?:contrase[ñn]a|password|clave|api[ _-]?key)\**[ \t]*:\**[ \t]*\r?\n[ \t]*`?([^\s`]{6,80})`?[ \t]*(?=\r?\n|$)/gi,
    (v) => /[0-9]/.test(v) && /[a-z]/i.test(v) && isWrittenValue('password', v, false),
  ],
  ['una cookie de sesión', /\bcookie["']?[ \t]*[:=][ \t]*["']?(?:[\w-]{1,60}=[^\s;"'`]{0,300};[ \t]*){0,30}[\w-]{1,60}=(?=[^\s;"']{0,300}[0-9])[^\s;"'`${}<>]{12,}/i],
  // what opens this Mac from outside (server/tunnelAccessPaths.ts), also one of another day
  ['la llave del túnel', /(?:\b|%3F|%26)(?:hk|huellas_hk|x-huellas-access)["']?[ \t]*(?:[:=]|%3D)[ \t]*["']?[0-9a-f]{32,}/i],
  ['la dirección del túnel de esta Mac', /\bhttps?:\/\/[a-z0-9]+(?:-[a-z0-9]+){2,}\.trycloudflare\.com/i],
];
const PLACEHOLDER =
  /^(?:x{3,}|\*{3,}|\.{3,}|…|•+|<|\$|%|\{|\[|(?:null|undefined|true|false|none|string|number|boolean|unknown|your|tu|mi|example|ejemplo|placeholder|changeme|redacted|oculto|test|prueba)(?:[^0-9a-z]|$)|(?:big)?u?int\d|float\d|base\d|sha-?\d|utf-?\d)/i;
const ITS_OWN_NAME = /^(?:contrase(?:ñ|n|&ntilde;?)a?|password|passwd|passphrase|pass|pwd|clave|token|secret)\d?\W*$/i;
/** `segunda-guerra-mundial-1939-1945`, `login-with-oauth2` */
const areWords = (v: string) => /^-{0,2}[a-z]+\d?(?:[-_.][a-z]+\d?)*(?:[-_.]\d{1,4})*$/i.test(v);
/** `ana:…`, and not `user:password` */
function isUserAndPassword(v: string): boolean {
  const [, user, password] = /^([^\p{C}\ufffd:]+):([^\p{C}\ufffd]+)$/u.exec(v) || [];
  return Boolean(password) && password !== user && !PLACEHOLDER.test(password) && !ITS_OWN_NAME.test(password);
}
const ENV_NAME = /key|token|secret|pass|pwd|clave|credential|auth|cookie|session|private/i;
// What a secret is called (not «Secretary»)
const SECRET_NAME =
  /[\w-]{0,40}(?:password|passwd|passphrase|pwd|contrase[ñn]a|(?<![A-Za-z])pass(?:code)?(?![A-Za-z])|secret(?![aeio])|secret[oa]s?(?![a-záéíóúñ])|(?:api|access|private|encryption|signing|master|session|client|auth|service)[ _-]?key|(?<=[a-z0-9]_)key|token|(?:llave|palabra)(?=[ \t]+secreta)|clave)[\w-]{0,40}(?:[ \t]+\(?(?:secreta|nueva|actual|antigua|anterior|temporal|maestra|principal|wi-?fi|admin|root|correo|e?mail|gmail|google|youtube|new|old|current|temporary|default)\)?(?![\w-]))?/;
// …and what comes between its name and its value: `password: `, `PASSWORD=`, `**Contraseña:** `, `\"password\":\"`,
// `la contraseña del panel es `, `env.PASSWORD || '`, `password === '`, `--password `, `<password>…</`
const BETWEEN =
  /(?:[\\"'`*\]]{0,4}|[ \t]+(?:de|del|para|en|of|for|to|on)\b[^\n:=.;,"'`]{1,40}?)[ \t]*(?:(?:[!=]==?|=>|\|\||\?\?)[ \t]*(?=["'`])|:=|=|:|\b(?:es|is)\b:?|(?<=(?:^|[\s"'`])--?[\w-]{2,40})[ \t](?=[^\s-])|(?<=<[\w:.-]{1,60})>(?=[^\s<>]{1,300}<\/))\*{0,2}[ \t]*/;
/** Group 1 the name, group 2 a quoted value, group 3 a bare one. */
const NAMED = new RegExp(`(${SECRET_NAME.source})${BETWEEN.source}(?:\\\\?["'\`]([^"'\`\\n\\\\]{1,300})\\\\?["'\`]|([^\\s"'\`,;<]{1,300}))`, 'gi');

/** A value somebody wrote down, not a type, a variable or an example. */
function isWrittenValue(name: string, value: string, quoted: boolean): boolean {
  const v = quoted ? value.trim() : value.replace(/[).,;]+$/, '');
  if (v.length < 6 || /\s/.test(v) || PLACEHOLDER.test(v) || ITS_OWN_NAME.test(v)) return false;
  // where it is kept, or what is asked of it: `--password-stdin`, `PASSWORD_FILE`, `'password' => 'required|min:8'`
  if (/(?:stdin|file|path|field|input|label|hint|length|iterations|rounds|pattern|policy|type|name)$/i.test(name) || /^(?:required|nullable|sometimes)\b/.test(v)) return false;
  // a folder or an address (`PWD=/Users/ana/x2`): what these carry is looked at by itself
  if (/^(?:~|\.{1,2})?\/[\w.-]+(?:\/|$)|^https?:\/\/|^(?:file|env):/i.test(v)) return false;
  if (/[(){}[\]<>]|=>|\$\{/.test(v)) return false;
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(v)) return false; // THE_NAME_OF_ANOTHER_ONE
  if (!quoted && /^[A-Za-z_$][\w$]*(?:[?!]?\.[A-Za-z_$][\w$]*)+$/.test(v)) return false; // process.env.SOMETHING
  const digit = /[0-9]/.test(v);
  const letter = /[A-Za-z]/.test(v);
  // (how many rounds, a length, a date: a number is only a password when nothing else is said)
  if (!letter && /^[\d.,:/-]+$/.test(v)) return /(?:password|passwd|passphrase|pwd|contrase[ñn]a)$/i.test(name.split(/[ \t]/)[0]);
  // («pass» is also a step of a render: only with letters and numbers together, and not a measure: `pass: 1080p60`)
  if (/(?:^|[^a-z])pass(?:code)?(?:[^a-z]|$)/i.test(name)) {
    if (/(?:low|high|band|two|one|multi|single)[-_]pass$/i.test(name) || /^[a-z]+(?:[-_][a-z]+)*[-_]?\d$/.test(v)) return false;
    return digit && letter && (quoted || !/^\d+(?:[:=][a-z]|(?:[.,:x/]\d+)*[a-z]{0,5}\d{0,3}$)/i.test(v));
  }
  // («clave» and «Top Secret: …» name ordinary things too)
  const loose = !quoted && /^(?:top-)?secret[oa]?s?$/i.test(name);
  if ((loose || /^clave(?:[ \t]|$)/i.test(name)) && v.length >= 8 && digit && /[a-z]/.test(v) && /[A-Z]/.test(v)) {
    // (not `videoPrompt2`, `Clip_12_1080p` nor «Stalingrado-1942»)
    if (!/^[a-z]+(?:[A-Z][a-z]+)+\d*$|^[A-Za-z]+(?:_[A-Za-z0-9]+)+$|^[A-Za-zÀ-ÿ]+(?:-[A-Za-zÀ-ÿ]+)*-[A-Za-z]{0,3}\d{1,4}$/.test(v)) return true;
  }
  // «clave», «token» and «key» also name ordinary things (a map's key, a design token): only what looks made at random
  // (nor is the place where a password is kept: `PASSWORD_STORAGE_KEY = 'huellas-pass-v1'`)
  if (loose || /pass[\w-]*key$/i.test(name) || !/password|passwd|passphrase|pwd|contrase|secret/i.test(name)) {
    if (/^-{0,2}[a-z]+(?:[-_.:/][a-z0-9]+)+$/i.test(v) || /^[A-Za-z][a-z]*(?:\d*[A-Z][a-z]+)+(?:[A-Z]?\d+)?$/.test(v)) return false;
    return v.length >= 16 && digit && letter && new Set(v).size >= 10;
  }
  return digit || /[!@#%^&*+~]/.test(v) || (quoted && v.length >= 10 && /[a-z]/.test(v) && /[A-Z]/.test(v) && !/^[a-z]+(?:[A-Z][a-z]+)+$/.test(v));
}

/** «Personaje clave: …», «Khyber Pass: …», «The secret of the P-51: …»: the words around say it is something else. */
function isAnotherThing(source: string, index: number, name: string): boolean {
  if (/^(?:secret[oa]?s?|pass)$/i.test(name) && /^[ \t]+(?:of|to|for|in|on|de|del|para|en)\b/i.test(source.slice(index + name.length, index + name.length + 12))) return true;
  const before = /([\p{L}\p{N}]+)[ \t]+$/u.exec(source.slice(Math.max(0, index - 40), index))?.[1] || '';
  if (/^clave/i.test(name)) return before.length > 3 && !/^(?:esta|nueva|misma|vieja|antigua|para|como|pero|tiene)$/i.test(before);
  return /^pass$/i.test(name) && (/^(?:boarding|mountain|press|season|first|second|third|final|render)$/i.test(before) || (/^P/.test(name) && /^\p{Lu}/u.test(before)));
}

/** What kind of secret the text carries and on which line, or null. The value is never given back. */
export function findSecret(text: string, env: Record<string, string | undefined> = {}): { kind: string; line: number } | null {
  const at = (kind: string, index: number, source = text) => ({ kind, line: source.slice(0, index).split('\n').length });
  for (const [kind, re, real] of SECRET_SHAPES) {
    if (!real) {
      const m = re.exec(text);
      if (m) return at(kind, m.index);
    } else for (const m of text.matchAll(re)) if (real(m[1])) return at(kind, m.index ?? 0);
  }
  for (const [name, raw] of Object.entries(env)) {
    const value = String(raw || '').trim();
    if (value.length < 8 || !ENV_NAME.test(name)) continue;
    // the same letters inside a longer word are another word; a key made at random is itself wherever it is
    const word = value.length < 20 || !/[0-9]/.test(value);
    for (let i = text.indexOf(value); i >= 0; i = text.indexOf(value, i + 1)) {
      if (!word) return at(`el valor de una clave guardada en esta Mac (${name})`, i);
      if (/\w/.test(text[i - 1] || '') && /^\w/.test(value)) continue;
      if (/\w/.test(text[i + value.length] || '') && /\w$/.test(value)) continue;
      return at(`el valor de una clave guardada en esta Mac (${name})`, i);
    }
  }
  // `const apiKey: string = '…'`: without its type, the name is beside its value (no line is added or taken away)
  const bare = text
    .replace(/([\w$][?!]?)[ \t]*:[ \t]*[A-Za-z_][\w.<>[\]| ]{0,60}?(?=[ \t]*=[ \t]*[\w$"'`])/g, '$1')
    // `apiKey = String(process.env.X || '…')`: the value is the one written behind
    .replace(/([:=][ \t]*)(?:String)?\(?[A-Za-z_$][\w$.?!]{0,80}(?:\[["'][\w-]{1,60}["']\])?[ \t]*(?:\|\||\?\?)[ \t]*(?=["'`])/g, '$1')
    // `os.getenv('X', '…')`, `define('X', '…')`
    .replace(/\b(?:getenv|get|env|define)\([ \t]*(["'])([\w.-]{1,60})\1[ \t]*,[ \t]*(?=["'`])/g, '$2=');
  // (as it is written too: what is taken away there could be the value itself, `password: … user=ana`)
  for (const source of [text, bare]) {
    for (const m of source.matchAll(NAMED)) {
      const quoted = m[2] !== undefined;
      if (isAnotherThing(source, m.index ?? 0, m[1])) continue;
      if (isWrittenValue(m[1], quoted ? m[2] : m[3], quoted)) return at('una contraseña o clave escrita', m.index ?? 0, source);
    }
  }
  return null;
}

// ------------------------------------------------------------------ the queue

export interface LongAskDeps {
  dir: string;
  now?: () => number;
  /** what this server knows by names that sound like a secret: those values never go out */
  env?: () => Record<string, string | undefined>;
  /** there is something new for the extension */
  wake?: () => void;
  log?: (line: string) => void;
  /** Shared global 5-second spacing gate for new Gemini Web sends (server/geminiSendSpacing.ts). */
  tryAcquireSendSlot?: (key: string) => { ok: true } | { ok: false; retryAfterMs: number };
}

/** What the extension says about a question it has in its hands. */
export interface LongAskResult {
  id?: string;
  attempt?: number;
  ok?: boolean;
  text?: string;
  model?: string;
  label?: string;
  chatUrl?: string;
  note?: string;
  partial?: boolean;
  error?: string;
  /** requests: «demasiadas solicitudes»; quota: this model (or Deep Research) has no uses left for now */
  limit?: 'requests' | 'quota' | '';
  /** the tab or the browser went away: nothing to do with Gemini */
  lost?: boolean;
  /** its chat does not have the question: it is asked again in a new one */
  noChat?: boolean;
  /** it was never sent: the same model again, not the other one */
  unsent?: boolean;
  /** it needs a person (sign in, a check that it is not a robot) */
  stop?: boolean;
  /** the investigation had already started: another model would only start all over */
  researching?: boolean;
  /** all its time went by: the same model would only spend it again */
  late?: boolean;
}

/** What the callers see of a question. */
export interface LongAskView extends LongAsk {
  file: string;
  promptFile: string;
  hasText: boolean;
}
/** What the extension gets to work with. */
export interface LongAskOrder {
  id: string;
  attempt: number;
  kind: 'text' | 'research';
  model: 'NEON' | 'HELIUM';
  /** the «Thinking level» it is asked with */
  level: LongAskLevel;
  chatUrl: string;
  ms: number;
  prompt: string;
  /** how much of it is the question itself; what follows is what every question says at its end */
  promptChars: number;
  /** its pictures, where they are on this Mac: attached before writing */
  files?: string[];
}
interface Said {
  ok: boolean;
  error?: string;
}
interface SaidToCaller extends Said {
  code?: number;
  ask?: LongAskView;
  /** what kind of secret it carried, and on which line */
  secret?: string;
  line?: number;
  already?: boolean;
}
interface SaidToExtension extends Said {
  ask?: LongAskOrder;
  /** nobody wants it any more: its tab can go */
  forget?: boolean;
}

/** The answer without the line that says it is whole, and whether that line was there. */
export function withoutEndMark(text: string, mark: string): { text: string; whole: boolean } {
  const at = text.lastIndexOf(mark);
  if (at < 0) return { text, whole: false };
  const from = text.lastIndexOf('\n', at) + 1;
  const rest = text.slice(at + mark.length);
  if (/[\p{L}\p{N}]/u.test(rest)) {
    // Named in the middle of an answer it is not the end of it. On a line of its own and with a few words under it («¿Quieres
    // que añada pruebas?»), it is: only that line goes
    const line = `${text.slice(from, at)}${rest.split('\n')[0]}`;
    if (/[\p{L}\p{N}]/u.test(line) || rest.length > 300 || /`{3,}|~{3,}/.test(rest)) return { text, whole: false };
    return { text: `${text.slice(0, from).trimEnd()}\n\n${rest.slice(rest.indexOf('\n')).trim()}`.trim(), whole: true };
  }
  // (the marks around it go; those of what is before it on the same line stay: `server.ts`, **42**, </html>)
  const before = text.slice(from, at).replace(/(^|\s)[*_`#>/<!{|-]+\s*$/, '$1').trimEnd();
  // a code block that was still open there keeps its closing line
  const after = /\n[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(text.slice(at));
  return { text: `${text.slice(0, from)}${before}${after ? `\n${after[1]}` : ''}`.replace(/\n{2,}(`{3,}|~{3,})$/, '\n$1').trim(), whole: true };
}

export type LongAsks = ReturnType<typeof createLongAsks>;

export function createLongAsks(deps: LongAskDeps) {
  const now = deps.now || Date.now;
  const log = deps.log || ((line: string) => console.log(line));
  const asks = new Map<string, LongAsk>();
  const file = (id: string, ext: string) => path.join(deps.dir, `${id}${ext}`);
  const settingsFile = path.join(deps.dir, 'ajustes.json');
  // too many requests, or Google asking for a person, is about the whole account: nothing new goes out until then
  let pausedUntil = 0;
  let pausedWhy = '';
  const pause = (until: number, why: string) => {
    if (until <= pausedUntil) return;
    pausedUntil = until;
    pausedWhy = why;
  };
  let lastSweepAt = 0;
  let lastLookAt = 0;
  let attaches = true;
  let lastCleanAt = 0;
  // nobody could tell it anything before this: the server was down, or the whole Mac was asleep
  let listeningSince = now();

  const save = (a: LongAsk) => {
    a.updatedAt = now();
    try {
      writeAtomicDurable(file(a.id, '.json'), JSON.stringify(a, null, 2));
    } catch (err: any) {
      log(`[Gemini largo] No se pudo guardar el estado de ${a.id}: ${String(err?.message || err)}`);
    }
  };

  const isResearch = (a: LongAsk) => a.model === 'DEEP_RESEARCH';
  const isOver = (a: LongAsk) => a.status === 'done' || a.status === 'failed' || a.status === 'cancelled';
  const inOrder = () => [...asks.values()].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));

  let settingsSeen = { mtime: -1, textAtOnce: DEFAULT_TEXTS, researchAtOnce: DEFAULT_RESEARCHES };
  const settings = () => {
    try {
      const mtime = fs.statSync(settingsFile).mtimeMs;
      if (mtime !== settingsSeen.mtime) {
        const raw = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
        // (0 turns it off, without a restart)
        const num = (v: unknown, dflt: number, max: number) => {
          const n = typeof v === 'number' || (typeof v === 'string' && v.trim()) ? Number(v) : NaN;
          return n >= 0 ? Math.min(max, Math.floor(n)) : dflt;
        };
        settingsSeen = {
          mtime,
          textAtOnce: num(raw?.textos_a_la_vez, DEFAULT_TEXTS, 30),
          researchAtOnce: num(raw?.investigaciones_a_la_vez, DEFAULT_RESEARCHES, 10),
        };
      }
    } catch {
      // no file yet, or half edited: what was read last still holds
    }
    return { textAtOnce: settingsSeen.textAtOnce, researchAtOnce: settingsSeen.researchAtOnce, file: settingsFile };
  };

  const load = () => {
    fs.mkdirSync(deps.dir, { recursive: true });
    if (!fs.existsSync(settingsFile)) {
      writeAtomicDurable(
        settingsFile,
        `${JSON.stringify({ textos_a_la_vez: DEFAULT_TEXTS, investigaciones_a_la_vez: DEFAULT_RESEARCHES }, null, 2)}\n`
      );
    }
    for (const name of fs.readdirSync(deps.dir)) {
      const id = name.replace(/\.json$/, '');
      if (!name.endsWith('.json') || !ID_RE.test(id)) continue;
      try {
        const a = JSON.parse(fs.readFileSync(path.join(deps.dir, name), 'utf8')) as LongAsk;
        if (!a || a.id !== id || !a.status) continue;
        asks.set(id, a);
        if (a.status === 'waiting' && a.limitKind === 'requests') pause(a.waitUntil, 'Gemini pidió menos solicitudes');
      } catch (err: any) {
        log(`[Gemini largo] ${name} no se puede leer: ${String(err?.message || err)}`);
      }
    }
    // A picture is written before its question: a server killed between the two leaves a private screenshot that nobody
    // knows of. Swept here, but not while it is fresh: a second server that starts and leaves (the port is taken) must not
    // remove what the one that runs has just written
    for (const name of fs.readdirSync(deps.dir)) {
      const m = /^(gl-[0-9]{8}-[0-9]{4}-[0-9a-f]{6})-\d+\.(?:png|jpg|webp)(?:\.tmp\..+)?$/.exec(name);
      if (!m || asks.get(m[1])?.files?.includes(name)) continue;
      try {
        const p = path.join(deps.dir, name);
        if (Date.now() - fs.statSync(p).mtimeMs > 10 * MIN) fs.rmSync(p, { force: true });
      } catch {}
    }
  };
  try {
    load();
  } catch (err: any) {
    log(`[Gemini largo] No se pudo abrir ${deps.dir}: ${String(err?.message || err)}`);
  }

  const dropFiles = (a: LongAsk) => {
    for (const name of a.files || []) {
      try {
        fs.rmSync(file(name, ''), { force: true });
      } catch {}
    }
    delete a.files;
  };
  const end = (a: LongAsk, status: 'done' | 'failed' | 'cancelled', step: string) => {
    a.status = status;
    a.step = step;
    a.endedAt = now();
    a.waitUntil = 0;
    dropFiles(a);
    save(a);
    log(`[Gemini largo] ${a.id} (${a.title}): ${step}`);
  };
  const again = (a: LongAsk, step: string, keepChat: boolean, wait = 0) => {
    a.status = 'queued';
    a.step = step;
    a.waitUntil = wait ? now() + wait : 0;
    if (!keepChat) a.chatUrl = '';
    save(a);
    log(`[Gemini largo] ${a.id} (${a.title}): ${step}`);
  };
  const lost = (a: LongAsk, why: string) => {
    a.losses += 1;
    a.strayed = true;
    // with its chat known, what comes next is reading it, not asking again
    if (a.losses <= MAX_LOSSES) {
      const wait = LOST_WAITS[a.losses - 1];
      again(a, `${why}; en ${wait / MIN} min ${a.chatUrl ? 'se busca la respuesta en su chat' : 'se vuelve a pedir'}`, true, wait);
    } else {
      a.error = `${why} (${a.losses} veces)`;
      end(a, 'failed', a.error);
    }
  };

  const clean = () => {
    for (const a of inOrder()) {
      if (!isOver(a) || now() - (a.endedAt || a.updatedAt) < LONG_KEEP_MS) continue;
      for (const ext of ['.md', '.pedido.md', '.json']) {
        try {
          fs.rmSync(file(a.id, ext), { force: true });
        } catch {}
      }
      asks.delete(a.id);
    }
  };

  /** What time alone changes: a wait that is over, a question nobody has any more, old files. */
  const sweep = () => {
    const at = now();
    if (at - lastSweepAt < 5000 && lastSweepAt) return;
    // the extension looks every second: two minutes without a look is not a question that got lost
    if (at - lastSweepAt > 2 * MIN) listeningSince = at;
    lastSweepAt = at;
    for (const a of asks.values()) {
      if (a.status === 'waiting' && at >= a.waitUntil) again(a, 'En cola otra vez tras la espera', false);
      else if (a.status === 'running' && at - Math.max(a.seenAt, listeningSince) > LONG_SILENCE_MS) lost(a, 'La extensión dejó de dar noticias');
      else if (a.status === 'queued' && at - Math.max(a.updatedAt, a.waitUntil) > LONG_QUEUE_MAX_MS) {
        a.error = 'Nadie lo tomó en 48 horas (¿estaba cerrado Chrome?)';
        end(a, 'failed', a.error);
      }
    }
    if (at - lastCleanAt > 6 * HOUR) {
      lastCleanAt = at;
      clean();
    }
  };

  const running = (research: boolean) => [...asks.values()].filter((a) => a.status === 'running' && isResearch(a) === research).length;

  /** The ones the extension may take now, oldest first. */
  const toDeliver = () => {
    sweep();
    if (now() < pausedUntil) return [];
    const s = settings();
    let texts = s.textAtOnce - running(false);
    let researches = s.researchAtOnce - running(true);
    const out: LongAsk[] = [];
    for (const a of inOrder()) {
      // (what cannot go now keeps no place: one whose wait is not over, and one with pictures while the extension that looks
      // cannot attach, or the plain ones behind it would wait for nothing)
      if (a.status !== 'queued' || now() < a.waitUntil || (a.files && !attaches)) continue;
      if (isResearch(a) ? researches-- > 0 : texts-- > 0) out.push(a);
    }
    return out;
  };

  const find = (id: unknown) => (ID_RE.test(String(id || '')) ? asks.get(String(id)) || null : null);

  /** Why a question that waits is waiting, for people. */
  const why = (a: LongAsk): string => {
    if (a.status !== 'queued') return a.step;
    if (now() - Math.max(lastLookAt, listeningSince, a.createdAt) > MIN) {
      return 'En cola: la extensión no pregunta por él (¿está abierto Chrome con Huellas Master, y la extensión es la 2.9.113 o posterior?)';
    }
    if (now() < pausedUntil) {
      return `En cola: ${pausedWhy}; sigue en ${Math.max(1, Math.ceil((pausedUntil - now()) / MIN))} min`;
    }
    if (now() < a.waitUntil) return a.step;
    if (a.files && !attaches) return 'En cola: la extensión de Chrome todavía no sabe adjuntar imágenes; se pone al día sola en cuanto queda libre';
    const s = settings();
    const ahead = inOrder().filter((x) => x.status === 'queued' && isResearch(x) === isResearch(a) && x.createdAt < a.createdAt && (attaches || !x.files)).length;
    const busy = running(isResearch(a));
    const max = isResearch(a) ? s.researchAtOnce : s.textAtOnce;
    if (!max) return `En cola: ${isResearch(a) ? 'las investigaciones están apagadas' : 'los pedidos de texto están apagados'} en ajustes.json`;
    if (busy + ahead < max) return a.step;
    return isResearch(a)
      ? `En cola: hay ${busy} investigación(es) en marcha (hasta ${max} a la vez, porque Google las limita)${ahead ? ` y ${ahead} por delante` : ''}`
      : `En cola: hay ${busy} pedido(s) en marcha (hasta ${max} a la vez)${ahead ? ` y ${ahead} por delante` : ''}`;
  };

  const view = (a: LongAsk): LongAskView => ({
    ...a,
    step: why(a),
    file: file(a.id, '.md'),
    promptFile: file(a.id, '.pedido.md'),
    hasText: a.status === 'done' || a.partial,
  });

  /** `pictures` come from this server's own code, never from what a request says: no file of the disk goes out by its name. */
  const add = (input: { prompt?: unknown; model?: unknown; level?: unknown; title?: unknown; from?: unknown }, pictures: LongAskPicture[] = []): SaidToCaller => {
    const raw = String(input.prompt ?? '').replace(/\r\n/g, '\n');
    const prompt = raw.replace(/^\n+/, '').trimEnd();
    const m = String(input.model || 'NEON').trim().toUpperCase().replace(/[\s-]+/g, '_');
    const model: LongAskModel | '' =
      m === 'NEON' || m === 'HELIUM' ? m : /^(?:DEEP_RESEARCH|INVESTIGAR|INVESTIGACION|INVESTIGACIÓN)$/.test(m) ? 'DEEP_RESEARCH' : '';
    if (!prompt) return { ok: false, code: 400, error: 'Falta el texto del pedido.' };
    if (!model) return { ok: false, code: 400, error: 'El modelo es NEON, HELIUM o DEEP_RESEARCH.' };
    const rawLevel = input.level === undefined || input.level === null ? '' : String(input.level).trim().toUpperCase();
    const level: LongAskLevel | '' = !rawLevel ? defaultLevel(model) : rawLevel === 'HIGH' || rawLevel === 'LOW' ? rawLevel : '';
    if (!level) return { ok: false, code: 400, error: 'El nivel es HIGH o LOW.' };
    if (prompt.length > LONG_PROMPT_MAX) {
      return { ok: false, code: 413, error: `El pedido tiene ${prompt.length} caracteres; el máximo es ${LONG_PROMPT_MAX}. Repártelo en varios.` };
    }
    // (its title and who asks are written down and shown: the same goes for them)
    for (const [where, text] of [['', raw], ['el título', input.title], ['el nombre de quien lo pide', input.from]] as const) {
      const secret = findSecret(String(text ?? ''), deps.env?.() || {});
      if (!secret) continue;
      return {
        ok: false,
        code: 422,
        secret: secret.kind,
        line: where ? undefined : secret.line,
        error: `No se envía: en ${where || `la línea ${secret.line} (contando el texto y los archivos seguidos)`} hay ${secret.kind}. A Gemini no se le pasan claves ni contraseñas; quítala y vuelve a pedirlo.`,
      };
    }
    const at = now();
    const stamp = new Date(at).toLocaleString('sv-SE', { timeZone: 'America/New_York' }).replace(/[-:]/g, '');
    let id = '';
    do id = `gl-${stamp.slice(0, 8)}-${stamp.slice(9, 13)}-${crypto.randomBytes(3).toString('hex')}`;
    while (asks.has(id));
    const line = (v: unknown, max: number) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
    const a: LongAsk = {
      id,
      title: line(input.title, 120) || line(prompt.split('\n')[0], 80),
      from: line(input.from, 80),
      model,
      useModel: firstModel(model),
      level,
      status: 'queued',
      step: 'En cola: la extensión lo toma enseguida',
      createdAt: at,
      updatedAt: at,
      startedAt: 0,
      endedAt: 0,
      seenAt: 0,
      attempt: 0,
      losses: 0,
      strayed: false,
      limits: 0,
      limitKind: '',
      waitUntil: 0,
      chatUrl: '',
      answeredBy: '',
      error: '',
      note: '',
      promptChars: prompt.length,
      chars: 0,
      partial: false,
      partialChars: 0,
      limitSince: 0,
      fails: 0,
      ...(pictures.length ? { files: pictures.map((p, i) => `${id}-${i + 1}.${p.ext}`) } : {}),
    };
    try {
      pictures.forEach((p, i) => writeAtomicDurable(file(a.files![i], ''), p.data));
      writeAtomicDurable(file(id, '.pedido.md'), prompt);
      writeAtomicDurable(file(id, '.json'), JSON.stringify(a, null, 2));
    } catch (err: any) {
      dropFiles(a);
      return { ok: false, code: 500, error: `No se pudo guardar el pedido: ${String(err?.message || err)}` };
    }
    asks.set(id, a);
    log(`[Gemini largo] ${id} (${a.title}): pedido de ${a.from || 'alguien'} a ${model} (${level}), ${prompt.length} caracteres.`);
    deps.wake?.();
    return { ok: true, ask: view(a) };
  };

  const cancel = (id: unknown): SaidToCaller => {
    const a = find(id);
    if (!a) return { ok: false, code: 404, error: 'No existe ese pedido.' };
    if (isOver(a)) return { ok: true, ask: view(a), already: true };
    const wasResearch = isResearch(a) && a.status === 'running';
    // the extension closes the tab when it no longer finds it among the running ones
    end(a, 'cancelled', wasResearch ? 'Cancelado (si ya investigaba, Google puede terminarla por su cuenta en ese chat)' : 'Cancelado');
    return { ok: true, ask: view(a) };
  };

  // ---- what the extension says

  const claim = (body: { id?: unknown; attempt?: unknown }): SaidToExtension => {
    const a = find(body.id);
    if (!a) return { ok: false, error: 'no existe', forget: true };
    if (isOver(a)) return { ok: false, error: 'ya terminó', forget: true };
    const prompt = () => {
      const text = fs.readFileSync(file(a.id, '.pedido.md'), 'utf8');
      return isResearch(a) ? text : `${text}\n\n${lastLines(a.id)}`;
    };
    const order = (): LongAskOrder => ({
      id: a.id,
      attempt: a.attempt,
      kind: isResearch(a) ? 'research' : 'text',
      model: a.useModel,
      level: askLevel(a),
      chatUrl: a.chatUrl,
      ms: isResearch(a) ? LONG_RESEARCH_MS : LONG_TEXT_MS,
      prompt: prompt(),
      promptChars: a.promptChars,
      ...(a.files ? { files: a.files.map((name) => file(name, '')) } : {}),
    });
    try {
      // the same try again: the extension started over before sending it
      if (a.status === 'running') {
        if (Number(body.attempt) !== a.attempt) return { ok: false, error: 'otro lo tiene', forget: true };
        a.seenAt = now();
        return { ok: true, ask: order() };
      }
      if (!toDeliver().some((x) => x.id === a.id)) return { ok: false, error: 'todavía no le toca' };
      // Only a fresh prompt send consumes the global 5-second Gemini slot (resuming an existing chatUrl only reads it).
      if (!a.chatUrl && deps.tryAcquireSendSlot) {
        const slot = deps.tryAcquireSendSlot(`long:${a.id}`);
        if (!slot.ok) return { ok: false, error: 'esperando 5 s entre envíos a Gemini' };
      }
      const text = order();
      a.status = 'running';
      a.attempt += 1;
      a.strayed = false;
      a.seenAt = now();
      a.startedAt = a.startedAt || now();
      a.step = a.chatUrl ? 'Buscando la respuesta en su chat' : 'Abriendo su pestaña en Gemini';
      save(a);
      return { ok: true, ask: { ...text, attempt: a.attempt } };
    } catch (err: any) {
      a.error = `No se pudo leer el pedido: ${String(err?.message || err)}`;
      end(a, 'failed', a.error);
      return { ok: false, error: a.error, forget: true };
    }
  };

  const chatOf = (url: unknown) => {
    const u = String(url || '').split(/[?#]/)[0];
    return /^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/[0-9a-zA-Z_-]{6,}$/.test(u) ? u : '';
  };

  const progress = (body: { id?: unknown; attempt?: unknown; step?: unknown; chatUrl?: unknown; chars?: unknown }): SaidToExtension => {
    const a = find(body.id);
    if (!a || Number(body.attempt) !== a.attempt) return { ok: false, forget: true };
    if (a.status === 'queued' && a.strayed) {
      a.status = 'running';
      a.strayed = false;
      a.waitUntil = 0;
    }
    if (a.status !== 'running') return { ok: false, forget: true };
    const at = now();
    const step = String(body.step || '').replace(/\s+/g, ' ').trim().slice(0, 200) || a.step;
    const chat = chatOf(body.chatUrl) || a.chatUrl;
    // the chat's address is what finds the answer again: written down at once. The rest, once a minute
    const worth = chat !== a.chatUrl || step.replace(/\d+/g, '') !== a.step.replace(/\d+/g, '') || at - a.updatedAt > MIN;
    a.seenAt = at;
    a.step = step;
    a.chatUrl = chat;
    if (Number(body.chars) > 0) a.chars = Math.floor(Number(body.chars));
    if (worth) save(a);
    return { ok: true };
  };

  const result = (body: LongAskResult): SaidToExtension => {
    const a = find(body.id);
    if (!a) return { ok: false, error: 'no existe', forget: true };
    if (a.status === 'cancelled' || a.status === 'done') {
      return { ok: false, error: a.status === 'done' ? 'ya estaba contestado' : 'se canceló', forget: true };
    }
    let text = String(body.text || '').trim();
    const current = a.status === 'running' && Number(body.attempt) === a.attempt;
    const by = String(body.model || a.useModel).toUpperCase() === 'HELIUM' ? 'Helium' : 'Neon';
    const keep = (partial: boolean) => {
      const from = a.chatUrl ? ` (${a.chatUrl})` : '';
      writeAtomicDurable(file(a.id, '.md'), `${partial ? `> INCOMPLETA: esto es lo que había escrito cuando se cortó${from}.\n\n` : ''}${text}\n`);
      a.chars = text.length;
      a.partial = partial;
      a.partialChars = partial ? text.length : 0;
      a.answeredBy = by;
    };
    try {
      if (body.ok && text) {
        // a good answer counts whenever it comes, also from a try already given up for lost
        const read = isResearch(a) ? { text, whole: true } : withoutEndMark(text, endMark(a.id));
        text = read.text;
        // (nothing but that line is no answer)
        if (text) {
          keep(false);
          a.chatUrl = chatOf(body.chatUrl) || a.chatUrl;
          const cut = read.whole ? '' : 'No trae la línea final que se le pide: puede estar cortada, compruébalo';
          a.note = [String(body.note || ''), cut].filter(Boolean).join('. ').slice(0, 400);
          a.error = '';
          const fallback = a.model === 'NEON' && by === 'Helium' ? ' (Neon falló)' : '';
          end(a, 'done', `Contestado por ${by}${fallback}: ${text.length} caracteres`);
          return { ok: true };
        }
      }
      if (!current) return { ok: false, error: 'ese intento ya no cuenta', forget: true };
      a.chatUrl = chatOf(body.chatUrl) || a.chatUrl;
      const error = String(body.error || 'Gemini no contestó').replace(/\s+/g, ' ').trim().slice(0, 400);
      a.error = error;
      if (body.lost) {
        if (body.noChat) a.chatUrl = '';
        lost(a, error);
        return { ok: true };
      }
      if (body.stop) {
        // (the rest would only knock on the same door, one after another)
        pause(now() + STOP_WAIT, error);
        end(a, 'failed', `Necesita que lo mires: ${error}`);
        return { ok: true };
      }
      if (body.unsent) {
        lost(a, error);
        return { ok: true };
      }
      // what was written stays, whatever comes next: Helium may not get that far
      if (text && text.length > a.partialChars) keep(true);
      const canSwitch = a.useModel === 'NEON' && !body.researching;
      if (body.limit === 'requests' || (body.limit === 'quota' && (!canSwitch || isResearch(a)))) {
        const waits = body.limit === 'requests' ? REQUEST_WAITS : QUOTA_WAITS;
        const wait = waits[Math.min(a.limits, waits.length - 1)];
        a.limitSince = a.limitSince || now();
        if (now() - a.limitSince + wait > LIMIT_MAX_MS) {
          end(a, 'failed', `Gemini siguió diciendo que hay demasiadas solicitudes durante un día: ${error}`);
          return { ok: true };
        }
        a.limits += 1;
        a.limitKind = body.limit;
        a.status = 'waiting';
        a.waitUntil = now() + wait;
        a.chatUrl = '';
        a.useModel = firstModel(a.model);
        a.step = `Límite de uso de Gemini: se vuelve a intentar solo en ${Math.round(wait / MIN)} min`;
        if (body.limit === 'requests') pause(a.waitUntil, 'Gemini pidió menos solicitudes');
        save(a);
        log(`[Gemini largo] ${a.id} (${a.title}): ${a.step}.`);
        return { ok: true };
      }
      // Neon is asked again twice and the last try is Helium's, as with the documentary's orders (the owner, 12/18/2026)
      const tries = a.useModel !== a.model && a.model !== 'DEEP_RESEARCH' ? 1 : 3;
      a.fails += 1;
      if (!body.late && !body.researching && body.limit !== 'quota' && a.fails < tries) {
        again(a, `${by} falló (${error}); se vuelve a pedir a ${by} (${a.fails + 1} de ${tries})`, false);
        deps.wake?.();
        return { ok: true };
      }
      if (canSwitch) {
        a.useModel = 'HELIUM';
        a.fails = 0;
        a.note = `Neon falló: ${error}`;
        again(a, `Neon falló (${error}); se pide a Helium`, false);
        deps.wake?.();
        return { ok: true };
      }
      end(a, 'failed', a.partial ? `${error}. Quedó guardada la parte que escribió ${a.answeredBy}` : error);
      return { ok: true };
    } catch (err: any) {
      // nothing is lost: the extension keeps the answer and tries again
      log(`[Gemini largo] ${a.id}: no se pudo guardar la respuesta: ${String(err?.message || err)}`);
      return { ok: false, error: `No se pudo guardar: ${String(err?.message || err)}` };
    }
  };

  /** Queued fresh sends (no existing chatUrl) eligible right now, for cross-queue FIFO 5-second spacing.
   *  Updates `attaches` first when provided so `peekPendingNew` and `forExtension` always agree. */
  const peekPendingNew = (canAttach?: boolean) => {
    if (canAttach !== undefined) {
      lastLookAt = now();
      attaches = canAttach;
    }
    return toDeliver()
      .filter((a) => !a.chatUrl)
      .map((a) => ({ id: a.id, createdAt: a.createdAt }));
  };

  /** For the extension's look every second: what it may take and what is still wanted. An older one, which does not know
   *  what to do with them, does not count as looking; one that cannot attach would send a question without its pictures. */
  const forExtension = (knows = true, canAttach = true, opts?: { allowedNewIds?: Set<string> }) => {
    if (!knows) return undefined;
    lastLookAt = now();
    attaches = canAttach;
    const allowedNew = opts?.allowedNewIds;
    const pending = toDeliver()
      .filter((a) => !allowedNew || Boolean(a.chatUrl) || allowedNew.has(a.id))
      .map((a) => ({ id: a.id, kind: isResearch(a) ? 'research' : 'text' }));
    const alive = [...asks.values()].filter((a) => a.status === 'running').map((a) => ({ id: a.id, attempt: a.attempt }));
    return { pending, running: alive };
  };

  return {
    add,
    cancel,
    claim,
    progress,
    result,
    peekPendingNew,
    forExtension,
    sweep,
    clean,
    settings,
    get: (id: unknown) => {
      sweep();
      const a = find(id);
      return a ? view(a) : null;
    },
    text: (id: unknown): string => {
      const a = find(id);
      if (!a || (a.status !== 'done' && !a.partial)) return '';
      try {
        return fs.readFileSync(file(a.id, '.md'), 'utf8');
      } catch {
        return '';
      }
    },
    list: () => {
      sweep();
      return inOrder().reverse().map(view);
    },
  };
}

// ------------------------------------------------------------------ the routes

export interface LongAskGuards {
  /** a page of this very server, or a program of this Mac: never another site, never from outside */
  local: (req: Request) => boolean;
  /** the extension on this Mac */
  extension: (req: Request) => boolean;
}

export function registerLongAskRoutes(app: Express, asks: LongAsks, guards: LongAskGuards) {
  const only = (who: keyof LongAskGuards, fn: (req: Request, res: Response) => unknown) => (req: Request, res: Response): void => {
    if (guards[who](req)) fn(req, res);
    else res.status(403).json({ ok: false, error: who === 'local' ? 'Solo desde esta Mac.' : 'Solo la extensión de esta Mac.' });
  };
  app.post(
    '/api/gemini-web/long-ask',
    only('local', (req, res) => {
      const r = asks.add(req.body || {});
      if (!r.ok) return res.status(r.code).json(r);
      return res.json({ ok: true, id: r.ask.id, status: r.ask.status, step: r.ask.step, file: r.ask.file });
    })
  );
  app.get(
    '/api/gemini-web/long-asks',
    only('local', (_req, res) => res.json({ ok: true, settings: asks.settings(), asks: asks.list() }))
  );
  app.get(
    '/api/gemini-web/long-ask/:id',
    only('local', (req, res) => {
      const ask = asks.get(req.params.id);
      if (!ask) return res.status(404).json({ ok: false, error: 'No existe ese pedido.' });
      return res.json({ ok: true, ask, text: asks.text(req.params.id) });
    })
  );
  app.post(
    '/api/gemini-web/long-ask/:id/cancel',
    only('local', (req, res) => {
      const r = asks.cancel(req.params.id);
      return res.status(r.ok ? 200 : r.code).json(r);
    })
  );
  app.post(
    '/api/gemini-web/long-ask-claim',
    only('extension', (req, res) => {
      if (!req.body?.hasAppWindow && !req.body?.hasWorkspace) return res.json({ ok: false, error: 'otro navegador' });
      return res.json(asks.claim(req.body || {}));
    })
  );
  app.post('/api/gemini-web/long-ask-progress', only('extension', (req, res) => res.json(asks.progress(req.body || {}))));
  app.post('/api/gemini-web/long-ask-result', only('extension', (req, res) => res.json(asks.result(req.body || {}))));
}

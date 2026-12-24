// Long questions to Gemini web (server/geminiLongAsks.ts, chrome-extension/long-asks.js and long-asks-page.js, 12/24/2026).
// The clock, the folder, Chrome and Gemini are make-believe; the server's queue and the extension's driver are the real
// ones, talking to each other as they do on the Mac. Nothing here opens a tab nor calls the live server.
// Run: npx tsx --test tests/geminiLongAsks.test.ts
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import vm from 'node:vm';
import express from 'express';
import {
  createLongAsks,
  findSecret,
  LONG_KEEP_MS,
  LONG_QUEUE_MAX_MS,
  LONG_SILENCE_MS,
  registerLongAskRoutes,
  type LongAsks,
} from '../server/geminiLongAsks';
import { isOwnPageOrLocalTool } from '../server/ownPageOnly';

const MIN = 60_000;
const folders: string[] = [];
const newDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-largo-'));
  folders.push(dir);
  return dir;
};
after(() => {
  for (const d of folders) fs.rmSync(d, { recursive: true, force: true });
});

/** A queue with a clock of its own. */
function queue(over: { env?: Record<string, string> } = {}) {
  const st = { at: Date.parse('2026-12-24T18:00:00Z'), dir: newDir(), woken: 0, log: [] as string[] };
  const open = () =>
    createLongAsks({ dir: st.dir, now: () => st.at, env: () => over.env || {}, wake: () => st.woken++, log: (l) => st.log.push(l) });
  let asks = open();
  const ask = (model = 'NEON', prompt = 'Escribe una función') => {
    const r = asks.add({ prompt, model, from: 'prueba' });
    assert.ok(r.ok, JSON.stringify(r));
    st.at += 1000; // (each one a little later: the order is by date)
    return r.ask.id;
  };
  const take = (id: string) => {
    const r = asks.claim({ id });
    assert.ok(r.ok, JSON.stringify(r));
    return r.ask;
  };
  const get = (id: string) => asks.get(id)!;
  /** Time goes by with the extension looking every so often and saying nothing about anything. */
  const quiet = (ms: number) => {
    for (const end = st.at + ms; st.at < end; ) {
      st.at += MIN;
      asks.forExtension();
    }
  };
  return {
    st,
    quiet,
    get asks() {
      return asks;
    },
    restart: () => (asks = open()),
    ask,
    take,
    get,
  };
}
const waiting = (asks: LongAsks) => asks.forExtension().pending.map((p) => p.id);

// ------------------------------------------------------------------ the queue

test('several at once, investigations one by one, and the queue says why', () => {
  const q = queue();
  const texts = Array.from({ length: 8 }, () => q.ask());
  const first = q.ask('DEEP_RESEARCH');
  const second = q.ask('investigar');
  assert.deepEqual(waiting(q.asks), [...texts.slice(0, 6), first]);
  for (const id of [...texts.slice(0, 6), first]) q.take(id);
  assert.deepEqual(waiting(q.asks), []);
  assert.match(q.get(texts[7]).step, /6 pedido\(s\) en marcha \(hasta 6 a la vez\) y 1 por delante/);
  assert.match(q.get(second).step, /1 investigación\(es\) en marcha \(hasta 1 a la vez, porque Google las limita\)/);
  assert.equal(q.asks.claim({ id: second }).ok, false);

  // one ends: the next one in line, never the newest
  q.asks.result({ id: texts[2], attempt: 1, ok: true, text: 'listo' });
  assert.deepEqual(waiting(q.asks), [texts[6]]);

  // the owner wants more at once: the file is read again, no restart
  fs.writeFileSync(path.join(q.st.dir, 'ajustes.json'), '{"textos_a_la_vez": 9, "investigaciones_a_la_vez": 2}');
  fs.utimesSync(path.join(q.st.dir, 'ajustes.json'), new Date(), new Date(Date.now() + 5000));
  assert.deepEqual(waiting(q.asks), [texts[6], texts[7], second]);
});

test('nobody takes it: it says where to look', () => {
  const q = queue();
  const id = q.ask();
  assert.match(q.get(id).step, /la extensión lo toma enseguida/);
  for (let i = 0; i < 3; i++) {
    q.st.at += MIN;
    q.get(id);
  }
  assert.match(q.get(id).step, /la extensión no pregunta por él/);
  waiting(q.asks);
  assert.match(q.get(id).step, /la extensión lo toma enseguida/);
});

test('the answer waits in a file and a restart of the server loses nothing', () => {
  const q = queue();
  const id = q.ask('NEON', 'if (a) {\n    b();\n}\n');
  const order = q.take(id);
  assert.equal(order.attempt, 1);
  assert.equal(order.kind, 'text');
  assert.ok(order.prompt.startsWith('if (a) {\n    b();\n}\n\n'), 'every line and every indentation as they were');
  assert.match(order.prompt, /sin usar Canvas/);
  q.asks.progress({ id, attempt: 1, step: 'Neon escribe: 200 caracteres', chatUrl: 'https://gemini.google.com/app/abc123def', chars: 200 });

  q.st.at += 3 * MIN;
  q.restart();
  assert.equal(q.get(id).status, 'running');
  assert.equal(q.get(id).chatUrl, 'https://gemini.google.com/app/abc123def');
  assert.deepEqual(q.asks.forExtension().running, [{ id, attempt: 1 }]);
  assert.deepEqual(q.asks.result({ id, attempt: 1, ok: true, text: '```ts\n  x\n```', model: 'NEON' }), { ok: true });
  const done = q.get(id);
  assert.equal(done.status, 'done');
  assert.equal(done.answeredBy, 'Neon');
  assert.equal(fs.readFileSync(done.file, 'utf8'), '```ts\n  x\n```\n');
  assert.equal(q.asks.text(id), '```ts\n  x\n```\n');

  // said twice (the extension did not hear the first «ok»): once is enough
  assert.equal(q.asks.result({ id, attempt: 1, ok: true, text: 'otra cosa' }).forget, true);
  q.restart();
  assert.equal(q.asks.text(id), '```ts\n  x\n```\n');
  assert.equal(q.get(id).status, 'done');
});

test('Neon first; Helium once if it fails; the answer says who gave it', () => {
  const q = queue();
  const id = q.ask();
  assert.equal(q.take(id).model, 'NEON');
  q.asks.result({ id, attempt: 1, ok: false, error: 'An error occurred', chatUrl: 'https://gemini.google.com/app/viejo123' });
  assert.equal(q.get(id).status, 'queued');
  assert.match(q.get(id).step, /Neon falló .* Helium/);
  const again = q.take(id);
  assert.equal(again.model, 'HELIUM');
  assert.equal(again.chatUrl, '', 'in a new chat');
  // what the first try says late does not count against the second
  assert.equal(q.asks.result({ id, attempt: 1, ok: false, error: 'tarde' }).forget, true);
  assert.equal(q.get(id).status, 'running');
  q.asks.result({ id, attempt: 2, ok: true, text: 'respuesta', model: 'HELIUM' });
  assert.match(q.get(id).step, /Contestado por Helium \(Neon falló\)/);

  // both fail: it ends, and what was written is kept and says so
  const other = q.ask();
  q.take(other);
  q.asks.result({ id: other, attempt: 1, ok: false, error: 'uno' });
  q.take(other);
  q.asks.result({ id: other, attempt: 2, ok: false, error: 'Pasaron 30 minutos sin terminar', text: 'medio script' });
  assert.equal(q.get(other).status, 'failed');
  assert.match(q.asks.text(other), /^> INCOMPLETA[\s\S]*medio script/);
  // …and a good answer that comes after all is still welcome
  assert.equal(q.asks.result({ id: other, attempt: 2, ok: true, text: 'script entero' }).ok, true);
  assert.equal(q.get(other).status, 'done');
  assert.equal(q.asks.text(other), 'script entero\n');

  // what Neon had written stays if Helium writes nothing
  const half = q.ask();
  q.take(half);
  q.asks.result({ id: half, attempt: 1, ok: false, error: 'Pasaron 30 minutos sin terminar', text: 'la mitad de Neon' });
  assert.equal(q.get(half).status, 'queued');
  q.take(half);
  q.asks.result({ id: half, attempt: 2, ok: false, error: 'nada', model: 'HELIUM' });
  assert.match(q.get(half).step, /la parte que escribió Neon/);
  assert.match(q.asks.text(half), /la mitad de Neon/);

  // Helium asked for by name does not fall back to anything, nor an investigation that had already started
  const helium = q.ask('HELIUM');
  q.take(helium);
  q.asks.result({ id: helium, attempt: 1, ok: false, error: 'x' });
  assert.equal(q.get(helium).status, 'failed');
  const research = q.ask('DEEP_RESEARCH');
  assert.equal(q.take(research).kind, 'research');
  q.asks.result({ id: research, attempt: 1, ok: false, error: 'Pasaron 130 minutos', researching: true });
  assert.equal(q.get(research).status, 'failed');
});

test('too many requests: everybody waits, longer each time, and nothing is asked meanwhile', () => {
  const q = queue();
  const [a, b, c] = [q.ask(), q.ask(), q.ask()];
  q.take(a);
  q.take(b);
  q.asks.result({ id: a, attempt: 1, ok: false, limit: 'requests', error: 'Demasiadas solicitudes (1155)' });
  assert.equal(q.get(a).status, 'waiting');
  assert.match(q.get(a).step, /solo en 5 min/);
  assert.deepEqual(waiting(q.asks), [], 'the third one does not go out either');
  assert.match(q.get(c).step, /menos solicitudes/);
  // the wait is remembered by a new server too
  q.restart();
  assert.deepEqual(waiting(q.asks), []);
  q.st.at += 6 * MIN;
  assert.deepEqual(waiting(q.asks), [a, c]);
  assert.equal(q.take(a).model, 'NEON', 'it was not a failure of Neon');
  q.asks.result({ id: a, attempt: 2, ok: false, limit: 'requests', error: 'otra vez' });
  assert.match(q.get(a).step, /solo en 10 min/);
  // the one already in progress goes on
  assert.equal(q.asks.result({ id: b, attempt: 1, ok: true, text: 'bien' }).ok, true);

  // Neon used up is another thing: Helium at once. An investigation used up is not solved by Helium
  q.st.at += 11 * MIN;
  const d = q.ask();
  const e = q.ask('DEEP_RESEARCH');
  q.take(d);
  q.asks.result({ id: d, attempt: 1, ok: false, limit: 'quota', error: 'Has alcanzado tu límite' });
  assert.equal(q.take(d).model, 'HELIUM');
  q.take(e);
  q.asks.result({ id: e, attempt: 1, ok: false, limit: 'quota', error: 'Has alcanzado tu límite' });
  assert.equal(q.get(e).status, 'waiting');
  assert.ok(waiting(q.asks).includes(c), 'and does not stop the texts');
});

test('cancelled, lost, forgotten and old', () => {
  const q = queue();
  const a = q.ask();
  q.take(a);
  assert.ok(q.asks.cancel(a).ok);
  assert.deepEqual(q.asks.forExtension().running, [], 'this is what closes its tab');
  assert.equal(q.asks.progress({ id: a, attempt: 1, step: 'x' }).forget, true);
  assert.equal(q.asks.result({ id: a, attempt: 1, ok: true, text: 'tarde' }).forget, true);
  assert.equal(q.get(a).status, 'cancelled');
  assert.equal(q.asks.cancel('gl-20261224-1300-ffffff').ok, false);

  // nobody says anything about it: read again in its chat, not asked again
  const b = q.ask();
  q.take(b);
  q.asks.progress({ id: b, attempt: 1, step: 'pensando', chatUrl: 'https://gemini.google.com/u/0/app/abcdef99' });
  q.quiet(LONG_SILENCE_MS + 2 * MIN);
  assert.deepEqual(waiting(q.asks), [b]);
  assert.equal(q.take(b).chatUrl, 'https://gemini.google.com/u/0/app/abcdef99');
  for (let i = 0; i < 2; i++) {
    q.quiet(LONG_SILENCE_MS + 2 * MIN);
    assert.deepEqual(waiting(q.asks), [b]);
    q.take(b);
  }
  q.quiet(LONG_SILENCE_MS + 2 * MIN);
  assert.deepEqual(waiting(q.asks), []);
  assert.equal(q.get(b).status, 'failed');

  // the silence while this server was down is not the extension's, nor that of a Mac that slept
  const c = q.ask();
  q.take(c);
  q.st.at += 60 * MIN;
  q.restart();
  assert.equal(q.get(c).status, 'running');
  q.quiet(5 * MIN);
  q.st.at += 8 * 60 * MIN;
  assert.equal(q.get(c).status, 'running');
  assert.equal(q.get(c).losses, 0);

  // it does not start by surprise two days later
  const d = q.ask();
  q.st.at += LONG_QUEUE_MAX_MS + MIN;
  assert.equal(q.get(d).status, 'failed');

  const file = q.get(d).promptFile;
  assert.ok(fs.existsSync(file));
  q.st.at += LONG_KEEP_MS + 7 * 60 * MIN;
  q.asks.sweep();
  assert.equal(q.asks.get(d), null);
  assert.ok(!fs.existsSync(file));
  assert.ok(fs.existsSync(path.join(q.st.dir, 'ajustes.json')));
});

// ------------------------------------------------------------------ what never goes out

test('a text with a key or a password is refused, and the value is never repeated', () => {
  // (made here out of pieces, so that no file of the project looks like it carries one)
  const r = (n: number) => 'aB3dE5gH7jK9mN1pQ2sT4vW6yZ8bC0fG3hJ5kL7'.slice(0, n);
  const cases: Array<[string, RegExp]> = [
    [`gh${'p_'}${r(36)}`, /GitHub/],
    [`github${'_pat_'}${r(30)}`, /GitHub/],
    [`AI${'za'}${r(35)}`, /Google/],
    [`sk${'-ant-'}${r(30)}`, /Anthropic/],
    [`sk${'-proj-'}${r(30)}`, /OpenAI/],
    [`AK${'IA'}ABCDEFGHIJKLMNOP`, /AWS/],
    [`xo${'xb-'}${r(24)}`, /Slack/],
    [`ey${'J'}${r(20)}.${r(20)}.${r(20)}`, /JWT/],
    [`-----BEGIN RSA ${'PRIVATE'} KEY-----`, /clave privada/],
    [`https://ana:${r(9)}@servidor.example/x`, /usuario y contraseña/],
    [`const password = "${r(10)}";`, /contraseña o clave/],
    [`PASSWORD=${r(12)}`, /contraseña o clave/],
    [`la contraseña: ${r(9)}`, /contraseña o clave/],
    [`mi contraseña es ${r(9)}.`, /contraseña o clave/],
    [`"api_key": "${r(32)}"`, /contraseña o clave/],
  ];
  for (const [secret, kind] of cases) {
    const text = `Revisa este código:\n\nfunction a() {}\n${secret}\n`;
    const found = findSecret(text);
    assert.ok(found, `no se vio: ${kind}`);
    assert.match(found.kind, kind);
    assert.equal(found.line, 4);
    const q = queue();
    const said = q.asks.add({ prompt: text, model: 'NEON' });
    assert.equal(said.ok, false);
    assert.ok(!JSON.stringify(said).includes(secret), 'the answer does not repeat it');
    assert.ok(!q.st.log.join('\n').includes(secret), 'nor does the log');
    assert.deepEqual(fs.readdirSync(q.st.dir), ['ajustes.json'], 'nor is it written down');
  }

  // what this server knows by a secret's name, whatever it looks like
  const env = { STUDIO_ACCESS: 'x', HUELLAS_PASSWORD: 'lunaverde', PATH: '/usr/local/bin' };
  const q = queue({ env });
  const said = q.asks.add({ prompt: 'entra con lunaverde y mira', model: 'NEON' });
  assert.equal(said.ok, false);
  assert.match(JSON.stringify(said), /HUELLAS_PASSWORD/);
  assert.ok(!JSON.stringify(said).includes('lunaverde'));
  assert.ok(q.asks.add({ prompt: 'lunaverdes en plural, y /usr/local/bin', model: 'NEON' }).ok);
});

test('ordinary code is not taken for a secret', () => {
  for (const line of [
    'function login(password: string, token?: string) {}',
    'const password = process.env.HUELLAS_PASSWORD;',
    'const apiKey = config.apiKey || getKey();',
    '<input type="password" autoComplete="current-password" name="password" />',
    "const token = req.headers['x-token'];",
    'export function hash(password: Uint8Array, salt: Uint8Array) {}',
    "clave: 'dip_black', otra_clave: 'clip-12'",
    'La clave: tres pasos muy sencillos',
    'La contraseña es obligatoria. password is required',
    'password=<tu contraseña>  token=${TOKEN}  api_key=xxxxxxxxxxxx',
    'const KEY_NAME = "HUELLAS_KEY_2"; secretName: "OTRA_CLAVE_2"',
    'https://usuario@servidor.example/a:b  http://localhost:4200/api',
    'for (const m of text.matchAll(/token=(\\w+)/g)) tokens.push(m[1]);',
    'a task-force-one-two-three-four-five-six and a desk-top-computer-case-2026-model',
  ]) {
    assert.equal(findSecret(line), null, `tomado por secreto: ${line}`);
  }
  // a very long line does not hang the server
  const at = Date.now();
  findSecret(`${'a1b2c3d4'.repeat(40_000)} token=`);
  assert.ok(Date.now() - at < 2000);
});

// ------------------------------------------------------------------ the routes

test('only this Mac asks, and only the extension answers', async () => {
  const q = queue();
  const app = express();
  app.use(express.json());
  const direct = (req: express.Request) => !req.headers['cf-ray'];
  registerLongAskRoutes(app, q.asks, {
    local: (req) => isOwnPageOrLocalTool(req, direct(req)),
    extension: (req) => direct(req) && /^(?:|chrome-extension:\/\/[a-p]{32})$/.test(String(req.headers.origin || '')),
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/gemini-web`;
  const call = async (route: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(`${base}/${route}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { code: r.status, ...((await r.json()) as any) };
  };
  try {
    const page = { Origin: 'https://otra-pagina.example' };
    const extension = { Origin: `chrome-extension://${'a'.repeat(32)}` };
    assert.equal((await call('long-ask', { prompt: 'hola', model: 'NEON' }, page)).code, 403);
    assert.equal((await call('long-ask', { prompt: 'hola', model: 'NEON' }, { 'cf-ray': 'x' })).code, 403);
    assert.equal((await call('long-asks', undefined, page)).code, 403);
    assert.equal((await call('long-ask', { prompt: '  ', model: 'NEON' })).code, 400);
    assert.equal((await call('long-ask', { prompt: 'hola', model: 'CARBON' })).code, 400);

    const made = await call('long-ask', { prompt: 'hola', model: 'neon', title: 'Saludo', from: 'prueba' });
    assert.equal(made.code, 200);
    assert.equal(made.status, 'queued');
    assert.ok(made.file.endsWith(`${made.id}.md`));
    assert.equal((await call('long-asks')).asks[0].title, 'Saludo');

    const claim = { id: made.id, hasAppWindow: true };
    assert.equal((await call('long-ask-claim', claim, page)).code, 403);
    assert.equal((await call('long-ask-claim', { id: made.id }, extension)).ok, false, 'another Chrome, without Huellas');
    const taken = await call('long-ask-claim', claim, extension);
    assert.match(taken.ask.prompt, /^hola\n\nContesta/);
    assert.equal((await call('long-ask-claim', claim, extension)).ok, false, 'not twice');
    assert.equal((await call('long-ask-progress', { id: made.id, attempt: 1, step: 'pensando' }, extension)).ok, true);
    assert.equal((await call('long-ask-result', { id: made.id, attempt: 1, ok: true, text: 'buenas' }, page)).code, 403);
    assert.equal((await call('long-ask-result', { id: made.id, attempt: 1, ok: true, text: 'buenas' }, extension)).ok, true);
    const read = await call(`long-ask/${made.id}`);
    assert.equal(read.ask.status, 'done');
    assert.equal(read.text, 'buenas\n');
    assert.equal((await call('long-ask/no-existe')).code, 404);
    assert.equal((await call('long-ask/..%2f..%2fajustes')).code, 404);
    assert.equal((await call(`long-ask/${made.id}/cancel`, {}, page)).code, 403);
    assert.equal((await call(`long-ask/${made.id}/cancel`, {})).already, true);
  } finally {
    server.close();
  }
});

// ------------------------------------------------------------------ the extension

const extensionFile = (name: string) => fs.readFileSync(path.join(process.cwd(), 'chrome-extension', name), 'utf8');

/** What Gemini keeps on its side: a chat goes on by itself, whoever is looking. */
interface Chat {
  id: string;
  prompt: string;
  model: string;
  sentAt: number;
  research: boolean;
  startedAt: number;
}
interface Tab {
  id: number;
  url: string;
  chat: Chat | null;
  box: string;
  model: string;
  research: boolean;
  frozen?: boolean;
  /** the page draws what the chat holds a little after it opens */
  drawnAt: number;
}

/** Chrome, Gemini and the Mac of the tests, on one make-believe clock. */
function world(over: Partial<{ draw: number; think: number; write: number; answer: string; notice: (chat: Chat) => string; limit: () => string }> = {}) {
  const w = {
    at: Date.parse('2026-12-24T18:00:00Z'),
    dir: newDir(),
    chats: new Map<string, Chat>(),
    tabs: new Map<number, Tab>(),
    saved: [] as any[],
    macIsUp: true,
    closed: [] as number[],
    typing: 0,
    mostTyping: 0,
    presses: 0,
    reloads: 0,
    /** questions written in a chat that already had one */
    twice: 0,
    mostOpen: 0,
    draw: over.draw ?? 1500,
    think: over.think ?? 40_000,
    write: over.write ?? 60_000,
    answer: over.answer ?? 'Aquí está el código completo que pediste.',
    notice: over.notice || (() => ''),
    limit: over.limit || (() => ''),
    timers: [] as Array<{ at: number; go: () => void }>,
    marks: new Map<string, any>(),
  };
  const openMac = () => createLongAsks({ dir: w.dir, now: () => w.at, log: () => {} });
  let mac = openMac();
  let life = 0;
  let next = 100;
  let extension: any = null;

  const show = (t: Tab) => {
    const c = w.at >= t.drawnAt ? t.chat : null;
    const since = c ? w.at - c.sentAt : 0;
    const notice = c ? w.notice(c) : '';
    const limit = w.limit();
    const look: any = {
      ok: true,
      url: t.url,
      composer: true,
      blocked: '',
      label: t.model,
      generating: false,
      turns: c ? 1 : 0,
      answers: 0,
      textLen: 0,
      tail: '',
      footer: false,
      notice,
      limit: '',
      limitText: limit ? 'Demasiadas solicitudes (1155)' : '',
      limitBar: true,
      pageLen: Math.floor(w.at / 1000),
      canvas: false,
      startButton: false,
      browsing: false,
      panel: false,
      chip: false,
      reportLen: 0,
      reportTail: '',
      reportActions: false,
      sources: false,
    };
    // (a bar about the limits is only looked at while nothing is written: gemini-content.js)
    const bar = () => (look.textLen ? '' : limit);
    if (!c || notice) return { ...look, limit: bar() };
    if (!c.research) {
      const part = Math.min(1, Math.max(0, (since - w.think) / w.write));
      look.generating = part < 1;
      look.textLen = Math.floor(w.answer.length * part);
      look.tail = w.answer.slice(0, look.textLen).slice(-60);
      look.footer = part >= 1;
      look.limit = bar();
      return look;
    }
    if (!c.startedAt) {
      look.generating = since < 60_000;
      look.textLen = since < 60_000 ? 0 : 300;
      look.startButton = since >= 60_000;
      return look;
    }
    const done = w.at - c.startedAt > 20 * MIN;
    Object.assign(look, { textLen: 300, chip: true, panel: true, browsing: !done, reportLen: done ? 9000 : 0, reportTail: done ? 'fin' : '', reportActions: done, sources: done });
    return look;
  };

  /** The page of a tab, one step at a time. */
  const page = (t: Tab, msg: any) => {
    if (msg.step === 'look') return show(t);
    if (msg.step === 'prepare') {
      t.model = msg.model === 'NEON' ? 'Neon' : 'Helium';
      t.research = msg.research;
      return { ok: true, modelOk: true, researchOk: true, label: t.model };
    }
    if (msg.step === 'put' || msg.step === 'box') {
      if (msg.step === 'put') t.box = msg.prompt;
      return { ok: true, box: true, same: t.box === msg.prompt, ready: Boolean(t.box) };
    }
    if (msg.step === 'send') {
      if (show(t).turns) return { ok: true, sent: true };
      w.presses++;
      if (t.chat) w.twice++;
      if (w.limit() === 'requests') return { ok: true, pressed: true };
      const id = `chat${String(w.chats.size + 1).padStart(6, '0')}`;
      t.chat = { id, prompt: t.box, model: t.model, sentAt: w.at, research: t.research, startedAt: 0 };
      t.drawnAt = w.at + w.draw;
      t.box = '';
      t.url = `https://gemini.google.com/app/${id}`;
      w.chats.set(id, t.chat);
      return { ok: true, pressed: true };
    }
    if (msg.step === 'start') {
      t.chat!.startedAt = t.chat!.startedAt || w.at;
      return { ok: true, started: true };
    }
    if (msg.step === 'read') {
      const look = show(t);
      const research = msg.research;
      return {
        ok: true,
        text: research ? 'I'.repeat(look.reportLen) : w.answer.slice(0, look.textLen),
        sources: research && look.reportLen ? [{ title: 'Archivo', url: 'https://archivo.example/1' }] : [],
        label: t.model,
      };
    }
    return { ok: true, pressed: true };
  };

  /** A new background, as after a reload: it only knows what was saved. */
  const startExtension = () => {
    const mine = ++life;
    const alive = () => mine === life;
    const never = new Promise<never>(() => {});
    const context: any = { console, setTimeout, clearTimeout };
    vm.createContext(context);
    vm.runInContext(`${extensionFile('long-asks.js')}\n;globalThis.api = { world: huellasLongWorld, asks: huellasLongAsks, next: huellasLongNext, restore: huellasLongRestore, fromServer: huellasLongFromServer };`, context);
    const api = context.api;
    const live = <T extends any[], R>(fn: (...a: T) => R) => async (...a: T) => (alive() ? fn(...a) : never);
    Object.assign(api.world, {
      now: () => w.at,
      sleep: (ms: number) => new Promise<void>((go) => w.timers.push({ at: w.at + ms, go: () => (alive() ? go() : undefined) })),
      log: () => {},
      load: live(() => JSON.parse(JSON.stringify(w.saved))),
      save: live((list: any[]) => {
        w.saved = JSON.parse(JSON.stringify(list));
        w.mostOpen = Math.max(w.mostOpen, w.saved.filter((r) => r.phase === 'open').length);
      }),
      post: live((route: string, body: any) => {
        if (!w.macIsUp) return null;
        const said = JSON.parse(JSON.stringify(body));
        const r = route === 'long-ask-claim' ? mac.claim(said) : route === 'long-ask-progress' ? mac.progress(said) : mac.result(said);
        return JSON.parse(JSON.stringify(r));
      }),
      openTab: live((url: string) => {
        const id = next++;
        const chat = w.chats.get(url.split('/app/')[1] || '') || null;
        w.tabs.set(id, { id, url, chat, box: '', model: chat ? chat.model : 'Helium', research: Boolean(chat?.research), drawnAt: w.at + 5000 });
        return id;
      }),
      tab: live((id: number) => w.tabs.get(id) || null),
      isWorkTab: (id: number) => w.tabs.has(id),
      mark: (rec: any, sending: boolean) => {
        w.marks.set(rec.id, { tabId: rec.tabId, sending });
        w.typing = [...w.marks.values()].filter((m) => m.sending).length;
        w.mostTyping = Math.max(w.mostTyping, w.typing);
      },
      unmark: (rec: any) => w.marks.delete(rec.id),
      awake: live(() => ({})),
      keepAwake: live(() => {}),
      release: live(() => {}),
      reload: live((id: number) => {
        w.reloads++;
        const t = w.tabs.get(id);
        if (t) Object.assign(t, { frozen: false, drawnAt: w.at + 5000 });
      }),
      step: live(async (id: number, msg: any) => {
        if (msg.step === 'prepare') await new Promise<void>((go) => w.timers.push({ at: w.at + 6000, go }));
        const t = w.tabs.get(id);
        return !t || t.frozen ? null : JSON.parse(JSON.stringify(page(t, msg)));
      }),
      setText: live(() => false),
      close: live((id: number, failed: boolean) => {
        if (failed) return 'left-to-look-at';
        w.tabs.delete(id);
        w.closed.push(id);
        return 'closed';
      }),
    });
    extension = api;
    void api.restore();
  };
  startExtension();

  const settle = async () => {
    for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
  };
  /** Lets time go by, with the look at the Mac every 1.2 seconds, until something is so. */
  const until = async (what: () => boolean, max = 60 * MIN) => {
    const end = w.at + max;
    await settle();
    while (!what()) {
      assert.ok(w.at < end, `no pasó en ${max / MIN} minutos: ${JSON.stringify(mac.list().map((a) => [a.status, a.step]))}`);
      const poll = Math.floor(w.at / 1200) * 1200 + 1200;
      w.timers.sort((a, b) => a.at - b.at);
      if (w.timers.length && w.timers[0].at <= poll) {
        const t = w.timers.shift()!;
        w.at = Math.max(w.at, t.at);
        t.go();
      } else {
        w.at = poll;
        if (w.macIsUp) extension.fromServer(JSON.parse(JSON.stringify(mac.forExtension())), { hasAppWindow: true, hasWorkspace: true }, true);
      }
      await settle();
    }
  };
  return {
    w,
    get mac() {
      return mac;
    },
    ask: (model: string, prompt = 'Escribe el código') => {
      const r = mac.add({ prompt, model });
      assert.ok(r.ok);
      w.at += 1;
      return r.ask.id;
    },
    status: (id: string) => mac.get(id)!.status,
    until,
    restartMac: () => {
      mac = openMac();
    },
    reloadExtension: startExtension,
    /** Chrome is closed: only the console goes on asking the Mac how it is going */
    closeExtension: () => {
      life++;
      w.timers = [];
      extension = { fromServer: () => {} };
    },
  };
}

test('from the question to the answer, in a tab of its own that closes at the end', async () => {
  const x = world({ answer: 'const a = 1;\n'.repeat(400) });
  const id = x.ask('NEON', 'if (a) {\n    b();\n}');
  await x.until(() => x.status(id) === 'done');
  const got = x.mac.get(id)!;
  assert.equal(got.answeredBy, 'Neon');
  assert.equal(x.mac.text(id), `${'const a = 1;\n'.repeat(400).trim()}\n`);
  assert.match(got.chatUrl, /\/app\/chat000001$/);
  assert.ok(x.w.chats.get('chat000001')!.prompt.startsWith('if (a) {\n    b();\n}\n\n'), 'sent as it was written');
  await x.until(() => x.w.tabs.size === 0, MIN);
  assert.equal(x.w.presses, 1);
  assert.equal(x.w.marks.size, 0);
  assert.deepEqual(x.w.saved, []);
});

test('six at once, each in its tab; typed one after another; the seventh waits for a place', async () => {
  const x = world({ write: 4 * MIN });
  const ids = Array.from({ length: 7 }, () => x.ask('NEON'));
  await x.until(() => ids.slice(0, 6).every((id) => x.status(id) === 'running') && x.w.chats.size === 6, 10 * MIN);
  assert.equal(x.w.tabs.size, 6);
  assert.equal(x.status(ids[6]), 'queued');
  assert.equal(x.w.mostTyping, 1);
  assert.equal(x.w.mostOpen, 1, 'none is taken before the last one has gone out');
  await x.until(() => ids.every((id) => x.status(id) === 'done'));
  assert.equal(x.w.chats.size, 7);
  assert.equal(x.w.presses, 7);
});

test('the extension is reloaded, the server too, and nothing is asked twice', async () => {
  const x = world({ write: 6 * MIN, draw: 10_000 });
  const id = x.ask('NEON');
  // while it opens, before anything is sent
  await x.until(() => x.w.tabs.size === 1);
  x.reloadExtension();
  await x.until(() => x.w.chats.size === 1);
  // just sent, before it has seen it on the page or written it down
  assert.equal(x.w.saved[0].sentAt, 0);
  x.reloadExtension();
  // waiting for the answer, the same tab
  await x.until(() => Boolean(x.mac.get(id)!.chatUrl));
  x.reloadExtension();
  await x.until(() => /escribe/.test(x.mac.get(id)!.step));
  assert.equal(x.w.tabs.size, 1);
  // with its tab gone: its chat is opened again
  x.w.tabs.clear();
  x.reloadExtension();
  x.w.macIsUp = false; // and the Mac restarts just when the answer comes
  await x.until(() => x.w.saved[0]?.phase === 'deliver');
  assert.equal(x.status(id), 'running');
  x.reloadExtension();
  x.restartMac();
  x.w.macIsUp = true;
  await x.until(() => x.status(id) === 'done', 2 * MIN);
  assert.equal(x.w.chats.size, 1);
  assert.equal(x.w.presses, 1);
  assert.equal(x.w.twice, 0);
  assert.equal(x.mac.get(id)!.attempt, 1);
});

test('the Mac sleeps in the middle: that time does not count, and nothing is asked twice', async () => {
  // (whole when it wakes up; and still being written, forty minutes after it was asked)
  for (const [write, asleep] of [[6, 30], [6, 9 * 60], [40, 20]]) {
    const x = world({ write: write * MIN });
    const id = x.ask('NEON');
    await x.until(() => /escribe/.test(x.mac.get(id)!.step));
    x.w.at += asleep * MIN;
    await x.until(() => x.status(id) === 'done', Math.max(3, write - asleep) * MIN);
    const got = x.mac.get(id)!;
    assert.deepEqual([got.answeredBy, got.attempt, got.losses, x.w.presses], ['Neon', 1, 0, 1]);
  }
});

test('Chrome closed until the Mac gives it up for lost: when it comes back it goes on, before and after sending', async () => {
  for (const sent of [false, true]) {
    const x = world();
    const id = x.ask('NEON');
    await x.until(() => (sent ? x.w.chats.size : x.w.tabs.size) === 1);
    x.closeExtension();
    await x.until(() => x.status(id) === 'queued', 20 * MIN);
    x.reloadExtension();
    await x.until(() => x.status(id) === 'done');
    assert.deepEqual([x.mac.get(id)!.attempt, x.w.presses, x.w.twice], [1, 1, 0]);
  }
});

test('Chrome started again and its number is another tab now: that one is left alone', async () => {
  for (const sent of [false, true]) {
    const x = world({ write: 6 * MIN });
    const id = x.ask('NEON');
    await x.until(() => (sent ? Boolean(x.mac.get(id)!.chatUrl) : x.w.tabs.size === 1));
    x.closeExtension();
    const theirs = [...x.w.tabs.values()][0];
    Object.assign(theirs, { url: sent ? 'https://gemini.google.com/app/delusuario1' : 'https://www.youtube.com/', chat: null });
    x.reloadExtension();
    await x.until(() => x.status(id) === 'done');
    await x.until(() => x.w.tabs.size === 1, MIN);
    assert.ok(x.w.tabs.has(theirs.id), 'theirs is the one that stays');
    assert.deepEqual([x.mac.get(id)!.attempt, x.w.presses, theirs.box], [1, 1, '']);
  }
});

test('its chat is not there any more: it is asked again, to the same model', async () => {
  const x = world({ write: 6 * MIN });
  const id = x.ask('NEON');
  await x.until(() => Boolean(x.mac.get(id)!.chatUrl));
  x.w.chats.clear();
  x.w.tabs.clear();
  await x.until(() => x.status(id) === 'done');
  const got = x.mac.get(id)!;
  assert.deepEqual([got.answeredBy, got.attempt, got.losses, x.w.presses], ['Neon', 2, 1, 2]);
});

test('its tab is closed, or somebody takes it: the answer is read in its chat', async () => {
  const x = world({ write: 6 * MIN });
  const id = x.ask('NEON');
  await x.until(() => Boolean(x.mac.get(id)!.chatUrl));
  x.w.tabs.clear();
  await x.until(() => x.w.tabs.size === 1);
  // taken while it opens, to a chat that has an answer of its own
  const theirs = { id: 'delusuario1', prompt: 'otra cosa', model: 'Neon', sentAt: x.w.at - 60 * MIN, research: false, startedAt: 0 };
  const taken = [...x.w.tabs.values()][0];
  Object.assign(taken, { url: 'https://gemini.google.com/app/delusuario1', chat: theirs });
  await x.until(() => x.w.tabs.size === 2);
  // …and another one, to a new chat, when it was already waiting
  await x.until(() => /escribe/.test(x.mac.get(id)!.step));
  const second = [...x.w.tabs.values()][1];
  Object.assign(second, { url: 'https://gemini.google.com/app', chat: null });
  const asked = x.w.at;
  await x.until(() => x.status(id) === 'done');
  assert.ok(x.w.at > asked);
  assert.equal(x.w.presses, 1);
  assert.match(x.mac.get(id)!.chatUrl, /chat000001$/);
  assert.ok(x.w.tabs.has(taken.id) && x.w.tabs.has(second.id), 'the ones somebody took stay open');
});

test('an investigation: the plan, «Start research», the report and its sources', async () => {
  const x = world();
  const id = x.ask('DEEP_RESEARCH', 'Investiga el Titanic');
  await x.until(() => /Investigando/.test(x.mac.get(id)!.step), 10 * MIN);
  assert.equal(x.w.chats.get('chat000001')!.prompt, 'Investiga el Titanic', 'without the line about Canvas');
  x.reloadExtension();
  await x.until(() => x.status(id) === 'done', 40 * MIN);
  assert.match(x.mac.text(id), /^I{9000}\n\n## Fuentes\n\n1\. \[Archivo\]\(https:\/\/archivo\.example\/1\)\n$/);
  assert.equal(x.w.chats.size, 1);
});

test('Neon fails and Helium answers, in another chat', async () => {
  const x = world({ notice: (c) => (c.model === 'Neon' ? 'Something went wrong' : '') });
  const id = x.ask('NEON');
  await x.until(() => x.status(id) === 'done');
  assert.equal(x.mac.get(id)!.answeredBy, 'Helium');
  assert.equal(x.w.chats.size, 2);
  await x.until(() => x.w.tabs.size === 0, MIN);
});

test('too many requests: it waits and comes back by itself', async () => {
  let limited = true;
  const x = world({ limit: () => (limited ? 'requests' : '') });
  const id = x.ask('NEON');
  await x.until(() => x.status(id) === 'waiting', 5 * MIN);
  const { presses } = x.w;
  const at = x.w.at;
  await x.until(() => x.w.at > at + 4 * MIN);
  assert.equal(x.w.presses, presses, 'not a single one meanwhile');
  limited = false;
  await x.until(() => x.status(id) === 'done', 15 * MIN);
  assert.equal(x.mac.get(id)!.answeredBy, 'Neon');
});

test('a notice about the limits: gone in three seconds it counts, under a whole answer it does not', async () => {
  let at = 0;
  const x: ReturnType<typeof world> = world({ think: 30 * MIN, limit: () => (x.w.presses === 1 && x.w.at < (at = at || x.w.at) + 3000 ? 'requests' : '') });
  const id = x.ask('NEON');
  await x.until(() => x.status(id) === 'waiting', 3 * MIN);

  // the bar that says Neon is used up, there since before asking: a text goes on with it, an investigation waits
  const z = world({ limit: () => 'quota', think: 60_000 });
  const text = z.ask('NEON');
  await z.until(() => z.status(text) === 'done');
  assert.deepEqual([z.mac.get(text)!.attempt, z.w.presses], [1, 1]);
  const research = z.ask('DEEP_RESEARCH');
  await z.until(() => z.status(research) === 'waiting', 3 * MIN);
  assert.equal(z.w.presses, 1);

  const y: ReturnType<typeof world> = world({ limit: () => ([...y.w.chats.values()].some((c) => y.w.at - c.sentAt > 100_000) ? 'quota' : '') });
  const whole = y.ask('NEON');
  await y.until(() => y.status(whole) !== 'queued' && y.status(whole) !== 'running');
  assert.equal(y.status(whole), 'done');
  assert.equal(y.mac.get(whole)!.answeredBy, 'Neon');
});

test('cancelled: its tab closes and nothing more is said', async () => {
  const x = world({ write: 20 * MIN });
  const id = x.ask('NEON');
  await x.until(() => x.w.chats.size === 1);
  x.mac.cancel(id);
  await x.until(() => x.w.tabs.size === 0, MIN);
  assert.equal(x.status(id), 'cancelled');
  assert.deepEqual(x.w.saved, []);
});

test('a page that stops answering is loaded again; a text that never ends is handed over as it is', async () => {
  const x = world({ write: 4 * MIN });
  const id = x.ask('NEON');
  await x.until(() => Boolean(x.mac.get(id)!.chatUrl));
  [...x.w.tabs.values()][0].frozen = true;
  await x.until(() => x.status(id) === 'done');
  assert.ok(x.w.reloads >= 1);
  assert.equal(x.w.presses, 1);

  const y = world({ write: 24 * 60 * MIN, answer: 'x'.repeat(100_000) });
  const slow = y.ask('HELIUM');
  await y.until(() => y.status(slow) === 'failed', 45 * MIN);
  assert.match(y.mac.get(slow)!.error, /30 minutos/);
  assert.match(y.mac.text(slow), /^> INCOMPLETA/);
});

test('what comes next, look by look', () => {
  const context: any = {};
  vm.createContext(context);
  vm.runInContext(`${extensionFile('long-asks.js')}\n;globalThis.next = huellasLongNext;`, context);
  const at = 1_000_000_000;
  const rec = (phase: string, seen: any = {}, over: any = {}) => ({ kind: phase === 'answer' ? 'text' : 'research', phase, sentAt: at - 5 * MIN, researchAt: at - 5 * MIN, deadlineAt: at + 60 * MIN, seen, ...over });
  const look = (over: any = {}) => ({ turns: 1, textLen: 0, tail: '', reportLen: 0, reportTail: '', pageLen: 10, generating: false, browsing: false, ...over });
  const next = (r: any, l: any, now = at) => context.next(r, l, now);
  const same = { words: '0||0|', wordsAt: at - 4 * MIN, page: 10, pageAt: at - 4 * MIN, idleAt: at - 4 * MIN };

  // while «Stop» is there it is still writing, however long nothing changes; once it goes, a few seconds more, so that a
  // blink of the button is not the end
  const written = { textLen: 900, tail: 'fin', footer: true };
  assert.equal(next(rec('answer', { words: '900|fin|0|', wordsAt: at - 60_000, page: 10, pageAt: at - 60_000 }), look({ ...written, generating: true })).act, 'wait');
  let seen: any = { words: '900|fin|0|', wordsAt: at - 60_000, page: 10, pageAt: at - 60_000 };
  const acts: string[] = [];
  for (let i = 0; i < 4; i++) {
    const n = next(rec('answer', seen), look(written), at + i * 3000);
    seen = n.seen;
    acts.push(n.act);
  }
  assert.deepEqual(acts, ['wait', 'wait', 'finish', 'finish']);

  // still for a while: woken before it is loaded again
  assert.equal(next(rec('answer', same), look({ generating: true })).act, 'wake');
  const still = { ...same, wordsAt: at - 13 * MIN, pageAt: at - 13 * MIN, wokenAt: at - MIN };
  assert.equal(next(rec('answer', still), look({ generating: true })).act, 'reload');
  // the plan of an investigation is never loaded again: Gemini would start another one
  assert.equal(next(rec('plan', { ...still, wokenAt: at - 4 * MIN }), look({ generating: true })).act, 'wake');
  assert.equal(next(rec('plan', { blindAt: at - 5 * MIN }), null).act, 'wake');
  assert.equal(next(rec('answer', { blindAt: at - 5 * MIN }), null).act, 'reload');

  assert.equal(next(rec('plan'), look({ startButton: true })).act, 'start');
  assert.equal(next(rec('plan', { pressedAt: at - 5000 }), look({ startButton: true })).act, 'wait');
  assert.equal(next(rec('plan'), look({ panel: true })).act, 'researching');
  assert.equal(next(rec('plan', {}, { sentAt: at - 21 * MIN }), look()).act, 'fail');

  // a report without its sources may only be paused
  const report = { panel: true, reportLen: 9000, reportTail: 'fin' };
  const quiet = (ms: number) => ({ words: '0||9000|fin', wordsAt: at - ms, page: 10, pageAt: at - ms, idleAt: at - ms });
  assert.equal(next(rec('research', quiet(20_000)), look({ ...report, sources: true, reportActions: true })).act, 'finish');
  assert.equal(next(rec('research', quiet(20_000)), look(report)).act, 'wait');
  assert.equal(next(rec('research', quiet(70_000)), look(report)).act, 'finish');
  assert.equal(next(rec('research', { ...quiet(70_000), reloads: 1 }), look(report)).act, 'wait');
  assert.equal(next(rec('research', quiet(70_000)), look({ ...report, reportLen: 700 })).act, 'wait');
  assert.equal(next(rec('research'), look({ chip: true })).act, 'open-report');

  // a sign-in, a limit, a question that is not there: given a moment before they are believed
  assert.equal(next(rec('answer'), look({ blocked: 'inicia sesión' })).act, 'wait');
  assert.equal(next(rec('answer', { blockedAt: at - 30_000 }), look({ blocked: 'inicia sesión' })).act, 'stop');
  assert.equal(next(rec('answer', { limitAt: at - 10_000 }), look({ limit: 'requests' })).act, 'limit');
  const bar = next(rec('answer'), look({ limit: 'requests', limitText: 'Demasiadas solicitudes' }));
  assert.equal(bar.act, 'wait');
  assert.equal(next(rec('answer', bar.seen), look(), at + 9000).why, 'Demasiadas solicitudes', 'the bar was gone, not the limit');
  assert.equal(next(rec('answer', bar.seen), look({ generating: true }), at + 9000).act, 'wait', 'it writes after all');
  assert.equal(next(rec('answer', { missingAt: at - 90_000 }), look({ turns: 0 })).act, 'fail');
  const over = { deadlineAt: at - 1 };
  assert.equal(next(rec('answer', {}, over), look({ generating: true })).act, 'late');
  assert.equal(next(rec('answer', {}, over), look(written)).act, 'wait', 'whole: it is about to be read');
  assert.equal(next(rec('answer', { overAt: at - 2 * MIN }, over), null).act, 'late');
});

// ------------------------------------------------------------------ the answer as Markdown

/** Just enough of a page: elements, attributes and text. */
function html(source: string) {
  const root: any = { nodeType: 1, tagName: 'BODY', childNodes: [], getAttribute: () => null };
  const stack = [root];
  const plain = (t: string) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  for (const m of source.matchAll(/<(\/?)([a-z][\w-]*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/gi)) {
    if (m[5] !== undefined) stack[stack.length - 1].childNodes.push({ nodeType: 3, nodeValue: plain(m[5]) });
    else if (m[1]) stack.pop();
    else {
      const attrs = Object.fromEntries([...m[3].matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map((a) => [a[1], plain(a[2] || '')]));
      const el = { nodeType: 1, tagName: m[2].toUpperCase(), childNodes: [], getAttribute: (n: string) => attrs[n] ?? null };
      stack[stack.length - 1].childNodes.push(el);
      if (!m[4] && !/^(?:br|hr|img)$/i.test(m[2])) stack.push(el);
    }
  }
  return root;
}
const context: any = {};
vm.createContext(context);
vm.runInContext(extensionFile('long-asks-page.js'), context);
const markdown = (source: string, opts?: any): string => context.huellasLongAskMarkdown(html(source), opts);

test('code comes out letter by letter, with its language', () => {
  const code = 'def suma(a, b):\n    # dos   espacios\n\n\n    if a &lt; b &amp;&amp; a:\n\treturn a  + b\n';
  const out = markdown(
    `<h2 class="cdk-visually-hidden">Gemini said</h2><p>Aquí   lo\n tienes:</p>` +
      `<code-block><div class="code-block"><div class="code-block-decoration header"><span>Python</span><button>Copiar</button></div>` +
      `<pre><code data-test-id="code-content">${code}</code></pre></div></code-block><p>Usa <code>suma(1, 2)</code> y listo.</p>`
  );
  assert.equal(
    out,
    'Aquí lo tienes:\n\n```python\ndef suma(a, b):\n    # dos   espacios\n\n\n    if a < b && a:\n\treturn a  + b\n```\n\nUsa `suma(1, 2)` y listo.'
  );
  // a block that carries fences of its own, and one with no language
  assert.equal(markdown('<pre><code>```js\nx\n```</code></pre>'), '````\n```js\nx\n```\n````');
  assert.equal(markdown('<pre><code class="language-ts">let a;</code></pre>'), '```ts\nlet a;\n```');
});

test('titles, lists, tables and links', () => {
  const out = markdown(
    '<h3>Pasos <b>clave</b></h3><ol start="3"><li><p>Abre <a href="https://a.example/x">la página</a></p><ul><li>uno</li><li>dos</li></ul></li>' +
      '<li>Corre<pre><code>  npm test</code></pre></li></ol><hr><table><thead><tr><th>Año</th><th>Qué</th></tr></thead>' +
      '<tbody><tr><td>1912</td><td>a|b<br>c</td></tr></tbody></table><blockquote><p>dicho</p><p>hecho</p></blockquote>'
  );
  assert.equal(
    out,
    [
      '### Pasos **clave**',
      '',
      '3. Abre [la página](https://a.example/x)',
      '   - uno',
      '   - dos',
      '4. Corre',
      '',
      '```',
      '  npm test',
      '```',
      '',
      '---',
      '',
      '| Año | Qué |',
      '| --- | --- |',
      '| 1912 | a\\|b c |',
      '',
      '> dicho',
      '>',
      '> hecho',
    ].join('\n')
  );
  // the thoughts are not the answer; the numbers of the sources stay only in an investigation
  const cited = '<div><model-thoughts><p>pienso</p></model-thoughts><p>Se hundió<source-footnote><sup data-turn-source-index="4"></sup></source-footnote>.</p></div>';
  assert.equal(markdown(cited), 'Se hundió.');
  assert.equal(markdown(cited, { cites: true }), 'Se hundió[4].');
});

// ------------------------------------------------------------------ the page of Gemini

/** The steps of gemini-content.js by themselves, over a page made of a few pieces. */
function geminiPage(over: { answer?: string; bars?: string[]; notice?: string; box?: string; send?: boolean; asked?: number } = {}) {
  const source = extensionFile('gemini-content.js');
  const from = source.indexOf('  // Long questions (long-asks.js in the background');
  const to = source.indexOf('  // Listen for commands from background.js');
  assert.ok(from > 0 && to > from);
  const node = (text: string, more: any = {}): any => ({
    textContent: text,
    getBoundingClientRect: () => ({ width: 100, height: 100 }),
    closest: () => null,
    contains: () => false,
    getAttribute: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    childElementCount: 0,
    ...more,
  });
  const st = { pressed: 0, asked: over.asked ?? 1, box: over.box ?? '' };
  const answer = node(over.answer || '', {
    querySelector: (sel: string) => (sel === 'response-failure-notice' && over.notice ? node(over.notice) : null),
    querySelectorAll: () => (over.answer ? [node(over.answer)] : []),
  });
  const document = {
    hidden: true,
    body: node('página'),
    querySelector: () => null,
    querySelectorAll: (sel: string) =>
      sel === 'user-query' ? Array.from({ length: st.asked }, () => node('pregunta')) : sel.startsWith('mat-snack-bar') ? (over.bars || []).map((b) => node(b)) : [],
  };
  const button = { dispatchEvent: () => true, click: () => st.pressed++ };
  const stubs: Record<string, any> = {
    document,
    window: { location: { href: 'https://gemini.google.com/app/abc123' } },
    Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    MouseEvent: class {},
    dismissGeminiBreakReminder: () => false,
    getModelResponseElements: () => (st.asked ? [answer] : []),
    hasResponseFooterActionBar: () => true,
    isGeminiStillGenerating: () => false,
    isDeepResearchActivelyBrowsing: () => false,
    findStartResearchButtonScoped: () => null,
    findPromptInput: () => node(st.box),
    findSendButton: () => (over.send ? button : null),
    markPromptSentNow: () => {},
  };
  const step = new Function(...Object.keys(stubs), `${source.slice(from, to)}\nreturn longAskStep;`)(...Object.values(stubs));
  return { st, step: (msg: any): Promise<any> => step(msg) };
}

test('the page: limits and errors come from what Gemini says, never from what an answer is about', async () => {
  const look = async (over: any) => {
    const l = await geminiPage(over).step({ step: 'look' });
    return [l.limit, Boolean(l.notice)];
  };
  const long = ' Lo explico con calma y con un ejemplo.'.repeat(12);
  // Gemini's own
  assert.deepEqual(await look({ answer: 'Demasiadas solicitudes. Inténtalo más tarde. (1155)' }), ['requests', false]);
  assert.deepEqual(await look({ bars: ['Too many requests (1155)'] }), ['requests', false]);
  assert.deepEqual(await look({ notice: 'Demasiadas solicitudes (1155)' }), ['requests', true]);
  assert.deepEqual(await look({ bars: ['Has alcanzado tu límite de Neon por hoy'] }), ['quota', false]);
  assert.deepEqual(await look({ answer: "You've reached your Deep Research limit until tomorrow" }), ['quota', false]);
  assert.deepEqual(await look({ answer: 'Something went wrong (1076)' }), ['', true]);
  assert.deepEqual(await look({ answer: 'Gemini dijo Se ha producido un error. Vuelve a intentarlo.' }), ['', true]);
  // …and what only talks about it
  assert.deepEqual(await look({ answer: 'Añade un rate limit y contesta 429 con «too many requests».' }), ['', false]);
  assert.deepEqual(await look({ answer: `Demasiadas solicitudes es lo que devuelve el servidor cuando…${long}` }), ['', false]);
  assert.deepEqual(await look({ answer: `An error occurred is a message that…${long}` }), ['', false]);
  assert.deepEqual(await look({ answer: 'Aquí está la función.', bars: ['Has alcanzado tu límite de Neon por hoy'] }), ['', false]);
  assert.equal((await geminiPage({ bars: ['Has alcanzado tu límite de Neon'] }).step({ step: 'look' })).limitBar, true);
  assert.equal((await geminiPage({ answer: 'Has alcanzado tu límite de Neon' }).step({ step: 'look' })).limitBar, false);
});

test('the page: only the whole text is sent, once', async () => {
  const prompt = 'if (a) {\n    b();\n}';
  const box = async (over: any) => {
    const b = await geminiPage({ asked: 0, ...over }).step({ step: 'box', prompt });
    return [b.same, b.chip];
  };
  assert.deepEqual(await box({ box: 'if (a) {    b();}', send: true }), [true, false]);
  assert.deepEqual(await box({ box: 'if (', send: true }), [false, false], 'a piece of it is not an attached paste');
  assert.deepEqual(await box({ box: '', send: true }), [false, true], 'Gemini made a file of it');
  assert.deepEqual(await box({ box: '' }), [false, false]);

  const page = geminiPage({ asked: 0, box: prompt, send: true });
  assert.deepEqual(await page.step({ step: 'send' }), { pressed: true });
  page.st.asked = 1;
  assert.deepEqual(await page.step({ step: 'send' }), { sent: true });
  assert.equal(page.st.pressed, 1);
});

// ------------------------------------------------------------------ the console

test('the console: asks, waits through a restart of the server and prints the answer', async () => {
  const q = queue();
  const anyone = () => true;
  let port = 0;
  let server: any = null;
  const start = async () => {
    const app = express();
    app.use(express.json());
    registerLongAskRoutes(app, q.asks, { local: anyone, extension: anyone });
    server = app.listen(port, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    port = (server.address() as AddressInfo).port;
  };
  const stop = () => new Promise((r) => (server.closeAllConnections(), server.close(r)));
  const run = (...args: string[]) => {
    const child = spawn(process.execPath, ['scripts/gemini-largo.mjs', ...args], { env: { ...process.env, HUELLAS_API: `http://127.0.0.1:${port}` } });
    const said = { out: '', err: '' };
    child.stdout.on('data', (d) => (said.out += d));
    child.stderr.on('data', (d) => (said.err += d));
    return { said, end: new Promise<{ code: number | null; out: string; err: string }>((r) => child.on('close', (code) => r({ code, ...said }))) };
  };
  const until = async (what: () => boolean) => {
    for (let i = 0; i < 200 && !what(); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(what());
  };
  await start();
  try {
    const folder = newDir();
    fs.writeFileSync(path.join(folder, 'uno.ts'), 'if (a) {\n    b();\n}\n');
    fs.writeFileSync(path.join(folder, 'dos.ts'), 'const c = 1;\n');
    const waiter = run('neon', 'Revisa esto', `@${folder}/uno.ts`, `@${folder}/dos.ts`, '--from', 'Subtítulos', '--title', 'Dos archivos');
    await until(() => q.asks.list().length === 1);
    const { id, promptFile, title, from } = q.asks.list()[0];
    assert.deepEqual([title, from], ['Dos archivos', 'Subtítulos']);
    assert.equal(fs.readFileSync(promptFile, 'utf8'), 'Revisa esto\n\n===== uno.ts =====\nif (a) {\n    b();\n}\n\n===== dos.ts =====\nconst c = 1;');
    q.take(id);
    await stop();
    await until(() => /sigo esperando/.test(waiter.said.err));
    q.restart();
    await start();
    const answer = `${'línea con acentos: ñ\n'.repeat(20_000)}fin`;
    q.asks.result({ id, attempt: 1, ok: true, text: answer });
    const got = await waiter.end;
    assert.equal(got.code, 0);
    assert.ok(got.out.startsWith(`Contestado por Neon (${answer.length} caracteres): `), got.out.slice(0, 200));
    assert.ok(got.out.endsWith('ñ\nfin\n'), 'whole, however long');

    const secret = await run('helium', `la contraseña: ${'aB3dE5gH7'}`).end;
    assert.equal(secret.code, 4);
    assert.ok(!`${secret.out}${secret.err}`.includes('aB3dE5gH7'));
    const later = await run('investigar', 'El Titanic', '--no-wait').end;
    const other = later.out.split('\n')[0];
    assert.equal(q.get(other).model, 'DEEP_RESEARCH');
    assert.match((await run('lista').end).out, /en cola {2}investigación {2}El Titanic/);
    assert.match((await run('cancelar', other).end).out, /Cancelado/);
    assert.equal((await run('ver', other).end).code, 3);
  } finally {
    await stop();
  }
});

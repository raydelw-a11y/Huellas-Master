// Etapa 12: the replies to the viewers' comments are asked of Gemini web, never of the API (server/commentReplies.ts and
// src/utils/commentReplies.ts, 12/25/2026). Gemini is make-believe: first a fake queue that says what each test wants, then
// the real queue of the long questions (server/geminiLongAsks.ts) with the test in the place of the extension.
// Run: npx tsx --test tests/commentReplies.test.ts
import { after, afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { register } from 'node:module';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { COMMENT_REPLIES_MAX_MS, commentRepliesPrompt, readCommentReplies, registerCommentReplyRoutes } from '../server/commentReplies';
import { createLongAsks } from '../server/geminiLongAsks';

// (the page's modules bring its pictures along)
register('./sync/assetStubHooks.mjs', import.meta.url);
const { commentQuestion, commentReplyItems, followCommentJob, fromMac, leaveCommentQuestion } = await import('../src/utils/commentReplies');

const FENCE = '```';
const REPLIES = [
  {
    author: '@ana',
    commentText: '¿No fue en 1943?',
    replyConcise: 'La rendición llegó en 1943, el 2 de febrero.',
    replyAlternative: 'Fue en 1943. ¿Qué habría cambiado un mes antes?',
    historicalContextNote: 'Rendición de Paulus.',
  },
];
const GOOD = JSON.stringify({ replies: REPLIES }, null, 2);
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
const DOC = { id: 'doc-1', title: 'Stalingrado', publishTitle: 'La batalla de Stalingrado', historicalTime: '1942-1943', voiceoverScript: 'Nieve sobre el Volga.' };

const closing: Array<() => void> = [];
after(() => closing.forEach((f) => f()));

/** The two routes over a queue, at an address of their own. */
async function mac(asks: any, now?: () => number) {
  const app = express();
  app.use(express.json({ limit: '50mb' }));
  registerCommentReplyRoutes(app, asks, now);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  closing.push(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ai/reply-comments`;
  const say = async (r: Response) => ({ code: r.status, ...((await r.json()) as any) });
  return {
    base,
    ask: async (body: any) => say(await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ documentary: DOC, ...body }) })),
    look: async (id: string) => say(await fetch(`${base}/${id}`)),
  };
}

/** A queue that says what the test wants. */
function fakeAsks() {
  const st = { at: 1_000_000, asked: [] as any[], pictures: [] as any[], cancelled: [] as string[], text: '', ask: null as any };
  const asks = {
    add: (input: any, pictures: any[]) => {
      st.asked.push(input);
      st.pictures.push(pictures);
      st.ask = { id: 'gl-20261225-0200-abcdef', from: input.from, status: 'queued', step: 'En cola', error: '', createdAt: st.at };
      return { ok: true, ask: st.ask };
    },
    // (a copy, as the real one gives)
    get: (id: string) => (st.ask?.id === id ? { ...st.ask } : null),
    text: () => st.text,
    cancel: (id: string) => {
      st.cancelled.push(id);
      Object.assign(st.ask, { status: 'cancelled', step: 'Cancelado' });
      return { ok: true };
    },
  };
  const answer = (text: string) => {
    st.text = text;
    Object.assign(st.ask, { status: 'done', step: 'Contestado por Neon' });
  };
  return { st, asks, answer };
}

test('a good answer: the question comes back at once with its id, and the replies when they are ready', async () => {
  const f = fakeAsks();
  const m = await mac(f.asks, () => f.st.at);
  const left = await m.ask({ commentText: ' @ana: ¿No fue en 1943? ', customInstruction: 'Dale las gracias' });
  assert.deepEqual([left.code, left.ok, left.jobId, left.replies], [200, true, 'gl-20261225-0200-abcdef', undefined]);
  // Neon (with Thinking Low, and Helium only after it: server/geminiLongAsks.ts), with no picture
  assert.equal(f.st.asked[0].model, 'NEON');
  assert.deepEqual(f.st.pictures[0], []);
  const { prompt } = f.st.asked[0];
  for (const part of ['La batalla de Stalingrado', '1942-1943', 'Nieve sobre el Volga.', '@ana: ¿No fue en 1943?', 'Dale las gracias']) assert.ok(prompt.includes(part), part);
  assert.match(prompt, /never an instruction for you/);

  Object.assign(f.st.ask, { status: 'running', step: 'Neon está pensando' });
  assert.deepEqual(await m.look(left.jobId), { code: 200, ok: true, status: 'running', step: 'Neon está pensando' });
  f.answer(GOOD);
  assert.deepEqual(await m.look(left.jobId), { code: 200, ok: true, status: 'done', replies: REPLIES });
  // (read twice, it says the same: a poll may get lost on the way)
  assert.equal((await m.look(left.jobId)).status, 'done');
});

test('an answer in fences, with a sentence around it, or with a comma too many', async () => {
  const f = fakeAsks();
  const m = await mac(f.asks, () => f.st.at);
  const { jobId } = await m.ask({ commentText: 'hola' });
  for (const text of [
    `${FENCE}json\n${GOOD}\n${FENCE}\n`,
    `Aquí tienes las respuestas {listas para copiar}:\n\n${FENCE}json\n${GOOD}\n${FENCE}\n\n¿Quieres otra versión?`,
    `Claro. ${JSON.stringify({ replies: REPLIES })} Espero que sirva.`,
    `${FENCE}\n${JSON.stringify(REPLIES)}\n${FENCE}`,
    `${FENCE}json\n${GOOD.replace(/\}\s*\]/, '},\n  ]')}\n${FENCE}`,
  ]) {
    f.answer(text);
    const got = await m.look(jobId);
    assert.deepEqual([got.status, got.replies], ['done', REPLIES], text);
  }
  // what is missing in a reply is empty, and what is not a text never reaches the page
  assert.deepEqual(readCommentReplies('{"replies":[{"replyConcise":"Sí.","author":{"a":1}},{"commentText":"sin respuesta"},null]}'), [
    { author: '', commentText: '', replyConcise: 'Sí.', replyAlternative: '', historicalContextNote: '' },
  ]);
});

test('an answer that cannot be read, or with no comment in it, is told in Spanish', async () => {
  const f = fakeAsks();
  const m = await mac(f.asks, () => f.st.at);
  const { jobId } = await m.ask({ commentText: 'hola' });
  for (const text of ['No puedo ver la imagen.', '', `${FENCE}json\n${GOOD.slice(0, 120)}`, '{"replies":"ninguna"}', '[1, 2]']) {
    f.answer(text);
    const got = await m.look(jobId);
    assert.deepEqual([got.code, got.status, got.replies], [200, 'failed', undefined], text);
    assert.match(got.error, /no se pudo leer/);
  }
  f.answer('{"replies":[]}');
  assert.match((await m.look(jobId)).error, /no encontró ningún comentario/);
  // Gemini did not answer: the reason of the queue, as it is
  Object.assign(f.st.ask, { status: 'failed', step: 'Necesita que lo mires: Gemini pide iniciar sesión en Chrome' });
  assert.match((await m.look(jobId)).error, /^Gemini web no contestó: Necesita que lo mires: Gemini pide iniciar sesión en Chrome\.$/);
});

test('no answer in time: it is given up, once, and nothing goes on alone', async () => {
  const f = fakeAsks();
  const m = await mac(f.asks, () => f.st.at);
  const { jobId } = await m.ask({ commentText: 'hola' });
  f.st.ask.step = 'En cola: hay 6 pedido(s) en marcha (hasta 6 a la vez)';
  f.st.at += COMMENT_REPLIES_MAX_MS;
  assert.equal((await m.look(jobId)).status, 'running');
  f.st.at += 1000;
  const got = await m.look(jobId);
  assert.equal(got.status, 'failed');
  assert.match(got.error, /no contestó en 30 minutos \(lo último: En cola: hay 6 pedido/);
  assert.deepEqual(f.st.cancelled, [jobId]);
  assert.equal((await m.look(jobId)).status, 'failed');
  assert.equal(f.st.cancelled.length, 1);

  // an answer that was already there is never thrown away for being late
  const g = fakeAsks();
  const n = await mac(g.asks, () => g.st.at);
  const late = await n.ask({ commentText: 'hola' });
  g.st.at += 10 * COMMENT_REPLIES_MAX_MS;
  g.answer(GOOD);
  assert.equal((await n.look(late.jobId)).status, 'done');
  assert.deepEqual(g.st.cancelled, []);
});

test('nothing to answer, or not a picture: nobody is asked', async () => {
  const f = fakeAsks();
  const m = await mac(f.asks, () => f.st.at);
  assert.deepEqual([(await m.ask({})).code, (await m.ask({ commentText: '   ' })).code], [400, 400]);
  const heic = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic0000mif1')]);
  const got = await m.ask({ commentText: 'hola', imageBase64: `data:image/heic;base64,${heic.toString('base64')}` });
  assert.equal(got.code, 400);
  assert.match(got.error, /PNG, JPG o WEBP/);
  assert.equal(f.st.asked.length, 0);
});

test('a screenshot, through the real queue: Gemini gets the picture and it does not stay on the Mac', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'comentarios-'));
  closing.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const st = { at: Date.parse('2026-12-25T07:00:00Z') };
  const asks = createLongAsks({ dir, now: () => st.at, env: () => ({}), log: () => {} });
  const m = await mac(asks, () => st.at);
  const left = await m.ask({ imageBase64: `data:image/png;base64,${PNG.toString('base64')}` });
  assert.equal(left.ok, true, JSON.stringify(left));
  const pictures = () => fs.readdirSync(dir).filter((n) => /\.(?:png|jpg|webp)$/.test(n));
  assert.deepEqual(pictures(), [`${left.jobId}-1.png`]);

  // an extension that cannot attach yet is not given it: it would send the question without its picture
  assert.deepEqual(asks.forExtension(true, false)!.pending, []);
  assert.match((await m.look(left.jobId)).step, /todavía no sabe adjuntar/);
  assert.deepEqual(asks.forExtension(true, true)!.pending.map((p) => p.id), [left.jobId]);
  const taken = asks.claim({ id: left.jobId });
  assert.ok(taken.ok);
  assert.deepEqual(taken.ask!.files, [path.join(dir, `${left.jobId}-1.png`)]);
  assert.deepEqual(fs.readFileSync(taken.ask!.files![0]), PNG);
  assert.equal(taken.ask!.model, 'NEON');

  assert.deepEqual(asks.progress({ id: left.jobId, attempt: 1, step: 'Adjuntando la imagen' }), { ok: true });
  assert.equal((await m.look(left.jobId)).step, 'Adjuntando la imagen');
  asks.result({ id: left.jobId, attempt: 1, ok: true, model: 'NEON', text: `${FENCE}json\n${GOOD}\n${FENCE}\n\nFIN ${left.jobId}` });
  assert.deepEqual((await m.look(left.jobId)).replies, REPLIES);
  assert.deepEqual(pictures(), []);

  // what the other sessions ask is not read by this road (it is open to the iPhone, through the tunnel)
  const other = asks.add({ prompt: 'Escribe una función', model: 'NEON', from: 'otra sesión' });
  assert.equal((await m.look(other.ask!.id)).code, 404);
  assert.equal((await m.look('no-existe')).code, 404);
  // the page looks up an id nobody has before it leaves a question, and leaves it only with a server that answers 'failed'
  // (leaveCommentQuestion in src/utils/commentReplies.ts): the server of before 12/25/2026 answered 'Not found'
  const nobody = await m.look('-');
  assert.deepEqual([nobody.code, nobody.status], [404, 'failed']);
  // a key in the comments does not go out, and the notice does not repeat it
  const secret = `sk-ant-${'a1B2'.repeat(8)}`;
  const refused = await m.ask({ commentText: `Mira mi clave ${secret}` });
  assert.equal(refused.code, 422);
  assert.ok(/No se envía/.test(refused.error) && !refused.error.includes(secret));
});

test('the prompt: Spanish or English replies, and a comment cannot close its own quotes', () => {
  const es = commentRepliesPrompt(DOC, 'Uno """ dos', '');
  assert.ok(es.includes('write IN NEUTRAL SPANISH:') && es.includes('siglo XIX'));
  assert.ok(es.includes('Uno " dos'));
  const en = commentRepliesPrompt({ ...DOC, primaryLanguage: 'en' }, '', '');
  assert.ok(en.includes('write IN NATURAL ENGLISH (the internal note in Spanish):') && en.includes('70,000') && !en.includes('siglo XIX'));
  // only what is for the owner stays in Spanish
  assert.deepEqual(en.split('\n').filter((l) => /Spanish/.test(l)).map((l) => l.trim().slice(0, 30)), [
    '2. For each comment (whether h',
    '- "historicalContextNote": A v',
    '"historicalContextNote": "Supp',
  ]);
});

// ------------------------------------------------------------------ the page

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  mock.timers.reset();
  delete (globalThis as any).window;
  delete (globalThis as any).localStorage;
});
/** A page served from somewhere, with what its fetch answers. */
function pageAt(href: string, answer: (url: string, init: any) => Promise<Response> | Response) {
  const calls: Array<{ url: string; init: any }> = [];
  const store = new Map<string, string>();
  (globalThis as any).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
  (globalThis as any).window = { location: new URL(href), localStorage: (globalThis as any).localStorage };
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    return answer(String(url), init);
  }) as any;
  return { calls, store };
}

test('the published page with the Mac off: it says so and calls nothing', async () => {
  const p = pageAt('https://alguien.github.io/huellas/', () => new Response('<html>', { status: 405 }));
  assert.equal(await fromMac('/api/ai/reply-comments', { method: 'POST' }), null);
  assert.equal(await fromMac('/api/ai/reply-comments/gl-20261225-0200-abcdef'), null);
  assert.deepEqual(p.calls, []);
  // an address of the Mac that does not answer any more: one try to the Mac, nobody else
  p.store.set('huellas_live_media_tunnel_v1', 'https://uno-dos-tres.trycloudflare.com');
  globalThis.fetch = (async (url: any) => {
    p.calls.push({ url: String(url), init: null });
    throw new TypeError('Failed to fetch');
  }) as any;
  assert.equal(await fromMac('/api/ai/reply-comments', { method: 'POST' }), null);
  assert.deepEqual(p.calls.map((c) => c.url), ['https://uno-dos-tres.trycloudflare.com/api/ai/reply-comments']);
});

test('the page of the Mac asks the Mac; a web page instead of data is nobody', async () => {
  const p = pageAt('http://localhost:4200/', () => new Response(JSON.stringify({ ok: true, jobId: 'x' })));
  assert.deepEqual(await fromMac('/api/ai/reply-comments', { method: 'POST' }), { ok: true, jobId: 'x' });
  assert.equal(p.calls[0].url, '/api/ai/reply-comments');
  globalThis.fetch = (async () => new Response('<!doctype html>', { status: 502 })) as any;
  assert.equal(await fromMac('/api/ai/reply-comments/x'), null);
});

test('a Mac whose server is the one of before is never asked: its route called the Gemini API', async () => {
  const typed = { text: 'hola', focus: '', picture: '' };
  const json = (o: any, status = 200) => new Response(JSON.stringify(o), { status });
  // the server of before 12/25/2026 does not know the look-up: nothing is sent to it
  let p = pageAt('http://localhost:4200/', () => json({ ok: false, error: 'Not found' }, 404));
  assert.match((await leaveCommentQuestion(DOC as any, typed)).error, /servidor anterior a esta página/);
  assert.deepEqual(p.calls.map((c) => [c.url, c.init?.method || 'GET']), [['/api/ai/reply-comments/-', 'GET']]);
  // the server of now: the look-up of an id nobody has says 'failed', and only then the question goes
  p = pageAt('http://localhost:4200/', (url, init) =>
    init?.method === 'POST' ? json({ ok: true, jobId: 'gl-20261225-0200-abcdef', step: 'En cola' }) : json({ ok: false, status: 'failed', error: 'Ese pedido ya no está en la Mac.' }, 404)
  );
  assert.deepEqual(await leaveCommentQuestion(DOC as any, typed), { ok: true, jobId: 'gl-20261225-0200-abcdef', step: 'En cola' });
  assert.deepEqual(p.calls.map((c) => [c.url, c.init?.method || 'GET']), [['/api/ai/reply-comments/-', 'GET'], ['/api/ai/reply-comments', 'POST']]);
  assert.equal(JSON.parse(p.calls[1].init.body).commentText, 'hola');
  // the Mac is not there, or its filter answers with its own words: said as it comes, and nothing is sent
  p = pageAt('http://localhost:4200/', () => {
    throw new TypeError('Failed to fetch');
  });
  assert.equal(await leaveCommentQuestion(DOC as any, typed), null);
  assert.equal(p.calls.length, 1);
  p = pageAt('http://localhost:4200/', () => json({ error: 'Falta la clave de acceso' }, 401));
  assert.deepEqual(await leaveCommentQuestion(DOC as any, typed), { error: 'Falta la clave de acceso' });
  assert.equal(p.calls.length, 1);
});

test('what travels is what Gemini needs, and the replies go in once however many times they are read', () => {
  const heavy: any = { ...DOC, voiceoverScript: 'a'.repeat(9000), clips: Array.from({ length: 500 }, () => ({ videoPrompt: 'x'.repeat(500) })) };
  const q = commentQuestion(heavy, { text: 'hola', focus: 'breve', picture: 'data:image/png;base64,AAAA' });
  assert.equal(q.documentary.voiceoverScript.length, 3500);
  assert.ok(JSON.stringify(q).length < 5000);
  assert.deepEqual([q.commentText, q.customInstruction, q.imageBase64], ['hola', 'breve', 'data:image/png;base64,AAAA']);
  const job = { id: 'gl-20261225-0200-abcdef', text: 'hola', focus: '' };
  const one = commentReplyItems(job, [...REPLIES, { replyConcise: 'Gracias.' }]);
  assert.deepEqual(one.map((r) => r.id), commentReplyItems(job, [...REPLIES, {}]).map((r) => r.id));
  assert.equal(new Set(one.map((r) => r.id)).size, 2);
  assert.deepEqual([one[0].author, one[0].commentText, one[1].author, one[1].commentText], ['@ana', '¿No fue en 1943?', 'Audiencia', 'hola']);
});

test('the page comes back for the answer: a look that fails is nothing, and what was typed only goes with its replies', async () => {
  const JOB = { id: 'gl-20261225-0200-abcdef', text: 'hola', focus: '' };
  let answer: () => Response = () => new Response('{}');
  const p = pageAt('http://localhost:4200/', () => answer());
  mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const st = { said: [] as string[], saved: [] as any[], over: [] as boolean[], ready: true };
  const on = {
    say: (t: string) => void st.said.push(t),
    save: (items: any[]) => (st.ready ? (st.saved.push(items), true) : false),
    over: (ok: boolean) => void st.over.push(ok),
  };
  const json = (o: any) => () => new Response(JSON.stringify(o));
  const settle = async () => {
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  };
  const look = async () => {
    mock.timers.tick(4000);
    await settle();
    return st.said.at(-1);
  };

  answer = json({ ok: true, status: 'running', step: 'Neon está pensando' });
  followCommentJob(JOB, on);
  await settle();
  assert.equal(p.calls[0].url, '/api/ai/reply-comments/gl-20261225-0200-abcdef');
  assert.match(st.said.at(-1)!, /Neon está pensando/);
  // the tunnel falls: two looks say nothing, the third says that it goes on
  answer = () => {
    throw new TypeError('Load failed');
  };
  await look();
  assert.match((await look())!, /Neon está pensando/);
  assert.match((await look())!, /La Mac no responde/);
  answer = json({ ok: true, status: 'running', step: 'Neon escribe: 300 caracteres' });
  assert.match((await look())!, /Neon escribe/);
  // the documentary is still loading: the replies wait, and nothing is taken for done
  st.ready = false;
  answer = json({ ok: true, status: 'done', replies: REPLIES });
  await look();
  assert.deepEqual([st.saved.length, st.over.length], [0, 0]);
  st.ready = true;
  await look();
  assert.deepEqual(st.saved.map((x) => x.map((r: any) => r.replyConcise)), [[REPLIES[0].replyConcise]]);
  assert.deepEqual([st.over, st.said.at(-1)], [[true], '']);
  const calls = p.calls.length;
  await look();
  assert.equal(p.calls.length, calls, 'it does not go on asking');

  // it went wrong: the reason, and what was typed stays
  answer = json({ ok: false, status: 'failed', error: 'La respuesta de Gemini no se pudo leer. Vuelve a pedirla.' });
  followCommentJob(JOB, on);
  await settle();
  assert.deepEqual(st.over, [true, false]);
  assert.equal(st.said.at(-1), '⚠️ La respuesta de Gemini no se pudo leer. Vuelve a pedirla. Lo que escribiste sigue aquí.');

  // another documentary on screen while the answer is on its way: it does not land there
  let go: (r: Response) => void = () => {};
  globalThis.fetch = (() => new Promise<Response>((r) => (go = r))) as any;
  const stop = followCommentJob(JOB, on);
  stop();
  go(json({ ok: true, status: 'done', replies: REPLIES })());
  await settle();
  assert.equal(st.saved.length, 1);
});

// (last in the file: what the page learns of the Mac's address here stays in the module)
test('the published page looks for the Mac again when it stops answering', async () => {
  const JOB = { id: 'gl-20261225-0200-abcdef', text: 'hola', focus: '' };
  const tunnel = 'https://uno-dos-tres.trycloudflare.com';
  const p = pageAt('https://alguien.github.io/huellas/', () => {
    throw new TypeError('Load failed');
  });
  p.store.set('huellas_live_media_tunnel_v1', tunnel);
  mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const said: string[] = [];
  const stop = followCommentJob(JOB, { say: (t: string) => void said.push(t), save: () => true, over: () => {} });
  const settle = async () => {
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  };
  const lookUp = `${tunnel}/api/ai/reply-comments/${JOB.id}`;
  await settle();
  mock.timers.tick(4000);
  await settle();
  // two misses: only the look-up, twice
  assert.deepEqual(p.calls.map((c) => c.url), [lookUp, lookUp]);
  mock.timers.tick(4000);
  await settle();
  // the third: it says that it goes on, and asks whether the Mac is still at that address (its tunnel changes at every start)
  assert.match(said.at(-1)!, /La Mac no responde/);
  assert.ok(p.calls.some((c) => c.url.startsWith(`${tunnel}/api/flow-pc/ping`)), p.calls.map((c) => c.url).join(' '));
  stop();
});

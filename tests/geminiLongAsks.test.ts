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
  withoutEndMark,
  type LongAskPicture,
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
const waiting = (asks: LongAsks) => asks.forExtension()!.pending.map((p) => p.id);

// ------------------------------------------------------------------ the queue

test('several at once, investigations one by one, and the queue says why', () => {
  const q = queue();
  fs.writeFileSync(path.join(q.st.dir, 'ajustes.json'), '{"textos_a_la_vez": 6, "investigaciones_a_la_vez": 1}');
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
  // …or none at all, without a restart either
  fs.writeFileSync(path.join(q.st.dir, 'ajustes.json'), '{"textos_a_la_vez": 0, "investigaciones_a_la_vez": 2}');
  fs.utimesSync(path.join(q.st.dir, 'ajustes.json'), new Date(), new Date(Date.now() + 9000));
  assert.deepEqual(waiting(q.asks), [second]);
  assert.match(q.get(texts[6]).step, /los pedidos de texto están apagados en ajustes\.json/);
});

test('an investigation is asked to Helium on High from its first try; the texts stay as they were', () => {
  // (with Neon on Low the two of 12/24/2026 never got past «Starting research…»; four with Helium on High ended the day after)
  const q = queue();
  const how = (id: string) => {
    const { model, level } = q.take(id);
    return [model, level];
  };
  const id = q.ask('DEEP_RESEARCH');
  assert.deepEqual(how(id), ['HELIUM', 'HIGH']);
  // asked again after a failure, and after a limit
  q.asks.result({ id, attempt: 1, ok: false, error: 'Gemini contestó sin investigar' });
  assert.deepEqual(how(id), ['HELIUM', 'HIGH']);
  q.asks.result({ id, attempt: 2, ok: false, limit: 'quota', error: 'Has alcanzado tu límite' });
  assert.equal(q.get(id).status, 'waiting');
  q.st.at += 31 * MIN;
  assert.deepEqual(how(id), ['HELIUM', 'HIGH']);
  // and nothing says that Neon failed: it was never asked
  q.asks.result({ id, attempt: 3, ok: true, text: 'informe', model: 'HELIUM' });
  assert.equal(q.get(id).step, 'Contestado por Helium: 7 caracteres');

  // three tries when it never gets to start
  const never = q.ask('DEEP_RESEARCH');
  for (const attempt of [1, 2, 3]) {
    q.take(never);
    q.asks.result({ id: never, attempt, ok: false, error: 'Gemini contestó sin investigar' });
  }
  assert.equal(q.get(never).status, 'failed');

  assert.deepEqual(how(q.ask()), ['NEON', 'LOW']);
  assert.deepEqual(how(q.ask('HELIUM')), ['HELIUM', 'LOW']);
});

test('explicit level HIGH/LOW persists across restarts, retries, and fallbacks; legacy JSON defaults cleanly', () => {
  const q = queue();
  const how = (id: string) => {
    const { model, level } = q.take(id);
    return [model, level];
  };
  const hRes = q.asks.add({ prompt: 'Revisa este diff', model: 'HELIUM', level: 'HIGH', from: 'prueba' });
  assert.ok(hRes.ok, JSON.stringify(hRes));
  const hId = hRes.ask.id;
  assert.deepEqual(how(hId), ['HELIUM', 'HIGH']);
  q.asks.result({ id: hId, attempt: 1, ok: false, error: 'fallo temporal' });
  q.restart();
  assert.deepEqual(how(hId), ['HELIUM', 'HIGH']);

  // NEON with HIGH keeps HIGH across fallback to HELIUM
  const nRes = q.asks.add({ prompt: 'Revisa este cambio', model: 'NEON', level: 'HIGH', from: 'prueba' });
  assert.ok(nRes.ok, JSON.stringify(nRes));
  const nId = nRes.ask.id;
  for (const attempt of [1, 2, 3]) {
    assert.deepEqual(how(nId), ['NEON', 'HIGH']);
    q.asks.result({ id: nId, attempt, ok: false, error: 'error' });
  }
  assert.deepEqual(how(nId), ['HELIUM', 'HIGH']);

  // Invalid level is rejected with 400
  const bad = q.asks.add({ prompt: 'hola', model: 'HELIUM', level: 'MEDIUM' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 400);

  // Legacy persisted JSON without `level` falls back cleanly (LOW for text, HIGH for DEEP_RESEARCH)
  const legacyText = q.ask('HELIUM', 'legacy text');
  const legacyResearch = q.ask('DEEP_RESEARCH', 'legacy research');
  for (const id of [legacyText, legacyResearch]) {
    const jsonPath = path.join(q.st.dir, `${id}.json`);
    const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    delete parsed.level;
    fs.writeFileSync(jsonPath, JSON.stringify(parsed, null, 2));
  }
  q.restart();
  assert.deepEqual(how(legacyText), ['HELIUM', 'LOW']);
  assert.deepEqual(how(legacyResearch), ['HELIUM', 'HIGH']);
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
  // (an extension from before this looks at the same place every second, and does not know what these are)
  assert.equal(q.asks.forExtension(false), undefined);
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
  assert.deepEqual(q.asks.forExtension()!.running, [{ id, attempt: 1 }]);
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

test('Neon three times, and the last try is Helium\'s; the answer says who gave it', () => {
  const q = queue();
  const id = q.ask();
  for (const next of [2, 3]) {
    assert.equal(q.take(id).model, 'NEON');
    q.asks.result({ id, attempt: next - 1, ok: false, error: 'An error occurred', chatUrl: 'https://gemini.google.com/app/viejo123' });
    assert.equal(q.get(id).status, 'queued');
    assert.match(q.get(id).step, new RegExp(`Neon falló .*se vuelve a pedir a Neon \\(${next} de 3\\)`));
  }
  assert.equal(q.take(id).chatUrl, '', 'in a new chat');
  q.asks.result({ id, attempt: 3, ok: false, error: 'An error occurred' });
  assert.match(q.get(id).step, /Neon falló .*se pide a Helium/);
  assert.equal(q.take(id).model, 'HELIUM');
  // what an older try says late does not count against this one
  assert.equal(q.asks.result({ id, attempt: 1, ok: false, error: 'tarde' }).forget, true);
  assert.equal(q.get(id).status, 'running');
  q.asks.result({ id, attempt: 4, ok: true, text: 'respuesta', model: 'HELIUM' });
  assert.match(q.get(id).step, /Contestado por Helium \(Neon falló\)/);

  // it was never sent: it is not Neon's fault, and it is Neon who is asked again
  const unsent = q.ask();
  q.take(unsent);
  q.asks.result({ id: unsent, attempt: 1, ok: false, unsent: true, error: 'No se pudo escribir el pedido en la caja de Gemini' });
  q.st.at += 2 * MIN;
  assert.equal(q.take(unsent).model, 'NEON');
  assert.deepEqual([q.get(unsent).fails, q.get(unsent).losses], [0, 1]);
  q.asks.cancel(unsent);

  // both fail: it ends, and what was written is kept and says so
  const other = q.ask();
  q.take(other);
  q.asks.result({ id: other, attempt: 1, ok: false, error: 'uno', late: true });
  assert.equal(q.get(other).useModel, 'HELIUM', 'half an hour is not spent on Neon again');
  q.take(other);
  q.asks.result({ id: other, attempt: 2, ok: false, error: 'Pasaron 30 minutos sin terminar', text: 'medio script' });
  assert.equal(q.get(other).status, 'failed');
  assert.match(q.asks.text(other), /^> INCOMPLETA[\s\S]*medio script/);
  // …and a good answer that comes after all is still welcome
  assert.equal(q.asks.result({ id: other, attempt: 2, ok: true, text: 'script entero' }).ok, true);
  assert.equal(q.get(other).status, 'done');
  assert.equal(q.asks.text(other), 'script entero\n');

  // what Neon had written stays if Helium writes nothing, or less
  for (const text of ['', 'poco']) {
    const half = q.ask();
    q.take(half);
    q.asks.result({ id: half, attempt: 1, ok: false, late: true, error: 'Pasaron 30 minutos sin terminar', text: 'la mitad de Neon', chatUrl: 'https://gemini.google.com/app/deneon123' });
    assert.equal(q.get(half).status, 'queued');
    q.take(half);
    q.asks.result({ id: half, attempt: 2, ok: false, error: 'nada', model: 'HELIUM', text });
    assert.match(q.get(half).step, /la parte que escribió Neon/);
    assert.match(q.asks.text(half), /^> INCOMPLETA.*app\/deneon123[\s\S]*la mitad de Neon/);
  }

  // Helium asked for by name does not fall back to anything, nor an investigation that had already started
  const helium = q.ask('HELIUM');
  for (const attempt of [1, 2, 3]) {
    assert.equal(q.take(helium).model, 'HELIUM');
    q.asks.result({ id: helium, attempt, ok: false, error: 'x', model: 'HELIUM' });
  }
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

  // a day of it is a day since Gemini first said so, not since it was asked
  const f = queue();
  const late = f.ask('DEEP_RESEARCH');
  f.quiet(30 * 60 * MIN);
  f.take(late);
  f.asks.result({ id: late, attempt: 1, ok: false, limit: 'quota', error: 'Has alcanzado tu límite' });
  assert.equal(f.get(late).status, 'waiting');
});

test('Google asks for a person: the others wait, instead of knocking one after another', () => {
  const q = queue();
  const [a, b] = [q.ask(), q.ask()];
  q.take(a);
  q.asks.result({ id: a, attempt: 1, ok: false, stop: true, error: 'Gemini pide comprobar que no eres un robot' });
  assert.match(q.get(a).step, /Necesita que lo mires/);
  assert.deepEqual(waiting(q.asks), []);
  q.quiet(2 * MIN);
  assert.match(q.get(b).step, /no eres un robot; sigue en 28 min/);
  q.quiet(29 * MIN);
  assert.deepEqual(waiting(q.asks), [b]);
});

test('an answer without its last line may be cut, and says so', () => {
  const code = '```ts\nconst a = 1;\n```';
  const mark = 'FIN gl-20261224-1300-abcdef';
  const cases: Array<[string, string, boolean]> = [
    [`${code}\n\n${mark}`, code, true],
    [`${code}\n\n**${mark}.**`, code, true],
    [`\`\`\`ts\nconst a = 1;\n// ${mark}\n\`\`\``, code, true],
    [`Listo. ${mark}`, 'Listo.', true],
    [code, code, false],
    [`Escribiré ${mark} cuando acabe.\n\n${code}`, `Escribiré ${mark} cuando acabe.\n\n${code}`, false],
    // what is before it on its line keeps its own marks
    [`- uno\n- \`server.ts\` ${mark}`, '- uno\n- `server.ts`', true],
    [`Son **42** **${mark}**`, 'Son **42**', true],
    [`</html> <!-- ${mark} -->`, '</html>', true],
    [`Está en C# ${mark}`, 'Está en C#', true],
    [`| a | b |\n|---|---|\n| ${mark} |`, '| a | b |\n|---|---|', true],
    // a closing question under it does not make the answer a cut one
    [`${code}\n\n${mark}\n\n¿Quieres que añada pruebas?`, `${code}\n\n¿Quieres que añada pruebas?`, true],
    [`Uno.\n\n\`${mark}\`\n\n${code}`, `Uno.\n\n\`${mark}\`\n\n${code}`, false],
  ];
  for (const [text, clean, whole] of cases) assert.deepEqual(withoutEndMark(text, mark), { text: clean, whole }, text);

  const q = queue();
  const [whole, cut, research] = [q.ask(), q.ask(), q.ask('DEEP_RESEARCH')];
  assert.match(q.take(whole).prompt, new RegExp(`última línea: FIN ${whole}$`));
  q.take(cut);
  assert.ok(!/FIN gl-/.test(q.take(research).prompt));
  q.asks.result({ id: whole, attempt: 1, ok: true, text: `${code}\n\nFIN ${whole}` });
  q.asks.result({ id: cut, attempt: 1, ok: true, text: code, note: 'No se pudo confirmar el modelo antes de enviar' });
  q.asks.result({ id: research, attempt: 1, ok: true, text: 'informe' });
  assert.equal(q.asks.text(whole), `${code}\n`);
  assert.equal(q.get(whole).note, '');
  assert.match(q.get(cut).note, /^No se pudo confirmar el modelo.*\. No trae la línea final/);
  assert.equal(q.get(research).note, '');
  // that line and nothing else is no answer
  const empty = q.ask();
  q.take(empty);
  q.asks.result({ id: empty, attempt: 1, ok: true, text: `**FIN ${empty}**` });
  assert.equal(q.get(empty).status, 'queued');
  assert.equal(q.asks.text(empty), '');
});

test('cancelled, lost, forgotten and old', () => {
  const q = queue();
  const a = q.ask();
  q.take(a);
  assert.ok(q.asks.cancel(a).ok);
  assert.deepEqual(q.asks.forExtension()!.running, [], 'this is what closes its tab');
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
  // each time it waits longer: an Internet that is gone for a while does not use up every try
  for (const wait of [5, 20]) {
    q.quiet(LONG_SILENCE_MS + 2 * MIN);
    assert.deepEqual(waiting(q.asks), []);
    assert.match(q.get(b).step, new RegExp(`en ${wait} min se busca la respuesta en su chat`));
    q.quiet(wait * MIN);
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

  // a Mac that slept for two days in the middle of an answer: it is still read in its chat
  const e = q.ask();
  q.take(e);
  q.asks.progress({ id: e, attempt: 1, step: 'escribe', chatUrl: 'https://gemini.google.com/app/abcdef12' });
  q.st.at += LONG_QUEUE_MAX_MS + 60 * MIN;
  q.asks.result({ id: e, attempt: 1, lost: true, error: 'La página de Gemini dejó de contestar' });
  q.quiet(MIN);
  assert.deepEqual(waiting(q.asks), [e]);
  assert.equal(q.take(e).chatUrl, 'https://gemini.google.com/app/abcdef12');
  q.asks.cancel(e);

  // …nor one that was waiting for Gemini to take more: its turn begins when the wait is over
  const w = q.ask();
  q.take(w);
  q.asks.result({ id: w, attempt: 1, limit: 'quota', error: 'Has alcanzado tu límite' });
  if (q.get(w).status === 'queued') {
    q.take(w); // (Helium's turn)
    q.asks.result({ id: w, attempt: q.get(w).attempt, limit: 'quota', error: 'Has alcanzado tu límite' });
  }
  assert.equal(q.get(w).status, 'waiting');
  q.st.at += LONG_QUEUE_MAX_MS + 12 * 60 * MIN;
  q.asks.sweep();
  q.st.at += 10_000;
  q.asks.sweep();
  assert.equal(q.get(w).status, 'queued');
  q.asks.cancel(w);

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

test('a picture of no question is swept when the server starts, but not a fresh one', () => {
  const q = queue();
  const r = q.asks.add({ prompt: '¿Qué dicen?', model: 'NEON' }, [{ ext: 'png', data: Buffer.from('una captura') }]);
  assert.ok(r.ok);
  const mine = `${r.ask.id}-1.png`;
  // a server killed between the picture and its question, and one killed half way through the picture
  const lost = 'gl-20261225-0200-abcdef-1.png';
  const half = 'gl-20261225-0200-abcdef-2.jpg.tmp.123.456.1';
  // one written just now: it may be of a question that the server that runs is still writing down
  const fresh = 'gl-20261225-0201-abcdef-1.webp';
  // a question that ended keeps no picture: this one is of a question that is known and does not list it
  const stray = `${r.ask.id}-2.png`;
  const notOurs = ['notas.png', 'gl-20261225-0200-abcdef.png', 'gl-20261225-0200-abcdef-1.gif'];
  const long = new Date(Date.now() - 11 * MIN);
  for (const name of [lost, half, fresh, stray, ...notOurs]) fs.writeFileSync(path.join(q.st.dir, name), 'x');
  for (const name of [mine, lost, half, stray, ...notOurs]) fs.utimesSync(path.join(q.st.dir, name), long, long);
  q.restart();
  const left = fs.readdirSync(q.st.dir).filter((n) => !/\.(?:json|md)$/.test(n));
  assert.deepEqual(left.sort(), [mine, fresh, ...notOurs].sort());
  // the question still has its picture, and it goes when the question ends
  assert.deepEqual(waiting(q.asks), [r.ask.id]);
  assert.deepEqual(q.take(r.ask.id).files!.map((f) => fs.readFileSync(f, 'utf8')), ['una captura']);
  q.asks.cancel(r.ask.id);
  assert.ok(!fs.existsSync(path.join(q.st.dir, mine)));
});

// ------------------------------------------------------------------ what never goes out

test('a question with a picture: every try gets it, and it goes when the question ends', () => {
  const q = queue();
  const picture: LongAskPicture = { ext: 'png', data: Buffer.from('una captura') };
  const files = () => fs.readdirSync(q.st.dir).filter((n) => n.endsWith('.png'));
  const add = () => {
    const r = q.asks.add({ prompt: '¿Qué dicen?', model: 'NEON' }, [picture]);
    assert.ok(r.ok);
    q.st.at += 1000;
    return r.ask.id;
  };
  const id = add();
  q.restart();
  assert.deepEqual(waiting(q.asks), [id]);
  const first = q.take(id);
  assert.deepEqual(first.files!.map((f) => fs.readFileSync(f, 'utf8')), ['una captura']);
  q.asks.result({ id, attempt: 1, error: 'Something went wrong' });
  assert.deepEqual(q.take(id).files, first.files, 'the second try too');
  q.asks.result({ id, attempt: 2, ok: true, text: `Dicen esto.\n\nFIN ${id}` });
  assert.equal(q.get(id).status, 'done');
  assert.deepEqual(files(), []);

  const other = add();
  assert.equal(files().length, 1);
  // an extension of before would send it without its picture: it is not offered, and the queue says why
  assert.deepEqual(q.asks.forExtension(true, false)!.pending, []);
  assert.match(q.get(other).step, /todavía no sabe adjuntar imágenes/);
  const plain = q.ask();
  assert.deepEqual(q.asks.forExtension(true, false)!.pending.map((p) => p.id), [plain]);
  // …and it keeps no place: with a single place, the plain one behind it still goes out, and is taken
  fs.writeFileSync(path.join(q.st.dir, 'ajustes.json'), '{"textos_a_la_vez": 1}');
  fs.utimesSync(path.join(q.st.dir, 'ajustes.json'), new Date(), new Date(Date.now() + 5000));
  assert.deepEqual(q.asks.forExtension(true, false)!.pending.map((p) => p.id), [plain], 'a picture that cannot go keeps no place');
  assert.doesNotMatch(q.get(plain).step, /por delante/);
  // an extension that attaches gets the older one, the one with the picture, in that single place
  assert.deepEqual(q.asks.forExtension(true, true)!.pending.map((p) => p.id), [other]);
  assert.deepEqual(q.asks.forExtension(true, false)!.pending.map((p) => p.id), [plain]);
  // (taken while the one with the picture is still ahead of it, and waits)
  assert.equal(q.take(plain).files, undefined);
  assert.equal(q.get(other).status, 'queued');
  q.asks.cancel(other);
  assert.deepEqual(files(), []);
});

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
    [`  private readonly apiKey: string = '${r(32)}'`, /contraseña o clave/],
    [`SECRET_KEY: str = "${r(20)}"`, /contraseña o clave/],
    [`DB_PASS=${r(10)}`, /contraseña o clave/],
    [`auth: { user: 'ana', pass: '${r(10)}' }`, /contraseña o clave/],
    [`curl -H "Authorization: Bearer ${r(32)}" https://api.example.com`, /token de acceso/],
    [`Authorization: Basic ${Buffer.from(`ana:${r(9)}`).toString('base64')}`, /cabecera/],
    [`Cookie: SID=${r(24)}`, /cookie/],
    [`Cookie: theme=dark; lang=es; SID=${r(24)}`, /cookie/],
    [`const apiKey: string = process.env.API_KEY || '${r(32)}';`, /contraseña o clave/],
    [`const token = config['token'] ?? "${r(32)}"`, /contraseña o clave/],
    [`https://mirar.example/?url=x%3Fh${'k%3D'}${'0a1b2c3d'.repeat(8)}`, /llave del túnel/],
    [`/viral-clips-media/x.mp4?h${'k='}${'0a1b2c3d'.repeat(8)}`, /llave del túnel/],
    [`https://${'uno-dos-tres-cuatro'}.trycloudflare.com/`, /dirección del túnel/],
    // the ways a password is written down, in notes, code, consoles and files of settings
    ...[
      `password: ${r(10)} user=ana`,
      `contraseña: ${r(10)} puerto=5432`,
      `**Contraseña:** ${r(10)}`,
      `La contraseña del panel es ${r(10)}`,
      `clave: ${r(10)}`,
      'contraseña: 19811981',
      `(process.env.PASSWORD || '${r(10)}')`,
      `const password = String(process.env.X || '${r(10)}');`,
      `if (password === '${r(10)}') {`,
      `{\\"password\\":\\"${r(10)}\\"}`,
      `'password' => '${r(10)}',`,
      `os.getenv("DB_PASSWORD", "${r(10)}")`,
      `<password>${r(10)}</password>`,
      `mysql --password ${r(10)} -u root`,
      `ENCRYPTION_KEY=${r(24)}`,
      `YOUTUBE_KEY=${r(30)}`,
      `API key: ${r(24)}`,
      `DB_PASS=7${r(9)}`,
      `Clave secreta: ${r(10)}`,
      `secreto: ${r(10)}`,
      `Contraseña (wifi): ${r(10)}`,
      `nueva clave: ${r(10)}`,
      `os.environ["DB_PASSWORD"] = "${r(10)}"`,
      `define('DB_PASSWORD', '${r(10)}');`,
      `| Panel | Contraseña | ${r(10)} |`,
      `**Contraseña:**\n${r(10)}`,
    ].map((line): [string, RegExp] => [line, /contraseña o clave/]),
    [`curl "https://x.example/?a=1&b=2" \\\n  -u ana:${r(10)}`, /usuario y contraseña de una orden/],
    [`mysql -u root -p${r(10)} base`, /la contraseña de una orden/],
    [`https://x.example/a?key=${r(24)}`, /dirección con una clave/],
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

  // the types taken away above it do not move the line it is said to be on
  const typed = Array.from({ length: 40 }, (_, i) => `const nombre${i}: string = 'uno';`).join('\n');
  assert.equal(findSecret(`${typed}\nconst password: string = "${r(10)}";`)?.line, 41);

  // what this server knows by a secret's name, whatever it looks like
  const env = { STUDIO_ACCESS: 'x', HUELLAS_PASSWORD: 'lunaverde', PATH: '/usr/local/bin' };
  const q = queue({ env });
  const said = q.asks.add({ prompt: 'entra con lunaverde y mira', model: 'NEON' });
  assert.equal(said.ok, false);
  assert.match(JSON.stringify(said), /HUELLAS_PASSWORD/);
  assert.ok(!JSON.stringify(said).includes('lunaverde'));
  assert.ok(q.asks.add({ prompt: 'lunaverdes en plural, y /usr/local/bin', model: 'NEON' }).ok);
  // (a long one made at random is found wherever it is)
  const key = 'a1b2c3d4e5f6a7b8c9d0e1f2';
  assert.equal(queue({ env: { HUELLAS_TUNNEL_KEY: key } }).asks.add({ prompt: `x%3D${key}zz`, model: 'NEON' }).ok, false);
  // its title and who asks are written down and shown too
  for (const [more, where] of [[{ title: 'entrar con lunaverde' }, /en el título hay/], [{ from: 'lunaverde' }, /en el nombre de quien lo pide hay/]] as const) {
    const r2 = q.asks.add({ prompt: 'hola', model: 'NEON', ...more });
    assert.ok(!r2.ok && where.test(String(r2.error)), JSON.stringify(r2));
  }
  // (the line is that of what was handed in, blank ones too)
  assert.equal(q.asks.add({ prompt: '\n\n\nhola lunaverde', model: 'NEON' }).line, 4);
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
    'if (pass === expected1) { pass += 1; } -pass 2 -passlogfile x264_2pass',
    'const pass: RenderPass = new ShaderPass(VERT2); { pass: "color" }',
    'const secret: string = getSecret(); function f(token: string = "") {}',
    "const apiKey = process.env.API_KEY || ''; const pass = env.PASS2 ?? 'none';",
    'pass: process.env.SMTP_PASS_2, pass: config.smtp2.password',
    'headers.Authorization = `Bearer ${token}`; // Bearer <token>',
    'document.cookie = `${name}=${value}`; the cookie: a small file',
    'src={`${base}/media/x.mp4?hk=${key}`}  /\\.trycloudflare\\.com$/  https://algo.trycloudflare.com',
    'basic implementation-of-layer2-protocol, the bearer of the news',
    'Write a basic Float32Array ring buffer, a basic WebGL2RenderingContext wrapper and a basic HTML5/CSS3/JavaScript page',
    '-x265-params pass=1:bitrate=8000, two-pass: 8000kbps, pass: 1080p60, use two-pass libx264 encoding',
    'El secreto: Enigma-M4, la máquina de cuatro rotores',
    'El secreto: 10.000 soldados. El secreto de la mina: 10.000 toneladas. Secretary: 1961-1968. Donner Pass: 7056ft',
    'PASSWORD_ITERATIONS = 210000; max_tokens: 128000; password_length: 128000',
    "la clave del éxito es trabajar; la clave es videoPrompt2; if (token === 'dos palabras') {}",
    'una contraseña de 12 caracteres es suficiente; the password for this is stored in the keychain',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=100s  https://x.example/?key=value&token=abc',
    'Fotograma clave: Inicial_12. Personaje clave: Alan-Turing-1912. Batalla clave: Stalingrado-1942. Khyber Pass: 1842-British-retreat',
    'The secret of the P-51: Merlin-61. Top Secret: U-boat-505. Boarding pass: AB123456',
    '<label for="password">Contraseña*</label> <option value="password">WPA2-PSK</option>',
    "const PASSWORD_STORAGE_KEY = 'huellas-pass-v1'; const STORAGE_KEY = 'huellas:editor:clips:v3:2026'; token: 'colorBackgroundContainer2'",
    'PWD=/Users/ana/proyecto2; docker login --username AWS --password-stdin 123456789012.dkr.ecr.us-east-1.amazonaws.com',
    'curl -u user:password https://x.example && docker run -u 1000:1000 x; postgres://postgres:postgres@localhost:5432/test',
    'https://x.example/?key=segunda-guerra-mundial-1939-1945  | Contraseña | texto libre |',
  ]) {
    assert.equal(findSecret(line), null, `tomado por secreto: ${line}`);
  }
  // a very long line does not hang the server (the processor's own time: with the Mac busy the clock says nothing, and this
  // failed with the whole battery running at low priority)
  const before = process.cpuUsage();
  findSecret(`${'a1b2c3d4'.repeat(40_000)} token=`);
  findSecret(`${'a: b '.repeat(40_000)} pass=${' '.repeat(60_000)}`);
  for (const piece of ['sk-', 'cookie: a=', 'Bearer ', 'basic ', 'curl -u ', '?key=', 'token ', 'clave de ', '--token ']) findSecret(piece.repeat(20_000));
  queue().asks.add({ prompt: `uno${' \n'.repeat(60_000)}dos`, model: 'NEON' });
  const spent = process.cpuUsage(before);
  assert.ok((spent.user + spent.system) / 1000 < 2000, `${Math.round((spent.user + spent.system) / 1000)} ms de procesador`);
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
    assert.equal((await call('long-ask', { prompt: 'hola', model: 'HELIUM', level: 'MEDIUM' })).code, 400);

    const made = await call('long-ask', { prompt: 'hola', model: 'neon', title: 'Saludo', from: 'prueba', files: ['/etc/hosts'], pictures: ['/etc/hosts'] });
    assert.equal(made.code, 200);
    assert.equal(made.status, 'queued');
    assert.ok(made.file.endsWith(`${made.id}.md`));
    assert.equal((await call('long-asks')).asks[0].title, 'Saludo');

    const claim = { id: made.id, hasAppWindow: true };
    assert.equal((await call('long-ask-claim', claim, page)).code, 403);
    assert.equal((await call('long-ask-claim', { id: made.id }, extension)).ok, false, 'another Chrome, without Huellas');
    const taken = await call('long-ask-claim', claim, extension);
    assert.match(taken.ask.prompt, /^hola\n\nContesta/);
    assert.equal(taken.ask.files, undefined, 'a request cannot name a file of the disk');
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

    const high = await call('long-ask', { prompt: 'revisa', model: 'helium', level: 'high', from: 'prueba' });
    assert.equal(high.code, 200);
    const highClaim = await call('long-ask-claim', { id: high.id, hasAppWindow: true }, extension);
    assert.equal(highClaim.ok, true);
    assert.equal(highClaim.ask.model, 'HELIUM');
    assert.equal(highClaim.ask.level, 'HIGH');
    assert.equal((await call(`long-ask/${high.id}/cancel`, {})).ok, true);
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
  pictures?: string[];
}
interface Tab {
  id: number;
  url: string;
  chat: Chat | null;
  box: string;
  model: string;
  research: boolean;
  /** what is attached in its box */
  pictures: string[];
  frozen?: boolean;
  /** the page draws what the chat holds a little after it opens */
  drawnAt: number;
  /** when it was opened or loaded again (0: it is the one where the question was sent) */
  loadedAt: number;
}

/** Chrome, Gemini and the Mac of the tests, on one make-believe clock. */
interface Over {
  draw: number;
  think: number;
  write: number;
  answer: string;
  notice: (chat: Chat) => string;
  limit: () => string;
  /** Gemini stops at its own limit: the last line it was asked for never comes */
  cut: boolean;
  /** a page loaded again shows what was kept until then, still, and with no «Stop» in sight */
  asKept: boolean;
  /** Neon cannot be chosen */
  neonGone: boolean;
  /** «Start research» does nothing */
  deafStart: boolean;
  /** how Gemini shows the question in its chat */
  drawn: (prompt: string) => string;
  /** the question is long: it goes up as a file */
  asFile: boolean;
  /** the chat gets its address this long after the question goes out */
  addressAfter: number;
  /** the network goes away this long after the question goes out: the page stays as it was, with no «Stop» */
  netOffAfter: number;
  /** Gemini does not take the pictures */
  noPictures: () => boolean;
  /** how long an investigation takes at Google */
  research: number;
  /** its page stops hearing from Google this long after it starts: only loaded again does it show what there is */
  deafAfter: number;
}
function world(over: Partial<Over> = {}) {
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
    /** the model and the level each question was prepared with */
    prepared: [] as string[],
    /** questions written in a chat that already had one */
    twice: 0,
    mostOpen: 0,
    draw: over.draw ?? 1500,
    think: over.think ?? 40_000,
    write: over.write ?? 60_000,
    answer: over.answer ?? 'Aquí está el código completo que pediste.',
    notice: over.notice || (() => ''),
    limit: over.limit || (() => ''),
    starts: 0,
    timers: [] as Array<{ at: number; go: () => void }>,
    marks: new Map<string, any>(),
    letGo: [] as number[],
    released: [] as number[],
  };
  const openMac = () => createLongAsks({ dir: w.dir, now: () => w.at, log: () => {} });
  let mac = openMac();
  let life = 0;
  let next = 100;
  let extension: any = null;

  const bare = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, '');
  /** What Gemini ends up writing in a chat, with the last line it was asked for. */
  const whole = (c: Chat) => {
    const mark = /FIN gl-\S+$/.exec(c.prompt);
    return mark && !over.cut ? `${w.answer}\n\n${mark[0]}` : w.answer;
  };
  const show = (t: Tab) => {
    const c = w.at >= t.drawnAt ? t.chat : null;
    const kept = Boolean(over.asKept && t.loadedAt);
    const off = Boolean(c && over.netOffAfter && !t.loadedAt && w.at - c.sentAt > over.netOffAfter);
    const since = c ? (kept ? t.loadedAt : off ? c.sentAt + over.netOffAfter! : w.at) - c.sentAt : 0;
    const notice = c ? w.notice(c) : '';
    const limit = w.limit();
    const look: any = {
      ok: true,
      url: t.chat && w.at - t.chat.sentAt < (over.addressAfter || 0) ? 'https://gemini.google.com/app' : t.url,
      composer: true,
      blocked: '',
      label: t.model,
      generating: false,
      turns: c ? 1 : 0,
      first: c ? bare(over.drawn ? over.drawn(c.prompt) : `Tu pedido: ${c.prompt}`).slice(0, 400) : '',
      answers: 0,
      textLen: 0,
      tail: '',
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
      look.generating = part < 1 && !kept && !off;
      look.textLen = Math.floor(whole(c).length * part);
      look.tail = whole(c).slice(0, look.textLen).slice(-120);
      look.limit = bar();
      return look;
    }
    if (!c.startedAt) {
      look.generating = since < 60_000;
      look.textLen = since < 60_000 ? 0 : 300;
      look.startButton = since >= 60_000;
      return look;
    }
    const heard = over.deafAfter ? Math.max(t.loadedAt, Math.min(w.at, c.startedAt + over.deafAfter)) : w.at;
    const done = heard - c.startedAt > (over.research ?? 20 * MIN);
    Object.assign(look, { pageLen: Math.floor(heard / 1000), textLen: 300, chip: true, panel: true, browsing: !done, reportLen: done ? 9000 : 0, reportTail: done ? 'fin' : '', reportActions: done, sources: done });
    return look;
  };

  /** The page of a tab, one step at a time. */
  const page = (t: Tab, msg: any) => {
    if (msg.step === 'look') return show(t);
    if (msg.step === 'prepare') {
      const gone = over.neonGone && msg.model === 'NEON';
      w.prepared.push(`${msg.model} ${msg.level}${msg.research ? ' research' : ''}`);
      t.model = msg.model === 'NEON' && !gone ? 'Neon' : 'Helium';
      t.research = msg.research;
      return { ok: true, modelOk: !gone, levelOk: true, researchOk: true, label: t.model };
    }
    if (msg.step === 'attach') {
      if (over.noPictures?.()) return null;
      t.pictures.push(...msg.files);
      return { ok: true, attached: true, chips: t.pictures.length };
    }
    if (msg.step === 'put' || msg.step === 'box') {
      if (msg.step === 'put') t.box = msg.prompt;
      return { ok: true, box: true, same: t.box === msg.prompt && !over.asFile, chip: Boolean(over.asFile), ready: Boolean(t.box) };
    }
    if (msg.step === 'send') {
      if (show(t).turns) return { ok: true, sent: true };
      w.presses++;
      if (t.chat) w.twice++;
      if (w.limit() === 'requests') return { ok: true, pressed: true };
      const id = `chat${String(w.chats.size + 1).padStart(6, '0')}`;
      t.chat = { id, prompt: t.box, model: t.model, sentAt: w.at, research: t.research, startedAt: 0, pictures: t.pictures };
      t.drawnAt = w.at + w.draw;
      t.box = '';
      t.pictures = [];
      t.url = `https://gemini.google.com/app/${id}`;
      w.chats.set(id, t.chat);
      return { ok: true, pressed: true };
    }
    if (msg.step === 'start') {
      w.starts++;
      if (over.deafStart) return { ok: true, started: false };
      t.chat!.startedAt = t.chat!.startedAt || w.at;
      return { ok: true, started: true };
    }
    if (msg.step === 'read') {
      const look = show(t);
      const research = msg.research;
      return {
        ok: true,
        text: research ? 'I'.repeat(look.reportLen) : t.chat ? whole(t.chat).slice(0, look.textLen) : '',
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
        w.tabs.set(id, { id, url, chat, box: '', pictures: [], model: chat ? chat.model : 'Helium', research: Boolean(chat?.research), drawnAt: w.at + 5000, loadedAt: chat ? w.at : 0 });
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
      letGo: (id: number) => void w.letGo.push(id),
      awake: live(() => ({})),
      keepAwake: live(() => {}),
      release: live((id: number) => void w.released.push(id)),
      reload: live((id: number) => {
        w.reloads++;
        const t = w.tabs.get(id);
        if (t) Object.assign(t, { frozen: false, drawnAt: w.at + 5000, loadedAt: w.at });
      }),
      step: live(async (id: number, msg: any) => {
        if (msg.step === 'prepare' || msg.step === 'attach') await new Promise<void>((go) => w.timers.push({ at: w.at + 6000, go }));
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
    ask: (model: string, prompt = 'Escribe el código', pictures: LongAskPicture[] = []) => {
      const r = mac.add({ prompt, model }, pictures);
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

const capture: LongAskPicture = { ext: 'jpg', data: Buffer.from('una captura') };

test('a question with its picture: attached before writing, and sent once', async () => {
  const x = world();
  const id = x.ask('NEON', '¿Qué dicen los comentarios?', [capture]);
  await x.until(() => x.status(id) === 'done');
  assert.equal(x.w.presses, 1);
  assert.deepEqual(x.w.chats.get('chat000001')!.pictures, [path.join(x.w.dir, `${id}-1.jpg`)]);
  await x.until(() => x.w.tabs.size === 0, MIN);
});

test('Gemini does not take the picture: the question never goes out without it', async () => {
  let bad = true;
  const x = world({ noPictures: () => bad });
  const id = x.ask('NEON', '¿Qué dicen los comentarios?', [capture]);
  await x.until(() => /No se pudo adjuntar la imagen/.test(x.mac.get(id)!.step), 5 * MIN);
  assert.equal(x.w.presses, 0);
  // (it was nobody's fault: the same model again, a minute later)
  bad = false;
  await x.until(() => x.status(id) === 'done');
  assert.equal(x.mac.get(id)!.answeredBy, 'Neon');
  assert.equal(x.w.presses, 1);
  assert.equal(x.w.chats.get('chat000001')!.pictures!.length, 1);

  const never = world({ noPictures: () => true });
  const lost = never.ask('NEON', '¿Qué dicen los comentarios?', [capture]);
  await never.until(() => never.status(lost) === 'failed');
  assert.match(never.mac.get(lost)!.error, /No se pudo adjuntar la imagen en Gemini \(4 veces\)/);
  assert.equal(never.w.presses, 0);
});

test('the extension is reloaded while it attaches: another tab, one picture, one question', async () => {
  const x = world();
  const id = x.ask('NEON', '¿Qué dicen los comentarios?', [capture]);
  await x.until(() => Boolean(x.w.saved[0]?.attachedIn), 5 * MIN);
  const first = x.w.saved[0].tabId;
  x.reloadExtension();
  await x.until(() => x.status(id) === 'done');
  assert.ok(x.w.closed.includes(first), 'the one that may already have it is closed');
  assert.equal(x.w.presses, 1);
  assert.equal(x.w.twice, 0);
  assert.equal(x.w.chats.size, 1);
  assert.equal(x.w.chats.get('chat000001')!.pictures!.length, 1);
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

  // a button that does nothing is not pressed for two hours
  const deaf = world({ deafStart: true });
  const stuck = deaf.ask('DEEP_RESEARCH', 'Investiga el Titanic');
  await deaf.until(() => /«Start research» no responde/.test(deaf.mac.get(stuck)!.step), 20 * MIN);
  assert.ok(deaf.w.starts > 3 && deaf.w.starts < 25, String(deaf.w.starts));
});

test('several investigations at once, each on Helium with High, and a text beside them on Neon with Low', async () => {
  const x = world({ research: 45 * MIN });
  fs.writeFileSync(path.join(x.w.dir, 'ajustes.json'), '{"textos_a_la_vez": 6, "investigaciones_a_la_vez": 5}');
  fs.utimesSync(path.join(x.w.dir, 'ajustes.json'), new Date(), new Date(Date.now() + 5000));
  const ids = Array.from({ length: 5 }, (_, i) => x.ask('DEEP_RESEARCH', `Investiga el barco número ${i + 1}`));
  const text = x.ask('NEON', 'Una pregunta corta');
  await x.until(() => ids.every((id) => /Investigando/.test(x.mac.get(id)!.step)), 40 * MIN);
  await x.until(() => [...ids, text].every((id) => x.status(id) === 'done'), 90 * MIN);
  assert.deepEqual([...x.w.prepared].sort(), [...Array(5).fill('HELIUM HIGH research'), 'NEON LOW']);
  assert.equal(x.w.chats.size, 6, 'each one in its own chat');
  assert.equal(x.w.mostTyping, 1, 'one types at a time');
  assert.equal(x.w.twice, 0);
});

test('an investigation of more than an hour whose page stopped listening: its report is still found', async () => {
  // (four reloads in the first forty minutes and none after: the «Titanic» was given up at 130 with nothing read, 12/24/2026)
  const x = world({ research: 75 * MIN, deafAfter: 5 * MIN });
  const id = x.ask('DEEP_RESEARCH', 'Investiga el Titanic');
  await x.until(() => x.status(id) === 'done' || x.status(id) === 'failed', 135 * MIN);
  assert.equal(x.status(id), 'done', x.mac.get(id)!.error);
  assert.match(x.mac.text(id), /^I{9000}\n/);
  assert.ok(x.w.reloads > 4 && x.w.reloads < 9, String(x.w.reloads));

  // «Starting research…» stands still for a quarter of an hour: it is left alone, not loaded again
  const y = world({ research: 45 * MIN, deafAfter: 1000 });
  const slow = y.ask('DEEP_RESEARCH', 'Investiga el Titanic');
  await y.until(() => /Investigando/.test(y.mac.get(slow)!.step), 10 * MIN);
  const began = y.w.at;
  await y.until(() => y.w.at - began > 18 * MIN, 19 * MIN);
  assert.equal(y.w.reloads, 0);
  assert.equal(y.status(slow), 'running');
});

test('somebody goes elsewhere with its tab: nothing is done to what is there', async () => {
  // to another site, while it waits for the answer: its chat is read in another tab
  const x = world({ write: 12 * MIN });
  const id = x.ask('NEON');
  await x.until(() => /escribe/.test(x.mac.get(id)!.step));
  const theirs = [...x.w.tabs.values()][0];
  Object.assign(theirs, { url: 'https://www.youtube.com/watch?v=1', chat: null, frozen: true });
  const held = () => [...x.w.marks.values()].some((m) => m.tabId === theirs.id);
  const put = x.w.tabs.set.bind(x.w.tabs);
  let free = false;
  x.w.tabs.set = (tabId, tab) => {
    free = !held(); // (already before its chat is opened in another)
    return put(tabId, tab);
  };
  await x.until(() => x.w.tabs.size === 2, MIN);
  assert.ok(free && !held(), 'it is free for whoever has it');
  await x.until(() => x.status(id) === 'done');
  assert.deepEqual([x.w.reloads, x.w.presses, x.w.tabs.has(theirs.id)], [0, 1, true]);

  // Google asks to sign in there: it says so and leaves the tab as it is
  const y = world({ write: 12 * MIN });
  const other = y.ask('NEON');
  await y.until(() => /escribe/.test(y.mac.get(other)!.step));
  Object.assign([...y.w.tabs.values()][0], { url: 'https://accounts.google.com/signin', chat: null, frozen: true });
  await y.until(() => y.status(other) === 'failed', MIN);
  assert.match(y.mac.get(other)!.step, /iniciar sesión/);
  assert.deepEqual([y.w.reloads, y.w.tabs.size], [0, 1]);

  // to a chat of theirs, with a plan waiting, while ours is being planned: that plan is not started
  const z = world();
  const research = z.ask('DEEP_RESEARCH', 'Investiga el Titanic');
  await z.until(() => /prepara el plan/.test(z.mac.get(research)!.step));
  const chat = { id: 'delusuario1', prompt: 'Investiga las recetas de mi abuela', model: 'Neon', sentAt: z.w.at - 60 * MIN, research: true, startedAt: 0 };
  const taken = [...z.w.tabs.values()][0];
  Object.assign(taken, { url: 'https://gemini.google.com/app/delusuario1', chat });
  await z.until(() => z.status(research) === 'done', 60 * MIN);
  assert.equal(chat.startedAt, 0);
  assert.match(z.mac.get(research)!.chatUrl, /chat000001$/);
  assert.deepEqual(z.w.letGo, [taken.id], 'nor is it closed when the work is over');
  assert.ok(z.w.tabs.has(taken.id));
  // …but Gemini itself may move an investigation to another chat: the question in it is still this one
  const v = world();
  const moved = v.ask('DEEP_RESEARCH', 'Investiga el Titanic');
  await v.until(() => /prepara el plan/.test(v.mac.get(moved)!.step) && Boolean(v.mac.get(moved)!.chatUrl));
  const tab = [...v.w.tabs.values()][0];
  tab.chat = { ...tab.chat!, id: 'movido00001' };
  tab.url = 'https://gemini.google.com/app/movido00001';
  v.w.chats.set('movido00001', tab.chat);
  await v.until(() => v.status(moved) === 'done', 60 * MIN);
  assert.deepEqual([v.w.tabs.size <= 1, v.w.presses, /movido00001$/.test(v.mac.get(moved)!.chatUrl)], [true, 1, true]);
  // …also right when its tab had been closed and its chat is opened again
  const s = world();
  const reopened = s.ask('DEEP_RESEARCH', 'Investiga el Titanic');
  await s.until(() => /prepara el plan/.test(s.mac.get(reopened)!.step) && Boolean(s.mac.get(reopened)!.chatUrl));
  s.w.tabs.clear();
  const set = s.w.tabs.set.bind(s.w.tabs);
  s.w.tabs.set = (tabId, t) => {
    if (t.chat && !s.w.chats.has('movido00002')) {
      t.chat = { ...t.chat, id: 'movido00002' };
      t.url = 'https://gemini.google.com/app/movido00002';
      s.w.chats.set('movido00002', t.chat);
    }
    return set(tabId, t);
  };
  await s.until(() => s.status(reopened) === 'done', 60 * MIN);
  assert.deepEqual([s.w.letGo, s.w.presses, s.w.tabs.size <= 1, /movido00002$/.test(s.mac.get(reopened)!.chatUrl)], [[], 1, true, true]);

  // sent, and its tab goes to a chat of theirs before this one has an address: that answer is not ours, and the tab stays
  const theirs2 = '¿Cuál es la capital de Francia?';
  const r = world({ addressAfter: 60_000, drawn: (text) => (text === theirs2 ? text : '') });
  const early = r.ask('NEON');
  await r.until(() => /pensando/.test(r.mac.get(early)!.step));
  const away = [...r.w.tabs.values()][0];
  Object.assign(away, { url: 'https://gemini.google.com/app/delusuario2', chat: { id: 'delusuario2', prompt: theirs2, model: 'Neon', sentAt: r.w.at - 60 * MIN, research: false, startedAt: 0 } });
  await r.until(() => r.status(early) === 'done');
  assert.deepEqual([r.w.letGo, r.w.tabs.has(away.id), r.w.presses, /delusuario2$/.test(r.mac.get(early)!.chatUrl)], [[away.id], true, 2, false]);

  // two questions of ours end with the same words: only their own ones tell them apart
  const p = world({ addressAfter: 60_000, write: 5 * MIN });
  const one = p.ask('NEON', 'Escribe el código');
  await p.until(() => p.w.presses === 1 && /pensando/.test(p.mac.get(one)!.step));
  const another = { id: 'otropedido1', prompt: `Las recetas de mi abuela${[...p.w.chats.values()][0].prompt.replace('Escribe el código', '').replace(one, 'gl-20261224-0000-abcdef')}`, model: 'Neon', sentAt: p.w.at - 60 * MIN, research: false, startedAt: 0 };
  Object.assign([...p.w.tabs.values()][0], { url: 'https://gemini.google.com/app/otropedido1', chat: another });
  await p.until(() => p.status(one) === 'done');
  assert.deepEqual([p.w.presses, /otropedido1$/.test(p.mac.get(one)!.chatUrl)], [2, false]);
});

test('a page loaded again shows a part with no «Stop»: it is not handed over as the answer', async () => {
  const answer = 'const a = 1;\n'.repeat(400);
  const x = world({ write: 10 * MIN, asKept: true, answer });
  const id = x.ask('NEON');
  await x.until(() => /escribe/.test(x.mac.get(id)!.step));
  x.w.tabs.clear(); // its tab is closed: its chat is opened in another, half written
  await x.until(() => x.status(id) === 'done');
  assert.equal(x.mac.text(id), `${answer.trim()}\n`);
  assert.equal(x.mac.get(id)!.note, '');
  assert.equal(x.w.presses, 1);

  // Gemini cuts it at its own limit: what there is comes, and says that it may be cut
  for (const closed of [false, true]) {
    const y = world({ write: 2 * MIN, asKept: true, answer, cut: true });
    const cut = y.ask('NEON');
    await y.until(() => /escribe/.test(y.mac.get(cut)!.step));
    if (closed) y.w.tabs.clear();
    await y.until(() => y.status(cut) === 'done', 20 * MIN);
    assert.equal(y.mac.text(cut), `${answer.trim()}\n`);
    assert.match(y.mac.get(cut)!.note, /puede estar cortada/);
  }
});

test('the network goes away in the middle: the page is loaded again before what it shows is taken for the answer', async () => {
  const answer = 'const a = 1;\n'.repeat(400);
  const x = world({ write: 2 * MIN, answer, netOffAfter: 90_000 });
  const id = x.ask('NEON');
  await x.until(() => x.status(id) === 'done');
  assert.equal(x.mac.text(id), `${answer.trim()}\n`);
  assert.deepEqual([x.mac.get(id)!.note, x.w.reloads, x.w.presses], ['', 1, 1]);
});

test('its chat is known by its words, however Gemini shows them, and by its address', async () => {
  // code is drawn with a heading of its own, and the address comes later
  const code = '```ts\n' + Array.from({ length: 30 }, (_, i) => `const nombre${i} = ${i};`).join('\n') + '\n```\nMejora esto';
  const heading = (text: string) => text.replace('```ts\n', 'TypeScript\n').replace('const nombre0', 'Copiar\nconst nombre0');
  for (const drawn of [heading, (text: string) => heading(text).slice(0, 60), () => 'otra cosa que no se parece']) {
    const x = world({ write: 4 * MIN, addressAfter: 9000, drawn });
    const id = x.ask('NEON', code);
    await x.until(() => x.status(id) === 'done');
    assert.deepEqual([x.w.presses, x.w.chats.size, x.mac.get(id)!.answeredBy], [1, 1, 'Neon']);
  }
  // …also when this background went away right after pressing, before seeing it there
  const v = world({ drawn: heading, draw: 10_000, addressAfter: 60_000 });
  const pressed = v.ask('NEON', code);
  await v.until(() => v.w.presses === 1);
  v.reloadExtension();
  await v.until(() => v.status(pressed) === 'done');
  assert.deepEqual([v.w.presses, v.w.chats.size], [1, 1]);

  // a long question goes up as a file: its chat does not show its words, also when this background forgot everything and
  // the Mac hands it out again
  const y = world({ write: 14 * MIN, asFile: true, drawn: () => 'Texto pegado (1).txt TXT' });
  const id = y.ask('NEON', code);
  await y.until(() => /escribe/.test(y.mac.get(id)!.step));
  y.w.tabs.clear();
  y.w.saved = [];
  y.reloadExtension();
  await y.until(() => y.status(id) === 'done');
  assert.equal(y.w.presses, 1);
  assert.match(y.mac.text(id), /código completo/);
  // …and an investigation that Gemini moved to another chat meanwhile
  const z = world({ asFile: true, drawn: () => 'Texto pegado (1).txt TXT' });
  const moved = z.ask('DEEP_RESEARCH', code);
  await z.until(() => /prepara el plan/.test(z.mac.get(moved)!.step) && Boolean(z.mac.get(moved)!.chatUrl));
  const tab = [...z.w.tabs.values()][0];
  tab.chat = { ...tab.chat!, id: 'movido00001' };
  tab.url = 'https://gemini.google.com/app/movido00001';
  z.w.chats.set('movido00001', tab.chat);
  await z.until(() => z.status(moved) === 'done', 60 * MIN);
  assert.deepEqual([z.w.presses, /movido00001$/.test(z.mac.get(moved)!.chatUrl)], [1, true]);
  // …but not a chat of somebody else's, with its own plan waiting
  const theirs = 'Investiga las recetas de mi abuela';
  const u = world({ asFile: true, drawn: (text) => (text === theirs ? text : 'Texto pegado (1).txt TXT') });
  const mine = u.ask('DEEP_RESEARCH', code);
  await u.until(() => /prepara el plan/.test(u.mac.get(mine)!.step) && Boolean(u.mac.get(mine)!.chatUrl));
  const other = { id: 'delusuario1', prompt: theirs, model: 'Neon', sentAt: u.w.at - 60 * MIN, research: true, startedAt: 0 };
  Object.assign([...u.w.tabs.values()][0], { url: 'https://gemini.google.com/app/delusuario1', chat: other });
  await u.until(() => u.status(mine) === 'done', 60 * MIN);
  assert.deepEqual([other.startedAt, u.w.presses], [0, 1]);
});

test('several at once when the extension comes back: every tab is taken from the first moment', async () => {
  const x = world({ write: 20 * MIN });
  const ids = [x.ask('NEON'), x.ask('NEON'), x.ask('NEON')];
  await x.until(() => ids.every((id) => /escribe/.test(x.mac.get(id)!.step)), 10 * MIN);
  const tabs = [...x.w.tabs.keys()].sort();
  x.w.marks.clear();
  x.w.macIsUp = false; // (and the Mac is still starting: nobody answers)
  x.reloadExtension();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([...x.w.marks.values()].map((m) => m.tabId).sort(), tabs);
  x.w.macIsUp = true;
  await x.until(() => ids.every((id) => x.status(id) === 'done'));
  assert.equal(x.w.presses, 3);
});

test('a page that hangs does not stop the others: nothing is waited for without an end', async () => {
  const never = new Promise(() => {});
  const waits: number[] = [];
  const context: any = {
    console,
    setTimeout,
    sleep: async (ms: number) => void waits.push(ms),
    ensureScriptInjected: () => never,
    huellasEnsureGeminiTabAwake: () => never,
    huellasAcquireAwakeHold: () => never,
    huellasReleaseAwakeHold: () => never,
    huellasAwakeHolds: new Map(),
    huellasDebugLog: () => {},
  };
  vm.createContext(context);
  vm.runInContext(`${extensionFile('long-asks.js')}\n;globalThis.world = huellasLongWorld;`, context);
  // (put in now: at the start it would look for what was going on)
  context.chrome = { scripting: { executeScript: () => never }, tabs: { sendMessage: () => never } };
  const w = context.world;
  assert.equal(await w.awake(1, 'open', 8000), null);
  assert.equal(await w.step(1, { step: 'read' }), null);
  assert.equal(await w.setText(1, 'x'), false);
  await w.keepAwake(1);
  await w.release(1);
  assert.deepEqual(waits, [18000, 8000, 15000, 10000, 15000, 10000]);
});

test('Neon fails and Helium answers, in another chat', async () => {
  const x = world({ notice: (c) => (c.model === 'Neon' ? 'Something went wrong' : '') });
  const id = x.ask('NEON');
  await x.until(() => x.status(id) === 'done');
  assert.equal(x.mac.get(id)!.answeredBy, 'Helium');
  assert.deepEqual([...x.w.chats.values()].map((c) => c.model), ['Neon', 'Neon', 'Neon', 'Helium']);
  await x.until(() => x.w.tabs.size === 0, MIN);

  // used up, and not to be chosen: Helium at once, without sending it as whatever the tab has
  const y = world({ neonGone: true, limit: () => 'quota' });
  const gone = y.ask('NEON');
  await y.until(() => y.status(gone) === 'done');
  assert.deepEqual([y.mac.get(gone)!.answeredBy, y.mac.get(gone)!.attempt, y.w.presses], ['Helium', 2, 1]);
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

  // a bar about something used up, there since before asking: with Neon chosen a text goes on, an investigation waits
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
  const written = { textLen: 900, tail: 'fin' };
  assert.equal(next(rec('answer', { words: '900|fin|0|', wordsAt: at - 60_000, page: 10, pageAt: at - 60_000 }), look({ ...written, generating: true })).act, 'wait');
  let seen: any = { words: '900|fin|0|', wordsAt: at - 60_000, page: 10, pageAt: at - 60_000 };
  const acts: string[] = [];
  for (let i = 0; i < 4; i++) {
    const n = next(rec('answer', seen), look(written), at + i * 3000);
    seen = n.seen;
    acts.push(n.act);
  }
  assert.deepEqual(acts, ['wait', 'wait', 'wait', 'wait'], 'without its last line it is given longer');
  assert.equal(next(rec('answer', seen), look(written), at + 29_000).act, 'wait');
  // …and loaded again: only the same text twice is all there is
  const again = next(rec('answer', seen), look(written), at + 31_000);
  assert.equal(again.act, 'reload');
  assert.equal(next(rec('answer', again.seen), look(written), at + 80_000).act, 'wait');
  assert.equal(next(rec('answer', again.seen), look(written), at + 130_000).act, 'finish');
  const more = next(rec('answer', again.seen), look({ ...written, textLen: 1200 }), at + 60_000);
  assert.equal(next(rec('answer', more.seen), look({ ...written, textLen: 1200 }), at + 160_000).act, 'reload');
  const signed = { ...written, tail: 'fin\n\nFIN gl-1' };
  const short = { words: '900|fin\n\nFIN gl-1|0|', wordsAt: at - 60_000, page: 10, pageAt: at - 60_000 };
  assert.equal(next(rec('answer', { ...short, idleAt: at - 6000 }, { end: 'FIN gl-1' }), look(signed)).act, 'finish');
  assert.equal(next(rec('answer', { ...short, idleAt: at - 3000 }, { end: 'FIN gl-1' }), look(signed)).act, 'wait');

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
  // a notice after the plan: that there is a plan written does not make it go away
  const noMore = next(rec('plan'), look({ textLen: 300, startButton: true, limit: 'quota', limitText: 'Has alcanzado tu límite' }));
  assert.equal(noMore.act, 'wait');
  assert.equal(next(rec('plan', noMore.seen), look({ textLen: 300, startButton: true }), at + 9000).act, 'limit');
  // …but one that is under way leaves its notice there (it was the last one of the day): that one goes on
  const last = { textLen: 300, chip: true, limit: 'quota', limitText: 'Has alcanzado tu límite' };
  assert.equal(next(rec('research', noMore.seen), look(last), at + 12_000).act, 'open-report');
  assert.equal(next(rec('research', noMore.seen), look({ ...last, chip: false, browsing: true }), at + 12_000).act, 'wait');
  // loaded again, a page shows its bars before the chat: they say nothing about a question already sent, nor do they undo
  // what was already written
  const gone = { limit: 'quota', limitText: 'Has alcanzado tu límite' };
  for (const [over, l] of [[{ chatUrl: 'https://gemini.google.com/app/abcdef12' }, { ...gone, turns: 0 }], [{}, gone]] as const) {
    let known: any = over.chatUrl ? {} : { readLen: 900 };
    for (const ms of [0, 3000, 9000]) {
      const n = next(rec('answer', known, over), look(l), at + ms);
      known = n.seen;
      assert.equal(n.act, 'wait');
    }
  }
  assert.equal(next(rec('answer', next(rec('answer'), look({ ...gone, turns: 0 })).seen), look({ ...gone, turns: 0 }), at + 9000).act, 'limit');
  // somebody goes on asking in its chat: that page is not loaded again under their hands
  assert.equal(next(rec('answer', { words: '900|fin|0|', wordsAt: at - 60_000, page: 10, pageAt: at - 60_000, idleAt: at - 60_000 }), look({ ...written, turns: 2 })).act, 'finish');
  // «Start research» still there with the investigation under way: pressed no more, and not given up
  for (const phase of ['plan', 'research']) {
    let under: any = {};
    let times = 0;
    const said = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const n = next(rec(phase, under, { sentAt: at, researchAt: at }), look({ textLen: 300, startButton: true, browsing: true }), at + i * 31_000);
      under = n.seen;
      if (n.act === 'start') times++;
      else said.add(n.act);
      if (n.act === 'researching') break;
    }
    assert.equal(times, 20);
    assert.ok(!said.has('fail') && (phase === 'research') !== said.has('researching'), [...said].join()); // (it goes on looking at the report)
  }
  // «Start research» that comes back every time it is pressed is left after a while, and it never started
  let starts: any = {};
  let pressed = 0;
  for (let i = 0; i < 200; i++) {
    const n = next(rec('research', starts), look({ textLen: 300, startButton: i % 2 === 0 }), at + i * 20_000);
    starts = n.seen;
    if (n.act === 'start') pressed++;
    if (n.act === 'fail') break;
  }
  assert.equal(pressed, 20);
  // Google investigates with a still page: it is looked at until its time is over, and not given up; and loaded again now
  // and then, for a page that stopped listening shows no report however long it is waited for
  const slow = (ago: number) => ({ ...same, words: '0||0|', wordsAt: at - 90 * MIN, pageAt: at - 90 * MIN, reloadedAt: at - ago * MIN, reloads: 6, wokenAt: at - 4 * MIN });
  const old = { sentAt: at - 100 * MIN, researchAt: at - 95 * MIN };
  assert.equal(next(rec('research', slow(10), old), look()).act, 'wake');
  assert.equal(next(rec('research', slow(16), old), look()).act, 'reload');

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
function geminiPage(over: { answer?: string; bars?: string[]; notice?: string; box?: string; send?: boolean; asked?: number; chips?: number; attached?: any; uploaded?: boolean } = {}) {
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
  const st = { pressed: 0, asked: over.asked ?? 1, box: over.box ?? '', asks: [] as any[], sent: [] as any[] };
  const answer = node(over.answer || '', {
    querySelector: (sel: string) => (sel === 'response-failure-notice' && over.notice ? node(over.notice) : null),
    querySelectorAll: () => (over.answer ? [node(over.answer)] : []),
  });
  const document = {
    hidden: true,
    body: node('página'),
    querySelector: () => null,
    querySelectorAll: (sel: string) =>
      sel === 'user-query'
        ? Array.from({ length: st.asked }, () => node('pregunta'))
        : sel.startsWith('mat-snack-bar')
          ? (over.bars || []).map((b) => node(b))
          : sel.startsWith('uploader-file-preview')
            ? Array.from({ length: over.chips || 0 }, () => node(''))
            : [],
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
    chrome: { runtime: { sendMessage: async (m: any) => (st.sent.push(m), over.attached ?? { ok: true, count: 1 }) } },
    waitForComposerUploads: async () => ({ done: over.uploaded ?? true, previews: over.chips || 0 }),
    configureGeminiModelAndDeepResearch: async (_a: any, research: boolean, _c: any, _d: any, _e: any, _f: any, model: string, more: any) => {
      st.asks.push([model, research, more.thinkingLevel]);
      return { thinkingOk: true, levelOk: true, deepResearchOk: research, verifiedModel: model };
    },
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
  // its stock refusals are not an answer; an answer signed with the last line it was asked for is one, whatever it says
  assert.deepEqual(await look({ answer: 'Solo soy una IA basada en texto, por lo que no puedo ayudarte con eso.' }), ['', true]);
  assert.deepEqual(await look({ answer: 'Me está costando cumplir tu solicitud. ¿Te ayudo con otra cosa?' }), ['', true]);
  assert.deepEqual(await look({ answer: 'El botón dice «no puedo ayudarte con eso».\n\nFIN gl-20261224-1300-abcdef' }), ['', false]);
  // the plan of an investigation is a text, and Gemini may say after it that there are no more
  const plan = geminiPage({ answer: 'Este es mi plan de investigación.', bars: ['Has alcanzado tu límite de Deep Research'] });
  assert.equal((await plan.step({ step: 'look', research: true })).limit, 'quota');
  assert.equal((await plan.step({ step: 'look' })).limit, '');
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

  // Neon with Thinking level Low, as everything the owner asks Gemini
  assert.deepEqual(await page.step({ step: 'prepare', model: 'NEON', research: false }), { modelOk: true, levelOk: true, researchOk: true, model: 'NEON', label: '', diag: [] });
  assert.deepEqual(page.st.asks, [['NEON', false, 'LOW']]);
  // an investigation, Helium on High: what the order says is what reaches the menu
  await page.step({ step: 'prepare', model: 'HELIUM', level: 'HIGH', research: true });
  assert.deepEqual(page.st.asks[1], ['HELIUM', true, 'HIGH']);
});

test('the page: a picture in the box is not the text', async () => {
  const prompt = '¿Qué dicen los comentarios?';
  const box = async (over: any, attached: number) => {
    const b = await geminiPage({ asked: 0, send: true, ...over }).step({ step: 'box', prompt, attached });
    return [b.same, b.chip];
  };
  assert.deepEqual(await box({ chips: 1 }, 1), [false, false], 'nothing was written: there is a Send button only because of the picture');
  assert.deepEqual(await box({ chips: 0 }, 0), [false, false]);
  assert.deepEqual(await box({ chips: 2 }, 1), [false, true], 'the text went up as a file, beside it');
  assert.deepEqual(await box({ chips: 1, box: prompt }, 1), [true, false]);

  const files = ['/Users/alguien/gemini-long/gl-20261225-0200-abcdef-1.png'];
  const page = geminiPage({ asked: 0, chips: 1 });
  assert.deepEqual(await page.step({ step: 'attach', files }), { attached: true, chips: 1 });
  assert.deepEqual(page.st.sent, [{ type: 'GEMINI_ATTACH_FILE_PATHS', paths: files }]);
  assert.equal((await geminiPage({ asked: 0, uploaded: false }).step({ step: 'attach', files })).attached, false);
  await assert.rejects(geminiPage({ asked: 0, attached: { ok: false, error: 'no está la caja' } }).step({ step: 'attach', files }), /no está la caja/);
});

// ------------------------------------------------------------------ the console

test('the console: asks, waits through a restart of the server and prints the answer', async () => {
  const q = queue();
  const anyone = () => true;
  let port = 0;
  let server: any = null;
  /** the next answer of the server breaks off in the middle */
  let cutNext = false;
  const start = async () => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      if (!cutNext || req.method !== 'GET') return next();
      cutNext = false;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '1000' });
      res.write('{"ok":true,');
      setTimeout(() => res.destroy(), 50);
    });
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
    cutNext = true;
    await start();
    await until(() => !cutNext);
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

    const hi1 = await run('helium', 'Revisa diff', '--level', 'high', '--no-wait').end;
    assert.equal(hi1.code, 0, hi1.err);
    const hi1Order = q.take(hi1.out.split('\n')[0]);
    assert.deepEqual([hi1Order.model, hi1Order.level], ['HELIUM', 'HIGH']);
    const hi2 = await run('helium', 'Revisa diff 2', '--level=high', '--no-wait').end;
    assert.equal(hi2.code, 0, hi2.err);
    const hi2Order = q.take(hi2.out.split('\n')[0]);
    assert.deepEqual([hi2Order.model, hi2Order.level], ['HELIUM', 'HIGH']);
    assert.equal((await run('helium', 'Malo', '--level', 'medium', '--no-wait').end).code, 2);
    assert.equal((await run('helium', 'Sin valor', '--level').end).code, 2);
  } finally {
    await stop();
  }
});

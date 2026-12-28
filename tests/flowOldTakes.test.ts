// An old take in Google Flow never passes for the new one, and the user is told when Flow's filter blocks a result
// (12/24/2026: an order to make Clip_1 again was blocked, and the old Clip_1 of an earlier trial was downloaded, measured and
// counted four times as four new takes). The real driver, the production and the scenes with two pictures, on top of a Flow
// project made of paper: no Chrome, no network beyond this Mac, no ffmpeg, nothing of the user's.
// Run: npx tsx --test tests/flowOldTakes.test.ts
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import * as flow from '../server/flowCdpDriver';
import { GEMINI_PROD_REVIEW_STAGE, registerGeminiProductionRoutes } from '../server/geminiProduction';
import { NO_SHEET_NOTE, runPairScenes, type PairLook, type PairRun, type PairState } from '../server/turnScenes';

process.env.HUELLAS_SIN_VISION = '1';
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tomas-viejas-'));
const openForReal = flow.FlowCdpDriver.open;
const warn = console.warn;
// the time that the driver sleeps goes by at once
const realNow = Date.now;
let skipped = 0;
let port = 0;
const saver = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const { folderPath, subFolder, fileName, dataUrl } = JSON.parse(body);
    const savedPath = path.join(folderPath, subFolder, fileName);
    fs.mkdirSync(path.dirname(savedPath), { recursive: true });
    fs.writeFileSync(savedPath, Buffer.from(String(dataUrl).split(',')[1], 'base64'));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, savedPath, fileName }));
  });
});
before(async () => {
  Date.now = () => realNow() + skipped;
  console.warn = () => {}; // nothing can be measured without ffmpeg, and it says so each time
  await new Promise<void>((r) => saver.listen(0, '127.0.0.1', r));
  port = (saver.address() as AddressInfo).port;
});
after(() => {
  Date.now = realNow;
  console.warn = warn;
  (flow.FlowCdpDriver as any).open = openForReal;
  saver.close();
  fs.rmSync(base, { recursive: true, force: true });
});

const clipName = (n: number) => `Clip_${n}_generate_a_video_in_16_9`;
const imageName = (n: number) => `Inicial_${n}_create_an_image_in_16_9`;
const BLOCKED = 'Failed\nThis result was blocked because it may include harmful content. Send feedback if you think this may be an error.';

/** What Flow does with something it is asked to make again: is the old one deleted, and does the new one come? */
const ENDINGS = {
  'la vieja se fue y la nueva está': { deletes: true, makes: true },
  'la vieja sigue y la nueva se bloqueó': { deletes: false, makes: false },
  'la vieja se fue y la nueva se bloqueó': { deletes: true, makes: false },
  'están las dos': { deletes: false, makes: true },
};
type Ending = (typeof ENDINGS)[keyof typeof ENDINGS];

/**
 * `versions`: a picture that has them is called «NAME, 3 versions» in its label and «V3⏎NAME» in its text.
 * `until`: Flow is still making it until that moment (of the clock that the driver's sleeps move): a percentage, and no name.
 */
type Tile = { name: string; take: string; failed?: string; versions?: number; until?: number };
/**
 * A project of Flow, with its All media: a list that only has what is on the screen, the newest first. `unsent`: the orders
 * for which its button is not there. `onOrder`: told of each order the moment it goes out. `mute`: the agent makes what it
 * is asked, and answers nothing.
 */
type Paper = { ending?: Ending; blocks?: (item: string) => boolean; unsent?: RegExp; refused?: boolean; stuckPointer?: boolean; bare?: boolean; behind?: boolean; onOrder?: (order: string) => void; mute?: boolean };
function project(o: Paper = {}) {
  const tiles: Tile[] = [];
  const orders: string[] = [];
  const downloads: string[] = [];
  const made = new Map<string, number>();
  const paper: Paper & { ending: Ending } = { ending: ENDINGS['la vieja se fue y la nueva está'], ...o };
  const pointer = { x: 0, y: 0 };
  let menu: { tile: Tile; open: boolean } | null = null;
  let downloadDir = '';
  let answers = '';
  let signed = 0;
  let prints = 0;
  let sweeps = 0;
  const urls = new Map<string, Tile>();
  const list = {
    clientHeight: 900,
    get scrollHeight() {
      return tiles.length * 300;
    },
    top: 0,
    get scrollTop() {
      return list.top;
    },
    set scrollTop(y: number) {
      if (y > 0 && !list.top) sweeps++;
      list.top = Math.max(0, Math.min(y, list.scrollHeight));
    },
  };
  const rect = (left: number, top: number, width: number, height: number) => ({ left, top, width, height });
  const el = (text: string, r: any, more: object = {}): any => ({
    innerText: text, parentElement: null, getAttribute: () => null, getBoundingClientRect: () => r, querySelector: () => null,
    contains: () => true, scrollIntoView: () => {}, focus: () => {}, click: () => {}, ...more,
  });
  const labelled = (label: string) => ({ getAttribute: (k: string) => (k === 'aria-label' ? label : null) });
  // the grid around the tiles: who looks for a picture there finds the one of any other
  const grid = el('', rect(0, 100, 900, 900), { innerText: 'All media '.repeat(60), querySelector: (q: string) => cards().map((c) => c.querySelector(q)).find(Boolean) || null });
  const cards = (): any[] =>
    (paper.behind ? [] : tiles).flatMap((t, i) => {
      const top = 100 + i * 300 - list.top;
      if (top < -300 || top > 900) return [];
      if (t.until !== undefined && skipped < t.until) return [el('37%', rect(0, top, 300, 300), { parentElement: grid, buttons: [] })];
      // (above 100 there is Flow's own bar; and only a video plays under the pointer)
      const hovered = /^clip/i.test(t.name) && pointer.x < 300 && pointer.y >= Math.max(100, top) && pointer.y < top + 300;
      const card = el(t.failed ? `${t.failed}\nrefresh\nundo\ndelete_forever` : t.name, rect(0, top, 300, 300), { parentElement: grid });
      const inside = paper.bare ? { parentElement: card } : { parentElement: card, closest: () => card };
      if (!paper.bare) card.closest = () => card;
      const more = el('more_vert', rect(250, top + 10, 30, 30), { ...inside, ...labelled('More options'), tile: t });
      const media = el('', rect(0, top, 300, 250), inside);
      Object.defineProperty(media, 'src', {
        get: () => {
          const url = `https://flow.google.com/asb/${++signed}`; // signed again at each look
          urls.set(url, t);
          return url;
        },
      });
      card.querySelector = (q: string) =>
        /More options/.test(q) ? (t.failed ? null : more) : !t.failed && (/\bvideo\b/.test(q) || (/\bimg\b/.test(q) && !hovered)) && !(q === 'video' && !hovered) ? media : null;
      card.buttons = t.failed
        ? ['refresh', 'undo', 'delete_forever'].map((x) => el(x, rect(0, top, 20, 20), inside))
        : [el(t.versions ? `V${t.versions}\n${t.name}` : t.name, rect(0, top + 260, 200, 30), { ...inside, ...labelled(t.versions ? `${t.name}, ${t.versions} versions` : t.name), scrollIntoView: () => void (list.scrollTop = i * 300) }), more];
      return [card];
    });
  const items = () =>
    !menu ? [] : [el('download\nDownload', rect(400, 200, 120, 30)), ...(menu.open ? [el('4K', rect(540, 160, 120, 30)), el('1080p Upscaled', rect(540, 200, 120, 30))] : [])];
  const on = (e: any, x: number, y: number) => ((r) => x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height)(e.getBoundingClientRect());
  const send = el('arrow_forward', rect(900, 800, 40, 40), { ...labelled('Start generation'), disabled: false });
  const box: any = el('', rect(600, 700, 300, 40), { dispatchEvent: (e: any) => void (box.innerText = e.clipboardData.text) });
  Object.defineProperty(send, 'disabled', { get: () => Boolean(paper.unsent?.test(box.innerText)) });
  const doc: any = {
    get visibilityState() {
      return paper.behind ? 'hidden' : 'visible';
    },
    get body() {
      return { innerText: `${cards().map((c) => c.innerText).join('\n')}\n${answers}` };
    },
    querySelectorAll: (q: string) => (q === 'button' ? cards().flatMap((c) => c.buttons) : /menuitem/.test(q) ? items() : /flow-grid-tile/.test(q) ? (paper.bare ? [] : cards()) : q === 'div, main' ? [list] : []),
    querySelector: (q: string) => (/textbox/.test(q) ? box : /Start generation/.test(q) ? send : null),
    elementFromPoint: () => ({}),
    createRange: () => ({ selectNodeContents: () => {} }),
    execCommand: () => {},
  };
  const bytesOf = (t: Tile) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20_000, 7), Buffer.from(t.take)]);
  const add = (name: string) => {
    made.set(name, (made.get(name) || 0) + 1);
    tiles.unshift({ name, take: `${name} toma ${made.get(name)}` });
  };
  /** Flow's agent: makes what an order asks for, under the names it says */
  const agent = (text: string) => {
    orders.push(text);
    paper.onOrder?.(text);
    if (!paper.mute) answers += `\nSummary · ${orders.length} results`;
    const leave = /^First, permanently delete .*?: (.+)\.$/m.exec(text)?.[1].split(', ') || [];
    for (const item of text.split('\n\n').slice(1)) {
      const name = (/fix the name to (\S+)\s*$/.exec(item) || /\[Image Name: ([^\]]+)\]/.exec(item))?.[1];
      if (!name) continue;
      const again = /^REDO /.test(item);
      const blocked = paper.blocks?.(item);
      // (the night of 12/24/2026 the old one of what the filter blocked was still there)
      if (leave.includes(name) && paper.ending.deletes && !blocked) for (let i = tiles.length - 1; i >= 0; i--) if (tiles[i].name === name) tiles.splice(i, 1);
      if (blocked ?? (again && !paper.ending.makes)) tiles.unshift({ name: '', take: '', failed: BLOCKED });
      else add(name);
    }
  };
  class DataTransfer {
    text = '';
    setData(_: string, text: string) {
      this.text = text;
    }
  }
  class ClipboardEvent {
    clipboardData: any;
    constructor(_: string, init: any) {
      this.clipboardData = init.clipboardData;
    }
  }
  class FileReader {
    result = '';
    onload = () => {};
    readAsDataURL(b: Buffer) {
      this.result = `data:image/jpeg;base64,${b.toString('base64')}`;
      this.onload();
    }
  }
  const page: Record<string, any> = {
    document: doc, DataTransfer, ClipboardEvent, FileReader,
    window: { getSelection: () => ({ removeAllRanges: () => {}, addRange: () => {} }) },
    location: { href: 'https://flow.google.com/project/papel' },
    fetch: async (url: string, init: any) => {
      if (init?.signal) prints++;
      const t = urls.get(url)!;
      return paper.refused && init?.signal ? { ok: false } : { ok: true, arrayBuffer: async () => bytesOf(t), blob: async () => bytesOf(t) };
    },
    setTimeout: (fn: () => void, ms: number) => ((skipped += ms), setImmediate(fn)),
  };
  /** what a run of the production opens: the real driver, that remembers nothing of the runs before */
  const open = (): any => {
    const d: any = Object.create(flow.FlowCdpDriver.prototype);
    Object.assign(d, { refuseCredits: false, creditsRefused: false, creditsQuestionOpen: false, approveOnce: false });
    d.cdp = { send: async (m: string, p: any) => void (m === 'Browser.setDownloadBehavior' && (downloadDir = p.downloadPath)) };
    d.evalJson = async (code: string) => new Function(...Object.keys(page), `return ${code}`)(...Object.values(page));
    d.sleep = (ms: number) => new Promise<void>((r) => ((skipped += ms), setImmediate(r)));
    for (const still of ['closeOverlays', 'collapseChatCard', 'expandChatCard', 'ensureChatOpen', 'ensureMuted', 'openAllMedia', 'close']) d[still] = async () => {};
    d.attachToFlowTab = async () => ({ targetId: 't', url: '' });
    d.ensureProject = async () => ({ projectUrl: page.location.href, chatUrl: '' });
    d.checkGateOrLogin = async () => ({ blocked: false });
    d.tryApproveCreditsPrompt = async () => false;
    d.nativeHoverPoint = async (x: number, y: number) => {
      if (paper.stuckPointer) throw new Error('CDP timeout');
      Object.assign(pointer, { x, y });
      if (menu && on(items()[0], x, y)) menu.open = true;
    };
    d.nativeClickPoint = async (x: number, y: number) => {
      const more = cards().flatMap((c) => c.buttons).find((b) => b.tile && on(b, x, y));
      if (menu?.open && on(items()[2], x, y)) {
        const { name, take } = menu.tile;
        downloads.push(take);
        const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(200_000, 9), Buffer.from(take)]);
        fs.writeFileSync(path.join(downloadDir, `${name}_${String(downloads.length).padStart(8, '0')}_1080p.mp4`), mp4);
        menu = null;
      } else if (menu) return;
      else if (more) menu = { tile: more.tile, open: false };
      else if (on(send, x, y) && box.innerText) {
        const text = box.innerText;
        box.innerText = '';
        agent(text);
      }
    };
    return d;
  };
  return { tiles, orders, downloads, paper, add, open, pointer, prints: () => prints, sweeps: () => sweeps };
}
/** many other things of the project, to need several screens to see it all */
const fill = (p: ReturnType<typeof project>, from: number, many: number) => {
  for (let n = from; n < from + many; n++) p.add(clipName(n));
};
const redoOrder = (names: string[], prompt = 'the same scene, with its fault mended') =>
  flow.buildFlowDeleteAndRedoPrompt(names.map((oldName) => ({ oldName, kind: 'video' as const, fixReason: 'falla algo', prompt, modelLabel: 'Veo 3.1 - Lite [Lower Priority]' })), '16:9');
const takeOf = (file: string) => fs.readFileSync(file).subarray(200_012).toString();
const down = (name: string) => {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const FILTER = /Flow bloqueó el resultado con su filtro: cambia alguna palabra del prompt/;

// ------------------------------------------------------------------------------------------------------------ the driver

test('what was there under a name when it was asked for again is never taken for the new one', async () => {
  for (const bare of [false, true]) {
    for (const [how, ending] of Object.entries(ENDINGS)) {
      const p = project({ ending, bare });
      // the old one is three screens down, with a zero in its number, and there is another one older still
      p.add('Clip_01_generate_a_video_in_16_9');
      fill(p, 30, 4);
      p.add('Clip_01_generate_a_video_in_16_9');
      fill(p, 40, 8);
      const old = new Set(p.tiles.map((t) => t.take));
      const d = p.open();
      const sent = await d.sendPromptAndWait(redoOrder([clipName(1)]), { again: [clipName(1)] });
      assert.equal(sent.ok, true, how);
      if (ending.deletes) for (const t of [...p.tiles]) if (/^Clip_01_/.test(t.name)) p.tiles.splice(p.tiles.indexOf(t), 1);
      // … and the pointer is left on top of the newest one, that shows a video instead of its thumbnail
      Object.assign(p.pointer, { x: 100, y: 150 });
      const started = Date.now();
      const r = await d.waitForMediaItemsReady([clipName(1)], { timeoutMs: 12 * 60_000 });
      const got = await d.downloadVideo1080p(clipName(1), down('d'));
      const picture = Buffer.from(String(await d.fetchMediaImageDataUrl(clipName(1))).split(',')[1] || '', 'base64').subarray(20_004).toString();
      if (ending.makes) {
        assert.deepEqual([r.ok, r.missing, r.filter], [true, [], undefined], how);
        assert.equal(takeOf(got.filePath), `${clipName(1)} toma 1`, how);
        assert.equal(picture, `${clipName(1)} toma 1`, how);
        assert.ok(!old.has(p.downloads[0]), how);
      } else {
        assert.deepEqual([r.ok, r.missing], [false, [clipName(1)]], how);
        assert.match(r.filter, FILTER, how);
        assert.ok(Date.now() - started < 90_000, `${how}: bloqueado, no se espera más de la cuenta`);
        assert.deepEqual([got.ok, p.downloads], [false, []], how);
        assert.match(got.error, ending.deletes ? /No se encontró el clip/ : /Flow no hizo otro: en All media solo está el de antes/, how);
        // a picture is told when there is no other: who asks for it knows that it is the one of before
        assert.equal(picture, ending.deletes ? '' : 'Clip_01_generate_a_video_in_16_9 toma 2', how);
      }
    }
  }
});

test('made again twice, neither of the two old ones passes for the third', async () => {
  const p = project({ ending: ENDINGS['están las dos'] });
  p.add(clipName(1));
  const d = p.open();
  for (const ending of [ENDINGS['están las dos'], ENDINGS['la vieja sigue y la nueva se bloqueó']]) {
    p.paper.ending = ending;
    await d.sendPromptAndWait(redoOrder([clipName(1)]), { again: [clipName(1)] });
    const r = await d.waitForMediaItemsReady([clipName(1)], { timeoutMs: 60_000 });
    assert.equal(r.ok, ending.makes);
  }
  assert.equal(p.tiles.filter((t) => t.name).length, 2);
});

test('«Parar» before an order goes out, and once it is out: who asked for it is told which', async () => {
  const p = project();
  p.add(clipName(1));
  const d = p.open();
  // before: nothing is sent, and nothing else is said
  assert.deepEqual(await d.sendPromptAndWait(redoOrder([clipName(1)]), { again: [clipName(1)], shouldStop: () => true }), { ok: false, error: 'Parado.', sent: false });
  assert.equal(p.orders.length, 0);
  // while Flow's agent answers: the order is in its hands, and it does what it was asked
  const stopped = await d.sendPromptAndWait(redoOrder([clipName(1)]), { again: [clipName(1)], shouldStop: () => p.orders.length > 0 });
  assert.deepEqual([stopped, p.orders.length, p.tiles.map((t) => t.take)], [{ ok: false, error: 'Parado.', sent: true }, 1, [`${clipName(1)} toma 2`]]);
  // … and so when its answer does not come in time
  p.paper.mute = true;
  const late = await d.sendPromptAndWait(redoOrder([clipName(1)]), { again: [clipName(1)], timeoutMs: 60_000 });
  assert.deepEqual([late, p.orders.length], [{ ok: false, error: 'Google Flow no terminó en 1 minutos.', sent: true }, 2]);
});

test('when the thumbnails cannot be read everything goes on as always, and so in another run, that asked for nothing', async () => {
  const refused = project({ ending: ENDINGS['la vieja sigue y la nueva se bloqueó'], refused: true });
  const stuck = project({ ending: ENDINGS['la vieja sigue y la nueva se bloqueó'], stuckPointer: true });
  Object.assign(stuck.pointer, { x: 100, y: 150 });
  for (const p of [refused, stuck]) {
    p.add(clipName(1));
    const d = p.open();
    assert.equal((await d.sendPromptAndWait(redoOrder([clipName(1)]), { again: [clipName(1)] })).ok, true);
    assert.deepEqual([...(await d.findExistingMediaNames([clipName(1)])).found], [clipName(1)]);
  }
  // the same picture for all (not drawn yet) tells nothing apart
  const same = project({ ending: ENDINGS['la vieja sigue y la nueva se bloqueó'] });
  for (const n of [1, 2]) same.tiles.unshift({ name: clipName(n), take: 'gris' });
  const e = same.open();
  await e.sendPromptAndWait(redoOrder([clipName(1)]), { again: [clipName(1)] });
  assert.equal((await e.waitForMediaItemsReady([clipName(1)], { timeoutMs: 60_000 })).ok, true);
  // «Retomar»: another run takes what is in Flow for good, and looks at no thumbnail
  const p = project({ ending: ENDINGS['la vieja sigue y la nueva se bloqueó'] });
  p.add(clipName(1));
  await p.open().sendPromptAndWait(redoOrder([clipName(1)]), { again: [clipName(1)] });
  const seen = p.prints();
  const next = p.open();
  assert.deepEqual(await next.findExistingMediaNames([clipName(1)]), { found: new Set([clipName(1)]), activePercentCount: 0 });
  assert.equal((await next.downloadVideo1080p(clipName(1), down('r'))).ok, true);
  assert.equal(p.prints(), seen);
});

test('an order that makes things for the first time looks at nothing before, and names seen on the way cost nothing', async () => {
  const p = project();
  fill(p, 40, 12);
  const d = p.open();
  await d.sendPromptAndWait(flow.buildFlowVideosBatchPrompt([{ clipNumber: 1, videoPrompt: 'a slow dolly along the pier', durationSec: 8 }], 'VEO_3_1_LITE_LOWER_PRIORITY', '16:9'));
  assert.deepEqual([p.sweeps(), p.prints()], [0, 0]);
  assert.equal((await d.waitForMediaItemsReady([clipName(1)], {})).ok, true);
  assert.deepEqual([p.sweeps(), p.prints()], [0, 0]);
  // Clip_1 is on the first screen: the look ends there, though the other name is nowhere, or further down
  const seen = await d.findExistingMediaNames([clipName(1)], { also: [clipName(51), clipName(40), clipName(99)] });
  assert.deepEqual([[...seen.found].sort(), p.sweeps()], [[clipName(1), clipName(51)], 0]);
});

test('the parts of a full turn are found with a zero in their number, and a picture with versions under its own name', async () => {
  const p = project();
  const last = 'Final_9_create_an_image_in_16_9';
  const names = ['Perfil_9_create_an_image_in_16_9', 'PerfilB_9_create_an_image_in_16_9', 'ClipC_9_generate_a_video_in_16_9', 'ClipD_9_generate_a_video_in_16_9'];
  // Flow writes the numbers below ten with a zero
  for (const n of names) p.add(n.replace('_9_', '_09_'));
  // one asked for as an «edited copy» of another is a version of it (12/24/2026: it was waited for six minutes, and asked for again)
  p.tiles.unshift({ name: last, take: 'la tercera', versions: 3 });
  fill(p, 40, 6);
  const d = p.open();
  const all = [...names, last];
  assert.deepEqual([...(await d.findExistingMediaNames(all)).found].sort(), [...all].sort());
  const r = await d.waitForMediaItemsReady(all, { timeoutMs: 60_000 });
  assert.deepEqual([r.ok, r.missing], [true, []]);
  // … its picture is brought, and the video of a quarter comes down as its own
  assert.equal(Buffer.from(String(await d.fetchMediaImageDataUrl(last)).split(',')[1] || '', 'base64').subarray(20_004).toString(), 'la tercera');
  const got = await d.downloadVideo1080p('ClipD_9_generate_a_video_in_16_9', down('cuartos'));
  assert.equal(got.ok, true);
  assert.equal(takeOf(got.filePath), 'ClipD_09_generate_a_video_in_16_9 toma 1');
  assert.equal(flow.flowClipKeyOf(path.basename(got.filePath)), 'clipd_9');
  // made again, the version of before is not the new one either
  p.paper.ending = ENDINGS['la vieja sigue y la nueva se bloqueó'];
  await d.sendPromptAndWait(redoOrder([last]), { again: [last] });
  assert.deepEqual([...((await d.findExistingMediaNames([last])).old || [])], [last]);
});

test('a block is told apart from anything else, and from the ones of other orders', async () => {
  const order = (...n: number[]) => flow.buildFlowVideosBatchPrompt(n.map((clipNumber) => ({ clipNumber, videoPrompt: `scene ${clipNumber}`, durationSec: 8 })), 'VEO_3_1_LITE_LOWER_PRIORITY', '16:9');
  const wait = async (p: ReturnType<typeof project>, d: any, ...n: number[]) => (await d.waitForMediaItemsReady(n.map(clipName), { timeoutMs: 12 * 60_000 })).filter;
  const p = project({ blocks: (item) => /scene [57]\b/.test(item) });
  const failed = (why: string) => p.tiles.unshift({ name: '', take: '', failed: why });
  failed(BLOCKED);
  fill(p, 40, 9);
  failed(BLOCKED);
  const d = p.open();
  await d.findExistingMediaNames([clipName(5), clipName(6)]);
  // all that is missing was blocked
  await d.sendPromptAndWait(order(5, 6));
  assert.match(await wait(p, d, 5, 6), FILTER);
  // the three that were blocked before say nothing of what is missing now for another reason
  await d.sendPromptAndWait(order(6));
  assert.equal(await wait(p, d, 6, 8), undefined);
  // one was blocked and two are missing: it may be either
  await d.sendPromptAndWait(order(7));
  assert.match(await wait(p, d, 7, 8), /Flow bloqueó con su filtro algo de ese pedido, quizá esto/);
  // something else that failed is not the filter
  await d.sendPromptAndWait(order(6));
  failed('Failed\nSomething went wrong. Please try again.');
  assert.equal(await wait(p, d, 8), undefined);
});

test('«dyke» does not go to Flow in any order, and an order without it does not change by one letter', async () => {
  const p = project();
  const d = p.open();
  const say = (videoPrompt: string) => flow.buildFlowVideosBatchPrompt([{ clipNumber: 1, videoPrompt, durationSec: 8 }], 'VEO_3_1_LITE_LOWER_PRIORITY', '16:9');
  const scene = 'A man walks on a straight dyke road beside the Hudson; two dikes close the field.';
  await d.sendPromptAndWait(say(scene));
  await d.sendPromptNonBlocking(say(scene));
  await d.sendPromptAndWait(redoOrder([clipName(1)], scene), { again: [clipName(1)] });
  for (const sent of p.orders) assert.match(sent, /A man walks on a straight raised river road beside the Hudson; two raised embankments close the field\./);
  const plain = say('A “calm” harbour — Van Dyck’s sitter, @Dyke_House_1720, a bodyke, 1720…\t two  spaces');
  await d.sendPromptAndWait(plain);
  await d.sendPromptNonBlocking(plain);
  assert.deepEqual(p.orders.slice(-2), [plain, plain]);

  for (const [from, to] of [
    ['on a straight dyke road', 'on a straight raised river road'],
    ['the dike-roads of the polder', 'the raised river roads of the polder'],
    ['Dyke roads cross the marsh', 'Raised river roads cross the marsh'],
    ['a dyke of earth and three dykes', 'a raised embankment of earth and three raised embankments'],
    ['along the river dyke', 'along the river embankment'],
    ['the DYKE holds', 'the raised embankment holds'],
    // it does not always hold a river (these are of the documentary about Tenochtitlan)
    ['a stone and timber dike built across Lake Texcoco', 'a stone and timber raised embankment built across Lake Texcoco'],
    ['the stone spine of the great lake dike', 'the stone spine of the great lake embankment'],
    ['a pointed Van Dyke beard', 'a pointed Vandyke beard'],
    ['the long rampart of Offa’s Dyke', 'the long rampart of Offa’s Embankment'],
    // names of people and of pictures, and other words
    ['Colonel Dyke salutes', 'Colonel Dyke salutes'],
    ['Lt. Dyke, J. Dyke and Mrs. Dyke wait', 'Lt. Dyke, J. Dyke and Mrs. Dyke wait'],
    ['He reached the shore. Dykes closed it', 'He reached the shore. Raised embankments closed it'],
    // … and a sentence may end in an initial or in an abbreviation: the next one is not a surname
    ['It is 1450 B.C. Dykes of mud hold the Nile back', 'It is 1450 B.C. Raised embankments of mud hold the Nile back'],
    ['begun under Moctezuma I. Dikes of stone close the lake', 'begun under Moctezuma I. Raised embankments of stone close the lake'],
    ['Mary J. Dyke and Á. Dyke wait', 'Mary J. Dyke and Á. Dyke wait'],
    // what is already «raised» is not raised twice
    ['two men walk on a raised dyke', 'two men walk on a raised embankment'],
    ['They raised dykes along the shore', 'They raised embankments along the shore'],
    ['@Dyke_Keeper_1720 beside @Old_Dyke', '@Dyke_Keeper_1720 beside @Old_Dyke'],
    ['Klondyke, Vandyke, dykelands', 'Klondyke, Vandyke, dykelands'],
  ]) assert.equal(flow.flowSafeWords(from), to);
});

test('the camera stays still without a tripod in the order; the tripod of the scene stays', () => {
  for (const [from, to] of [
    ['wide shot, static locked-off tripod shot of a quay', 'wide shot, static locked-off shot of a quay'],
    ['Use a completely static, locked-off tripod camera that never moves', 'Use a completely static, locked-off camera that never moves'],
    ['wide shot, static tripod shot, twelve monks', 'wide shot, static shot, twelve monks'],
    ['a high angle, tripod shot above a chart', 'a high angle, locked-off shot above a chart'],
    ['A 10-second shot with a locked-off tripod and only a very slow tilt', 'A 10-second shot with a locked-off camera and only a very slow tilt'],
    // 1925: a surveyor works with his
    ['peering through a brass surveyor level on a wooden tripod on a tilting street', 'peering through a brass surveyor level on a wooden tripod on a tilting street'],
    ['standing beside a vintage brass surveyor tripod on a tilted avenue', 'standing beside a vintage brass surveyor tripod on a tilted avenue'],
    ['Solid, non-deforming vintage tripod and stone facades', 'Solid, non-deforming vintage tripod and stone facades'],
    ['@Brass_Tripod_1925 beside @Tripod_shot', '@Brass_Tripod_1925 beside @Tripod_shot'],
    ['a surveyor with a fixed tripod beside him', 'a surveyor with a fixed tripod beside him'],
    ['an ancient Greek bronze tripod shot from below', 'an ancient Greek bronze tripod shot from below'],
    ['@Tripod shot of the hall', '@Tripod shot of the hall'],
  ]) assert.equal(flow.flowSafeWords(from), to);
});

test('neither the recipe nor what the server adds asks for a tripod', () => {
  for (const file of ['../src/utils/shotCatalogue.ts', '../server/geminiProduction.ts']) {
    const said = fs.readFileSync(new URL(file, import.meta.url), 'utf8').replace(/cameraWithoutTripod/g, '');
    assert.deepEqual(said.split('\n').filter((l) => /tripod/i.test(l) && !/^\s*(?:\/\/|\*)/.test(l)), []);
  }
});

// ---------------------------------------------------------------------------------------------- the ordinary production

const scene = (n: number, more: object = {}): any => ({
  clipNumber: n,
  imagePrompt: `Image ${n}: Create an image in 16-9 of a wide quiet harbour at sunrise with zero people present, view ${n}`,
  videoPrompt: `Clip ${n}: a slow dolly along the empty pier, view ${n}`,
  ...more,
});
/** the verdicts of Gemini, one after another; then everything is fine */
function studio(name: string, clips: any[], p: ReturnType<typeof project>, verdicts: string[] = [], references: any[] = []) {
  const folder = path.join(base, `${name}-carpeta`);
  const dataDir = path.join(base, `${name}-datos`);
  fs.mkdirSync(path.join(folder, '05_Clips_Video'), { recursive: true });
  const doc: any = { id: `doc-${name}`, title: name, clips, references };
  const asked: string[] = [];
  const routes = new Map<string, any>();
  const add = (m: string) => (url: string, fn: any) => void routes.set(`${m} ${url}`, fn);
  const api: any = registerGeminiProductionRoutes(
    { get: add('GET'), post: add('POST') },
    {
      dataDir, port, readDocumentaries: () => [doc], resolveDocFolder: () => folder, dropGeminiOrder: () => {}, extensionSeenAgoMs: () => 0,
      ffmpegPath: () => '/usr/bin/true', orderClaimedAt: () => Date.now(), isLocalCaller: () => true, linkClipVideo: () => {},
      enqueueGeminiOrder: (cmd: any) => {
        if (cmd.preAnimate) {
          setTimeout(() => api.handleRemoteResult({ stageNumber: GEMINI_PROD_REVIEW_STAGE, remoteCommandId: cmd.commandId, text: 'RESUMEN: Bien.\nVEREDICTO: ✅' }), 5);
          return;
        }
        if (cmd.prodKind === 'VIDS') {
          const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(200_000, 9)]);
          setTimeout(() => void call('POST /api/gemini-prod/order-result', { commandId: cmd.commandId, ok: true, dataUrl: `data:video/mp4;base64,${mp4.toString('base64')}` }), 5);
          return;
        }
        asked.push(cmd.prompt);
        const text = verdicts.shift() || 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna';
        setTimeout(() => api.handleRemoteResult({ stageNumber: GEMINI_PROD_REVIEW_STAGE, remoteCommandId: cmd.commandId, text }), 5);
      },
    } as any
  );
  const call = async (key: string, body: any) => {
    let status = 200;
    let json: any = null;
    const res: any = { status: (c: number) => ((status = c), res), json: (j: any) => ((json = j), res) };
    await routes.get(key)({ body, query: body, headers: {} }, res);
    return { status, json };
  };
  const produce = async (more: Record<string, unknown> = {}) => {
    (flow.FlowCdpDriver as any).open = async () => p.open();
    await call('POST /api/gemini-prod/engine', { docId: doc.id, engine: 'FLOW_AUTO' });
    const r = await call('POST /api/gemini-prod/start', { docId: doc.id, scope: 'clips', review: true, ...more });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    for (let i = 0; i < 6000 && api.anyRunning(); i++) await new Promise((ok) => setTimeout(ok, 10));
    assert.equal(api.anyRunning(), false, 'la producción no terminó');
    return JSON.parse(fs.readFileSync(path.join(dataDir, 'gemini-production', `${doc.id}.json`), 'utf8'));
  };
  const saved = () => fs.readdirSync(path.join(folder, '05_Clips_Video')).sort();
  const savedTake = (n: number) => saved().filter((f) => f.startsWith(String(n).padStart(2, '0')) && f.endsWith('.mp4')).map((f) => takeOf(path.join(folder, '05_Clips_Video', f)));
  const stop = () => call('POST /api/gemini-prod/stop', { docId: doc.id });
  /** what the list of the page shows of a clip */
  const row = async (n: number) => (await call('GET /api/gemini-prod/status', { docId: doc.id })).json.clips.find((c: any) => c.n === n);
  /** «Rehacer» pressed with Gemini as the engine, and stopped at once: the clip waits for another, and nothing is said about what Flow has */
  const redoElsewhere = async (n: number) => {
    await call('POST /api/gemini-prod/engine', { docId: doc.id, engine: 'GEMINI' });
    const r = await call('POST /api/gemini-prod/start', { docId: doc.id, scope: 'clips', onlyClips: [n], redo: true });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    await stop();
    for (let i = 0; i < 6000 && api.anyRunning(); i++) await new Promise((ok) => setTimeout(ok, 10));
    assert.equal(api.anyRunning(), false, 'la producción no paró');
  };
  return { doc, asked, produce, saved, savedTake, stop, row, redoElsewhere };
}
const OK = 'RESUMEN: Bien.\nVEREDICTO: ✅\nCAUSA: ninguna';
const BAD = (cause: string) => `RESUMEN: Hay un barco de otra época.\nVEREDICTO: ❌\nCAUSA: ${cause}`;
const redoes = (p: ReturnType<typeof project>, name: string) => p.orders.filter((o) => o.includes(`REDO ${name}`)).length;
const lines = (job: any): string => (job.log || []).map((l: any) => String(l.text || l)).join('\n');
const lastLine = (job: any): string => String(job.log.at(-1).text || job.log.at(-1));
/** what a clip still has marked to be made again */
const marksOf = (st: any) => ['redoAsked', 'redoPictures', 'redoReason', 'redoSent', 'replaceVideo', 'stays'].filter((k) => st[k] !== undefined);

test('a clip made again: the four ways it can end', async () => {
  for (const [how, ending] of Object.entries(ENDINGS)) {
    const p = project({ ending });
    fill(p, 40, 8);
    // the picture is fine and the video is not
    const s = studio(`video-${Object.keys(ENDINGS).indexOf(how)}`, [scene(1), scene(2)], p, [OK, OK, BAD('video')]);
    const job = await s.produce();
    const st = job.clips['1'];
    assert.equal(job.phase, 'done', `${how}: ${job.lastError}`);
    assert.equal(redoes(p, clipName(1)), 1, how);
    assert.deepEqual(s.savedTake(2), [`${clipName(2)} toma 1`], how);
    if (ending.makes) {
      assert.deepEqual([s.savedTake(1), st.video, st.review.verdict, st.note, st.videoAttempts], [[`${clipName(1)} toma 2`], 'done', 'ok', '', 2], how);
      continue;
    }
    // the one in the folder stays, still marked with its ❌, and nobody looks at it again as if it were another
    assert.deepEqual([s.savedTake(1), st.video, st.review.verdict, st.videoAttempts], [[`${clipName(1)} toma 1`], 'error', 'bad', 1], how);
    assert.match(st.note, /^Flow no hizo otro video: se queda el que había\. /, how);
    assert.match(st.note, FILTER, how);
    assert.equal(s.asked.length, 4, how);
    assert.match(job.log.at(-1).text || job.log.at(-1), /Quedan 1 clip\(s\) con ❌ o error/, how);
    // and in the next run it is asked for once more, with what is still in Flow deleted or not
    p.paper.ending = ENDINGS['la vieja se fue y la nueva está'];
    const next = await s.produce();
    assert.deepEqual([s.savedTake(1), next.clips['1'].video, next.clips['1'].review.verdict, next.clips['1'].note], [[`${clipName(1)} toma 2`], 'done', 'ok', ''], how);
  }
});

test('a starting picture made again: the four ways it can end', async () => {
  for (const [how, ending] of Object.entries(ENDINGS)) {
    const p = project({ ending });
    const s = studio(`imagen-${Object.keys(ENDINGS).indexOf(how)}`, [scene(1), scene(2, { isStaticBroll: true, videoPrompt: '' })], p, [BAD('imagen'), BAD('imagen')]);
    const job = await s.produce();
    const [clip, broll] = [job.clips['1'], job.clips['2']];
    assert.equal(job.phase, 'done', `${how}: ${job.lastError}`);
    assert.deepEqual([redoes(p, imageName(1)), clip.video, broll.video], [1, 'done', 'done'], how);
    const looks = s.asked.filter((x) => /Revisa la imagen adjunta/.test(x)).length;
    if (ending.makes) {
      assert.deepEqual([clip.imageCheck.verdict, clip.note, broll.note, looks], ['ok', '', '', 4], how);
      continue;
    }
    // the one that was turned down is not looked at again, stays marked for the user, and the note outlives the clip
    assert.deepEqual([clip.imageCheck.verdict, clip.imageCheck.gaveUp, broll.imageCheck.gaveUp, looks, job.imageCheckStats.gaveUp], ['bad', true, true, 2, 2], how);
    for (const st of [clip, broll]) {
      assert.match(st.note, ending.deletes ? /^Flow no hizo otra imagen inicial\. / : /^Flow no hizo otra imagen inicial y se queda la que había\. /, how);
      assert.match(st.note, FILTER, how);
    }
  }
});

test('a picture that Flow blocks when it is made again with its sheet: the one that was turned down leaves before another comes', async () => {
  const sheet = '@Colonial_Governor_1720';
  const refs = [{
    id: 'g', tag: sheet, category: 'persona', description: sheet,
    prompt: 'Create an image in 16:9 horizontal aspect ratio structured as a 6-view character reference sheet (6 distinct views in a single 3x2 grid image), depicting a 55-year-old white English-born male colonial governor, fair ruddy skin, short white powdered wig, clean-shaven against a clean neutral studio background.',
  }];
  const imagePrompt = 'Image 1: Create an image in 16-9 of the 55-year-old colonial governor beside a wide wooden table in a quiet colonial room at noon in 1720';
  const p = project();
  p.add(sheet);
  let turnedDown = false;
  p.paper.blocks = (item) => (turnedDown ||= item.startsWith(`REDO ${imageName(1)}`)) && item.includes('[Reference images');
  const s = studio('ficha-al-rehacer', [scene(1, { imagePrompt })], p, [BAD('imagen')], refs);
  const job = await s.produce();
  assert.equal(job.phase, 'done', job.lastError);
  const pictures = p.orders.filter((o) => o.includes(`fix the name to ${imageName(1)}`));
  assert.deepEqual(pictures.map((o) => [o.startsWith('First, permanently delete'), o.includes('[Reference images')]), [[false, true], [true, true], [true, true], [true, false]]);
  // with two of that name, the video could start from the one that was turned down
  assert.deepEqual(p.tiles.filter((t) => t.name === imageName(1)).map((t) => t.take), [`${imageName(1)} toma 2`]);
  assert.deepEqual([job.clips['1'].video, job.clips['1'].note], ['done', NO_SHEET_NOTE]);
  // one that never came has nothing to delete
  const q = project({ blocks: (item) => item.includes('[Reference images') });
  q.add(sheet);
  await studio('ficha-la-primera-vez', [scene(1, { imagePrompt })], q, [], refs).produce();
  assert.equal(q.tiles.filter((t) => t.name === imageName(1)).length, 1);
  assert.doesNotMatch(q.orders.join('\n'), /permanently delete/);
});

test('the picture and the clip that a stopped run left turned down are asked for again, and the old ones do not pass for new', async () => {
  const p = project();
  const s = studio('retomar-malo', [scene(1)], p, [OK, BAD('imagen')]);
  p.paper.ending = ENDINGS['la vieja sigue y la nueva se bloqueó'];
  const first = await s.produce();
  assert.equal(first.clips['1'].video, 'error');
  assert.deepEqual([redoes(p, imageName(1)), redoes(p, clipName(1))], [1, 1]);
  // «Retomar»: both are still in Flow, and Flow blocks them again: asked for once, and not more
  const again = await s.produce();
  assert.deepEqual([redoes(p, imageName(1)), redoes(p, clipName(1))], [2, 2]);
  assert.deepEqual([again.phase, again.clips['1'].video, s.savedTake(1)], ['done', 'error', [`${clipName(1)} toma 1`]]);
  assert.match(again.clips['1'].note, FILTER);
  assert.equal(p.downloads.length, 1);
});

test('a clip that could not even be asked for again says why, and nobody waits for it', async () => {
  const p = project({ unsent: /^First, permanently delete/ });
  const s = studio('sin-boton', [scene(1)], p, [OK, BAD('video')]);
  const job = await s.produce();
  assert.deepEqual([job.phase, job.clips['1'].video, job.clips['1'].videoAttempts, s.savedTake(1)], ['done', 'error', 1, [`${clipName(1)} toma 1`]]);
  assert.match(job.clips['1'].note, /^Flow no hizo otro video: se queda el que había\. Botón Start generation no disponible/);
});

test('the same bytes are the same take, whatever the page of Flow says', async () => {
  // the thumbnails cannot be read, so the old one is taken for the new one: the file tells
  const p = project({ ending: ENDINGS['la vieja sigue y la nueva se bloqueó'], refused: true });
  const s = studio('mismos-bytes', [scene(1)], p, [OK, BAD('video')]);
  const job = await s.produce();
  assert.deepEqual(p.downloads, [`${clipName(1)} toma 1`, `${clipName(1)} toma 1`]);
  assert.deepEqual([job.phase, job.clips['1'].video, job.clips['1'].videoAttempts, redoes(p, clipName(1)), s.asked.length], ['done', 'error', 1, 1, 2]);
  assert.match(job.clips['1'].note, /^Flow no hizo otro video: se queda el que había\./);
  assert.equal(s.saved().length, 1);
  // «Rehacer» by hand of a good clip, when nothing is asked of Flow: it is what there is, and it is said
  // (pressed in «Flow (automático)» it asks Flow for another one, see below: this one was pressed with Gemini as the engine,
  // which leaves nothing said about what Flow has, and the production went on in «Flow (automático)»)
  const q = project();
  const t = studio('a-mano', [scene(1)], q);
  await t.produce();
  await t.redoElsewhere(1);
  const hand = await t.produce();
  assert.equal(hand.clips['1'].video, 'done');
  assert.match(hand.clips['1'].note, /Es el mismo video que ya había/);
  assert.deepEqual([q.orders.length, q.downloads, marksOf(hand.clips['1'])], [2, [`${clipName(1)} toma 1`, `${clipName(1)} toma 1`], []]);
});

// ------------------------------------------------------------------------ «Rehacer» by hand in «Flow (automático)»

test('«Rehacer video» by hand: the four ways it can end', async () => {
  for (const [how, ending] of Object.entries(ENDINGS)) {
    const p = project();
    fill(p, 40, 8);
    const s = studio(`rehacer-${Object.keys(ENDINGS).indexOf(how)}`, [scene(1), scene(2)], p);
    await s.produce();
    p.paper.ending = ending;
    const job = await s.produce({ onlyClips: [1], redo: true });
    const st = job.clips['1'];
    assert.equal(job.phase, 'done', `${how}: ${job.lastError}`);
    // one order, that deletes what Flow had and makes it again
    assert.deepEqual([p.orders.length, redoes(p, clipName(1))], [3, 1], how);
    assert.match(p.orders[2], /El usuario pidió otra versión de este clip/, how);
    if (ending.makes) {
      assert.deepEqual([s.savedTake(1), st.video, st.review.verdict, st.note, marksOf(st)], [[`${clipName(1)} toma 2`], 'done', 'ok', '', []], how);
      continue;
    }
    // Flow took the order and the new one never came: the clip of the folder stays, it is not one more try, it is said (in
    // the list of the page too), and all that was asked is still asked
    assert.deepEqual([s.savedTake(1), st.video, st.videoAttempts, marksOf(st), st.redoAsked], [[`${clipName(1)} toma 1`], 'error', 0, ['redoAsked', 'replaceVideo'], true], how);
    assert.match(st.note, /^Flow no hizo otro video: se queda el que había\. /, how);
    assert.match(st.note, FILTER, how);
    const shown = await s.row(1);
    assert.deepEqual([shown.video, shown.note, shown.hasVideo], ['error', st.note, true], how);
    assert.match(lastLine(job), /Quedan 1 clip\(s\) con ❌ o error/, how);
    assert.deepEqual([s.savedTake(2), p.downloads.length], [[`${clipName(2)} toma 1`], 2], how);
    // the next run asks again by itself, with what is still in Flow deleted or not
    p.paper.ending = ENDINGS['la vieja se fue y la nueva está'];
    const next = await s.produce();
    assert.deepEqual([s.savedTake(1), next.clips['1'].video, next.clips['1'].review.verdict, next.clips['1'].note, marksOf(next.clips['1'])], [[`${clipName(1)} toma 2`], 'done', 'ok', '', []], how);
    assert.deepEqual([p.orders.length, redoes(p, clipName(1))], ending.deletes ? [4, 1] : [4, 2], how);
  }
});

test('«Rehacer imagen y video» by hand: the four ways its picture can end', async () => {
  const looks = (s: ReturnType<typeof studio>) => s.asked.filter((x) => /Revisa la imagen adjunta/.test(x)).length;
  for (const [how, ending] of Object.entries(ENDINGS)) {
    const p = project();
    const s = studio(`rehacer-imagen-${Object.keys(ENDINGS).indexOf(how)}`, [scene(1)], p);
    await s.produce();
    p.paper.ending = ending;
    const job = await s.produce({ onlyClips: [1], redo: true, redoImage: true });
    const st = job.clips['1'];
    assert.equal(job.phase, 'done', `${how}: ${job.lastError}`);
    assert.equal(redoes(p, imageName(1)), 1, how);
    if (ending.makes) {
      // the new picture is looked at, and the clip is made again from it
      assert.deepEqual([redoes(p, clipName(1)), looks(s), s.savedTake(1), st.video, st.note, marksOf(st)], [1, 2, [`${clipName(1)} toma 2`], 'done', '', []], how);
      continue;
    }
    // Flow did not make the new picture: no video is made from the one that was to go, nobody looks at that one as if it
    // were another, the clip of the folder stays, it is said, and all that was asked is still asked
    assert.deepEqual([redoes(p, clipName(1)), looks(s), s.savedTake(1), st.image, marksOf(st)], [0, 1, [`${clipName(1)} toma 1`], 'error', ['redoAsked', 'redoPictures', 'replaceVideo']], how);
    assert.match(st.note, ending.deletes ? /^Flow no hizo otra imagen inicial\. / : /^Flow no hizo otra imagen inicial y se queda la que había\. /, how);
    assert.match(st.note, FILTER, how);
    const shown = await s.row(1);
    assert.deepEqual([shown.image, shown.note, shown.hasVideo], ['error', st.note, true], how);
    assert.match(lastLine(job), /Quedan 1 clip\(s\) con ❌ o error/, how);
    // the next run asks again: the picture first, deleted or not, and then its clip
    p.paper.ending = ENDINGS['la vieja se fue y la nueva está'];
    const next = await s.produce();
    assert.deepEqual([redoes(p, imageName(1)), redoes(p, clipName(1))], ending.deletes ? [1, 1] : [2, 1], how);
    assert.deepEqual([looks(s), s.savedTake(1), next.clips['1'].image, next.clips['1'].video, next.clips['1'].note, marksOf(next.clips['1'])], [2, [`${clipName(1)} toma 2`], 'done', 'done', '', []], how);
  }
});

test('«Parar» with the order of the new clip already out: the next run only brings it, and nothing is paid for twice', async () => {
  for (const byHand of [true, false]) {
    for (const makes of [true, false]) {
      const how = `${byHand ? '«Rehacer»' : 'un ❌ de la revisión'}, y Flow ${makes ? 'lo hace' : 'no lo hace'}`;
      const p = project();
      const s = studio(`parado-${byHand ? 'mano' : 'revision'}-${makes ? 'hecho' : 'sin-hacer'}`, [scene(1)], p, byHand ? [] : [OK, BAD('video')]);
      if (byHand) await s.produce();
      p.paper.ending = makes ? ENDINGS['la vieja se fue y la nueva está'] : ENDINGS['la vieja sigue y la nueva se bloqueó'];
      // «Parar» is pressed while Flow's agent answers the order that deletes the clip and makes it again
      p.paper.onOrder = (order) => void (/^REDO Clip_1_/m.test(order) && s.stop());
      const stopped = await s.produce(byHand ? { onlyClips: [1], redo: true } : {});
      p.paper.onOrder = undefined;
      const st = stopped.clips['1'];
      assert.deepEqual([stopped.phase, redoes(p, clipName(1)), s.savedTake(1)], ['stopped', 1, [`${clipName(1)} toma 1`]], how);
      // what asked for it waits with the order: nothing says any more that what Flow has is to be deleted
      assert.deepEqual([marksOf(st), st.review, byHand ? st.redoSent.redoAsked : st.redoSent.review.verdict], [['redoSent', 'replaceVideo'], undefined, byHand ? true : 'bad'], how);
      // «Retomar»: nothing is asked of Flow, and what it has is brought
      const [orders, downloads] = [p.orders.length, p.downloads.length];
      const then = await s.produce();
      assert.deepEqual([p.orders.length - orders, p.downloads.length - downloads], [0, 1], how);
      if (makes) {
        assert.deepEqual([s.savedTake(1), then.clips['1'].video, then.clips['1'].review.verdict, then.clips['1'].note, marksOf(then.clips['1'])], [[`${clipName(1)} toma 2`], 'done', 'ok', '', []], how);
        continue;
      }
      // … and it is the take of before: Flow did not make another. It is not saved nor looked at again, it is said, what
      // its review had said is there again, and the run after this one asks
      assert.deepEqual([s.savedTake(1), then.clips['1'].video, then.clips['1'].note, s.saved().length], [[`${clipName(1)} toma 1`], 'error', 'Flow no hizo otro video: se queda el que había.', 1], how);
      assert.deepEqual([marksOf(then.clips['1']), byHand ? then.clips['1'].redoAsked : then.clips['1'].review.verdict], [byHand ? ['redoAsked', 'replaceVideo'] : ['replaceVideo'], byHand ? true : 'bad'], how);
      assert.equal(s.asked.length, 2, how);
      assert.match(lastLine(then), /Quedan 1 clip\(s\) con ❌ o error/, how);
      p.paper.ending = ENDINGS['la vieja se fue y la nueva está'];
      const last = await s.produce();
      assert.deepEqual([redoes(p, clipName(1)), s.savedTake(1), last.clips['1'].video, last.clips['1'].review.verdict, marksOf(last.clips['1'])], [2, [`${clipName(1)} toma 2`], 'done', 'ok', []], how);
    }
  }
});

test('the server dies while Flow answers the order of the new clip: what it had written is enough to only bring it', async () => {
  for (const byHand of [true, false]) {
    const how = byHand ? '«Rehacer»' : 'un ❌ de la revisión';
    const name = `reinicio-${byHand ? 'mano' : 'revision'}`;
    const p = project();
    const s = studio(name, [scene(1)], p, byHand ? [] : [OK, BAD('video')]);
    if (byHand) await s.produce();
    // the file of the production as it was when the order went out: all that a server that dies there leaves behind
    const file = path.join(base, `${name}-datos`, 'gemini-production', `doc-${name}.json`);
    let written = '';
    p.paper.onOrder = (order) => void (/^REDO Clip_1_/m.test(order) && ((written = fs.readFileSync(file, 'utf8')), s.stop()));
    await s.produce(byHand ? { onlyClips: [1], redo: true } : {});
    p.paper.onOrder = undefined;
    assert.deepEqual([JSON.parse(written).running, marksOf(JSON.parse(written).clips['1'])], [true, ['redoSent', 'replaceVideo']], how);
    fs.writeFileSync(file, written);
    const orders = p.orders.length;
    // another server, that knows nothing but that file
    const t = studio(name, [scene(1)], p);
    const then = await t.produce();
    assert.deepEqual([p.orders.length - orders, t.savedTake(1), then.clips['1'].video, then.clips['1'].review.verdict, then.clips['1'].note, marksOf(then.clips['1'])], [0, [`${clipName(1)} toma 2`], 'done', 'ok', '', []], how);
  }
});

test('«Retomar» while Flow is still making the clip asked for again: it is waited for, not asked for and paid twice', async () => {
  const p = project();
  const s = studio('generando', [scene(1)], p);
  await s.produce();
  // «Parar» while Flow's agent answers: the clip of before is gone from Flow, and the new one is still being made
  p.paper.onOrder = (order) => void (/^REDO Clip_1_/m.test(order) && s.stop());
  const stopped = await s.produce({ onlyClips: [1], redo: true });
  p.paper.onOrder = undefined;
  assert.deepEqual([stopped.phase, p.tiles[0].take, marksOf(stopped.clips['1'])], ['stopped', `${clipName(1)} toma 2`, ['redoSent', 'replaceVideo']]);
  p.tiles[0].until = skipped + 120_000;
  const orders = p.orders.length;
  const then = await s.produce();
  assert.match(lines(then), /Flow todavía está generando; se espera a que termine antes de pedir ningún clip otra vez/);
  assert.deepEqual([p.orders.length - orders, s.savedTake(1), then.clips['1'].video, then.clips['1'].note, marksOf(then.clips['1'])], [0, [`${clipName(1)} toma 2`], 'done', '', []]);
});

test('«Rehacer video» pressed once more while Flow has the order: the clip it made is brought, not deleted and paid for again', async () => {
  const p = project();
  const s = studio('otra-vez', [scene(1)], p);
  await s.produce();
  const open = p.open;
  const cut = () => void (p.open = () => Object.assign(open(), { triggerVideo1080pDownload: async () => ({ ok: false, error: 'corte' }) }));
  // the new clip is made, and its download fails: the production pauses, with the clip of before in the list
  cut();
  const paused = await s.produce({ onlyClips: [1], redo: true });
  p.open = open;
  assert.deepEqual([paused.phase, redoes(p, clipName(1)), s.savedTake(1), marksOf(paused.clips['1'])], ['error', 1, [`${clipName(1)} toma 1`], ['redoSent', 'replaceVideo']]);
  // the button is pressed again: the one that Flow made is the other version
  const again = await s.produce({ onlyClips: [1], redo: true });
  assert.deepEqual([redoes(p, clipName(1)), s.savedTake(1), again.clips['1'].video, again.clips['1'].note, marksOf(again.clips['1'])], [1, [`${clipName(1)} toma 2`], 'done', '', []]);
  // … but «Rehacer imagen y video» wants another picture, and so another clip than the one Flow made from the old one
  cut();
  await s.produce({ onlyClips: [1], redo: true });
  p.open = open;
  const both = await s.produce({ onlyClips: [1], redo: true, redoImage: true });
  assert.deepEqual([redoes(p, imageName(1)), redoes(p, clipName(1)), s.savedTake(1), both.clips['1'].video, marksOf(both.clips['1'])], [1, 3, [`${clipName(1)} toma 4`], 'done', []]);
});

test('a clip asked for again of which Flow has nothing left is asked for as a new one, and brought, not made twice', async () => {
  for (const byHand of [true, false]) {
    const how = byHand ? '«Rehacer»' : 'un ❌ de la revisión';
    const p = project();
    const s = studio(`sin-nada-${byHand ? 'mano' : 'revision'}`, [scene(1)], p, byHand ? [] : [OK, BAD('video')]);
    // by hand: the user deleted the clip in Flow. The other: Flow deleted it, and its filter blocked the new one
    if (!byHand) p.paper.ending = ENDINGS['la vieja se fue y la nueva se bloqueó'];
    const first = await s.produce();
    if (byHand) p.tiles.splice(p.tiles.findIndex((t) => t.name === clipName(1)), 1);
    else assert.deepEqual([first.clips['1'].video, first.clips['1'].review.verdict], ['error', 'bad'], how);
    p.paper.ending = ENDINGS['la vieja se fue y la nueva está'];
    // the new one is made, and its download fails: the production pauses
    const open = p.open;
    p.open = () => Object.assign(open(), { triggerVideo1080pDownload: async () => ({ ok: false, error: 'corte' }) });
    const paused = await s.produce(byHand ? { onlyClips: [1], redo: true } : {});
    p.open = open;
    const orders = p.orders.length;
    assert.deepEqual([paused.phase, redoes(p, clipName(1)), p.orders.filter((o) => /^Clip 1 /m.test(o)).length, s.savedTake(1)], ['error', byHand ? 0 : 1, 2, [`${clipName(1)} toma 1`]], how);
    assert.deepEqual([marksOf(paused.clips['1']), paused.clips['1'].review], [['redoSent', 'replaceVideo'], undefined], how);
    // «Retomar»: it is only brought
    const then = await s.produce();
    assert.deepEqual([p.orders.length - orders, s.savedTake(1), then.clips['1'].video, then.clips['1'].review.verdict, then.clips['1'].note, marksOf(then.clips['1'])], [0, [`${clipName(1)} toma 2`], 'done', 'ok', '', []], how);
  }
});

test('a stopped run takes for good what is in Flow, and asks for nothing', async () => {
  const p = project();
  fill(p, 40, 8);
  for (const n of [1, 2]) p.add(imageName(n));
  for (const n of [1, 2]) p.add(clipName(n));
  const s = studio('retomar', [scene(1), scene(2)], p);
  const job = await s.produce();
  assert.deepEqual([job.phase, p.orders, p.prints()], ['done', [], 0]);
  assert.deepEqual([s.savedTake(1), s.savedTake(2)], [[`${clipName(1)} toma 1`], [`${clipName(2)} toma 1`]]);
});

test('the pictures of the next batch that Flow already has are not asked for twice', async () => {
  const clips = Array.from({ length: 13 }, (_, i) => scene(i + 1));
  const p = project();
  // of an earlier run: two of the three pictures of the second batch
  for (const n of [11, 12]) p.add(imageName(n));
  const s = studio('por-delante', clips, p);
  const job = await s.produce();
  assert.equal(job.phase, 'done', job.lastError);
  const pictures = p.orders.filter((o) => /ONLY generate the images/.test(o)).map((o) => Array.from(o.matchAll(/fix the name to Inicial_(\d+)_/g)).map((m) => m[1]).join(' '));
  assert.deepEqual(pictures, ['1 2 3 4 5 6 7 8 9 10', '13']);
  assert.equal(p.tiles.filter((t) => /^Inicial_1[123]_/.test(t.name)).length, 3);
});

test('a clip that Flow blocks the first time says why, and so does the stop', async () => {
  const p = project({ blocks: (item) => /^Clip 2 /.test(item) });
  const s = studio('primera', [scene(1), scene(2)], p);
  const job = await s.produce();
  assert.deepEqual([job.phase, job.clips['1'].video, job.clips['2'].video], ['error', 'done', 'error']);
  assert.match(job.clips['2'].note, /^Flow no hizo el video\. Flow bloqueó el resultado con su filtro/);
  assert.match(job.lastError, /se pausa antes de avanzar al siguiente lote\. Clip 2: Flow bloqueó el resultado con su filtro/);
  assert.equal(p.orders.filter((o) => /^Clip 2 /m.test(o)).length, 1);
  // … and a picture: its clip is made all the same, as before, and says it; a B-Roll is nothing but its picture
  const q = project({ blocks: (item) => /^Image /.test(item) });
  const t = studio('primera-imagen', [scene(1), scene(2, { isStaticBroll: true, videoPrompt: '' })], q);
  const other = await t.produce();
  assert.deepEqual([other.phase, other.clips['1'].video, other.clips['2'].image], ['done', 'done', 'error']);
  for (const n of ['1', '2']) assert.match(other.clips[n].note, /^Flow no hizo su imagen\. Flow bloqueó el resultado con su filtro/);
  assert.match(String(other.log.at(-1).text || other.log.at(-1)), /Quedan 1 clip\(s\) con ❌ o error/);
});

test('a list that is not drawn, with Flow behind another window, is not taken for a clip that Flow did not make', async () => {
  const p = project();
  p.add(clipName(1));
  const d = p.open();
  await d.sendPromptAndWait(redoOrder([clipName(1)]), { again: [clipName(1)] });
  p.paper.behind = true;
  const r = await d.triggerVideo1080pDownload(clipName(1), down('detras'));
  assert.deepEqual([r.ok, Boolean(r.missing)], [false, false]);
  assert.match(r.error, /Flow está en segundo plano/);
  p.paper.behind = false;
  assert.equal((await d.triggerVideo1080pDownload(clipName(1), down('detras'))).ok, true);
  assert.deepEqual([(await d.triggerVideo1080pDownload(clipName(9), down('detras'))).missing, p.downloads], [true, [`${clipName(1)} toma 2`]]);
});

const portal = {
  clipNumber: 7, vfxEngine: 'LAB2_BLENDER', portalType: 'GLASS_PASS',
  imagePrompt: 'Image 7A: Create an image in 16-9 of a rain-streaked window seen from the street, centred, 1720',
  endImagePrompt: 'Image 7B: Create an image in 16-9 of a quiet panelled room beyond the glass, 1720',
};
test('the plate of a portal made again: the one that was turned down stays, marked', async () => {
  for (const [how, ending] of Object.entries(ENDINGS)) {
    const p = project({ ending });
    const s = studio(`portal-${Object.keys(ENDINGS).indexOf(how)}`, [portal], p, [BAD('imagen')]);
    const job = await s.produce();
    const plate = 'PlacaA_7_create_an_image_in_16_9';
    assert.equal(redoes(p, plate), 1, how);
    const kept = fs.readFileSync(path.join(base, `portal-${Object.keys(ENDINGS).indexOf(how)}-carpeta`, '05_Clips_Video', s.saved().find((f) => /PlacaA/.test(f))!)).subarray(20_004).toString();
    assert.equal(kept, `${plate} toma ${ending.makes ? 2 : 1}`, how);
    assert.deepEqual([s.asked.length, Boolean(job.clips['7'].imageCheck.gaveUp)], ending.makes ? [3, false] : [2, true], how);
    if (!ending.makes) assert.match(lines(job), /La Placa A salió con un fallo y Flow no hizo otra: mírala antes de usar el clip\. Flow bloqueó el resultado con su filtro/, how);
  }
});

test('the sheet of a character made again: the one that was turned down is not looked at twice', async () => {
  const tag = '@Governor_1720';
  const refs = [{ id: 'g', tag, category: 'persona', prompt: 'Create an image in 16:9 of a 6-view character reference sheet of a 55-year-old colonial governor against a neutral background.' }];
  for (const [how, ending] of Object.entries(ENDINGS)) {
    const p = project({ ending });
    const s = studio(`ficha-${Object.keys(ENDINGS).indexOf(how)}`, [], p, [BAD('imagen')], refs);
    const ref = (await s.produce({ scope: 'refs' })).refs[tag];
    assert.deepEqual([ref.status, s.asked.length, redoes(p, tag)], [ending.makes || !ending.deletes ? 'done' : 'error', ending.makes ? 2 : 1, 1], how);
    if (!ending.makes) assert.match(ref.note, /^⚠️ Hay un barco de otra época\. Flow no hizo otra.* Flow bloqueó el resultado con su filtro/, how);
  }
  const p = project({ blocks: () => true });
  const job = await studio('ficha-bloqueada', [], p, [], refs).produce({ scope: 'refs' });
  assert.deepEqual([job.refs[tag].status, p.orders.length], ['error', 1]);
  assert.match(job.refs[tag].note, /^Flow no hizo esta ficha\. Flow bloqueó el resultado con su filtro/);
});

// ------------------------------------------------------------------------------------------ the scenes with two pictures

const quarter = {
  clipNumber: 1,
  imagePrompt: 'Image 1: Create an image in 16-9 of a buccaneer at the tiller of a sloop, seen exactly from the FRONT, 1720',
  endImagePrompt: 'Image 1_END: Create an image in 16-9 of the same man seen from his right side in clean profile, the open sea beyond him',
  videoPrompt: 'Clip 1: showing a full shot, the camera orbits a quarter of a circle, 90 degrees, around the buccaneer to the camera\'s right while he steers the tiller',
};
type Measure = { widths?: number; keeps?: number; mixed?: number; lead?: number; leadAt?: number } | null;
function turns(p: ReturnType<typeof project>, measures: Measure[], state: Partial<PairState> = {}, more: Partial<PairRun> = {}) {
  const root = fs.mkdtempSync(path.join(base, 'giros-'));
  const dirs = { down: path.join(root, 'down'), temp: path.join(root, 'temp'), clips: path.join(root, 'clips') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d);
  const log: string[] = [];
  const measured: string[] = [];
  const st: PairState = { image: 'pending', video: 'pending', imageAttempts: 0, videoAttempts: 0, updatedAt: 0, ...state };
  const run: PairRun = {
    aspect: '16:9', clips: [quarter], driver: p.open(), stateOf: () => st, secondsOf: () => 8, cleanPrompt: (s) => s.trim(),
    projectUrl: () => 'https://flow.google.com/project/papel', keepUrls: () => {}, stopNow: () => false, block: () => {}, say: (l) => void log.push(l), save: () => {}, working: () => {},
    downloadDir: dirs.down, tempDir: dirs.temp,
    pictureFile: async (_name, stem) => {
      const f = path.join(dirs.temp, `${stem}.jpg`);
      fs.writeFileSync(f, 'imagen');
      return f;
    },
    reviews: true, look: async () => ({ verdict: 'ok', summary: 'bien', cause: '' }), frames: async () => [], clipOnDisk: () => '',
    saveClip: async (_c, file) => {
      const f = path.join(dirs.clips, '1_Clip.mp4');
      fs.copyFileSync(file, f);
      return f;
    },
    reject: () => void (st.replaceVideo = { file: '1_Clip.mp4', mtimeMs: 1 }),
    join: async () => ({ ok: false, error: 'no hace falta' }),
    turned: async (file) => {
      measured.push(takeOf(file));
      const m = measures.shift();
      return m === undefined ? assert.fail('se mide más de lo que hay') : m && { widths: 1, keeps: 0.9, keepsAt: 4, mixed: 0.03, mixedAt: 1, ...m };
    },
    maxPictureLooks: 2, maxVideoTries: 3, ...more,
  };
  const left = () => [...fs.readdirSync(dirs.down), ...fs.readdirSync(dirs.temp)];
  const savedClip = () => (fs.existsSync(path.join(dirs.clips, '1_Clip.mp4')) ? takeOf(path.join(dirs.clips, '1_Clip.mp4')) : '');
  return { run, st, log, measured, dirs, left, savedClip };
}

test('a turn made again for what the Mac measured: the four ways it can end', async () => {
  for (const [how, ending] of Object.entries(ENDINGS)) {
    const p = project({ ending });
    // the camera hardly moves in the first take
    const t = turns(p, [{ widths: 0.1 }, {}]);
    await runPairScenes(t.run);
    assert.equal(redoes(p, clipName(1)), 1, how);
    if (ending.makes) {
      assert.deepEqual([t.measured, t.savedClip(), t.st.video], [[`${clipName(1)} toma 1`, `${clipName(1)} toma 2`], `${clipName(1)} toma 2`, 'done'], how);
    } else {
      assert.deepEqual([t.measured, t.savedClip(), t.st.video], [[`${clipName(1)} toma 1`], '', 'error'], how);
      assert.match(t.st.note!, /^Flow no rehízo el video del giro\. Flow bloqueó el resultado con su filtro/, how);
    }
    assert.deepEqual(t.left(), [], how);
    // with one that at least goes round (two pictures seen at once), that one is used, and the note says it too
    const q = project({ ending });
    const u = turns(q, [{ keeps: 0.5 }, {}]);
    await runPairScenes(u.run);
    assert.equal(u.savedClip(), `${clipName(1)} toma ${ending.makes ? 2 : 1}`, how);
    if (!ending.makes) assert.match(u.st.note!, /un fundido[\s\S]*Flow bloqueó el resultado con su filtro: cambia alguna palabra del prompt\. Mira el clip/, how);
  }
});

test('the night of 12/24/2026: the old Clip_1 of another trial does not come down as four new takes', async () => {
  for (const refused of [false, true]) {
    const p = project({ ending: ENDINGS['la vieja sigue y la nueva se bloqueó'], refused });
    for (const n of ['Final_1_create_an_image_in_16_9', imageName(1), clipName(1)]) p.add(n);
    fill(p, 40, 8);
    // «Rehacer» by hand; the clip in the folder is that same take
    const t = turns(p, [], { redoAsked: true, replaceVideo: { file: '1_Clip.mp4', mtimeMs: 1 } }, { replaced: () => path.join(t.dirs.clips, '1_Clip.mp4') });
    const d = p.open();
    const old = await d.downloadVideo1080p(clipName(1), t.dirs.down);
    fs.renameSync(old.filePath, path.join(t.dirs.clips, '1_Clip.mp4'));
    p.downloads.length = 0;
    await runPairScenes(t.run);
    assert.deepEqual([t.measured, p.downloads.length, redoes(p, clipName(1))], [[], refused ? 1 : 0, 1]);
    assert.deepEqual([t.st.video, t.st.redoAsked], ['error', true]); // the next run asks for it again
    assert.match(t.st.note!, refused ? /^Flow no hizo otro video: dio el mismo de antes\./ : /^Flow no hizo el video de la escena\. Flow bloqueó el resultado con su filtro/);
    assert.deepEqual(t.left(), []);
    // and that run, with a Flow that does make it
    p.paper.ending = ENDINGS['la vieja se fue y la nueva está'];
    p.paper.refused = false;
    const next = turns(p, [{}], t.st);
    await runPairScenes(next.run);
    assert.deepEqual([next.measured, next.st.video], [[`${clipName(1)} toma 2`], 'done']);
  }
});

test('with the thumbnails unread, the same bytes twice are not measured twice, and the best take stays', async () => {
  const p = project({ ending: ENDINGS['la vieja sigue y la nueva se bloqueó'], refused: true });
  const t = turns(p, [{ keeps: 0.5 }]);
  await runPairScenes(t.run);
  assert.deepEqual([t.measured.length, p.downloads.length, redoes(p, clipName(1)), t.st.video], [1, 2, 1, 'done']);
  assert.match(t.log.join('\n'), /Flow dio otra vez el mismo video\. Me quedo con la mejor toma que ya había/);
  assert.deepEqual(t.left(), []);
});

test('the first picture of a turn that Flow blocks when it is made again with its sheet: the one that was turned down leaves first', async () => {
  const p = project();
  let turnedDown = false;
  p.paper.blocks = (item) => (turnedDown ||= item.startsWith(`REDO ${imageName(1)}`)) && item.includes(`fix the name to ${imageName(1)}`) && item.includes('[Reference images');
  const looks: PairLook[] = [{ verdict: 'bad', summary: 'es otro hombre', cause: 'primera' }];
  const t = turns(p, [{}], {}, { look: async () => looks.shift() || { verdict: 'ok', summary: 'bien', cause: '' } });
  t.run.sheetsOf = () => (t.st.noSheet ? [] : [{ tag: '@Buccaneer_1720', who: 'the buccaneer' }]);
  await runPairScenes(t.run);
  assert.deepEqual(p.tiles.filter((x) => x.name === imageName(1)).map((x) => x.take), [`${imageName(1)} toma 2`]);
  assert.equal(t.st.video, 'done');
});

test('a scene whose first picture is blocked says it, and its video is not asked for', async () => {
  const p = project({ blocks: (item) => /^Image 1 /.test(item) });
  const t = turns(p, []);
  await runPairScenes(t.run);
  assert.deepEqual([t.st.image, p.orders.length], ['error', 1]);
  assert.match(t.st.note!, /^Flow no hizo la imagen inicial\. Flow bloqueó el resultado con su filtro: cambia alguna palabra del prompt\.$/);
});

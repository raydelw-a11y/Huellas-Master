// 12/22/2026: no command of the server goes through a shell with a path or a name in it (server/noShell.ts).
// Two routes put a name sent by the caller between double quotes in a shell command: the name could run anything.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec, execFile } from 'node:child_process';
import { ffprobeVideoFieldArgs, toLinear16RawArgs, wavToMp3Args } from '../../server/noShell';

const HOSTILE = (marker: string) => [
  `$(touch ${marker})`,
  `\`touch ${marker}\``,
  `"; touch ${marker}; "`,
  `x" && touch ${marker} && echo "`,
  `a\ntouch ${marker}\n`,
  `$(touch ${marker}).wav`,
  `|touch ${marker}`,
  `'; touch ${marker}; '`,
  '-version',
  '--help',
];

test('noShell.aHostileNameIsOneArgumentAndNothingElse', () => {
  for (const name of HOSTILE('/tmp/never')) {
    const input = path.join('/datos/chunks', name);
    const output = `${input}.raw`;
    // each list carries the path whole, once, as its own element: nothing splits it and nothing is added to it
    const a = toLinear16RawArgs(input, output);
    assert.deepEqual(a, ['-y', '-i', input, '-ar', '16000', '-ac', '1', '-f', 's16le', '-c:a', 'pcm_s16le', output]);
    const b = wavToMp3Args(input, `${input}.mp3`);
    assert.deepEqual(b, ['-y', '-i', input, '-codec:a', 'libmp3lame', '-b:a', '192k', `${input}.mp3`]);
    assert.deepEqual(ffprobeVideoFieldArgs('duration', input), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=duration', '-of', 'default=noprint_wrappers=1:nokey=1', '-i', input]);
    assert.deepEqual(ffprobeVideoFieldArgs('size', input), ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', '-i', input]);
  }
  // a path that starts with «-» is never read as an option: the input follows -i, the output is made a path
  assert.deepEqual(ffprobeVideoFieldArgs('size', '-f').slice(-2), ['-i', '-f']);
  assert.equal(wavToMp3Args('-i', '-y.mp3').at(-1), './-y.mp3');
  assert.equal(toLinear16RawArgs('x', '-o').at(-1), './-o');
  assert.equal(wavToMp3Args('a.wav', '/abs/a.mp3').at(-1), '/abs/a.mp3');
});

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve) => execFile(file, args, (_err, stdout) => resolve(String(stdout || ''))));
}

test('noShell.startedAsAListTheNameRunsNothing', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huellas-noshell-')));
  try {
    const marker = path.join(dir, 'EJECUTADO');
    // what the danger was, with a harmless command: the old way — one line for the shell, the name between double
    // quotes — runs what the name says
    await new Promise((resolve) => exec(`/bin/echo -i "${path.join(dir, `$(touch ${marker})`)}"`, () => resolve(null)));
    assert.ok(fs.existsSync(marker), 'the shell did not run the name: this test proves nothing');
    fs.rmSync(marker);
    // the way the server starts them now: the same names arrive as plain text, and nothing runs
    const all: string[] = [];
    for (const name of HOSTILE(marker)) {
      const input = path.join(dir, name);
      all.push(...toLinear16RawArgs(input, `${input}.raw`), ...wavToMp3Args(input, `${input}.mp3`), ...ffprobeVideoFieldArgs('duration', input));
    }
    const out = await run(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '--', ...all]);
    assert.deepEqual(JSON.parse(out), all);
    assert.ok(all.length >= 300);
    assert.ok(!fs.existsSync(marker), 'a name was run');
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('noShell.theServerStartsNothingThroughAShellWithANameInIt', () => {
  const root = path.resolve(process.cwd());
  const files = ['server.ts', ...fs.readdirSync(path.join(root, 'server')).filter((f) => f.endsWith('.ts')).map((f) => path.join('server', f))];
  for (const sub of ['docStore']) {
    const d = path.join(root, 'server', sub);
    if (fs.existsSync(d)) files.push(...fs.readdirSync(d).filter((f) => f.endsWith('.ts')).map((f) => path.join('server', sub, f)));
  }
  assert.ok(files.length > 20);
  const shellCalls: string[] = [];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    // exec(…) and execSync(…) hand a line of text to the shell (execFile, execFileSync and a regular expression's
    // .exec() do not)
    const rx = /(^|[^.\w])(exec|execSync)\(\s*([\s\S]{0,160})/g;
    for (let m = rx.exec(src); m; m = rx.exec(src)) {
      const line = src.slice(0, m.index).split('\n').length;
      // (a comment that names them is not a call)
      const lineText = src.split('\n')[line - 1 + (m[1] === '\n' ? 1 : 0)] || '';
      if (/^\s*(\/\/|\*)/.test(lineText)) continue;
      shellCalls.push(`${rel}:${m[2]}(${m[3].split('\n')[0].trim().slice(0, 60)}`);
    }
    // no process is started with the shell option either, and none through sh/bash/zsh -c
    assert.ok(!/shell:\s*true/.test(src), `${rel}: shell: true`);
    assert.ok(!/(spawn|execFile|execFileSync|spawnSync)\(\s*['"](?:\/bin\/)?(?:sh|bash|zsh)['"]/.test(src), `${rel}: una shell con -c`);
  }
  // the one line left for the shell is a fixed text (the Keychain read needs a pipe): no path, no name, nothing of a request
  assert.equal(shellCalls.length, 1, shellCalls.join(' | '));
  assert.match(shellCalls[0], /^server\.ts:execSync\('printf "protocol=https/);
  const server = fs.readFileSync(path.join(root, 'server.ts'), 'utf8');
  const at = server.search(/(^|[^.\w])execSync\(/m);
  const literal = server.slice(at, server.indexOf("',", at));
  assert.ok(literal.endsWith('| git credential-osxkeychain get'), literal.slice(-60));
  assert.ok(!literal.includes('${') && !literal.includes('`') && !literal.includes(' + '));
  // the helper that lowered a shell command's priority is gone with them
  assert.ok(!/export const exec\b/.test(fs.readFileSync(path.join(root, 'server', 'childPriority.ts'), 'utf8')));
  assert.ok(!/import \{[^}]*\bexec\b[^}]*\} from '\.\/server\/childPriority'/.test(server));
  // the two conversions that take a name from the caller use the tested lists
  assert.match(server, /execFile\(ffmpegBin, wavToMp3Args\(wavPath, mp3Path\),/);
  assert.match(server, /execFile\(ffmpegBin, toLinear16RawArgs\(inputPath, outputPath\),/);
  assert.match(server, /ffprobeVideoFieldArgs\('duration', filePath\)/);
  assert.match(server, /ffprobeVideoFieldArgs\('size', sourceMp4\)/);
});

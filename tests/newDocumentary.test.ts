// 12/24/2026: a new documentary is born the same whoever makes it. On the Mac the page asks the server for it (POST
// /api/documentaries) and only builds it itself when the server does not answer; the server's options had no Dirección V2,
// which the user wants ON in every new documentary (12/23/2026).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ARCHIVE_REAL_INTERVAL_DEFAULT_MIN, ARCHIVE_REAL_INTERVAL_KEY, BROLL_REGULAR_KEY } from '../src/utils/archiveImages';
import { CINEMA_DIRECTION_V2_KEY, isCinemaDirectionV2Doc } from '../src/types';
import { CAMERA_TURNS_INTERVAL_KEY } from '../src/utils/cameraTurns';
import { CLOSE_UPS_INTERVAL_KEY } from '../src/utils/objectCloseUps';
import { PORTALS_INTERVAL_KEY, SCENE_INTERVAL_DEFAULT_MIN } from '../src/utils/sceneQuotas';

const KEYS = {
  ARCHIVE_REAL_INTERVAL_DEFAULT_MIN,
  ARCHIVE_REAL_INTERVAL_KEY,
  BROLL_REGULAR_KEY,
  CINEMA_DIRECTION_V2_KEY,
  PORTALS_INTERVAL_KEY,
  CAMERA_TURNS_INTERVAL_KEY,
  CLOSE_UPS_INTERVAL_KEY,
  SCENE_INTERVAL_DEFAULT_MIN,
};

/** The options a file gives a new documentary: the value of the first `promptConfig` after `from`, run as it is written. */
function newDocOptions(file: string, from: string, body: any = {}): any {
  const src = fs.readFileSync(path.resolve(process.cwd(), file), 'utf8');
  const start = src.indexOf('promptConfig: ', src.indexOf(from));
  const end = src.indexOf('compiledMasterPrompt:', start);
  assert.ok(src.includes(from) && start > 0 && end > start, `${file}: ${from}`);
  const value = src.slice(start + 'promptConfig: '.length, end).trim().replace(/,$/, '');
  return new Function('body', ...Object.keys(KEYS), `return (${value});`)(body, ...Object.values(KEYS));
}
const onServer = (body?: any) => newDocOptions('server.ts', "app.post('/api/documentaries', ", body);

test('the server and the page give a new documentary the same options, with Dirección V2 ON', () => {
  const onPage = newDocOptions('src/App.tsx', 'const buildNewDocumentaryObject = ');
  assert.equal(isCinemaDirectionV2Doc(onPage), true);
  assert.deepEqual(
    [onPage[PORTALS_INTERVAL_KEY], onPage[CAMERA_TURNS_INTERVAL_KEY], onPage[CLOSE_UPS_INTERVAL_KEY]],
    ['8', '8', '8'],
    'a portal, a camera turn and a super close-up every 8 minutes'
  );
  assert.deepEqual(onServer(), onPage);
  // whoever brings its own options keeps them
  assert.deepEqual(onServer({ promptConfig: { TIPO_PRODUCCION: 'REELS' } }), { TIPO_PRODUCCION: 'REELS' });
});

test('only new ones: a copy keeps the options of the documentary it comes from', () => {
  const src = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
  const duplicate = src.slice(src.indexOf("app.post('/api/documentaries/:id/duplicate'")).split('\n});')[0];
  assert.match(duplicate, /\.\.\.JSON\.parse\(JSON\.stringify\(orig\)\)/);
  assert.doesNotMatch(duplicate, /promptConfig|CINEMA_DIRECTION_V2/);
});

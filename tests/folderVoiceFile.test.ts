// The editor takes the narration from 02_Audio by its name, never a trailer's song or voice (12/19/2026).
// Run: npx tsx --test tests/folderVoiceFile.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickFolderVoiceFile } from '../src/utils/folderVoiceFile';

const f = (fileName: string) => ({ fileName, url: `/x/${fileName}` });

test('Video 35: the narration, not the Tráiler 3 song listed before it', () => {
  const picked = pickFolderVoiceFile([
    f('Canción_Tráiler_3_Video_35.mp3'),
    f('Voz_Narrativa_Master_Video_35_1715_Treasure_Fleet__Havana_to_Florida_.mp3'),
  ]);
  assert.equal(picked?.fileName, 'Voz_Narrativa_Master_Video_35_1715_Treasure_Fleet__Havana_to_Florida_.mp3');
});

test('trailer voices and songs are never the narration', () => {
  assert.equal(pickFolderVoiceFile([f('Canción_Tráiler_Video_31.mp3'), f('Voz_Tráiler_2_Video_31.mp3')]), null);
  assert.equal(pickFolderVoiceFile([f('Canci_n_Tr_iler_3_Video_35.mp3')]), null);
});

test('an old folder whose voice has another name still finds it', () => {
  assert.equal(pickFolderVoiceFile([f('Canción_Tráiler_3_Video_35.mp3'), f('audio_final.mp3')])?.fileName, 'audio_final.mp3');
  assert.equal(pickFolderVoiceFile([f('voiceover.wav')])?.fileName, 'voiceover.wav');
  assert.equal(pickFolderVoiceFile([]), null);
  assert.equal(pickFolderVoiceFile(undefined), null);
});

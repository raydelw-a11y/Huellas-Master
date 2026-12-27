// Focused checks for Stage6ClipJumpBox: isolated local state, unique DOM IDs, memoized stability, and placement above the video viewer.
// Run: npx tsx --test tests/stage6ClipJumpBox.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('Stage6ClipJumpBox is memoized with strictly local state, skipNextBlurRef, and unique htmlFor/id wiring', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src/components/Stage6ClipJumpBox.tsx'), 'utf8');
  assert.match(src, /React\.memo\(/, 'must be wrapped in React.memo');
  assert.match(src, /useState<string>\(''\)/, 'must hold input state locally');
  assert.match(src, /skipNextBlurRef/, 'must guard blur after Enter/Escape locally');
  assert.match(src, /htmlFor=\{inputId\}/);
  assert.match(src, /id=\{inputId\}/);
  assert.match(src, /Ir a Clip #:/);
  assert.match(src, /placeholder="Ej: 14"/);
  assert.match(src, /e\.key === 'Enter'/);
  assert.match(src, /e\.key === 'Escape'/);
  assert.match(src, /onBlur=/);
});

test('src/App.tsx removes global stage6ClipJumpInput and renders Stage6ClipJumpBox in Timeline and above every Stage 6 clip viewer', () => {
  const app = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
  assert.ok(app.includes("import Stage6ClipJumpBox from './components/Stage6ClipJumpBox';"));
  assert.ok(!app.includes('stage6ClipJumpInput'), 'must not keep global stage6ClipJumpInput state across clip cards');
  assert.ok(!app.includes('skipNextStage6JumpBlurRef'), 'must not keep global skipNextStage6JumpBlurRef');
  assert.ok(app.includes('const handleStage6ClipJump = useCallback('), 'must expose stable callback via useCallback');

  const timelineBoxIdx = app.indexOf('<Stage6ClipJumpBox inputId="stage6-clip-jump-input" onJump={handleStage6ClipJump} />');
  assert.ok(timelineBoxIdx > 0, 'Timeline must render Stage6ClipJumpBox with id stage6-clip-jump-input');

  const cardIdx = app.indexOf('id={`prod-clip-card-${clip.clipNumber}`}');
  const cardBoxIdx = app.indexOf(
    '<Stage6ClipJumpBox inputId={`stage6-clip-jump-input-${clip.clipNumber}`} onJump={handleStage6ClipJump} compact />',
    cardIdx
  );
  const viewerIdx = app.indexOf('{/* Visor de Video */}', cardIdx);
  assert.ok(cardIdx > 0 && cardBoxIdx > cardIdx && cardBoxIdx < viewerIdx, 'Stage 6 clip card must render Stage6ClipJumpBox in the top bar above the video viewer');
});

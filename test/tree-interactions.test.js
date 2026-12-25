'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

test('bulk completion clears schedules and card reset clears SR comments', () => {
  const complete = main.match(/async markPathsDone\(paths,[\s\S]*?\n  \}/)?.[0] || '';
  const reset = main.match(/async resetPaths\(paths,[\s\S]*?\n  \}/)?.[0] || '';
  assert.match(complete, /completeItemFrontmatter/);
  assert.match(complete, /consumeSessionItem/);
  assert.match(reset, /resetItemFrontmatter/);
  assert.match(reset, /clearSpacedRepetitionSchedule/);
});

test('legacy migration preserves done state and records the managed deck tag', () => {
  const migration = main.match(/async migrateLegacyCards\(\) \{([\s\S]*?)\n  \}\n\n  openUserGuide/)?.[1] || '';
  assert.match(migration, /const wasDone = next\.status === 'done'/);
  assert.match(migration, /ir_spaced_repetition_deck_tag/);
  assert.match(migration, /wasDone \? \[\] : \['status'\]/);
});

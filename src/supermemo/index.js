'use strict';

// Public barrel for MemoFlow SuperMemo advanced tools (Arch-05).
//
// All submodules are pure, deterministic and zero-Obsidian-coupled so they can
// be unit-tested in isolation and wired into host adapters cleanly in Wave 4.

const highlightStyles = require('./highlight-styles.js');
const ignoreAction = require('./ignore-action.js');
const taskExtract = require('./task-extract.js');
const incrementalWriting = require('./incremental-writing.js');
const topicItemRatio = require('./topic-item-ratio.js');
const autoPolicy = require('./auto-policy.js');
const scheduleExtract = require('./schedule-extract.js');
const scheduleCloze = require('./schedule-cloze.js');
const hostWiring = require('./host-wiring.js');

module.exports = {
  ...highlightStyles,
  ...ignoreAction,
  ...taskExtract,
  ...incrementalWriting,
  ...topicItemRatio,
  ...autoPolicy,
  ...scheduleExtract,
  ...scheduleCloze,
  ...hostWiring,
  // Namespaced access for explicit caller grouping.
  highlightStyles,
  ignoreAction,
  taskExtract,
  incrementalWriting,
  topicItemRatio,
  autoPolicy,
  scheduleExtract,
  scheduleCloze,
  hostWiring,
};

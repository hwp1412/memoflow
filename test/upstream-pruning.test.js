'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const BASE_MAIN = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const SRC_MAIN = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');

test('superseded upstream views, English settings tab, and legacy PDF iframe viewer are removed from main.js', () => {
  for (const symbol of [
    'class PdfViewerView',
    'class MainDashboardView',
    'class IncrementalReadingSettingTab',
    'class UserGuideModal',
    'ir-pdf-viewer',
    'ir-main-dashboard',
    "require('fs')",
    "require('url')",
  ]) {
    assert.equal(BASE_MAIN.includes(symbol), false, `legacy upstream symbol should be removed: ${symbol}`);
  }
  assert.equal(BASE_MAIN.includes('const TREE_ICONS = '), false);
  assert.equal(BASE_MAIN.includes('class KnowledgeTreeView'), false);
  assert.match(BASE_MAIN, /class IRQueueView extends ItemView/);
});

test('src/main.js directly registers MemoFlowSettingTab, dashboard view, guide modal, and native PDF opener', () => {
  assert.match(SRC_MAIN, /this\.addSettingTab\(new MemoFlowSettingTab\(this\.app, this\)\);/);
  assert.equal(SRC_MAIN.includes('__mfChineseSettingsTab'), false);
  assert.equal(SRC_MAIN.includes('ir-main-dashboard'), false);
  assert.match(SRC_MAIN, /MemoFlowDashboardView/);
  assert.match(SRC_MAIN, /MemoFlowUserGuideModal/);
  assert.match(SRC_MAIN, /openPdfForSource\(/);
});

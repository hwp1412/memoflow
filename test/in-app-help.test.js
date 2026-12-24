'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const srcMain = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
const settingsTab = fs.readFileSync(path.join(root, 'src', 'views', 'settings-tab.js'), 'utf8');
const userGuide = fs.readFileSync(path.join(root, 'src', 'views', 'user-guide-modal.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));

test('manifest Help action opens the repository README', () => {
  assert.equal(manifest.helpUrl, 'https://github.com/hwp1412/memoflow#readme');
});

test('in-app guide is exposed through MemoFlow guide modal, views, and settings', () => {
  assert.match(srcMain, /openUserGuide\(\)\s*\{\s*new MemoFlowUserGuideModal\(this\.app\)\.open\(\);/);
  assert.match(settingsTab, /setButtonText\('打开使用指南'\)/);
  assert.match(userGuide, /class MemoFlowUserGuideModal extends Modal/);
});

test('every plugin-managed path has a default and a settings control', () => {
  for (const key of [
    'sources', 'extracts', 'cards', 'attachments', 'categories', 'dashboard', 'review_log',
  ]) {
    assert.match(source, new RegExp(`\\b${key}: ['\"]`), `missing default for ${key}`);
    assert.match(settingsTab, new RegExp(`\\['${key}',`), `missing settings control for ${key}`);
  }
});

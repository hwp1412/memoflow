'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createPlugin, makeSettings } = require('./helpers/obsidian-mock.js');

const ROOT = path.join(__dirname, '..');
const SETTINGS_TAB = fs.readFileSync(path.join(ROOT, 'src', 'views', 'settings-tab.js'), 'utf8');
const DASHBOARD_CSS = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'dashboard.css'), 'utf8');

function fakeDocument() {
  const classes = new Set();
  return {
    body: {
      classList: {
        toggle(name, force) {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name); else classes.add(name);
          } else if (force) classes.add(name); else classes.delete(name);
          return classes.has(name);
        },
        add(name) { classes.add(name); },
        remove(name) { classes.delete(name); },
        contains(name) { return classes.has(name); },
      },
      dataset: {},
    },
  };
}

function installDocument(t) {
  const previous = Object.prototype.hasOwnProperty.call(globalThis, 'document') ? globalThis.document : undefined;
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'document');
  const doc = fakeDocument();
  globalThis.document = doc;
  t.after(() => { if (had) globalThis.document = previous; else delete globalThis.document; });
  return doc;
}

function stubHostLifecycle(plugin) {
  plugin.registerMarkdownCodeBlockProcessor = () => {};
  plugin.registerMarkdownPostProcessor = () => {};
  plugin.registerDomEvent = () => {};
  plugin.registerInterval = () => {};
  plugin.addStatusBarItem = () => ({ setText() {}, addClass() {}, remove() {} });
}

test('hide_mf_properties_in_note defaults to true and the setting has a manual toggle', () => {
  const mainSource = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.match(mainSource, /hide_mf_properties_in_note:\s*true/);
  assert.match(SETTINGS_TAB, /隐藏笔记顶部的 mf_\* 调度属性/);
  assert.match(SETTINGS_TAB, /不影响普通属性，侧边栏「文件属性」面板仍可随时查看/);
  assert.match(SETTINGS_TAB, /hide_mf_properties_in_note\s*!==\s*false/);
  assert.match(SETTINGS_TAB, /this\.plugin\.applyMfPropertyVisibility\?\.\(\)/);
});

test('onload adds the body class by default, a toggle syncs it, and onunload removes it', async t => {
  const doc = installDocument(t);
  const { plugin } = createPlugin({ settings: makeSettings() });
  plugin.__data = makeSettings(); // old data has no new field: default must apply
  stubHostLifecycle(plugin);
  await plugin.onload();

  assert.equal(plugin.settings.hide_mf_properties_in_note, true, 'missing setting loads as default true');
  assert.equal(doc.body.classList.contains('memoflow-hide-mf-properties'), true, 'onload applies the default');

  plugin.settings.hide_mf_properties_in_note = false;
  plugin.applyMfPropertyVisibility();
  assert.equal(doc.body.classList.contains('memoflow-hide-mf-properties'), false, 'switching to false removes the class');
  plugin.settings.hide_mf_properties_in_note = true;
  plugin.applyMfPropertyVisibility();
  assert.equal(doc.body.classList.contains('memoflow-hide-mf-properties'), true, 'switching to true adds the class');

  await plugin.onunload();
  assert.equal(doc.body.classList.contains('memoflow-hide-mf-properties'), false, 'onunload removes the class');
});

test('scoped CSS hides only mf_ metadata rows and empty containers inside markdown leaves; sidebar file-properties is not targeted', () => {
  assert.match(DASHBOARD_CSS, /body\.memoflow-hide-mf-properties \.workspace-leaf-content\[data-type="markdown"\] \.metadata-property\[data-property-key\^="mf_"\]\s*\{[^}]*display:\s*none;/s);
  assert.match(DASHBOARD_CSS, /body\.memoflow-hide-mf-properties \.workspace-leaf-content\[data-type="markdown"\] \.metadata-container:not\(:has\(\.metadata-property:not\(\[data-property-key\^="mf_"\]\)\)\):not\(:focus-within\)\s*\{[^}]*display:\s*none;/s);
  assert.ok(DASHBOARD_CSS.includes('data-property-key^="mf_"'));
  assert.equal(DASHBOARD_CSS.includes('file-properties'), false, 'the sidebar file-properties view is not targeted');
});

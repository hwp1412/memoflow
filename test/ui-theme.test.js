'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');

test('MemoFlow stylesheets use Obsidian native CSS variables with zero gradients or hardcoded theme hex colors', () => {
  const dashboard = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'dashboard.css'), 'utf8');
  const review = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'review.css'), 'utf8');
  const reading = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'reading-bar.css'), 'utf8');
  const modal = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'card-modal.css'), 'utf8');

  for (const [name, css] of [['dashboard.css', dashboard], ['review.css', review], ['reading-bar.css', reading], ['card-modal.css', modal]]) {
    assert.match(css, /var\(--background-primary\)/, `${name} must use --background-primary`);
    assert.match(css, /var\(--background-secondary\)/, `${name} must use --background-secondary`);
    assert.match(css, /var\(--background-modifier-border\)/, `${name} must use --background-modifier-border`);
    assert.match(css, /var\(--text-normal\)/, `${name} must use --text-normal`);
    assert.match(css, /var\(--text-muted\)/, `${name} must use --text-muted`);
    assert.match(css, /var\(--interactive-accent\)/, `${name} must use --interactive-accent`);
    assert.doesNotMatch(css, /(?:linear|radial|conic)-gradient\s*\(/i, `${name} must not contain gradients`);
    assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/i, `${name} must not contain hardcoded hex colors`);
  }

  assert.match(dashboard, /body\.mf-theme-paper-ink \.mf-view/);
  assert.match(review, /body\.mf-theme-paper-ink \.mf-review-view/);
});

test('applyUiTheme defaults to typora-github, toggles paper-ink class, and coerces invalid values', () => {
  class StubPlugin {}
  class StubItemView { constructor(leaf) { this.leaf = leaf; this.contentEl = {}; } }
  const stub = {
    Plugin: StubPlugin,
    ItemView: StubItemView,
    Modal: class {},
    FuzzySuggestModal: class {},
    PluginSettingTab: class {},
    Setting: class {},
    TFile: class {},
    FileSystemAdapter: class {},
    Menu: class {},
    MarkdownView: class {},
    Notice: class {},
    parseYaml: () => ({}),
    Platform: { isMobile: false, isDesktop: true, isMobileApp: false },
  };
  const target = path.join(ROOT, 'src', 'main.js');
  const origLoad = Module._load;
  delete require.cache[target];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') return stub;
    return origLoad.apply(this, arguments);
  };

  const prevDoc = global.document;
  const classes = new Set();
  const dataset = {};
  global.document = {
    body: {
      dataset,
      classList: {
        toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
        remove(name) { classes.delete(name); },
      },
    },
  };

  try {
    const MemoFlowPlugin = require(target);
    const plugin = Object.create(MemoFlowPlugin.prototype);
    plugin.settings = { misc: {} };

    assert.equal(plugin.applyUiTheme(), 'typora-github');
    assert.equal(classes.has('mf-theme-paper-ink'), false);
    assert.equal(dataset.mfTheme, 'typora-github');

    assert.equal(plugin.applyUiTheme('paper-ink'), 'paper-ink');
    assert.equal(classes.has('mf-theme-paper-ink'), true);
    assert.equal(dataset.mfTheme, 'paper-ink');

    assert.equal(plugin.applyUiTheme('unknown-theme'), 'typora-github');
    assert.equal(classes.has('mf-theme-paper-ink'), false);
    assert.equal(dataset.mfTheme, 'typora-github');
  } finally {
    global.document = prevDoc;
    Module._load = origLoad;
    delete require.cache[target];
  }
});

test('settings tab renders UI theme switcher and applies selection immediately', async () => {
  const createdSettings = [];
  class FakeEl {
    empty() {}
    createDiv() { return new FakeEl(); }
    toggleClass() {}
  }
  class FakeSetting {
    constructor() {
      this.name = '';
      this.dropdowns = [];
      createdSettings.push(this);
    }
    setName(name) { this.name = name; return this; }
    setDesc() { return this; }
    setHeading() { return this; }
    addButton(fn) {
      fn({ setButtonText() { return this; }, setCta() { return this; }, setDisabled() { return this; }, onClick() { return this; } });
      return this;
    }
    addToggle(fn) {
      fn({ setValue() { return this; }, onChange() { return this; } });
      return this;
    }
    addColorPicker(fn) {
      fn({ setValue() { return this; }, onChange() { return this; } });
      return this;
    }
    addText(fn) {
      const api = { inputEl: new FakeEl(), setPlaceholder() { return this; }, setValue() { return this; }, onChange() { return this; } };
      fn(api);
      return this;
    }
    addExtraButton(fn) {
      fn({ setIcon() { return this; }, setTooltip() { return this; }, onClick() { return this; } });
      return this;
    }
    addDropdown(fn) {
      const dd = { options: [], value: '', handler: null };
      const api = {
        addOption(value, label) { dd.options.push([value, label]); return this; },
        setValue(v) { dd.value = v; return this; },
        onChange(handler) { dd.handler = handler; return this; },
      };
      this.dropdowns.push(dd);
      fn(api);
      return this;
    }
  }
  class FakePluginSettingTab {
    constructor(app, plugin) { this.app = app; this.plugin = plugin; this.containerEl = new FakeEl(); }
  }

  const target = path.join(ROOT, 'src', 'views', 'settings-tab.js');
  const origLoad = Module._load;
  delete require.cache[target];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') return { PluginSettingTab: FakePluginSettingTab, Setting: FakeSetting, Notice: class {} };
    return origLoad.apply(this, arguments);
  };

  try {
    const { MemoFlowSettingTab } = require(target);
    const applied = [];
    let saves = 0;
    const plugin = {
      manifest: { version: '1.0.3' },
      settings: {
        scheduling: {},
        queue: { sidebar_enabled: true, default_tag_filter: '', sort_key: 'urgency', mix_cards: true },
        inline_cards: { enabled: false, qa_regex: '', cloze_regex: '' },
        spaced_repetition: { deck_tag: 'flashcards/incremental-reading', multiline_separator: '?' },
        tree: { show_completed: false, warn_branch: true },
        paths: { sources: 'S', extracts: 'E', cards: 'C', attachments: 'A', categories: 'Cat', dashboard: 'D.md', review_log: 'L.md' },
        misc: { date_format: 'YYYY-MM-DD', extract_highlight_color: '#ffd166', debug: false, auto_overload: false, overload_threshold: 10 },
      },
      isSpacedRepetitionReady: () => true,
      _mfUs1EffectiveMode: () => 'unified',
      mfUs1ActivationDiagnostics: () => ({ authorized: true, activationBlockers: [] }),
      saveSettings: async () => { saves += 1; },
      applyUiTheme: theme => { applied.push(theme); },
    };

    const tab = new MemoFlowSettingTab({}, plugin);
    tab.display();

    const themeSetting = createdSettings.find(s => s.name === '外观字体模式');
    assert.ok(themeSetting, 'UI theme setting should exist');
    const dd = themeSetting.dropdowns[0];
    assert.equal(dd.value, 'typora-github');
    assert.deepEqual(dd.options.map(([v]) => v), ['typora-github', 'paper-ink']);

    await dd.handler('paper-ink');
    assert.equal(plugin.settings.misc.ui_theme, 'paper-ink');
    assert.equal(saves, 1);
    assert.deepEqual(applied, ['paper-ink']);
  } finally {
    Module._load = origLoad;
    delete require.cache[target];
  }
});

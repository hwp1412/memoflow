'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');

test('dashboard, review, and refine stylesheets default to Typora GitHub and preserve Paper-and-Ink', () => {
  const dashboard = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'dashboard.css'), 'utf8');
  const review = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'review.css'), 'utf8');
  const refine = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'refine.css'), 'utf8');

  assert.match(dashboard, /--mf-bg:\s*#ffffff;/);
  assert.match(dashboard, /--mf-surface-2:\s*#f6f8fa;/);
  assert.match(dashboard, /--mf-ink:\s*#333333;/);
  assert.match(dashboard, /--mf-accent:\s*#4183c4;/);
  assert.match(dashboard, /body\.mf-theme-paper-ink \.mf-view/);
  assert.match(dashboard, /--mf-bg:\s*#f5f1e8;/);

  assert.match(review, /--mf-rv-bg:\s*#ffffff;/);
  assert.match(review, /--mf-rv-ink:\s*#333333;/);
  assert.match(review, /--mf-rv-accent:\s*#4183c4;/);
  assert.match(review, /body\.mf-theme-paper-ink \.mf-review-view/);
  assert.match(review, /--mf-rv-bg:\s*#f5f1e8;/);

  assert.match(refine, /--mf-rf-surface:\s*#ffffff;/);
  assert.match(refine, /--mf-rf-surface-2:\s*#f6f8fa;/);
  assert.match(refine, /--mf-rf-accent:\s*#4183c4;/);
  assert.match(refine, /body\.mf-theme-paper-ink \.modal\.mf-refine-modal-host/);
  assert.match(refine, /--mf-rf-surface:\s*#fbf8f1;/);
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

    const themeSetting = createdSettings.find(s => s.name === '界面主题');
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

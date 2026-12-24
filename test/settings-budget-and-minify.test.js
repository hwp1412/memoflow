'use strict';

// Settings cleanup, MF-US-1 daily budget configuration, and minified build verification.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { buildUnifiedQueue } = require('../src/integration/unified-queue-source.js');
const { buildMercyPreview } = require('../src/integration/mercy-host.js');
const { uuid } = require('./helpers/unified-fixtures.js');

const ROOT = path.join(__dirname, '..');
const SETTINGS_VIEW = fs.readFileSync(path.join(ROOT, 'src', 'views', 'settings-tab.js'), 'utf8');

function loadSettingsTabWithStub() {
  const createdSettings = [];
  class FakeEl {
    constructor() { this.classes = new Set(); }
    empty() {}
    createDiv() { return new FakeEl(); }
    toggleClass(name, on) { if (on) this.classes.add(name); else this.classes.delete(name); }
  }
  class FakeSetting {
    constructor(parent) {
      this.parent = parent;
      this.name = '';
      this.desc = '';
      this.textHandlers = [];
      this.extraClickHandlers = [];
      createdSettings.push(this);
    }
    setName(name) { this.name = name; return this; }
    setDesc(desc) { this.desc = desc; return this; }
    setHeading() { return this; }
    addButton(fn) {
      fn({ setButtonText() { return this; }, setCta() { return this; }, setDisabled() { return this; }, onClick() { return this; } });
      return this;
    }
    addToggle(fn) {
      fn({ setValue() { return this; }, onChange() { return this; } });
      return this;
    }
    addDropdown(fn) {
      fn({ addOption() { return this; }, setValue() { return this; }, onChange() { return this; } });
      return this;
    }
    addColorPicker(fn) {
      fn({ setValue() { return this; }, onChange() { return this; } });
      return this;
    }
    addText(fn) {
      const inputEl = new FakeEl();
      const api = {
        inputEl,
        value: '',
        setPlaceholder() { return this; },
        setValue(v) { this.value = v; return this; },
        onChange: handler => { this.textHandlers.push({ handler, inputEl, api }); return api; },
      };
      fn(api);
      return this;
    }
    addExtraButton(fn) {
      const api = {
        setIcon() { return this; },
        setTooltip() { return this; },
        onClick: handler => { this.extraClickHandlers.push(handler); return api; },
      };
      fn(api);
      return this;
    }
  }
  class FakePluginSettingTab {
    constructor(app, plugin) {
      this.app = app;
      this.plugin = plugin;
      this.containerEl = new FakeEl();
    }
  }

  const stub = { PluginSettingTab: FakePluginSettingTab, Setting: FakeSetting, Notice: class {} };
  const origLoad = Module._load;
  const target = path.join(ROOT, 'src', 'views', 'settings-tab.js');
  delete require.cache[target];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') return stub;
    return origLoad.apply(this, arguments);
  };
  try {
    const { MemoFlowSettingTab } = require(target);
    return { MemoFlowSettingTab, createdSettings };
  } finally {
    Module._load = origLoad;
    delete require.cache[target];
  }
}

test('settings tab removes retired legacy scheduling knobs and personal-only label', () => {
  for (const retired of [
    '个人自用版',
    '进度感知 A-Factor',
    '停滞保护',
    'A-Factor 最小值',
    'A-Factor 最大值',
    '保持倍率',
    '提前复习倍率',
    '推后复习倍率',
    '基础 A-Factor',
    '长度敏感度',
    '长度基准',
    '摘录加成',
  ]) {
    assert.equal(SETTINGS_VIEW.includes(retired), false, `retired setting label still present: ${retired}`);
  }
  assert.match(SETTINGS_VIEW, /每日学习时间预算（分钟）/);
  assert.match(SETTINGS_VIEW, /自动过载（Mercy）/);
});

test('daily budget setting validates 1..1440 integers, syncs queueConfig and preserves legacy scheduling fields', async () => {
  const { MemoFlowSettingTab, createdSettings } = loadSettingsTabWithStub();
  let saves = 0;
  const plugin = {
    manifest: { version: '1.0.3' },
    settings: {
      scheduling: { progress_aware: true, extract_bump: 1.05 },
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
    saveSettings: () => { saves += 1; },
  };
  const tab = new MemoFlowSettingTab({}, plugin);
  tab.display();

  const budgetSetting = createdSettings.find(s => s.name === '每日学习时间预算（分钟）');
  assert.ok(budgetSetting, 'daily budget setting must exist');
  assert.equal(budgetSetting.textHandlers.length, 1);
  const { handler, inputEl, api } = budgetSetting.textHandlers[0];
  assert.equal(api.value, '30');

  // Invalid inputs are rejected and do not save.
  for (const bad of ['', '0', '-5', '12.5', '1441', 'abc']) {
    handler(bad);
    assert.equal(inputEl.classes.has('is-invalid'), true, `expected invalid state for ${bad}`);
  }
  assert.equal(saves, 0);
  assert.equal(plugin.settings.queueConfig, undefined);

  // Valid integer saves to both queueConfig and queueBudgetMinutes without touching legacy settings.scheduling.
  handler('45');
  assert.equal(inputEl.classes.has('is-invalid'), false);
  assert.equal(saves, 1);
  assert.deepEqual(plugin.settings.queueConfig, { dailyBudgetMinutes: 45 });
  assert.equal(plugin.settings.queueBudgetMinutes, 45);
  assert.deepEqual(plugin.settings.scheduling, { progress_aware: true, extract_bump: 1.05 });

  // Reset button restores 30 minutes.
  assert.equal(budgetSetting.extraClickHandlers.length, 1);
  await budgetSetting.extraClickHandlers[0]();
  assert.deepEqual(plugin.settings.queueConfig, { dailyBudgetMinutes: 30 });
  assert.equal(plugin.settings.queueBudgetMinutes, 30);
});

test('configured dailyBudgetMinutes controls both Unified queue selection and Mercy preview', () => {
  const mkTopic = (n, priority) => ({
    tfile: { path: `Sources/S${n}.md`, basename: `S${n}` },
    fm: {
      type: 'source', status: 'active', priority,
      mf_id: uuid(800 + n), mf_revision: 1, mf_scheduler_version: 1,
      mf_ideal_due: '2026-11-10', mf_not_before: null, mf_interval_days: 3,
      a_factor: 1.5, review_count: 1, date_added: '2026-11-01',
    },
  });
  const rows = [mkTopic(1, 10), mkTopic(2, 20), mkTopic(3, 30)];
  // Default 30m fits 3 sources (10m each); 15m fits only 1 source.
  const tight = buildUnifiedQueue({ rows, mode: 'unified', today: '2026-11-20', dateFormat: 'YYYY-MM-DD', config: { dailyBudgetMinutes: 15 } });
  assert.equal(tight.queue.selected.length, 1);
  assert.equal(tight.queue.budget.budgetMinutes, 15);

  const topics = rows.map(r => ({
    ...r.fm,
    path: r.tfile.path,
  }));
  const preview = buildMercyPreview({ topics, today: '2026-11-20', windowDays: 3, budgetPerDay: 15, config: { dailyBudgetMinutes: 15 } });
  assert.equal(preview.explain.data.budgetMinutes, 15);
  assert.equal(preview.slots[0].budgetMinutes, 15);
  assert.equal(preview.slots[0].topicCount, 1);
});

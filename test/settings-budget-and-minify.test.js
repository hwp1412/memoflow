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
  assert.match(SETTINGS_VIEW, /过载阈值/);
  assert.match(SETTINGS_VIEW, /目标留存率（desired_retention）/);
  assert.match(SETTINGS_VIEW, /顽固错题阈值（leech_threshold）/);
});

test('V1 settings tab validates overload_threshold and FSRS retention/leech settings without touching legacy scheduling fields', async () => {
  const { MemoFlowSettingTab, createdSettings } = loadSettingsTabWithStub();
  let saves = 0;
  const plugin = {
    manifest: { version: '1.0.3' },
    settings: {
      scheduling: { progress_aware: true, extract_bump: 1.05 },
      queue: { mix_cards: true, topic_item_ratio: '1:1' },
      cards: { desired_retention: 0.9, leech_threshold: 8 },
      paths: { sources: 'S', extracts: 'E', cards: 'C' },
      templates: { source: '', extract: '', card: '' },
      misc: { debug: false, overload_threshold: 10 },
    },
    saveSettings: () => { saves += 1; },
  };
  const tab = new MemoFlowSettingTab({}, plugin);
  tab.display();

  const overloadSetting = createdSettings.find(s => s.name === '过载阈值');
  assert.ok(overloadSetting, 'overload threshold setting must exist');
  const { handler, inputEl } = overloadSetting.textHandlers[0];

  for (const bad of ['', '0', '-5', '12.5', '1001', 'abc']) {
    handler(bad);
    assert.equal(inputEl.classes.has('is-invalid'), true, `expected invalid state for ${bad}`);
  }
  assert.equal(saves, 0);

  handler('25');
  assert.equal(inputEl.classes.has('is-invalid'), false);
  assert.equal(saves, 1);
  assert.equal(plugin.settings.misc.overload_threshold, 25);
  assert.deepEqual(plugin.settings.scheduling, { progress_aware: true, extract_bump: 1.05 });

  const retentionSetting = createdSettings.find(s => s.name === '目标留存率（desired_retention）');
  assert.ok(retentionSetting, 'desired_retention setting must exist');
  retentionSetting.textHandlers[0].handler('0.5');
  assert.equal(retentionSetting.textHandlers[0].inputEl.classes.has('is-invalid'), true);
  retentionSetting.textHandlers[0].handler('0.92');
  assert.equal(retentionSetting.textHandlers[0].inputEl.classes.has('is-invalid'), false);
  assert.equal(plugin.settings.cards.desired_retention, 0.92);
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

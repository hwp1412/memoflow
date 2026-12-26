'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const { makeSettings } = require('./helpers/obsidian-mock.js');

const ROOT = path.join(__dirname, '..');
const SETTINGS_TAB = path.join(ROOT, 'src', 'views', 'settings-tab.js');
const GUIDE_MODAL = path.join(ROOT, 'src', 'views', 'user-guide-modal.js');
const HOTKEY_LINK = path.join(ROOT, 'src', 'views', 'hotkey-settings-link.js');

function loadWithStub(target, stub) {
  delete require.cache[target];
  delete require.cache[HOTKEY_LINK];
  const originalLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') return stub;
    return originalLoad.apply(this, arguments);
  };
  try { return require(target); } finally {
    Module._load = originalLoad;
    delete require.cache[target];
    delete require.cache[HOTKEY_LINK];
  }
}

function loadSettingsTabWithCapture() {
  const created = [];
  const notices = [];
  class FakeEl {
    constructor() { this.classes = new Set(); }
    empty() {}
    createDiv() { return new FakeEl(); }
    toggleClass(name, on) { if (on) this.classes.add(name); else this.classes.delete(name); }
  }
  class FakeSetting {
    constructor() {
      this.name = ''; this.desc = ''; this.buttons = []; this.heading = false;
      created.push(this);
    }
    setName(name) { this.name = name; return this; }
    setDesc(desc) { this.desc = desc; return this; }
    setHeading() { this.heading = true; return this; }
    addButton(fn) {
      const api = {
        text: '', disabled: false, click: null,
        setButtonText(text) { this.text = text; return this; },
        setCta() { return this; },
        setDisabled(value) { this.disabled = Boolean(value); return this; },
        onClick(handler) { this.click = handler; return this; },
      };
      fn(api);
      this.buttons.push(api);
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
    addText(fn) {
      fn({ inputEl: new FakeEl(), setPlaceholder() { return this; }, setValue() { return this; }, onChange() { return this; } });
      return this;
    }
    addExtraButton(fn) {
      fn({ setIcon() { return this; }, setTooltip() { return this; }, onClick() { return this; } });
      return this;
    }
  }
  class FakeTab {
    constructor(app, plugin) { this.app = app; this.plugin = plugin; this.containerEl = new FakeEl(); }
  }
  class FakeNotice { constructor(message) { notices.push(String(message)); } }
  const { MemoFlowSettingTab } = loadWithStub(SETTINGS_TAB, {
    PluginSettingTab: FakeTab,
    Setting: FakeSetting,
    Notice: FakeNotice,
  });
  return { MemoFlowSettingTab, created, notices };
}

function hotkeyApp(sink) {
  return {
    setting: {
      open() { sink.push('open'); },
      openTabById(id) {
        sink.push(`tab:${id}`);
        return {
          searchComponent: {
            setValue(value) { sink.push(`setValue:${value}`); },
            changeCallback(value) { sink.push(`change:${value}`); },
          },
        };
      },
    },
  };
}

test('settings About section exposes 使用指南 and 快捷键设置 rows with working direct-entry buttons', () => {
  const { MemoFlowSettingTab, created, notices } = loadSettingsTabWithCapture();
  const calls = [];
  const plugin = {
    manifest: { version: '1.1.0' },
    settings: makeSettings(),
    saveSettings() {},
    openUserGuide() { calls.push('guide'); },
  };
  const app = hotkeyApp(calls);
  const tab = new MemoFlowSettingTab(app, plugin);
  tab.display();

  const guide = created.find(setting => setting.name === '使用指南');
  assert.ok(guide, '使用指南 settings row exists');
  assert.equal(guide.desc, '查看 MemoFlow 完整工作流、功能图标说明与快捷键速查');
  assert.equal(guide.buttons[0].text, '打开指南');
  guide.buttons[0].click();
  assert.deepEqual(calls, ['guide']);

  const hotkeys = created.find(setting => setting.name === '快捷键设置');
  assert.ok(hotkeys, '快捷键设置 settings row exists');
  assert.equal(hotkeys.desc, '为开始学习、选区摘录、一键挖空、Bases / 双链开刷等命令自定义快捷键');
  assert.equal(hotkeys.buttons[0].text, '前往快捷键设置');
  calls.length = 0;
  hotkeys.buttons[0].click();
  assert.equal(calls[0], 'open');
  assert.ok(calls.includes('tab:hotkeys'));
  assert.ok(calls.includes('setValue:MemoFlow'));
  assert.ok(calls.includes('change:MemoFlow'));

  // Unsupported internal API: the same button falls back to a clear Notice.
  tab.app = {};
  const before = notices.length;
  hotkeys.buttons[0].click();
  assert.ok(notices.slice(before).some(message => message.includes('设置 → 快捷键') && message.includes('MemoFlow')));
});

function makeGuideDom() {
  const allText = [];
  const headings = [];
  class FakeEl {
    constructor(tag = 'div') { this.tag = tag; this.children = []; this.listeners = new Map(); this.textContent = ''; this.classes = new Set(); }
    empty() { this.children = []; }
    addClass(name) { this.classes.add(name); }
    createEl(tag, opts = {}) {
      const child = new FakeEl(tag);
      child.textContent = opts.text || '';
      if (opts.text) allText.push(String(opts.text));
      if (tag === 'h3' && opts.text) headings.push(String(opts.text));
      this.children.push(child);
      return child;
    }
    addEventListener(type, handler) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(handler);
    }
    click() { for (const handler of this.listeners.get('click') || []) handler({ preventDefault() {}, stopPropagation() {} }); }
  }
  class FakeModal {
    constructor(app) {
      this.app = app; this.title = ''; this.closed = false;
      this.titleEl = { setText: text => { this.title = text; } };
      this.contentEl = new FakeEl('div');
    }
    close() { this.closed = true; }
  }
  const notices = [];
  const { MemoFlowUserGuideModal } = loadWithStub(GUIDE_MODAL, {
    Modal: FakeModal,
    Notice: class { constructor(message) { notices.push(String(message)); } },
  });
  return { MemoFlowUserGuideModal, allText, headings, FakeEl, notices };
}

function flatten(node, out = []) {
  out.push(node);
  for (const child of node.children || []) flatten(child, out);
  return out;
}

test('user guide modal renders three clear sections covering the latest workflow, icon reference, and hotkey entry', () => {
  const { MemoFlowUserGuideModal, allText, headings } = makeGuideDom();
  const sink = [];
  const app = hotkeyApp(sink);
  const modal = new MemoFlowUserGuideModal(app);
  modal.onOpen();

  assert.equal(modal.title, 'MemoFlow 使用指南');
  assert.deepEqual(headings, ['完整工作流（4 步闭环）', '核心功能与极简顶栏图标速查', '快捷键速查与自定义入口']);
  const text = allText.join('\n');
  for (const phrase of [
    '右键 1 秒加入队列', '自动纳入收件箱目录', '▶ 今日待学', '双栏工作台',
    'PDF 自动记住阅读页码', '选区摘录', '#page=N', '框选截图',
    '纯纸面改写', '[[双链]]', '跨书共振', '悬停预览', '一键挖空', '弹窗制卡', '归档退出队列',
    'MemoFlow 总控台.base', '学习队列', '在读书架', '5分钟轻刷', '错题与清理', '[[概念页]]', '专题学习流',
    'scissors', 'brackets', 'square-plus', 'crop', 'check', 'skip-forward', 'arrow-right', '···',
    'Bases 总控台', '双链反链开刷',
    'Space', '1-4', 'E', 'Cmd/Ctrl+Enter', 'Z', '撤销上次评分',
    '开始学习', '选区摘录', 'Bases', '双链', '前往配置快捷键',
  ]) assert.ok(text.includes(phrase), `guide should mention ${phrase}`);

  const nodes = flatten(modal.contentEl);
  const button = nodes.find(node => node.tag === 'button' && node.textContent === '前往配置快捷键');
  assert.ok(button, 'guide has the custom-hotkey entry button at its bottom');
  assert.equal(button, modal.contentEl.children[modal.contentEl.children.length - 2], 'button sits at the bottom before the footnote');
  button.click();
  assert.equal(modal.closed, true);
  assert.equal(sink[0], 'open');
  assert.ok(sink.includes('tab:hotkeys'));
  assert.ok(sink.includes('setValue:MemoFlow'));
});

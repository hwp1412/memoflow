'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const {
  splitFrontmatter,
  sanitizeContextSegment,
  buildQuickClozeFromDocument,
  findUniqueSelectionOffsets,
} = require('../src/data/quick-cloze.js');
const { validateCardInput, countClozeCards } = require('../src/data/card.js');

const ROOT = path.join(__dirname, '..');
const SRC_MAIN = fs.readFileSync(path.join(ROOT, 'src', 'main.js'), 'utf8');

function rangeOf(content, needle, from = 0) {
  const idx = content.indexOf(needle, from);
  assert.ok(idx >= 0, `expected to find "${needle}" in document`);
  return { fromOffset: idx, toOffset: idx + needle.length };
}

test('splitFrontmatter separates YAML header from body cleanly', () => {
  const doc = '---\ntype: extract\nsource: "[[Book]]"\n---\n正文第一段';
  const split = splitFrontmatter(doc);
  assert.equal(split.frontmatter, '---\ntype: extract\nsource: "[[Book]]"\n---\n');
  assert.equal(split.body, '正文第一段');
  assert.equal(split.bodyStart, split.frontmatter.length);

  const plain = splitFrontmatter('没有 frontmatter 的正文');
  assert.equal(plain.frontmatter, '');
  assert.equal(plain.bodyStart, 0);
  assert.equal(plain.body, '没有 frontmatter 的正文');
});

test('sanitizeContextSegment unwraps excerpt highlights and removes SR/readpoint comments', () => {
  const cleaned = sanitizeContextSegment(
    '前文 <mark class="ir-excerpt-text">重点</mark> <!--SR:!2026-12-30,4,250--> <!--ir-readpoint--> 后文',
  );
  assert.equal(cleaned, '前文 重点   后文');
});

test('buildQuickClozeFromDocument wraps Chinese and English selections and trims selection spaces', () => {
  const zhDoc = '---\ntype: extract\n---\n增量阅读的核心在于持续迭代加工。';
  const zh = buildQuickClozeFromDocument({ content: zhDoc, ...rangeOf(zhDoc, '持续迭代') });
  assert.equal(zh.ok, true);
  assert.equal(zh.selected, '持续迭代');
  assert.equal(zh.cardCount, 1);
  assert.equal(zh.question, '增量阅读的核心在于==1;;持续迭代==加工。');
  assert.equal(validateCardInput({ format: 'cloze', question: zh.question }).ok, true);
  assert.equal(countClozeCards(zh.question), 1);

  const enDoc = '---\ntype: source\n---\nUsing Active recall strengthens long-term memory.';
  const en = buildQuickClozeFromDocument({ content: enDoc, ...rangeOf(enDoc, ' Active recall ') });
  assert.equal(en.ok, true);
  assert.equal(en.selected, 'Active recall');
  assert.equal(en.question, 'Using ==1;;Active recall== strengthens long-term memory.');
  assert.equal(validateCardInput({ format: 'cloze', question: en.question }).ok, true);
  assert.equal(countClozeCards(en.question), 1);
});

test('buildQuickClozeFromDocument isolates the enclosing paragraph and strips citation footers', () => {
  const doc = [
    '---',
    'type: extract',
    'source: "[[Book]]"',
    '---',
    '无关的第一段。',
    '',
    '这是关键段落，里面的 spaced repetition 很核心。',
    '',
    '---',
    '',
    '**来源**：[[Book.pdf#page=12|Book · p.12]]',
  ].join('\n');
  const res = buildQuickClozeFromDocument({ content: doc, ...rangeOf(doc, 'spaced repetition') });
  assert.equal(res.ok, true);
  assert.equal(res.question, '这是关键段落，里面的 ==1;;spaced repetition== 很核心。');
  assert.ok(!res.question.includes('无关的第一段'));
  assert.ok(!res.question.includes('**来源**'));

  // Also handles HR footer without a blank line before ---
  const tightFooter = '核心概念是遗忘曲线。\n---\n**来源**：[[Book]]';
  const tight = buildQuickClozeFromDocument({ content: tightFooter, ...rangeOf(tightFooter, '遗忘曲线') });
  assert.equal(tight.ok, true);
  assert.equal(tight.question, '核心概念是==1;;遗忘曲线==。');
});

test('buildQuickClozeFromDocument unwraps excerpt marks, strips SR comments, and strips blockquote prefixes', () => {
  const doc = [
    '---',
    'type: extract',
    '---',
    '> 前置 <mark class="ir-excerpt-text">高亮词</mark> 和 <!--ir-readpoint--> 目标词 <!--SR:!2026-12-30,4,250-->',
    '> 第二行补充说明。',
  ].join('\n');
  const res = buildQuickClozeFromDocument({ content: doc, ...rangeOf(doc, '目标词') });
  assert.equal(res.ok, true);
  assert.ok(!res.question.includes('<mark'));
  assert.ok(!res.question.includes('<!--'));
  assert.ok(!res.question.startsWith('>'));
  assert.ok(!res.question.includes('\n>'));
  assert.ok(res.question.includes('前置 高亮词 和  ==1;;目标词=='));
  assert.ok(res.question.includes('\n第二行补充说明。'));

  // Selection spanning inside a <mark class="ir-excerpt-text">...</mark> pair
  const splitDoc = '正文里有一个 <mark class="ir-excerpt-text">非常关键的核心概念</mark> 需要掌握。';
  const split = buildQuickClozeFromDocument({ content: splitDoc, ...rangeOf(splitDoc, '核心概念') });
  assert.equal(split.ok, true);
  assert.equal(split.question, '正文里有一个 非常关键的==1;;核心概念== 需要掌握。');
});

test('buildQuickClozeFromDocument truncates very long paragraphs around the selection with ellipsis', () => {
  const left = `${'前文铺垫句没有标点'.repeat(40)}`;
  const right = `${'后文补充句没有标点'.repeat(40)}`;
  const doc = `${left}核心锚点${right}`;
  const res = buildQuickClozeFromDocument({ content: doc, ...rangeOf(doc, '核心锚点'), maxContextChars: 120 });
  assert.equal(res.ok, true);
  assert.ok(res.question.includes('==1;;核心锚点=='));
  assert.ok(res.question.startsWith('…'));
  assert.ok(res.question.endsWith('…'));
  assert.ok(res.question.length <= 130);
});

test('buildQuickClozeFromDocument rejects invalid, frontmatter, multiline, fenced code, and unsafe selections', () => {
  assert.equal(buildQuickClozeFromDocument({ content: 'abc', fromOffset: 1, toOffset: 1 }).code, 'EMPTY_SELECTION');
  assert.equal(buildQuickClozeFromDocument({ content: '   ', fromOffset: 0, toOffset: 3 }).code, 'EMPTY_SELECTION');
  assert.equal(buildQuickClozeFromDocument({ content: 'abc', fromOffset: -1, toOffset: 2 }).code, 'EMPTY_SELECTION');
  assert.equal(buildQuickClozeFromDocument({ content: 'abc', fromOffset: 0, toOffset: 10 }).code, 'EMPTY_SELECTION');

  const withFm = '---\ntype: extract\ntitle: test\n---\n正文内容';
  assert.equal(buildQuickClozeFromDocument({ content: withFm, ...rangeOf(withFm, 'extract') }).code, 'SELECTION_IN_FRONTMATTER');

  const multi = '第一行\n第二行';
  assert.equal(buildQuickClozeFromDocument({ content: multi, fromOffset: 0, toOffset: multi.length }).code, 'MULTILINE_SELECTION');

  const backtickFence = '普通段落。\n```js\nconst secret = 42;\n```\n结尾。';
  assert.equal(buildQuickClozeFromDocument({ content: backtickFence, ...rangeOf(backtickFence, 'secret') }).code, 'UNSAFE_CONTEXT');

  const tildeFence = '~~~\nfoo bar baz\n~~~';
  assert.equal(buildQuickClozeFromDocument({ content: tildeFence, ...rangeOf(tildeFence, 'bar') }).code, 'UNSAFE_CONTEXT');

  for (const token of ['a==b', 'a;;b', 'a<!--b', 'a-->b', '{{c1::x}}']) {
    const doc = `测试 ${token} 结尾`;
    assert.equal(buildQuickClozeFromDocument({ content: doc, ...rangeOf(doc, token) }).code, 'UNSAFE_CLOZE_TEXT');
  }
});

test('findUniqueSelectionOffsets searches only body and rejects empty, multiline, missing, and duplicate matches', () => {
  const doc = '---\nsource: "[[海绵式思维]]"\n---\n海绵式思维是被动的。';
  const found = findUniqueSelectionOffsets(doc, '海绵式思维');
  assert.equal(found.ok, true);
  assert.equal(doc.slice(found.fromOffset, found.toOffset), '海绵式思维');
  assert.ok(found.fromOffset > doc.indexOf('---\n', 4));

  assert.equal(findUniqueSelectionOffsets(doc, '   ').code, 'EMPTY_SELECTION');
  assert.equal(findUniqueSelectionOffsets(doc, 'a\nb').code, 'MULTILINE_SELECTION');
  assert.equal(findUniqueSelectionOffsets(doc, '不存在的词').code, 'SELECTION_NOT_FOUND');

  const dup = '重复词 和 重复词';
  assert.equal(findUniqueSelectionOffsets(dup, '重复词').code, 'AMBIGUOUS_SELECTION');
});

test('MemoFlowSettingTab exposes silent_extract toggle bound to settings.misc.silent_extract', async () => {
  const createdSettings = [];
  class FakeEl {
    empty() {}
    createDiv() { return new FakeEl(); }
    toggleClass() {}
  }
  class FakeSetting {
    constructor() {
      this.name = '';
      this.desc = '';
      this.toggles = [];
      createdSettings.push(this);
    }
    setName(name) { this.name = name; return this; }
    setDesc(desc) { this.desc = desc; return this; }
    setHeading() { return this; }
    addButton() { return this; }
    addExtraButton() { return this; }
    addText(fn) {
      fn({
        inputEl: { type: '', step: '', min: '', max: '', toggleClass() {} },
        setPlaceholder() { return this; },
        setValue() { return this; },
        onChange() { return this; },
      });
      return this;
    }
    addDropdown(fn) {
      fn({
        addOption() { return this; },
        setValue() { return this; },
        onChange() { return this; },
      });
      return this;
    }
    addColorPicker(fn) {
      fn({
        setValue() { return this; },
        onChange() { return this; },
      });
      return this;
    }
    addToggle(fn) {
      const toggle = { value: null, handler: null };
      const api = {
        setValue(value) { toggle.value = value; return this; },
        onChange(handler) { toggle.handler = handler; return this; },
      };
      this.toggles.push(toggle);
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
    let saves = 0;
    const plugin = {
      manifest: { version: '1.0.3' },
      settings: {
        scheduling: {},
        queue: { sidebar_enabled: true, default_tag_filter: '', sort_key: 'urgency', mix_cards: true },
        inline_cards: { enabled: false, qa_regex: '', cloze_regex: '' },
        spaced_repetition: { flashcardTag: 'flashcards/incremental-reading', multilineCardSeparator: '?', multilineReversedCardSeparator: '??' },
        tree: { show_completed: false, child_warn_threshold: 100 },
        paths: { sources: 'S', extracts: 'E', cards: 'C', attachments: 'A', categories: 'Cat', dashboard: 'D.md', review_log: 'L.md' },
        misc: { date_format: 'YYYY-MM-DD', extract_highlight_color: '#ffd166', debug: false, auto_overload: false, overload_threshold: 10 },
      },
      isSpacedRepetitionReady: () => true,
      _mfUs1EffectiveMode: () => 'unified',
      mfUs1ActivationDiagnostics: () => ({ authorized: true, activationBlockers: [] }),
      saveSettings: async () => { saves += 1; },
    };

    const tab = new MemoFlowSettingTab({}, plugin);
    tab.display();

    const silentSetting = createdSettings.find(s => s.name === '静默摘录（不弹窗）');
    assert.ok(silentSetting, 'silent_extract setting should exist');
    const toggle = silentSetting.toggles[0];
    assert.equal(toggle.value, false);

    toggle.handler(true);
    assert.equal(plugin.settings.misc.silent_extract, true);
    assert.equal(saves, 1);

    toggle.handler(false);
    assert.equal(plugin.settings.misc.silent_extract, false);
    assert.equal(saves, 2);
  } finally {
    Module._load = origLoad;
    delete require.cache[target];
  }
});

test('src/main.js wires silent_extract and quickCloze behavior properly', async () => {
  assert.match(SRC_MAIN, /id: 'memoflow-quick-cloze'/);
  assert.match(SRC_MAIN, /addButton\('一键挖空', 'quick-cloze'\)/);
  assert.match(SRC_MAIN, /quickClozeBtn\.addEventListener\('mousedown', event => event\.preventDefault\(\)\)/);
  assert.match(SRC_MAIN, /this\.createTimestampExtract\(\{ fromSelection: true, open: !this\._isSilentExtractEnabled\(\) \}\)/);

  const notices = [];
  const modalOpens = [];
  class StubNotice {
    constructor(msg) { notices.push(String(msg)); }
  }
  class StubExtractOpenModal {
    constructor(_app, opts) { this.opts = opts; }
    open() { modalOpens.push(this.opts.file); }
  }
  class StubMarkdownView {}
  const stubObsidian = {
    Plugin: class {},
    ItemView: class { constructor(leaf) { this.leaf = leaf; this.contentEl = {}; } },
    Modal: class {},
    FuzzySuggestModal: class {},
    PluginSettingTab: class {},
    Setting: class {},
    TFile: class {},
    FileSystemAdapter: class {},
    Menu: class {},
    MarkdownView: StubMarkdownView,
    Notice: StubNotice,
    parseYaml: () => ({}),
    Platform: { isMobile: false, isDesktop: true, isMobileApp: false },
  };

  const mainPath = path.join(ROOT, 'src', 'main.js');
  const modalPath = path.join(ROOT, 'src', 'views', 'extract-open-modal.js');
  const origLoad = Module._load;
  delete require.cache[mainPath];
  Module._load = function load(request, parent, isMain) {
    if (request === 'obsidian') return stubObsidian;
    if (request === './views/extract-open-modal.js') return { ExtractOpenModal: StubExtractOpenModal };
    return origLoad.apply(this, arguments);
  };

  const prevWindow = globalThis.window;
  try {
    const MemoFlowPlugin = require(mainPath);
    const createdCards = [];
    let openedTab = false;
    let parentModified = false;
    let invalidated = 0;

    const extractFile = { path: 'Extracts/E1.md', basename: 'E1', extension: 'md' };
    const docContent = '---\ntype: extract\n---\n增量阅读通过迭代加工强化长期记忆。';
    const targetStart = docContent.indexOf('迭代加工');
    const targetEnd = targetStart + '迭代加工'.length;
    const editorView = Object.assign(new StubMarkdownView(), {
      file: extractFile,
      editor: {
        getSelection: () => '迭代加工',
        getValue: () => docContent,
        getCursor: which => (which === 'from' ? { line: 3, ch: 6 } : { line: 3, ch: 10 }),
        posToOffset: pos => (pos.ch === 6 ? targetStart : targetEnd),
        setValue: () => { parentModified = true; },
        replaceRange: () => { parentModified = true; },
      },
      contentEl: { contains: () => true },
    });

    const plugin = Object.create(MemoFlowPlugin.prototype);
    plugin.settings = { misc: {} };
    plugin.isSpacedRepetitionReady = () => true;
    plugin._invalidateIRCollection = () => { invalidated += 1; };
    plugin._createSpacedRepetitionCard = async (file, payload) => {
      createdCards.push({ file, payload });
      return { name: 'E1 - Card 1', file: { path: 'Cards/E1 - Card 1.md' } };
    };
    plugin.app = {
      workspace: {
        getActiveFile: () => extractFile,
        getActiveViewOfType: cls => (cls === StubMarkdownView ? editorView : null),
        getLeavesOfType: () => [{ view: editorView }],
        getLeaf: () => { openedTab = true; return { openFile: async () => {} }; },
      },
      metadataCache: {
        getFileCache: f => ({
          frontmatter: f.extension === 'pdf'
            ? { type: 'source' }
            : f.path.startsWith('Cards/')
              ? { type: 'card' }
              : { type: 'extract' },
        }),
      },
      vault: {
        cachedRead: async () => docContent,
        modify: async () => { parentModified = true; },
      },
    };

    // 1. _promptOpenExtract respects silent_extract
    plugin._promptOpenExtract(extractFile);
    assert.equal(modalOpens.length, 1);
    plugin.settings.misc.silent_extract = true;
    plugin._promptOpenExtract(extractFile);
    assert.equal(modalOpens.length, 1);

    // 2. Editor selection quick cloze creates card silently without touching parent or opening tab
    const card1 = await plugin.quickCloze();
    assert.ok(card1);
    assert.equal(createdCards.length, 1);
    assert.equal(createdCards[0].payload.format, 'cloze');
    assert.equal(createdCards[0].payload.question, '增量阅读通过==1;;迭代加工==强化长期记忆。');
    assert.equal(parentModified, false);
    assert.equal(openedTab, false);
    assert.equal(invalidated, 1);

    // 3. Reading View fallback via unique DOM selection
    editorView.editor.getSelection = () => '';
    globalThis.window = {
      getSelection: () => ({
        isCollapsed: false,
        toString: () => '长期记忆',
        anchorNode: { id: 'node' },
      }),
    };
    const card2 = await plugin.quickCloze();
    assert.ok(card2);
    assert.equal(createdCards.length, 2);
    assert.equal(createdCards[1].payload.question, '增量阅读通过迭代加工强化==1;;长期记忆==。');

    // 4. Rejects PDF, card, empty selection, and multiline without creating cards
    const countBefore = createdCards.length;
    assert.equal(await plugin.quickCloze({ path: 'Books/A.pdf', extension: 'pdf' }), null);
    assert.equal(await plugin.quickCloze({ path: 'Cards/C1.md', extension: 'md' }), null);

    globalThis.window = { getSelection: () => ({ isCollapsed: true, toString: () => '' }) };
    assert.equal(await plugin.quickCloze(extractFile), null);

    const multiContent = '---\ntype: extract\n---\n跨行\n内容';
    editorView.editor.getValue = () => multiContent;
    editorView.editor.getSelection = () => '跨行\n内容';
    editorView.editor.posToOffset = pos => (pos.ch === 6 ? multiContent.indexOf('跨行') : multiContent.length);
    assert.equal(await plugin.quickCloze(extractFile), null);
    assert.ok(notices.some(m => m.includes('单行')));

    assert.equal(createdCards.length, countBefore);
    assert.ok(notices.some(m => m.includes('PDF')));
    assert.ok(notices.some(m => m.includes('只能从来源或摘录')));
    assert.ok(notices.some(m => m.includes('请先选中')));
  } finally {
    globalThis.window = prevWindow;
    Module._load = origLoad;
    delete require.cache[mainPath];
    delete require.cache[modalPath];
  }
});

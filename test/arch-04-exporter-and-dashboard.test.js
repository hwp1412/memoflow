'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  exportAnalyticsJson,
  exportEventsCsv,
  exportScheduleStatesCsv,
  verifyExportSafety,
} = require('../src/analytics/exporter.js');
const {
  createAnalyticsService,
  buildDashboardAnalytics,
  enrichDashboardModel,
  handleDashboardAnalyticsAction,
} = require('../src/analytics/dashboard-adapter.js');
const { createDashboard } = require('../src/ui/dashboard.js');
const { buildDemoModel } = require('../src/data/demo.js');

const ROOT = path.join(__dirname, '..');

// Minimal pure-JS DOM harness to test src/ui/dashboard.js rendering without external deps
function createFakeDom() {
  class FakeNode {
    constructor(nodeName) {
      this.nodeName = nodeName;
      this.childNodes = [];
      this.parentNode = null;
      this.isConnected = true;
    }
    appendChild(child) {
      if (!child) return child;
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    append(...children) {
      for (const c of children) this.appendChild(c);
    }
    remove() {
      if (this.parentNode) {
        const idx = this.parentNode.childNodes.indexOf(this);
        if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      }
      this.parentNode = null;
    }
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
  }

  class FakeTextNode extends FakeNode {
    constructor(text) {
      super('#text');
      this.nodeValue = String(text);
    }
    get textContent() { return this.nodeValue; }
    set textContent(v) { this.nodeValue = String(v); }
  }

  class FakeElement extends FakeNode {
    constructor(tagName) {
      super(String(tagName).toUpperCase());
      this.tagName = String(tagName).toUpperCase();
      this.className = '';
      this.attrs = {};
      this.dataset = {};
      this.listeners = {};
      this.hidden = false;
      this.title = '';
      this.value = '';
      this.selected = false;
      this._text = '';
      this.style = {
        setProperty(k, v) { this[k] = v; },
      };
      this.classList = {
        toggle: (cls, force) => {
          const set = new Set(String(this.className || '').split(/\s+/).filter(Boolean));
          if (force == null ? !set.has(cls) : Boolean(force)) set.add(cls);
          else set.delete(cls);
          this.className = [...set].join(' ');
        },
        contains: cls => String(this.className || '').split(/\s+/).includes(cls),
      };
    }
    get children() {
      return this.childNodes.filter(n => n instanceof FakeElement);
    }
    get textContent() {
      if (this.childNodes.length) {
        return this.childNodes.map(c => c.textContent).join('');
      }
      return this._text;
    }
    set textContent(v) {
      this.childNodes = [];
      this._text = String(v == null ? '' : v);
    }
    setAttribute(key, value) {
      this.attrs[key] = String(value);
      if (key === 'class') this.className = String(value);
      if (key === 'hidden') this.hidden = true;
    }
    getAttribute(key) {
      return this.attrs[key] ?? null;
    }
    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(fn);
    }
    removeEventListener(type, fn) {
      if (!this.listeners[type]) return;
      this.listeners[type] = this.listeners[type].filter(cb => cb !== fn);
    }
    dispatchEvent(type, event = {}) {
      const ev = {
        target: this,
        preventDefault() {},
        stopPropagation() {},
        ...event,
      };
      let cur = this;
      while (cur) {
        const list = cur.listeners?.[type] || [];
        for (const fn of list) fn(ev);
        cur = cur.parentNode;
      }
    }
    matches(selector) {
      if (selector.startsWith('[data-action]')) return Boolean(this.dataset.action);
      const dataAttr = /^\[data-([a-z-]+)="([^"]+)"\]$/.exec(selector);
      if (dataAttr) {
        const key = dataAttr[1].replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        return this.dataset[key] === dataAttr[2];
      }
      if (selector.startsWith('.')) {
        return this.classList.contains(selector.slice(1));
      }
      return this.tagName.toLowerCase() === selector.toLowerCase();
    }
    closest(selector) {
      let cur = this;
      while (cur && cur instanceof FakeElement) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(selector) {
      const results = [];
      const walk = node => {
        for (const child of node.childNodes || []) {
          if (child instanceof FakeElement) {
            if (child.matches(selector)) results.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return results;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  const docListeners = {};
  const fakeDocument = {
    activeElement: null,
    createElement: tag => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createTextNode: text => new FakeTextNode(text),
    addEventListener(type, fn) {
      if (!docListeners[type]) docListeners[type] = [];
      docListeners[type].push(fn);
    },
    removeEventListener(type, fn) {
      if (!docListeners[type]) return;
      docListeners[type] = docListeners[type].filter(cb => cb !== fn);
    },
  };

  return { FakeNode, FakeElement, fakeDocument };
}

test('exporter outputs de-identified JSON and CSV with zero private body or local absolute paths', () => {
  const events = [
    {
      schemaVersion: 1,
      eventId: '55555555-5555-4555-8555-555555555501',
      entityKind: 'card',
      entityId: 'Cards/Private Medical Notes.md#basic-0',
      noteId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      reviewedAt: '2026-12-24T09:00:00.000Z',
      reviewDay: '2026-12-24',
      rating: 'good',
      durationMs: 3800,
      scheduler: 'builtin-fsrs',
      algorithmVersion: 'fsrs-5.1',
      previousState: {
        state: 'review',
        scheduledDays: 4,
        difficulty: 5.1,
        stability: 4.5,
        lapses: 0,
        content: 'MY PRIVATE DIARY CONTENT',
        front: 'Private Question Text',
        absolutePath: '/Users/alice/Documents/Obsidian/Vault/Private.md',
      },
      nextState: {
        state: 'review',
        scheduledDays: 10,
        difficulty: 5.0,
        stability: 10.2,
        lapses: 0,
        back: 'Private Answer Text',
      },
      explain: '=HYPERLINK("http://evil") 来自 /Users/alice/Vault/Secret.md 见 [[私人笔记]]',
      undoneByEventId: null,
    },
  ];
  const topics = [
    {
      path: 'Sources/Confidential Book.md',
      fm: {
        type: 'source',
        status: 'active',
        mf_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        priority: 20,
        mf_interval_days: 5,
        a_factor: 1.5,
        mf_ideal_due: '2026-12-24',
        mf_not_before: '2026-12-27',
        review_count: 3,
        mf_scheduler_version: 1,
        pdf_path: '/Users/alice/Desktop/secret.pdf',
      },
    },
  ];
  const cards = {
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa::c1': {
      state: 'review',
      due: '2026-12-30',
      difficulty: 5.0,
      stability: 10.2,
      reps: 3,
      lapses: 0,
      algorithmVersion: 'fsrs-5.1',
      content: 'MUST NOT APPEAR',
    },
    'Cards/Secret Path.md#cloze-1': {
      state: 'relearning',
      due: '2026-12-24',
      difficulty: 8.9,
      stability: 1.2,
      reps: 15,
      lapses: 9,
      algorithmVersion: 'fsrs-5.1',
    },
  };

  const jsonOut = exportAnalyticsJson({ events, topics, cards, exportedAt: '2026-12-24T10:00:00.000Z' });
  const eventsCsv = exportEventsCsv(events);
  const statesCsv = exportScheduleStatesCsv({ topics, cards });

  for (const [label, output] of [['JSON', jsonOut], ['Events CSV', eventsCsv], ['States CSV', statesCsv]]) {
    const check = verifyExportSafety(output);
    assert.equal(check.safe, true, `${label} failed safety check: ${check.violations.join('; ')}`);
    assert.ok(!output.includes('MY PRIVATE DIARY CONTENT'), `${label} leaked note content`);
    assert.ok(!output.includes('Private Question Text'), `${label} leaked card front`);
    assert.ok(!output.includes('Private Answer Text'), `${label} leaked card back`);
    assert.ok(!output.includes('MUST NOT APPEAR'), `${label} leaked card content`);
    assert.ok(!output.includes('/Users/alice'), `${label} leaked absolute path`);
    assert.ok(!output.includes('Private Medical Notes.md'), `${label} leaked legacy note filename`);
    assert.ok(!output.includes('Secret Path.md'), `${label} leaked legacy card filename`);
    assert.ok(!output.includes('[[私人笔记]]'), `${label} leaked wikilink title`);
  }

  // Stable UUIDs are preserved intact
  const parsed = JSON.parse(jsonOut);
  assert.equal(parsed.redacted, true);
  assert.equal(parsed.scheduleStates.find(s => s.entityId === 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb').notBefore, '2026-12-27');
  assert.ok(parsed.scheduleStates.some(s => s.entityId === 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa::c1'));
  assert.ok(parsed.events[0].entityId.startsWith('legacy-card:'));
  // CSV formula injection is neutralized with leading single quote
  assert.ok(eventsCsv.includes("'=HYPERLINK") || eventsCsv.includes("\"'=HYPERLINK"));
});

test('dashboard-adapter hooks CardScheduler reviews, enriches model, and handles export/undo actions', async () => {
  const fsrsStore = {};
  const service = createAnalyticsService({
    fsrsStoreObject: fsrsStore,
    now: () => '2026-12-24T12:00:00.000Z',
  });

  const hook = service.createCardReviewHook();
  const nextState = { state: 'review', due: '2026-12-28', stability: 4.0, difficulty: 5.0, reps: 2, lapses: 0, scheduledDays: 4, algorithmVersion: 'fsrs-5.1' };
  const prevState = { state: 'review', due: '2026-12-24', stability: 2.0, difficulty: 5.1, reps: 1, lapses: 0, scheduledDays: 2, algorithmVersion: 'fsrs-5.1' };
  fsrsStore['u1::c1'] = { ...nextState };

  await hook({
    cardId: 'u1::c1',
    noteId: 'u1',
    rating: 3, // numeric FSRS rating auto-normalized to 'good'
    durationMs: 2500,
    scheduler: 'builtin-fsrs',
    previousState: prevState,
    nextState,
  });

  const snapshot = await service.buildAnalyticsSnapshot({
    rows: [],
    fsrsStore,
    todayIso: '2026-12-24',
  });
  assert.equal(snapshot.retention.totalReviews, 1);
  assert.equal(snapshot.retention.trueRetention.rate, 1);
  assert.equal(snapshot.heatmap.totalReviews, 1);

  const enriched = enrichDashboardModel(buildDemoModel(new Date(2026, 11, 24)), snapshot);
  assert.ok(enriched.analytics);
  assert.equal(enriched.analytics.retention.trueRetention.rate, 1);

  let exportedPayload = null;
  const exportRes = await handleDashboardAnalyticsAction('analytics-export-json', {}, {
    analyticsService: service,
    model: enriched,
    cards: fsrsStore,
    onExported: res => { exportedPayload = res; },
  });
  assert.equal(exportRes.handled, true);
  assert.equal(exportedPayload.safe, true);
  assert.equal(exportedPayload.eventCount, 1);

  const undoRes = await handleDashboardAnalyticsAction('analytics-undo-last', { cardId: 'u1::c1' }, {
    analyticsService: service,
  });
  assert.equal(undoRes.handled, true);
  assert.equal(undoRes.result.ok, true);
  assert.equal(fsrsStore['u1::c1'].reps, 1);
});

test('dashboard.js renders retention cards, 90/365 heatmap, leech entry, and export buttons via pure DOM API', () => {
  // Static safety check: zero .innerHTML / .outerHTML / insertAdjacentHTML across all modified/new modules
  const checkedFiles = [
    'src/ui/dashboard.js',
    'src/data/selectors.js',
    'src/analytics/review-event-store.js',
    'src/analytics/undo-service.js',
    'src/analytics/metrics.js',
    'src/analytics/explainer.js',
    'src/analytics/exporter.js',
    'src/analytics/dashboard-adapter.js',
    'src/analytics/index.js',
  ];
  for (const rel of checkedFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(/\.innerHTML|\.outerHTML|insertAdjacentHTML/.test(src), false, `${rel} must not use innerHTML/outerHTML/insertAdjacentHTML`);
  }

  const prevDoc = global.document;
  const prevNode = global.Node;
  const { FakeNode, FakeElement, fakeDocument } = createFakeDom();
  global.document = fakeDocument;
  global.Node = FakeNode;

  try {
    const host = new FakeElement('div');
    const actions = [];
    const ui = createDashboard(host, {
      onAction: (action, data) => actions.push({ action, data }),
    });

    const today = new Date(2026, 11, 24);
    const base = buildDemoModel(today);
    const analytics = buildDashboardAnalytics({
      todayIso: '2026-12-24',
      events: [
        { entityKind: 'card', rating: 'good', reviewDay: '2026-12-24', previousState: { state: 'review', reps: 3, scheduledDays: 10 }, undoneByEventId: null },
        { entityKind: 'card', rating: 'again', reviewDay: '2026-12-23', previousState: { state: 'review', reps: 4, scheduledDays: 14, lapses: 7 }, nextState: { lapses: 8 }, undoneByEventId: null },
      ],
      rows: [
        { fm: { type: 'extract', status: 'active', mf_ideal_due: '2026-12-24', mf_not_before: '2026-12-26' } },
      ],
      cards: {
        'u1::c1': { state: 'review', due: '2026-12-24', lapses: 8, reps: 12 },
      },
    });
    const model = enrichDashboardModel(base, analytics);
    const state = { query: '', filter: 'all', sort: 'urgency', expanded: new Set(), collapsed: new Set() };
    ui.update(model, state);

    const analyticsPanel = ui.root.querySelector('[data-section="analytics"]');
    assert.ok(analyticsPanel, 'analytics section must render');
    assert.ok(analyticsPanel.querySelector('[data-role="retention-metrics"]'), 'retention & accuracy block must render');
    assert.ok(analyticsPanel.querySelector('[data-role="forecast-split"]'), 'unified forecast split legend must render');
    assert.ok(analyticsPanel.querySelector('[data-role="study-heatmap"]'), 'study heatmap must render');
    assert.equal(analyticsPanel.querySelectorAll('.mf-heatmap-cell').length, 90 + 5, '90 heatmap cells + 5 legend cells');

    // Toggle to 365 days
    const btn365 = analyticsPanel.querySelectorAll('.mf-heatmap-tab').find(b => b.dataset.days === '365');
    assert.ok(btn365);
    btn365.dispatchEvent('click');
    const updatedPanel = ui.root.querySelector('[data-section="analytics"]');
    assert.equal(updatedPanel.querySelectorAll('.mf-heatmap-cell').length, 365 + 5, '365 heatmap cells + 5 legend cells');

    // Trigger leech entry & export buttons
    updatedPanel.querySelector('.mf-leech-entry').dispatchEvent('click');
    const exportBtns = updatedPanel.querySelectorAll('.mf-export-btn');
    assert.equal(exportBtns.length, 2);
    exportBtns[0].dispatchEvent('click');
    exportBtns[1].dispatchEvent('click');

    assert.deepEqual(actions.map(a => a.action), [
      'analytics-heatmap-range',
      'analytics-open-leeches',
      'analytics-export-json',
      'analytics-export-csv',
    ]);

    // Legacy model without model.analytics still renders cleanly without error
    const legacyModel = { ...buildDemoModel(today), srReady: false, analytics: undefined };
    ui.update(legacyModel, state);
    assert.equal(ui.root.textContent.includes('卡片（需 SR）'), false, 'outdated SR-only stat label is removed');

    ui.destroy();
  } finally {
    global.document = prevDoc;
    global.Node = prevNode;
  }
});

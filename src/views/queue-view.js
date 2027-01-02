'use strict';

// Compact right-sidebar reading queue view for MemoFlow Stage C.
// Replaces upstream IRQueueView's emoji rows with monochrome SVG icons,
// crisp source/type grouping, right-aligned due count badges, and clickable
// priority chips.

const { ItemView } = require('obsidian');
const dateCore = require('../../date-core.js');
const { createIcon } = require('../ui/icons.js');
const priorityCore = require('../data/priority.js');
const { compareTopicsA62 } = require('../integration/session-eligibility.js');

const QUEUE_VIEW_TYPE = 'ir-queue-view';
const GROUP_TYPE_ORDER = [
  { key: 'source', title: '阅读来源' },
  { key: 'extract', title: '摘录' },
  { key: 'card', title: '卡片' },
  { key: 'new', title: '新素材' },
];

function stripWikiLink(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/^\[\[/, '')
    .replace(/\]\]$/, '')
    .split('|')[0]
    .trim();
}

function sourceGroupLabel(row) {
  const fm = row?.fm || {};
  const fromSource = stripWikiLink(fm.source);
  if (fromSource) return fromSource;
  if (fm.type === 'source') return row?.file?.basename || row?.tfile?.basename || '未命名来源';
  const fromParent = stripWikiLink(fm.parent);
  if (fromParent) return fromParent;
  return '未关联来源';
}

function numericPriority(row) {
  const diag = priorityCore.diagnosePriority(row?.fm?.priority);
  return diag.valid ? diag.normalized : 50;
}

function priorityTone(priority) {
  if (priority <= 25) return 'high';
  if (priority <= 60) return 'mid';
  return 'low';
}

function isRowPastDue(row, todayIso, settings) {
  const fm = row?.fm || {};
  if (row?.isOverdue === true) return true;
  const raw = fm.mf_not_before && fm.mf_not_before !== 'null'
    ? fm.mf_not_before
    : (fm.mf_ideal_due && fm.mf_ideal_due !== 'null' ? fm.mf_ideal_due : fm.next_review);
  if (!raw || raw === 'null') return false;
  const dateStr = String(raw).slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr) && /^\d{4}-\d{2}-\d{2}$/.test(String(todayIso || ''))) {
    return dateStr < todayIso;
  }
  const fmt = dateCore.normalizeDateFormat(settings?.misc?.date_format);
  const parsed = dateCore.parseDate?.(String(raw), fmt);
  const today = dateCore.parseDate?.(String(todayIso || ''), 'YYYY-MM-DD');
  if (parsed && today) return parsed.getTime() < today.getTime();
  return false;
}

function iconNameForType(type) {
  if (type === 'source') return 'book';
  if (type === 'card') return 'card';
  return 'extract';
}

/**
 * Pure grouping helper for the compact queue sidebar.
 * Returns non-empty groups with `{ key, title, dueCount, items }`.
 */
function groupQueueItems(items, { groupBy = 'type' } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];

  if (groupBy === 'source') {
    const map = new Map();
    for (const item of list) {
      const label = sourceGroupLabel(item);
      if (!map.has(label)) {
        map.set(label, { key: `source:${label}`, title: label, dueCount: 0, bestPriority: Infinity, items: [] });
      }
      const group = map.get(label);
      group.items.push(item);
      if (item?.isDue !== false) group.dueCount += 1;
      const p = numericPriority(item);
      if (p < group.bestPriority) group.bestPriority = p;
    }
    return [...map.values()]
      .sort((a, b) => b.dueCount - a.dueCount || a.bestPriority - b.bestPriority || a.title.localeCompare(b.title, 'zh-CN'))
      .map(({ bestPriority: _ignored, ...rest }) => rest);
  }

  const buckets = new Map(GROUP_TYPE_ORDER.map(spec => [spec.key, { ...spec, dueCount: 0, items: [] }]));
  for (const item of list) {
    const fm = item?.fm || {};
    const status = String(fm.status || '').toLowerCase();
    let bucketKey = 'extract';
    if (status === 'pending' || status === 'inbox') bucketKey = 'new';
    else if (fm.type === 'source') bucketKey = 'source';
    else if (fm.type === 'card') bucketKey = 'card';
    else bucketKey = 'extract';
    const group = buckets.get(bucketKey);
    group.items.push(item);
    if (item?.isDue !== false) group.dueCount += 1;
  }
  return GROUP_TYPE_ORDER
    .map(spec => buckets.get(spec.key))
    .filter(group => group && group.items.length > 0);
}

class MemoFlowQueueView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.filter = plugin?.settings?.queue?.default_tag_filter || '';
    this.groupBy = 'type';
    this.collapsedGroups = new Set();
    this.sectionLimits = new Map();
    this.refreshTimer = null;
    this.modifyTimer = null;
    this.rowsGeneration = 0;
    this.queueRevision = 0;
    this.queueModel = null;
    this.queueModelPromise = null;
    this.collectionRevision = 0;
    this.needsRowsRender = false;
    this.sectionsEl = null;
    this.totalBadgeEl = null;
  }

  getViewType() { return QUEUE_VIEW_TYPE; }
  getDisplayText() { return '学习队列'; }
  getIcon() { return 'list-checks'; }

  async onOpen() {
    this.collectionRevision = this.plugin?.irCollectionRevision ?? 0;
    this._renderShell();
    this._registerListeners();
    this._scheduleDateRefresh();
    await this._renderRows('open');
  }

  async onClose() {
    if (this.refreshTimer) window.clearTimeout(this.refreshTimer);
    if (this.modifyTimer) window.clearTimeout(this.modifyTimer);
    this.refreshTimer = null;
    this.modifyTimer = null;
  }

  _registerListeners() {
    const app = this.app || this.plugin?.app;
    if (!app) return;
    if (typeof app.metadataCache?.on === 'function') {
      this.registerEvent(app.metadataCache.on('changed', () => {
        if (this.collectionRevision === this.plugin?.irCollectionRevision) return;
        this.collectionRevision = this.plugin?.irCollectionRevision ?? 0;
        this._invalidateQueueModel();
        this._scheduleRowsRender('metadata');
      }));
    }
    if (typeof app.vault?.on === 'function') {
      for (const event of ['create', 'delete', 'rename']) {
        this.registerEvent(app.vault.on(event, () => {
          this._invalidateQueueModel();
          this._scheduleRowsRender(`vault-${event}`);
        }));
      }
    }
    if (typeof app.workspace?.on === 'function') {
      this.registerEvent(app.workspace.on('active-leaf-change', () => {
        if (this.plugin?.directQueueNavigation) return;
        if (this.needsRowsRender && app.workspace.activeLeaf === this.leaf) {
          this._scheduleRowsRender('visible');
        }
      }));
    }
  }

  _isVisible() {
    const el = this.containerEl;
    if (!el || el.isConnected === false) return false;
    return el.offsetParent !== null || (typeof el.getClientRects === 'function' && el.getClientRects().length > 0);
  }

  _invalidateQueueModel() {
    this.queueRevision += 1;
    this.queueModel = null;
    this.queueModelPromise = null;
  }

  _scheduleRowsRender(reason) {
    if (this.plugin?.directQueueNavigation) return;
    if ((this.plugin?.collectionRenderDeferrals || 0) > 0) {
      this.needsRowsRender = true;
      return;
    }
    if (!this._isVisible()) {
      this.needsRowsRender = true;
      return;
    }
    this.needsRowsRender = false;
    if (this.modifyTimer) window.clearTimeout(this.modifyTimer);
    this.modifyTimer = window.setTimeout(() => {
      this.modifyTimer = null;
      void this._renderRows(reason);
    }, 150);
  }

  _scheduleDateRefresh() {
    if (this.refreshTimer) window.clearTimeout(this.refreshTimer);
    const nextDay = new Date();
    nextDay.setHours(24, 0, 0, 100);
    this.refreshTimer = window.setTimeout(() => {
      this._invalidateQueueModel();
      void this._renderRows('date-change');
      this._scheduleDateRefresh();
    }, Math.max(1000, nextDay.getTime() - Date.now()));
    this.refreshTimer?.unref?.();
  }

  _todayIso() {
    return dateCore.formatDate(new Date(), 'YYYY-MM-DD');
  }

  _renderShell() {
    const root = this.containerEl?.children?.[1] || this.contentEl;
    if (!root) return;
    root.empty?.();
    root.addClass?.('ir-queue-root');
    root.addClass?.('mf-queue-sidebar');

    const header = root.createDiv({ cls: 'mf-q-header' });
    header.createSpan({ cls: 'mf-q-title', text: '学习队列' });
    this.totalBadgeEl = header.createSpan({ cls: 'mf-q-total', text: '0' });

    const toolbar = root.createDiv({ cls: 'mf-q-toolbar' });
    const filterInput = toolbar.createEl('input', {
      cls: 'mf-q-filter',
      type: 'text',
      placeholder: '筛选标题、来源或标签…',
    });
    filterInput.value = this.filter;
    filterInput.addEventListener('input', event => {
      this.filter = event.target?.value || '';
      void this._renderRows('filter');
    });

    const seg = toolbar.createDiv({ cls: 'mf-q-seg' });
    const byTypeBtn = seg.createEl('button', {
      cls: `mf-q-seg-btn${this.groupBy === 'type' ? ' is-active' : ''}`,
      text: '按类型',
      attr: { type: 'button' },
    });
    const bySourceBtn = seg.createEl('button', {
      cls: `mf-q-seg-btn${this.groupBy === 'source' ? ' is-active' : ''}`,
      text: '按来源',
      attr: { type: 'button' },
    });
    const syncSeg = () => {
      byTypeBtn.toggleClass?.('is-active', this.groupBy === 'type');
      bySourceBtn.toggleClass?.('is-active', this.groupBy === 'source');
    };
    byTypeBtn.addEventListener('click', () => {
      if (this.groupBy === 'type') return;
      this.groupBy = 'type';
      syncSeg();
      void this._renderRows('group-type');
    });
    bySourceBtn.addEventListener('click', () => {
      if (this.groupBy === 'source') return;
      this.groupBy = 'source';
      syncSeg();
      void this._renderRows('group-source');
    });

    this.sectionsEl = root.createDiv({ cls: 'mf-q-sections' });
  }

  async _buildQueueModel() {
    const plugin = this.plugin;
    const todayIso = this._todayIso();
    const settings = plugin?.settings || {};
    const rows = (typeof plugin?.getIRRows === 'function' ? plugin.getIRRows() : []) || [];
    const seen = new Set();
    const items = [];

    const pushRow = (row, { isDue = true } = {}) => {
      const file = row?.tfile || row?.file;
      if (!file?.path || seen.has(file.path)) return;
      const fm = row?.fm || {};
      if (fm.status === 'done' || fm.status === 'dismissed' || fm.status === 'ignored') return;
      seen.add(file.path);
      items.push({
        tfile: file,
        file,
        fm,
        isDue,
        isOverdue: isRowPastDue({ fm, isOverdue: row?.isOverdue }, todayIso, settings),
      });
    };

    if (typeof plugin?.readSessionSnapshot === 'function') {
      const session = await plugin.readSessionSnapshot().catch(() => null);
      if (Array.isArray(session)) {
        for (const row of session) pushRow(row, { isDue: true });
      }
    }

    const scheduler = typeof plugin?.getActiveCardScheduler === 'function'
      ? plugin.getActiveCardScheduler()
      : null;
    if (scheduler?.isReady?.() && typeof scheduler.listDueCards === 'function') {
      try {
        const dueCards = await scheduler.listDueCards(todayIso, { rows });
        const rowsByPath = new Map(rows.map(r => [(r.tfile || r.file)?.path, r]));
        for (const card of dueCards || []) {
          const path = card?.filePath;
          const row = path ? rowsByPath.get(path) : null;
          if (row) pushRow(row, { isDue: true });
        }
      } catch {
        // Non-fatal: keep reading items visible even if card listing fails.
      }
    }

    for (const row of rows) {
      const fm = row?.fm || {};
      const file = row?.tfile || row?.file;
      if (!file?.path || seen.has(file.path)) continue;
      if (fm.type !== 'source' && fm.type !== 'extract' && fm.type !== 'card') continue;
      const status = String(fm.status || '').toLowerCase();
      if (status === 'done' || status === 'dismissed' || status === 'ignored') continue;
      if (status === 'pending' || status === 'inbox') {
        pushRow(row, { isDue: false });
        continue;
      }
      if (fm.type !== 'card') {
        const due = fm.mf_not_before && fm.mf_not_before !== 'null'
          ? String(fm.mf_not_before).slice(0, 10)
          : (fm.mf_ideal_due && fm.mf_ideal_due !== 'null' ? String(fm.mf_ideal_due).slice(0, 10) : String(fm.next_review || '').slice(0, 10));
        if (!due || due <= todayIso) {
          pushRow(row, { isDue: true });
        }
      }
    }

    items.sort((a, b) => {
      if (a.isDue !== b.isDue) return a.isDue ? -1 : 1;
      if (a.isDue && b.isDue) {
        return compareTopicsA62(a, b, todayIso);
      }
      return numericPriority(a) - numericPriority(b)
        || String(a.file?.basename || '').localeCompare(String(b.file?.basename || ''), 'zh-CN');
    });

    return { date: todayIso, items };
  }

  async _getQueueModel() {
    const todayIso = this._todayIso();
    if (this.queueModel?.date === todayIso) return this.queueModel;
    if (this.queueModel && this.queueModel.date !== todayIso) this._invalidateQueueModel();
    if (this.queueModelPromise) return this.queueModelPromise;

    const revision = this.queueRevision;
    const promise = this._buildQueueModel();
    this.queueModelPromise = promise;
    try {
      const model = await promise;
      if (revision === this.queueRevision) this.queueModel = model;
      return model;
    } finally {
      if (this.queueModelPromise === promise) this.queueModelPromise = null;
    }
  }

  _matchesFilter(item) {
    const query = String(this.filter || '').trim().toLowerCase();
    if (!query) return true;
    const file = item.file || item.tfile;
    const title = String(file?.basename || '').toLowerCase();
    if (title.includes(query)) return true;
    const src = sourceGroupLabel(item).toLowerCase();
    if (src.includes(query)) return true;
    const cache = (this.app || this.plugin?.app)?.metadataCache?.getFileCache?.(file);
    return Boolean((cache?.tags || []).some(t => String(t?.tag || '').toLowerCase().includes(query)));
  }

  async _renderRows(reason = 'unknown') {
    const generation = ++this.rowsGeneration;
    const model = await this._getQueueModel();
    const sectionsEl = this.sectionsEl;
    if (!sectionsEl || generation !== this.rowsGeneration || sectionsEl.isConnected === false) return;
    sectionsEl.empty?.();

    const filtered = (model?.items || []).filter(item => this._matchesFilter(item));
    const dueTotal = filtered.filter(item => item.isDue !== false).length;
    if (this.totalBadgeEl) this.totalBadgeEl.setText?.(String(dueTotal));

    const groups = groupQueueItems(filtered, { groupBy: this.groupBy });
    if (!groups.length) {
      sectionsEl.createDiv({ cls: 'mf-q-empty', text: this.filter ? '没有匹配项' : '今日已清空' });
      return;
    }

    for (const group of groups) {
      const sec = sectionsEl.createDiv({ cls: 'mf-q-group' });
      const head = sec.createEl('button', {
        cls: 'mf-q-group-head',
        attr: { type: 'button' },
      });
      head.createSpan({ cls: 'mf-q-group-title', text: group.title });
      head.createSpan({ cls: 'mf-q-badge', text: String(group.dueCount) });
      head.addEventListener('click', () => {
        if (this.collapsedGroups.has(group.key)) this.collapsedGroups.delete(group.key);
        else this.collapsedGroups.add(group.key);
        void this._renderRows('toggle-group');
      });

      if (this.collapsedGroups.has(group.key)) continue;
      const limit = this.sectionLimits.get(group.key) || 100;
      for (const item of group.items.slice(0, limit)) {
        this._renderItemRow(sec, item);
      }
      if (group.items.length > limit) {
        const more = sec.createEl('button', {
          cls: 'mf-q-more',
          text: `显示更多（剩余 ${group.items.length - limit} 项）`,
          attr: { type: 'button' },
        });
        more.addEventListener('click', () => {
          this.sectionLimits.set(group.key, limit + 100);
          void this._renderRows('show-more');
        });
      }
    }
    this.plugin?._dbg?.('queue render', { reason, count: filtered.length });
  }

  _renderItemRow(container, item) {
    const file = item.file || item.tfile;
    const fm = item.fm || {};
    const rowEl = container.createDiv({ cls: 'mf-q-row' });
    const iconEl = createIcon(iconNameForType(fm.type), 14, 'mf-q-row-icon');
    if (typeof rowEl.appendChild === 'function') rowEl.appendChild(iconEl);

    rowEl.createSpan({ cls: 'mf-q-row-title', text: file?.basename || '' });

    if (item.isOverdue) {
      rowEl.createSpan({ cls: 'mf-q-row-due', text: '逾期' });
    }

    const prio = numericPriority(item);
    const prioBtn = rowEl.createEl('button', {
      cls: `mf-prio is-editable is-${priorityTone(prio)}`,
      text: `P${prio}`,
      attr: { type: 'button', title: '设置优先级' },
    });
    prioBtn.addEventListener('click', event => {
      event?.stopPropagation?.();
      event?.preventDefault?.();
      if (file && typeof this.plugin?.openPriorityDialog === 'function') {
        void this.plugin.openPriorityDialog(file);
      }
    });

    rowEl.addEventListener('click', () => {
      void this._openItem(item);
    });
  }

  async _openItem(item) {
    const file = item?.file || item?.tfile;
    if (!file) return;
    const fm = item.fm || {};
    if (fm.inline_parent && typeof this.plugin?._reviewInlineCard === 'function') {
      await this.plugin._reviewInlineCard(fm.inline_parent, fm.id);
      this._invalidateQueueModel();
      void this._renderRows('inline-review');
      return;
    }
    if (fm.type === 'card' && typeof this.plugin?.openCardReview === 'function') {
      await this.plugin.openCardReview([file.path]);
      return;
    }
    if (typeof this.plugin?.openLearningItem === 'function') {
      await this.plugin.openLearningItem({ ...item, tfile: file, fm });
    }
  }
}

module.exports = { QUEUE_VIEW_TYPE, MemoFlowQueueView, groupQueueItems };

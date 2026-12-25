'use strict';

// Minimal statistics entry for MemoFlow V1. The old heavy dashboard was
// retired; this view only shows current counts and the three core actions.

const { ItemView, Platform } = require('obsidian');
const { createDashboard } = require('../ui/dashboard.js');
const { buildModel } = require('../data/model.js');
const { normalizeVaultPath } = require('../sources/locator.js');

const VIEW_TYPE = 'memoflow-dashboard';

class MemoFlowDashboardView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.ui = null;
    this.model = null;
    this.state = { filter: 'all', query: '' };
    this.refreshTimer = null;
    this.midnightTimer = null;
    this.collectionRevision = -1;
    this.needsRender = false;
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'MemoFlow'; }
  getIcon() { return 'layout-dashboard'; }

  async onOpen() {
    this.contentEl.addClass('mf-view-host');
    this.contentEl.style.padding = '0';
    this.ui = createDashboard(this.contentEl, {
      onAction: (action, data) => this.handleAction(action, data),
      isMobile: Platform.isMobile,
    });
    this.ui.setLoading();
    this.collectionRevision = this.plugin.irCollectionRevision;
    await this.refresh({ initial: true });
    this.registerEvent(this.app.metadataCache.on('changed', () => {
      if (this.plugin.irCollectionRevision === this.collectionRevision) return;
      this.collectionRevision = this.plugin.irCollectionRevision;
      this.scheduleRefresh('metadata');
    }));
    for (const event of ['create', 'delete', 'rename']) {
      this.registerEvent(this.app.vault.on(event, () => this.scheduleRefresh(`vault-${event}`)));
    }
    this.registerEvent(this.app.workspace.on('active-leaf-change', () => {
      if (this.needsRender && this.isVisible()) this.scheduleRefresh('visible');
    }));
    this.scheduleMidnightRefresh();
  }

  async onClose() {
    if (this.refreshTimer) window.clearTimeout(this.refreshTimer);
    if (this.midnightTimer) window.clearTimeout(this.midnightTimer);
    this.refreshTimer = null;
    this.midnightTimer = null;
    if (this.ui) { this.ui.destroy(); this.ui = null; }
  }

  isVisible() {
    const el = this.containerEl;
    if (!el || !el.isConnected) return false;
    return el.offsetParent !== null || (typeof el.getClientRects === 'function' && el.getClientRects().length > 0);
  }

  scheduleRefresh(reason) {
    if (!this.isVisible() && reason !== 'initial') { this.needsRender = true; return; }
    this.needsRender = false;
    if (this.refreshTimer) window.clearTimeout(this.refreshTimer);
    this.refreshTimer = window.setTimeout(() => { this.refreshTimer = null; this.refresh(); }, 250);
  }

  scheduleMidnightRefresh() {
    if (this.midnightTimer) window.clearTimeout(this.midnightTimer);
    const now = new Date();
    const next = new Date(now.getTime());
    next.setHours(24, 0, 0, 100);
    this.midnightTimer = window.setTimeout(() => {
      this.midnightTimer = null;
      this.refresh();
      this.scheduleMidnightRefresh();
    }, Math.max(1000, next.getTime() - now.getTime()));
  }

  async refresh({ initial = false } = {}) {
    if (!this.ui) return;
    this.needsRender = false;
    if (initial) this.ui.setLoading();
    try {
      const model = await buildModel({ plugin: this.plugin, isMobile: Platform.isMobile });
      this.model = model;
      this.ui.update(model, this.state);
    } catch (error) {
      console.error('[MemoFlow] failed to build dashboard model', error);
      this.ui.setError(error && error.message ? error.message : '无法读取增量阅读数据。');
    }
  }

  async handleAction(action, data = {}) {
    switch (action) {
      case 'filter':
        this.state.filter = data.filter || 'all';
        if (this.model && this.ui) this.ui.updateLists(this.model, this.state);
        return;
      case 'refresh':
        await this.refresh();
        return;
      case 'start':
        if (typeof this.plugin.startLearning === 'function') await this.plugin.startLearning();
        return;
      case 'card-review':
        if (typeof this.plugin.openCardReview === 'function') await this.plugin.openCardReview();
        return;
      case 'queue':
        if (typeof this.plugin._activateQueueView === 'function') await this.plugin._activateQueueView();
        return;
      case 'guide':
        if (typeof this.plugin.openUserGuide === 'function') this.plugin.openUserGuide();
        return;
      case 'open':
        await this.openPath(data.path);
        return;
      case 'open-note':
        await this.openNote(data.path);
        return;
      case 'open-pdf':
        await this.openPdf(data.path);
        return;
      default:
        return;
    }
  }

  findQueueItem(path) {
    if (!this.model || !path) return null;
    const pools = [
      this.model.queue || [],
      this.model.recent || [],
      this.model.sources || [],
    ];
    for (const pool of pools) {
      const found = pool.find(item => item.path === path);
      if (found) return found;
    }
    return null;
  }

  findRow(path) {
    if (!path) return null;
    return (this.plugin.getIRRows() || []).find(row => row.tfile && row.tfile.path === path) || null;
  }

  _resolveSourceId(path) {
    const item = this.findQueueItem(path);
    if (item?.fm?.mf_id) return item.fm.mf_id;
    const row = this.findRow(path);
    if (row?.fm?.mf_id) return row.fm.mf_id;
    return null;
  }

  async openPath(path) {
    const clean = normalizeVaultPath(path);
    if (!clean) return;
    if (typeof this.plugin.openSourceEntry === 'function') {
      const res = await this.plugin.openSourceEntry({
        sourceId: this._resolveSourceId(clean),
        notePath: clean,
        preferNoteShell: false,
      });
      if (res && !res.ok) new Notice(res.message || '找不到对应笔记。');
      return;
    }
    const item = this.findQueueItem(clean);
    if (item && item.tfile && item.fm && typeof this.plugin.openLearningItem === 'function') {
      await this.plugin.openLearningItem({ tfile: item.tfile, fm: item.fm });
      return;
    }
    const row = this.findRow(clean);
    if (row && typeof this.plugin.openLearningItem === 'function') {
      await this.plugin.openLearningItem(row);
      return;
    }
    await this.openNote(clean);
  }

  async openNote(path) {
    const clean = normalizeVaultPath(path);
    if (!clean) return;
    if (typeof this.plugin.openSourceEntry === 'function') {
      const res = await this.plugin.openSourceEntry({
        sourceId: this._resolveSourceId(clean),
        notePath: clean,
        preferNoteShell: true,
      });
      if (res && !res.ok) new Notice(res.message || '找不到对应笔记。');
      return;
    }
    const file = this.app.vault.getAbstractFileByPath(clean);
    if (!file) {
      new Notice('找不到对应笔记。');
      return;
    }
    const leaf = this.app.workspace.getLeaf(false);
    await leaf.openFile(file);
  }

  async openPdf(path) {
    const clean = normalizeVaultPath(path);
    if (!clean) return;
    if (typeof this.plugin.openSourceEntry === 'function') {
      const res = await this.plugin.openSourceEntry({
        sourceId: this._resolveSourceId(clean),
        notePath: clean,
        preferNoteShell: false,
      });
      if (res && !res.ok) new Notice(res.message || '找不到对应来源笔记。');
      return;
    }
    const file = this.app.vault.getAbstractFileByPath(clean);
    if (!file) {
      new Notice('找不到对应来源笔记。');
      return;
    }
    if (typeof this.plugin.openPdfForSource === 'function') {
      await this.plugin.openPdfForSource(file);
      return;
    }
    await this.openNote(clean);
    if (typeof this.plugin.openPdf === 'function') await this.plugin.openPdf();
  }

  scrollToSection(section) {
    if (section === 'analytics' && this.ui) this.ui.scrollToAnalytics();
  }

  scrollToSection() {}
}

module.exports = { VIEW_TYPE, MemoFlowDashboardView };

'use strict';

const { Platform, Notice, MarkdownView, TFile } = require('obsidian');
const BasePlugin = require('../main.js');
const dateCore = require('../date-core.js');
const treeCore = require('../tree-core.js');
const extractCore = require('./data/extract.js');
const pdfPage = require('./data/pdf-page.js');
const pdfHighlight = require('./data/pdf-highlight.js');
const pdfRegion = require('./data/pdf-region.js');
const pdfToc = require('./data/pdf-toc.js');
const { VIEW_TYPE, MemoFlowDashboardView } = require('./views/dashboard-view.js');
const { REVIEW_VIEW_TYPE, MemoFlowReviewView } = require('./views/review-view.js');
const { MemoFlowSettingTab } = require('./views/settings-tab.js');
const { MemoFlowCardModal } = require('./views/card-modal.js');
const { MemoFlowPriorityModal } = require('./views/priority-modal.js');
const { MemoFlowOverloadModal } = require('./views/overload-modal.js');
const { MemoFlowUserGuideModal } = require('./views/user-guide-modal.js');
const { ExtractOpenModal } = require('./views/extract-open-modal.js');
const { PdfTocSplitModal } = require('./views/pdf-toc-modal.js');
const { MemoFlowFilePickerModal } = require('./views/file-picker-modal.js');
const { EPUB_VIEW_TYPE, MemoFlowEpubView } = require('./views/epub-view.js');
const { createDefaultSourceRegistry, locator: sourceLocator } = require('./sources/index.js');
const htmlImport = require('./data/html-import.js');
const epubReader = require('./data/epub-reader.js');
const conceptCore = require('./data/concept.js');
const batchOps = require('./data/batch-ops.js');
const neuralReview = require('./data/neural-review.js');
const durationCalibration = require('./data/duration-calibration.js');
const vaultMigration = require('./data/vault-migration.js');
const { EntityIdentityIndex, createIdentityIndexBridge } = require('./data/identity-index.js');
const fsrs = require('./fsrs/index.js');
const { createCardSchedulerRegistry } = require('./cards/index.js');
const { SpreadPriorityModal } = require('./views/spread-priority-modal.js');
const { MigrationWizardModal } = require('./views/migration-wizard-modal.js');
const { RefinePreviewModal } = require('./views/refine-modal.js');
const { RefineHistoryModal, formatTime } = require('./views/refine-history-modal.js');
const { RefineRestoreModal } = require('./views/refine-restore-modal.js');
const { buildHistoryView } = require('./data/refine-history-read.js');
const { assertCurrentTrustedState } = require('./data/refine-history.js');
const { RefineHistoryStore } = require('./data/refine-store.js');
const { RefineEditorController } = require('./data/refine-editor.js');
const { ConfirmActionModal } = require('./views/confirm-modal.js');
const priorityCore = require('./data/priority.js');
const cardCore = require('./data/card.js');
const quickClozeCore = require('./data/quick-cloze.js');
const { COMMAND_NAMES, MENU_LABELS } = require('./i18n/zh.js');
const { resolveMobilePdfTarget } = require('./platform/pdf.js');
const { attachObsidianInterop } = require('./integration/obsidian-interop-wiring.js');
const { attachSuperMemoWiring } = require('./integration/supermemo-wiring.js');
const { createAnalyticsService } = require('./analytics/dashboard-adapter.js');

const READER_TYPES = new Set(['source', 'extract', 'card']);

class MemoFlowPlugin extends BasePlugin {
  async onload() {
    await super.onload();
    this._pdfHighlightObservers = new Map();
    this._pdfHighlightTimers = new Map();
    this._pdfPageSaveTimers = new Map();
    this._pdfEventBusCleanups = new Map();
    this._epubPageSaveTimers = new Map();
    this._activePdfCropCleanup = null;
    this._activeTopicSession = null;
    this.identityIndex = new EntityIdentityIndex();
    this._identityBridge = createIdentityIndexBridge({ app: this.app, plugin: this, index: this.identityIndex });
    this.applyUiTheme();
    this.addSettingTab(new MemoFlowSettingTab(this.app, this));

    this.registerView(VIEW_TYPE, leaf => new MemoFlowDashboardView(leaf, this));
    this.registerView(REVIEW_VIEW_TYPE, leaf => new MemoFlowReviewView(leaf, this));
    this.registerView(EPUB_VIEW_TYPE, leaf => new MemoFlowEpubView(leaf, this));
    this._obsidianInterop = attachObsidianInterop(this);
    this._superMemoWiring = attachSuperMemoWiring(this);
    this.getAnalyticsService();
    this.getCardSchedulerRegistry();
    this.addRibbonIcon('layout-dashboard', 'MemoFlow：学习面板', () => this.openMemoFlow());
    this.addCommand({
      id: 'open-memoflow',
      name: '打开 MemoFlow 学习面板',
      callback: () => this.openMemoFlow(),
    });
    this.addCommand({
      id: 'memoflow-reading-actions',
      name: '当前阅读操作…',
      callback: () => this.openReadingActionMenu(),
    });
    this.addCommand({
      id: 'memoflow-timestamp-extract',
      name: '生成时间戳摘录（选中 / 剪贴板）',
      callback: () => this.createTimestampExtract({ fromSelection: true, open: !this._isSilentExtractEnabled() }),
    });
    this.addCommand({
      id: 'memoflow-create-card',
      name: '从当前摘录制卡',
      callback: () => this.openCardDialog(),
    });
    this.addCommand({
      id: 'memoflow-quick-cloze',
      name: '原地一键挖空制卡（选中词句）',
      callback: () => this.quickCloze(),
    });
    this.addCommand({
      id: 'memoflow-unified-review',
      name: '开始学习',
      callback: () => this.startLearning(),
    });
    this.addCommand({
      id: 'memoflow-card-review',
      name: '卡片复习',
      callback: () => this.openCardReview(),
    });
    this.addCommand({
      id: 'memoflow-clipboard-extract',
      name: '从剪贴板生成摘录',
      callback: () => this.clipboardExtract(),
    });
    this.addCommand({
      id: 'memoflow-pdf-selection-extract',
      name: '从 PDF 选区生成摘录并高亮',
      callback: () => this.extractPdfSelection(),
    });
    this.addCommand({
      id: 'memoflow-pdf-region-extract',
      name: '从 PDF 框选区域截图摘录',
      callback: () => this.startPdfRegionExtract(),
    });
    this.addCommand({
      id: 'memoflow-split-pdf-toc',
      name: '从 PDF 目录自动拆章',
      callback: () => this.splitPdfByToc(),
    });
    this.addCommand({
      id: 'memoflow-import-local-html',
      name: '导入本地 HTML 文件为阅读来源',
      callback: () => this.importLocalHtml(),
    });
    this.addCommand({
      id: 'memoflow-import-epub',
      name: '导入本地 EPUB 电子书为阅读来源',
      callback: () => this.importLocalEpub(),
    });
    this.addCommand({
      id: 'memoflow-open-epub',
      name: '打开当前来源的 EPUB 阅读器',
      callback: () => this.openEpub(),
    });
    this.addCommand({
      id: 'memoflow-open-source-note-shell',
      name: '打开当前来源的 Markdown 笔记壳',
      callback: () => this.openActiveSourceNoteShell?.(),
    });
    this.addCommand({
      id: 'memoflow-neural-review',
      name: '开始双链联想复习（Neural Review）',
      callback: () => this.startNeuralReview(),
    });
    this.addCommand({
      id: 'memoflow-spread-priority',
      name: '分支优先级重分布（Spread Priority）',
      callback: () => this.openSpreadPriorityDialog(),
    });
    this.addCommand({
      id: 'memoflow-concept-study',
      name: '按当前 Concept 概念专注学习',
      callback: () => this.startConceptStudy(),
    });
    this.addCommand({
      id: 'memoflow-calibration-report',
      name: '查看真实耗时与预算校准建议',
      callback: () => this.showCalibrationReport(),
    });
    this.addCommand({
      id: 'memoflow-import-sr-fsrs',
      name: '导入已有 SR 卡片进度到内置 FSRS',
      callback: () => this.importSrProgressToFsrs(),
    });
    this.addCommand({
      id: 'memoflow-review-leeches',
      name: '查看顽固错题（Leech）清单',
      callback: () => this.openLeechReview(),
    });
    this.addCommand({
      id: 'memoflow-migration-wizard',
      name: '旧库迁移向导（预览 / 备份 / 回滚）',
      callback: () => this.openMigrationWizard(),
    });
    this.addCommand({
      id: 'memoflow-refine-extract',
      name: '原位精简当前摘录',
      callback: () => this._getRefineController().refineActive(),
    });
    this.addCommand({
      id: 'memoflow-restore-refine',
      name: '恢复上次精简',
      callback: () => this._getRefineController().restoreActive(),
    });
    this.addCommand({
      id: 'memoflow-refine-history',
      name: '查看精简历史',
      callback: () => this.openRefineHistory(),
    });
    this.addCommand({
      id: 'memoflow-undo-mercy',
      name: '撤销上次过载处理（Mercy）',
      callback: () => this.undoLastMercy(),
    });

    this._applyChineseCommandNames();

    this.registerEvent(this.app.workspace.on('file-open', () => this._syncReadingSurface()));
    this.registerEvent(this.app.workspace.on('active-leaf-change', () => this._syncReadingSurface()));
    this.registerEvent(this.app.workspace.on('layout-change', () => this._syncReadingSurface()));
    if (typeof this.app.metadataCache?.on === 'function') {
      this.registerEvent(this.app.metadataCache.on('changed', file => {
        this._identityBridge?.onMetadataChanged(file);
        this._schedulePdfHighlightSync();
      }));
    }
    if (typeof this.app.vault?.on === 'function') {
      this.registerEvent(this.app.vault.on('delete', file => {
        this._identityBridge?.onDelete(file);
        this._schedulePdfHighlightSync();
      }));
      this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
        this._identityBridge?.onRename(file, oldPath);
        this._schedulePdfHighlightSync();
      }));
    }
    this.app.workspace.onLayoutReady(() => {
      this._identityBridge?.syncFromRows();
      this._syncReadingSurface();
    });
  }

  getAnalyticsService() {
    if (!this._analyticsService) {
      const vaultAdapter = this.app?.vault?.adapter
        && typeof this.app.vault.adapter.read === 'function'
        && typeof this.app.vault.adapter.write === 'function'
        ? this.app.vault.adapter
        : null;
      const plugin = this;
      const cardStateStore = {
        async getCardState(cardId) {
          const store = plugin._ensureFsrsStore();
          const val = store[cardId];
          return val == null ? null : JSON.parse(JSON.stringify(val));
        },
        async setCardState(cardId, state) {
          const store = plugin._ensureFsrsStore();
          if (state == null) delete store[cardId];
          else store[cardId] = JSON.parse(JSON.stringify(state));
        },
        async deleteCardState(cardId) {
          const store = plugin._ensureFsrsStore();
          delete store[cardId];
        },
      };
      this._analyticsService = createAnalyticsService({
        vaultAdapter,
        cardStateStore,
        leechThreshold: this.settings?.cards?.leech_threshold ?? 8,
        desiredRetention: this.settings?.cards?.desired_retention ?? 0.9,
      });
    }
    return this._analyticsService;
  }

  async flushAnalyticsEvents() {
    const svc = this._analyticsService;
    if (svc?.eventStore && typeof svc.eventStore.flush === 'function') {
      await svc.eventStore.flush();
    }
  }

  _resolveCardFileForProjection({ file = null, filePath = null, noteId = null } = {}) {
    if (file) return file;
    const candidatePath = filePath
      || (noteId && typeof this.identityIndex?.getPath === 'function' ? this.identityIndex.getPath(noteId) : null);
    if (!candidatePath) return null;
    if (typeof this._fileByPath === 'function') {
      const found = this._fileByPath(candidatePath);
      if (found) return found;
    }
    return this.app?.vault?.getAbstractFileByPath?.(candidatePath) || null;
  }

  _triggerCardNoteProjectionAsync(target = {}) {
    if (typeof this.syncCardNoteProjection !== 'function') return;
    const file = this._resolveCardFileForProjection(target);
    if (!file) return;
    Promise.resolve(this.syncCardNoteProjection(file)).catch(error => {
      console.warn('[MemoFlow] async card note projection sync failed', error);
    });
  }

  getCardSchedulerRegistry() {
    if (!this._cardSchedulerRegistry) {
      this._cardSchedulerRegistry = createCardSchedulerRegistry({ plugin: this });
      // Agent 2 <-> Agent 4: persist card review/forget events into sharded JSONL log (never data.json).
      const analyticsHook = this.getAnalyticsService().createCardReviewHook();
      this._cardSchedulerRegistry.onReviewEvent(event => {
        Promise.resolve(analyticsHook(event)).catch(error => {
          console.warn('[MemoFlow] review event log write failed', error);
        });
        // Agent 2 <-> Agent 3: async one-way projection of 6 card summary properties (non-blocking).
        this._triggerCardNoteProjectionAsync({
          filePath: event?.filePath || null,
          noteId: event?.noteId || null,
        });
      });
    }
    return this._cardSchedulerRegistry;
  }

  getCardParseDiagnostics(filePath = null) {
    const builtin = this.getCardSchedulerRegistry().get('builtin-fsrs');
    return typeof builtin?.getParseDiagnostics === 'function'
      ? builtin.getParseDiagnostics(filePath)
      : [];
  }

  getActiveCardScheduler() {
    return this.getCardSchedulerRegistry().getActive();
  }

  onCardReviewEvent(listener) {
    return this.getCardSchedulerRegistry().onReviewEvent(listener);
  }

  isSpacedRepetitionReady() {
    return this.getCardSchedulerRegistry().get('spaced-repetition').isReady();
  }

  _notifyCardSchedulerUnavailable(s) {
    new Notice(s?.id === 'spaced-repetition'
      ? '需要先安装并启用 Spaced Repetition 才能复习卡片。'
      : '当前闪卡调度引擎尚未就绪，请检查设置。');
  }

  reviewCards() {
    const scheduler = this.getActiveCardScheduler();
    if (!scheduler || !scheduler.isReady()) {
      this._notifyCardSchedulerUnavailable(scheduler);
      return;
    }
    if (scheduler.getCapabilities().supportsDirectReview) {
      return this.openCardReview();
    }
    return super.reviewCards();
  }

  async reviewCardsInNote(file = this.app.workspace.getActiveFile()) {
    const scheduler = this.getActiveCardScheduler();
    if (!scheduler || !scheduler.isReady()) {
      this._notifyCardSchedulerUnavailable(scheduler);
      return;
    }
    if (scheduler.getCapabilities().supportsDirectReview) {
      if (!file) {
        new Notice('请先打开一张卡片笔记。');
        return;
      }
      await this._openReviewView('cards', [file.path]);
      return;
    }
    return super.reviewCardsInNote(file);
  }

  _applyChineseCommandNames() {
    const prefix = `${this.manifest.id}:`;
    const commands = this.app.commands?.commands;
    if (!commands) return;
    for (const [id, name] of Object.entries(COMMAND_NAMES)) {
      const command = commands[`${prefix}${id}`];
      if (command) command.name = name;
    }
    // Commands registered via addCommand() carry a "MemoFlow: " prefix; strip
    // it so the palette is consistent with the renamed upstream commands.
    for (const [id, command] of Object.entries(commands)) {
      if (!id.startsWith(prefix) || !command) continue;
      command.name = String(command.name || '').replace(/^MemoFlow:\s*/, '');
    }
  }

  captureOrCreate() {
    return this._runActionMenu(MENU_LABELS.captureTitle, [
      { label: MENU_LABELS.capture[0], run: () => this.newSource() },
      { label: MENU_LABELS.capture[1], run: () => this.importClipping() },
      { label: '导入本地 HTML 网页', run: () => this.importLocalHtml() },
      { label: '导入本地 EPUB 电子书', run: () => this.importLocalEpub() },
      { label: MENU_LABELS.capture[2], run: () => this.extractClipboard() },
      { label: MENU_LABELS.capture[3], run: () => this.flashcardImageName() },
      { label: MENU_LABELS.capture[4], run: () => this.imageExtractClipboard() },
      { label: MENU_LABELS.capture[5], run: () => this.occlusionCreate() },
    ]);
  }

  currentElementActions() {
    return this._runActionMenu(MENU_LABELS.currentTitle, [
      { label: MENU_LABELS.current[0], run: () => this.markDone() },
      { label: MENU_LABELS.current[1], run: () => this.resetCurrent() },
      { label: MENU_LABELS.current[2], run: () => this.dismiss() },
      { label: MENU_LABELS.current[3], run: () => this.postpone() },
      { label: MENU_LABELS.current[4], run: () => this.schedule() },
      { label: MENU_LABELS.current[5], run: () => this.setPriority() },
      { label: MENU_LABELS.current[6], run: () => this.boost() },
      { label: MENU_LABELS.current[7], run: () => this.openParent() },
      { label: MENU_LABELS.current[9], run: () => this.toggleReadPoint() },
      { label: MENU_LABELS.current[10], run: () => this.jumpToReadPoint() },
      { label: MENU_LABELS.current[11], run: () => this.addCheckpoint() },
    ]);
  }

  openToolkitView() {
    return this._runActionMenu(MENU_LABELS.toolkitTitle, [
      { label: MENU_LABELS.toolkit[0], run: () => this.openDashboard() },
      { label: MENU_LABELS.toolkit[1], run: () => this.openDashboard('stats') },
      { label: MENU_LABELS.toolkit[2], run: () => this._activateQueueView() },
      { label: MENU_LABELS.toolkit[3], run: () => this._activateKnowledgeTree() },
      { label: MENU_LABELS.toolkit[4], run: () => this._activateKnowledgeTreeSidebar() },
      { label: MENU_LABELS.toolkit[5], run: () => this.openUserGuide() },
    ]);
  }

  advancedTools() {
    return this._runActionMenu(MENU_LABELS.advancedTitle, [
      { label: '恢复当前主题（重新激活）…', run: () => this.reactivateCurrent() },
      { label: MENU_LABELS.advanced[0], run: () => this.subsetReview() },
      { label: '开始双链联想复习（Neural Review）', run: () => this.startNeuralReview() },
      { label: '按当前 Concept 概念专注学习', run: () => this.startConceptStudy() },
      { label: '分支优先级重分布（Spread Priority）', run: () => this.openSpreadPriorityDialog() },
      { label: '查看真实耗时与预算校准建议', run: () => this.showCalibrationReport() },
      { label: '导入已有 SR 卡片进度到内置 FSRS', run: () => this.importSrProgressToFsrs() },
      { label: '查看顽固错题（Leech）清单', run: () => this.openLeechReview() },
      { label: '旧库迁移向导（预览 / 备份 / 回滚）', run: () => this.openMigrationWizard() },
      { label: MENU_LABELS.advanced[1], run: () => this.mercy() },
      { label: '撤销上次过载处理（Mercy）', run: () => this.undoLastMercy() },
      { label: MENU_LABELS.advanced[2], run: () => this.postponeSubtree() },
      { label: MENU_LABELS.advanced[3], run: () => this.splitArticle() },
      { label: MENU_LABELS.advanced[4], run: () => this.splitBook() },
      { label: '从 PDF 目录自动拆章', run: () => this.splitPdfByToc() },
      { label: MENU_LABELS.advanced[5], run: async () => { await this.createCategory(); this._refreshTreeViews(); } },
      { label: MENU_LABELS.advanced[6], run: async () => { await this.reparentActive(); this._refreshTreeViews(); } },
      { label: MENU_LABELS.advanced[7], run: () => this.seedInlineCards() },
      { label: MENU_LABELS.advanced[8], run: () => this.migrateLegacyCards() },
      { label: MENU_LABELS.advanced[9], run: () => this.performanceDiagnostics() },
    ]);
  }

  applyUiTheme(theme = this.settings?.misc?.ui_theme) {
    const resolved = theme === 'paper-ink' ? 'paper-ink' : 'typora-github';
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList?.toggle?.('mf-theme-paper-ink', resolved === 'paper-ink');
      if (document.body.dataset) document.body.dataset.mfTheme = resolved;
    }
    return resolved;
  }

  _refreshExcerptViews() {
    if (typeof super._refreshExcerptViews === 'function') super._refreshExcerptViews();
    this._syncPdfHighlights();
  }

  async onunload() {
    this._cancelPdfRegionCrop?.();
    if (this._pdfPageSaveTimers) {
      for (const timer of this._pdfPageSaveTimers.values()) {
        if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
          window.clearTimeout(timer);
        }
      }
      this._pdfPageSaveTimers.clear();
    }
    if (this._pdfEventBusCleanups) {
      for (const cleanup of this._pdfEventBusCleanups.values()) {
        try { cleanup?.(); } catch { /* ignore cleanup error */ }
      }
      this._pdfEventBusCleanups.clear();
    }
    if (this._pdfHighlightTimers) {
      for (const timer of this._pdfHighlightTimers.values()) {
        if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
          window.clearTimeout(timer);
        }
      }
      this._pdfHighlightTimers.clear();
    }
    if (this._pdfHighlightObservers) {
      for (const observer of this._pdfHighlightObservers.values()) {
        observer?.disconnect?.();
      }
      this._pdfHighlightObservers.clear();
    }
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList?.remove?.('mf-theme-paper-ink');
      if (document.body.dataset) delete document.body.dataset.mfTheme;
    }
    if (this._epubPageSaveTimers) {
      for (const timer of this._epubPageSaveTimers.values()) {
        if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
          window.clearTimeout(timer);
        }
      }
      this._epubPageSaveTimers.clear();
    }
    this.app.workspace.detachLeavesOfType(REVIEW_VIEW_TYPE);
    this.app.workspace.detachLeavesOfType(EPUB_VIEW_TYPE);
    this._closeReadingPopover?.();
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view;
      if (view?.__mfReadingAction) {
        view.__mfReadingAction.remove?.();
        view.__mfReadingAction = null;
      }
      view?.contentEl?.querySelector(':scope > .mf-reading-bar')?.remove();
    }
    for (const leaf of this.app.workspace.getLeavesOfType?.('pdf') || []) {
      const contentEl = leaf.view?.contentEl;
      contentEl?.querySelector(':scope > .mf-pdf-bar')?.remove();
      for (const layer of Array.from(contentEl?.querySelectorAll?.('.mf-pdf-hl-layer') || [])) {
        layer.remove?.();
      }
    }
    this._obsidianInterop?.dispose?.();
    if (typeof super.onunload === 'function') await super.onunload();
  }

  async openMemoFlow() {
    let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = this.app.workspace.getLeaf('tab');
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
    return leaf;
  }

  // Upstream commands and menus call this method; route them to the new page.
  async openDashboard(section = null) {
    const leaf = await this.openMemoFlow();
    if (section === 'stats' && leaf?.view?.scrollToSection) {
      leaf.view.scrollToSection('analytics');
    }
  }

  _getSourceRegistry() {
    if (!this._sourceRegistry) {
      this._sourceRegistry = createDefaultSourceRegistry();
    }
    return this._sourceRegistry;
  }

  _sourceAdapterContext(extra = {}) {
    return {
      plugin: this,
      getVaultFile: path => this._fileByPath(path),
      ...extra,
    };
  }

  _pdfFileForSource(fm) {
    if (!fm) return null;
    for (const raw of [fm.pdf_vault_path, fm.pdf_path]) {
      if (!raw) continue;
      const clean = sourceLocator.cleanVaultPath(raw);
      const file = this.app.vault.getAbstractFileByPath(clean);
      if (file instanceof TFile && file.extension === 'pdf') return file;
    }
    return null;
  }

  _findSourceForPdf(pdfFile) {
    if (!pdfFile || pdfFile.extension !== 'pdf') return null;
    const rows = typeof this.getIRRows === 'function' ? this.getIRRows() : [];
    return this._getSourceRegistry().findSourceRowForFile(
      pdfFile,
      rows,
      this._sourceAdapterContext({
        getVaultFile: path => {
          const f = this._fileByPath(path);
          return f instanceof TFile ? f : null;
        },
      }),
    );
  }

  async openPdf() {
    const active = this.app.workspace.getActiveFile();
    if (active?.extension === 'pdf') {
      const source = this._findSourceForPdf(active);
      if (source) return this.openPdfForSource(source.tfile);
      new Notice('没有来源笔记链接到这个 PDF。');
      return;
    }
    if (active?.extension === 'md') return this.openPdfForSource(active);
    new Notice('请先打开来源笔记或对应的 PDF。');
  }

  async openPdfForSource(file) {
    if (!file) return;
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    if (!fm || fm.type !== 'source') {
      new Notice('当前文件不是 Incremental Reading 来源笔记。');
      return;
    }
    const pdf = this._pdfFileForSource(fm);
    if (!pdf) {
      new Notice('Obsidian 原生 PDF 阅读器需要 Vault 内 PDF；请设置 pdf_vault_path。');
      return;
    }
    const page = Math.max(1, Number(fm.read_point) || 1);
    try {
      await this.app.workspace.openLinkText(`${pdf.path}#page=${page}`, file.path, false);
    } catch (error) {
      console.error('[MemoFlow] could not open native PDF', error);
      new Notice(`打开 PDF 失败：${error.message || '未知错误'}。确认 PDF 仍在 Vault 内，或检查 pdf_vault_path。`, 7000);
    }
  }

  // A restored sidebar leaf can outlive a plugin reload and be materialised as
  // a generic markdown view. Upstream assumes every ir-queue-view leaf is an
  // IRQueueView; guard that so session navigation is not blocked by a stale
  // layout entry.
  _flushDeferredCollectionRenders() {
    // Same intent as upstream, but every leaf is checked before calling its
    // view method. A restored sidebar leaf can be a generic view after a
    // plugin reload, and upstream's unguarded call would abort session
    // navigation before the first note opens.
    for (const leaf of this.app.workspace.getLeavesOfType('ir-queue-view')) {
      const view = leaf.view;
      if (view?.needsRowsRender && typeof view._scheduleRowsRender === 'function') {
        view._scheduleRowsRender('grade-complete');
      }
    }
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      const view = leaf.view;
      if (view?.needsRender && typeof view.scheduleRefresh === 'function') {
        view.scheduleRefresh('grade-complete');
      }
    }
    for (const type of ['ir-tree-view', 'ir-tree-sidebar']) {
      for (const leaf of this.app.workspace.getLeavesOfType(type)) {
        const view = leaf.view;
        if (view?.needsRender && typeof view._requestBodyRender === 'function') view._requestBodyRender();
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Reading session bar / header action
  // ---------------------------------------------------------------------------

  _todayKey() {
    return dateCore.formatDate(new Date(), dateCore.normalizeDateFormat(this.settings?.misc?.date_format));
  }

  _sessionInfo(path) {
    const session = this.settings?.session;
    if (!session || session.date !== this._todayKey() || !Array.isArray(session.paths)) return null;
    const index = session.paths.indexOf(path);
    if (index < 0) return null;
    const file = this._fileByPath(path);
    const fm = file ? this.app.metadataCache.getFileCache(file)?.frontmatter : null;
    return {
      index: index + 1,
      total: session.paths.length,
      type: session.types?.[path] || fm?.type || '',
    };
  }

  _fileByPath(path) {
    const clean = sourceLocator.normalizeVaultPath(path);
    return clean ? this.app.vault.getAbstractFileByPath(clean) : null;
  }

  _nextSessionTarget(currentPath) {
    const session = this.settings?.session;
    if (!session || session.date !== this._todayKey() || !Array.isArray(session.paths)) return null;
    const index = session.paths.indexOf(currentPath);
    if (index < 0) return null;
    for (let i = index + 1; i < session.paths.length; i++) {
      const path = session.paths[i];
      const file = this._fileByPath(path);
      if (!(file instanceof TFile)) continue;
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      return {
        file,
        type: session.types?.[path] || fm?.type || 'source',
        readPoint: Number(session.readPoints?.[path]) || Number(fm?.read_point_line) || 0,
      };
    }
    return null;
  }

  async _activateReadingFile(file) {
    const leaf = this.app.workspace.getLeavesOfType('markdown')
      .find(candidate => candidate.view?.file?.path === file.path);
    if (leaf) {
      if (typeof this.app.workspace.setActiveLeaf === 'function') {
        this.app.workspace.setActiveLeaf(leaf, { focus: true });
      }
      await new Promise(resolve => window.setTimeout(resolve, 0));
      return;
    }
    await this.app.workspace.getLeaf(false).openFile(file);
    await new Promise(resolve => window.setTimeout(resolve, 0));
  }

  async _openLearningFile(file, type, readPointLine = 0) {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    if (fm?.type === 'source') {
      const ctx = this._sourceAdapterContext({ sourceFile: file });
      const adapter = this._getSourceRegistry().resolveForFrontmatter(fm, ctx);
      if (adapter && adapter.kind !== 'md' && typeof adapter.openSource === 'function') {
        await adapter.openSource(file, fm, ctx);
        return;
      }
    }
    const result = await super._openLearningFile(file, type, readPointLine);
    await new Promise(resolve => window.setTimeout(resolve, 0));
    const leaf = this.app.workspace.getLeavesOfType('markdown')
      .find(candidate => candidate.view?.file?.path === file.path);
    if (leaf) {
      if (typeof this.app.workspace.setActiveLeaf === 'function') {
        this.app.workspace.setActiveLeaf(leaf, { focus: true });
      }
      this.app.workspace.revealLeaf(leaf);
    }
    return result;
  }

  async _openNextSessionTarget(target) {
    if (!target) {
      new Notice('今日队列已清空。');
      return;
    }
    if (typeof this._openLearningFile === 'function') {
      await this._openLearningFile(target.file, target.type, target.readPoint);
    }
  }

  // Legacy body kept verbatim: the reading bar / popover historically wrote
  // next_review + interval with its own wording. The menu used a different
  // writer, so each surface keeps its own legacy path behind the host entry.
  async _postponeReadingFileLegacy(file, days) {
    const fmt = dateCore.normalizeDateFormat(this.settings?.misc?.date_format);
    const base = new Date();
    base.setHours(0, 0, 0, 0);
    base.setDate(base.getDate() + days);
    const next = dateCore.formatDate(base, fmt);
    await this.app.fileManager.processFrontMatter(file, fmWriter => {
      fmWriter.next_review = next;
      fmWriter.interval = days;
    });
    new Notice(`已延后 ${days} 天 · 下次：${next}`);
  }

  async _postponeReadingFile(file, days) {
    return this.postponeFile(file, days, { legacy: () => this._postponeReadingFileLegacy(file, days) });
  }

  _confirmDestructive(title, body, confirmText = '确认') {
    return new Promise(resolve => {
      new ConfirmActionModal(this.app, {
        title,
        body,
        confirmText,
        onConfirm: () => resolve(true),
        onCancel: () => resolve(false),
      }).open();
    });
  }

  async _runReadingAction(action, file, data = {}) {
    if (!file) return;
    if (this.app.workspace.getActiveFile()?.extension !== 'pdf') {
      await this._activateReadingFile(file);
    }
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    if (!fm || !READER_TYPES.has(fm.type)) {
      new Notice('当前笔记不是 Incremental Reading 阅读项。');
      return;
    }
    const next = this._nextSessionTarget(file.path);
    try {
      switch (action) {
        case 'start-session':
          await this.buildSessionQueue({ openFirst: true });
          return;
        case 'review-card':
          if (fm.type === 'card') {
            if (typeof this.reviewCardsInNote === 'function') await this.reviewCardsInNote(file);
            else this._notifyCardSchedulerUnavailable(this.getActiveCardScheduler());
          }
          return;
        case 'create-card':
          await this.openCardDialog(file);
          return;
        case 'quick-cloze':
          await this.quickCloze(file);
          return;
        case 'refine-extract':
          if (fm.type !== 'extract') {
            new Notice('原位精简只支持 Extract。');
            return;
          }
          await this._getRefineController().refineActive();
          return;
        case 'refine-history':
          if (fm.type !== 'extract') {
            new Notice('精简历史只支持 Extract。');
            return;
          }
          await this.openRefineHistory();
          return;
        case 'clipboard-extract':
          await this.clipboardExtract(file);
          return;
        case 'pdf-selection-extract':
          await this.extractPdfSelection(file);
          return;
        case 'pdf-region-extract':
          await this.startPdfRegionExtract(file);
          return;
        case 'split-pdf-toc':
          await this.splitPdfByToc(file);
          return;
        case 'priority':
          await this.openPriorityDialog(file);
          return;
        case 'schedule':
          await this._promptManualSchedule(file);
          return;
        case 'open-pdf':
          await this.openPdfForSource(file);
          return;
        case 'grade':
        case 'complete': {
          if (fm.type === 'card') {
            const scheduler = this.getActiveCardScheduler();
            const label = scheduler?.id === 'builtin-fsrs' ? '内置 FSRS' : 'Spaced Repetition';
            new Notice(`卡片复习由${label}管理；请点击「复习此卡」或用「下一项」继续。`);
            return;
          }
          const graded = await this._gradeTopic(file, fm, this._todayKey());
          if (!graded) return;
          this._recordActiveTopicDuration(file, fm);
          await this._openNextSessionTarget(next);
          return;
        }
        case 'skip': {
          // SKIP is session-only (SPEC A5.1): move the pointer, never write
          // scheduling fields.
          if (typeof this.consumeSessionItem === 'function') await this.consumeSessionItem(file.path);
          await this._openNextSessionTarget(next);
          return;
        }
        case 'postpone': {
          const outcome = await this._postponeReadingFile(file, Math.max(1, Number(data.days) || 1));
          // Only a confirmed (or legacy-applied) postpone may leave the current
          // session topic. Conflict / uncertain / failed / no-op must keep the
          // reader on this note so the user can retry or inspect it.
          const advanced = !outcome
            || outcome.status === 'legacy'
            || outcome.status === 'applied'
            || outcome.status === 'duplicate';
          if (advanced) {
            await this.consumeSessionItem(file.path);
            await this._openNextSessionTarget(next);
          }
          return;
        }
        case 'dismiss':
          if (!(await this._confirmDestructive(
            '移出队列？',
            `「${file.basename}」会被标记为 dismissed，并从今日队列移除。笔记不会删除。`,
            '移出队列',
          ))) return;
          if (this.app.workspace.getActiveFile()?.path !== file.path) {
            await this.app.fileManager.processFrontMatter(file, fmw => { fmw.status = 'dismissed'; });
            new Notice('已移出队列。');
          } else {
            await this.dismiss();
          }
          await this.consumeSessionItem(file.path);
          await this._openNextSessionTarget(next);
          return;
        case 'mark-done':
          if (!(await this._confirmDestructive(
            '仅标记完成？',
            `「${file.basename}」会被标记为 done，并清除后续复习排期。笔记不会删除。`,
            '标记完成',
          ))) return;
          await this.markPathsDone([file.path], { confirm: false });
          await this._openNextSessionTarget(next);
          return;
        case 'dashboard':
          await this.openMemoFlow();
          return;
        default:
          return;
      }
    } catch (error) {
      console.error('[MemoFlow] reading action failed', action, error);
      new Notice(`${({ grade: '评阅推进', complete: '评阅推进', skip: '下一项', postpone: '延后', dismiss: '移出队列', 'mark-done': '标记完成', 'clipboard-extract': '剪贴摘录', 'pdf-selection-extract': '选区摘录', 'pdf-region-extract': '框选截图摘录', 'split-pdf-toc': '目录拆章', 'create-card': '制卡', 'quick-cloze': '一键挖空', 'refine-extract': '原位精简', 'refine-history': '精简历史', priority: '设置优先级', 'open-pdf': '打开 PDF' })[action] || '操作'}失败：${error.message || '未知错误'}。可重试；仍失败时打开原笔记或重载 Obsidian。`, 8000);
    } finally {
      this._syncReadingSurface();
    }
  }

  async openReadingActionMenu(event, fileOverride = null) {
    const file = fileOverride || this.app.workspace.getActiveFile();
    const fm = file ? this.app.metadataCache.getFileCache(file)?.frontmatter : null;
    if (!file || !fm || !READER_TYPES.has(fm.type)) {
      new Notice('打开一个 Incremental Reading 阅读项后再试。');
      return;
    }
    this._openReadingPopover(event, file);
  }

  _closeReadingPopover() {
    if (this._mfReadingPopover) this._mfReadingPopover.remove();
    this._mfReadingPopover = null;
    if (this._mfPopClick) document.removeEventListener('click', this._mfPopClick, true);
    if (this._mfPopKey) document.removeEventListener('keydown', this._mfPopKey, true);
    this._mfPopClick = null;
    this._mfPopKey = null;
  }

  _openReadingPopover(event, file, { delayOnly = false } = {}) {
    this._closeReadingPopover();
    const fm = file ? this.app.metadataCache.getFileCache(file)?.frontmatter : null;
    if (!file || !fm || !READER_TYPES.has(fm.type)) return;
    const session = this._sessionInfo(file.path);
    const popover = document.createElement('div');
    popover.className = 'mf-reading-popover';
    popover.setAttribute('role', 'menu');

    const add = (label, action, data = null, className = '') => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = `mf-reading-popover-item${className ? ` ${className}` : ''}`;
      item.textContent = label;
      item.addEventListener('click', clickEvent => {
        clickEvent.preventDefault();
        clickEvent.stopPropagation();
        this._closeReadingPopover();
        this._runReadingAction(action, file, data || {});
      });
      popover.appendChild(item);
    };
    const separator = () => {
      const line = document.createElement('div');
      line.className = 'mf-reading-popover-sep';
      popover.appendChild(line);
    };

    if (delayOnly) {
      add('延后 1 天', 'postpone', { days: 1 });
      add('延后 3 天', 'postpone', { days: 3 });
      add('延后 7 天', 'postpone', { days: 7 });
    } else if (fm.type === 'card') {
      if (session) add('下一项', 'skip', null, 'is-primary');
      else add('开始今日学习', 'start-session', null, 'is-primary');
      add('复习此卡', 'review-card');
      separator();
      add('打开 MemoFlow 总览', 'dashboard');
    } else {
      if (session) {
        add('评阅并下一项', 'grade', null, 'is-primary');
        add('跳过（保留在队列）', 'skip');
      } else {
        add('开始今日学习', 'start-session', null, 'is-primary');
      }
      if (this.app.workspace.getActiveFile()?.extension === 'pdf') {
        add('选区摘录并高亮', 'pdf-selection-extract');
        add('框选区域截图摘录', 'pdf-region-extract');
        add('剪贴摘录（平板兜底）', 'clipboard-extract');
        add('从 PDF 目录自动拆章', 'split-pdf-toc');
      } else {
        add('原地一键挖空制卡', 'quick-cloze');
        add('从当前摘录制卡', 'create-card');
      }
      if (fm.type === 'extract') {
        add('原位精简…', 'refine-extract');
        add('查看精简历史…', 'refine-history');
      }
      separator();
      add('设置优先级…', 'priority');
      add('手动排期…', 'schedule');
      if (fm.type === 'source' && (fm.total_pages || fm.pdf_path || fm.pdf_vault_path || fm.sioyek_path)) {
      }
      add('延后 1 天', 'postpone', { days: 1 });
      add('延后 3 天', 'postpone', { days: 3 });
      add('延后 7 天', 'postpone', { days: 7 });
      add('移出队列', 'dismiss');
      add('仅标记完成', 'mark-done');
      separator();
      add('打开 MemoFlow 总览', 'dashboard');
    }

    document.body.appendChild(popover);
    const target = event?.currentTarget || event?.target;
    const rect = target && typeof target.getBoundingClientRect === 'function' ? target.getBoundingClientRect() : null;
    const width = popover.offsetWidth || 200;
    const height = popover.offsetHeight || 0;
    const x = rect ? rect.left : Math.max(16, window.innerWidth / 2 - width / 2);
    const y = rect ? rect.bottom + 6 : 120;
    popover.style.left = `${Math.min(Math.max(8, x), window.innerWidth - width - 8)}px`;
    popover.style.top = `${Math.min(Math.max(8, y), window.innerHeight - height - 8)}px`;
    this._mfReadingPopover = popover;
    const closeOnClick = clickEvent => {
      if (!popover.contains(clickEvent.target)) this._closeReadingPopover();
    };
    const closeOnKey = keyEvent => {
      if (keyEvent.key === 'Escape') this._closeReadingPopover();
    };
    this._mfPopClick = closeOnClick;
    this._mfPopKey = closeOnKey;
    window.setTimeout(() => {
      if (!this._mfReadingPopover) return;
      document.addEventListener('click', closeOnClick, true);
      document.addEventListener('keydown', closeOnKey, true);
    }, 0);
  }

  _buildReadingBar(file, fm, info) {
    const bar = document.createElement('div');
    bar.className = 'mf-reading-bar';
    bar.dataset.path = file.path;
    bar.dataset.session = `${info.index}/${info.total}`;

    const main = document.createElement('div');
    main.className = 'mf-rb-main';
    const dot = document.createElement('span');
    dot.className = 'mf-rb-dot';
    const label = document.createElement('span');
    label.className = 'mf-rb-label';
    label.textContent = info.standalone ? '独立阅读' : `今日队列 · ${info.index} / ${info.total}`;
    const sep = document.createElement('span');
    sep.className = 'mf-rb-sep';
    const type = document.createElement('span');
    type.className = 'mf-rb-type mf-stage';
    type.textContent = fm.type === 'source' ? '阅读' : (fm.type === 'card' ? '卡片' : '摘录');
    const hint = document.createElement('span');
    hint.className = 'mf-rb-hint';
    const cardSchedulerLabel = this.getActiveCardScheduler?.()?.id === 'builtin-fsrs' ? '内置 FSRS' : 'Spaced Repetition';
    hint.textContent = fm.type === 'card'
      ? `卡片由 ${cardSchedulerLabel} 评分，完成后点下一项`
      : (fm.type === 'extract' ? '按间隔推进点「评阅并下一项」；已完全消化再点「标记完成」' : '读到这里就评阅并进入下一项');
    main.append(dot, label, sep, type, hint);

    if (fm.type !== 'card') {
      const priority = document.createElement('button');
      priority.type = 'button';
      priority.className = 'mf-rb-priority';
      priority.textContent = `P${priorityCore.normalizePriority(fm.priority)}`;
      priority.title = '设置优先级';
      priority.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        this.openPriorityDialog(file);
      });
      main.appendChild(priority);
    }

    if (fm.type === 'source' && (fm.total_pages || fm.pdf_path || fm.pdf_vault_path || fm.sioyek_path)) {
      const page = document.createElement('button');
      page.type = 'button';
      page.className = 'mf-rb-page';
      const current = Number(fm.read_point) || 1;
      page.textContent = `p.${current}${fm.total_pages ? ` / ${fm.total_pages}` : ''}`;
      page.title = '打开 PDF 阅读点';
      page.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        this.openPdfForSource(file);
      });
      main.appendChild(page);
    }

    const actions = document.createElement('div');
    actions.className = 'mf-rb-actions';

    const addButton = (text, action = null, variant = '', data = null) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `mf-rb-btn${variant ? ` ${variant}` : ''}`;
      button.textContent = text;
      if (action) {
        button.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          this._runReadingAction(action, file, data || {});
        });
      }
      actions.appendChild(button);
      return button;
    };

    if (fm.type === 'card') {
      addButton('下一项', 'skip', 'is-primary');
      addButton('复习此卡', 'review-card');
      const cardDisabled = (text, title) => {
        const button = addButton(text);
        button.disabled = true;
        button.classList.add('is-disabled');
        button.title = title;
      };
      cardDisabled('制卡', '问答卡片不适用；请在摘录/来源中制卡');
      cardDisabled('完成', `问答卡片由 ${cardSchedulerLabel} 评分`);
    } else {
      addButton('评阅并下一项', 'grade', 'is-primary');
      if (fm.type === 'extract') addButton('标记完成', 'mark-done');
      addButton('跳过', 'skip');
      addButton('剪贴摘录', 'clipboard-extract', '', '复制文字后在当前 Source/Extract 下生成子摘录（多级摘录）');
      const quickClozeBtn = addButton('一键挖空', 'quick-cloze');
      quickClozeBtn.title = '选中正文词句后原地一键生成 Cloze 填空卡（不弹窗、不离开当前笔记）';
      quickClozeBtn.addEventListener('mousedown', event => event.preventDefault());
      addButton('制卡', 'create-card');
      if (fm.type === 'extract') addButton('精简', 'refine-extract');
      const postpone = addButton('延后');
      postpone.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        this._openReadingPopover(event, file, { delayOnly: true });
      });
      addButton('移出队列', 'dismiss', 'is-subtle');
    }

    bar.append(main, actions);
    return bar;
  }

  _syncReadingSurface() {
    try {
      for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
        const view = leaf.view;
        const contentEl = view?.contentEl;
        const file = view?.file;
        if (!contentEl || !(file instanceof TFile)) continue;
        const existing = contentEl.querySelector(':scope > .mf-reading-bar');
        const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
        // A Source/Extract always gets its action bar, even when it is opened
        // outside today's session (needed for multi-level Extract: open an
        // Extract and continue extracting from it).
        const info = fm && READER_TYPES.has(fm.type)
          ? (this._sessionInfo(file.path) || { index: 0, total: 0, standalone: true })
          : null;
        if (!info) {
          existing?.remove();
          continue;
        }
        existing?.remove();
        contentEl.prepend(this._buildReadingBar(file, fm, info));
      }
      this._syncReadingHeaderActions();
      this._syncPdfHeaderActions();
      this._trackActiveTopicOpen();
    } catch (error) {
      console.error('[MemoFlow] could not sync reading surface', error);
    }
  }

  _syncReadingHeaderActions() {
    try {
      for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
        const view = leaf.view;
        if (!view || typeof view.addAction !== 'function') continue;
        const fm = view.file ? this.app.metadataCache.getFileCache(view.file)?.frontmatter : null;
        const isTopic = Boolean(fm && READER_TYPES.has(fm.type));
        if (isTopic && !view.__mfReadingAction) {
          view.__mfReadingAction = view.addAction('list-checks', 'MemoFlow 阅读操作', event => this.openReadingActionMenu(event));
        } else if (!isTopic && view.__mfReadingAction) {
          view.__mfReadingAction.remove?.();
          view.__mfReadingAction = null;
        }
      }
    } catch (error) {
      console.error('[MemoFlow] could not sync reading header action', error);
    }
  }

  _syncPdfHeaderActions() {
    try {
      for (const leaf of this.app.workspace.getLeavesOfType('pdf')) {
        const view = leaf.view;
        const contentEl = view?.contentEl;
        const pdfFile = view?.file;
        if (!contentEl || !pdfFile || pdfFile.extension !== 'pdf') continue;
        contentEl.querySelector(':scope > .mf-pdf-bar')?.remove();
        const source = this._findSourceForPdf(pdfFile);
        if (!source) continue;
        const { total } = pdfHighlight.collectPdfHighlightsForFile({
          rows: this.getIRRows(),
          pdfPath: pdfFile.path,
          sourceBasename: source.tfile.basename,
        });
        const bar = this._buildPdfActionBar(view, source.tfile, source.fm, total);
        const toolbar = contentEl.querySelector(':scope > .pdf-toolbar');
        contentEl.insertBefore(bar, toolbar?.nextSibling || contentEl.firstChild);
      }
      this._syncPdfHighlights();
    } catch (error) {
      console.error('[MemoFlow] could not sync PDF reading actions', error);
    }
  }

  _buildPdfActionBar(view, file, fm, highlightTotal = 0) {
    const bar = document.createElement('div');
    bar.className = 'mf-pdf-bar';
    bar.dataset.path = file.path;
    const stage = document.createElement('span');
    stage.className = 'mf-pdf-stage mf-stage';
    stage.textContent = '阅读';
    bar.appendChild(stage);

    const addButton = (label, action, { primary = false, disabled = false, title = '', preserveSelection = false } = {}) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `mf-pdf-btn${primary ? ' is-primary' : ''}`;
      if (button.dataset) button.dataset.mfAction = action;
      button.textContent = label;
      if (title) button.title = title;
      button.disabled = disabled;
      if (!disabled) {
        if (preserveSelection) {
          button.addEventListener('mousedown', event => event.preventDefault());
        }
        button.addEventListener('click', event => {
          if (action === 'more') this.openReadingActionMenu(event, file);
          else this._runReadingAction(action, file);
        });
      }
      bar.appendChild(button);
      return button;
    };

    addButton('选区摘录', 'pdf-selection-extract', {
      preserveSelection: true,
      title: '选中 PDF 文字后点此一键摘录并高亮；未选中时自动回退为剪贴摘录',
    });
    addButton('框选截图', 'pdf-region-extract', {
      title: '进入框选模式，在 PDF 页面拖动截取图表/公式并高亮回原文',
    });
    addButton('制卡', 'create-card', {
      disabled: true,
      title: '阅读 PDF 阶段先摘录；有摘录后再制卡',
    });
    addButton(fm.type === 'extract' ? '评阅并下一项' : '完成阅读', 'complete', { primary: true });
    addButton('下一项', 'skip');
    addButton('更多', 'more');
    if (highlightTotal > 0) {
      const count = document.createElement('span');
      count.className = 'mf-pdf-hl-count';
      count.textContent = `已高亮 ${highlightTotal}`;
      count.title = '当前 PDF 已记录的摘录高亮数量（不修改原 PDF 文件）';
      bar.appendChild(count);
    }
    return bar;
  }

  _findPdfViewForSource(sourceFile = null) {
    let pdfPath = null;
    if (sourceFile) {
      const fm = this.app.metadataCache.getFileCache(sourceFile)?.frontmatter;
      pdfPath = this._pdfFileForSource(fm)?.path || null;
    } else {
      const active = this.app.workspace.getActiveFile();
      if (active?.extension === 'pdf') pdfPath = active.path;
    }
    if (!pdfPath) return null;
    return this.app.workspace.getLeavesOfType('pdf')
      .map(leaf => leaf.view)
      .find(candidate => candidate?.file?.path === pdfPath) || null;
  }

  async _openExtractByPath(extractPath) {
    const target = this._fileByPath(extractPath);
    if (!(target instanceof TFile)) {
      new Notice(`找不到摘录笔记：${extractPath}`);
      return;
    }
    const leaf = this.app.workspace.getLeaf('tab');
    await leaf.openFile(target);
  }

  _schedulePdfHighlightSync() {
    if (typeof window === 'undefined' || typeof window.setTimeout !== 'function') {
      this._syncPdfHighlights();
      return;
    }
    if (this._pdfHighlightSyncTimer) window.clearTimeout(this._pdfHighlightSyncTimer);
    this._pdfHighlightSyncTimer = window.setTimeout(() => {
      this._pdfHighlightSyncTimer = null;
      this._syncPdfHighlights();
    }, 120);
  }

  _attachPdfHighlightObserver(view, pdfFile, sourceFile) {
    if (typeof MutationObserver === 'undefined') return;
    const contentEl = view?.contentEl;
    if (!contentEl) return;
    if (!this._pdfHighlightObservers) this._pdfHighlightObservers = new Map();
    if (!this._pdfHighlightTimers) this._pdfHighlightTimers = new Map();
    const key = pdfFile.path;
    if (this._pdfHighlightObservers.has(key)) return;

    const observer = new MutationObserver(mutations => {
      const relevant = mutations.some(mutation => {
        const target = mutation?.target;
        if (!target) return false;
        if (target.closest?.('.mf-pdf-hl-layer')) return false;
        return true;
      });
      if (!relevant) return;
      if (this._pdfHighlightTimers.has(key)) window.clearTimeout(this._pdfHighlightTimers.get(key));
      const timer = window.setTimeout(() => {
        this._pdfHighlightTimers.delete(key);
        this._syncPdfHighlights();
      }, 100);
      this._pdfHighlightTimers.set(key, timer);
    });
    observer.observe(contentEl, { childList: true, subtree: true });
    this._pdfHighlightObservers.set(key, observer);
  }

  _syncPdfHighlights() {
    try {
      const leaves = this.app.workspace.getLeavesOfType?.('pdf') || [];
      const activePaths = new Set();
      const color = this.settings?.misc?.extract_highlight_color || '#ffd166';
      const rows = typeof this.getIRRows === 'function' ? this.getIRRows() : [];

      for (const leaf of leaves) {
        const view = leaf.view;
        const contentEl = view?.contentEl;
        const pdfFile = view?.file;
        if (!contentEl || !pdfFile || pdfFile.extension !== 'pdf') continue;
        activePaths.add(pdfFile.path);
        const source = this._findSourceForPdf(pdfFile);
        if (!source) continue;
        const { byPage } = pdfHighlight.collectPdfHighlightsForFile({
          rows,
          pdfPath: pdfFile.path,
          sourceBasename: source.tfile.basename,
        });
        const pages = contentEl.querySelectorAll?.('.page[data-page-number]') || [];
        for (const pageEl of Array.from(pages)) {
          const pageNum = Number(pageEl.dataset?.pageNumber || pageEl.getAttribute?.('data-page-number'));
          if (!(pageNum > 0)) continue;
          pdfHighlight.renderPageHighlights({
            pageEl,
            highlights: byPage.get(pageNum) || [],
            color,
            onOpenExtract: extractPath => this._openExtractByPath(extractPath),
          });
        }
        this._attachPdfHighlightObserver(view, pdfFile, source.tfile);
        this._attachPdfPageAutoSave(view, pdfFile, source.tfile);
      }

      if (this._pdfHighlightObservers) {
        for (const [pdfPath, observer] of this._pdfHighlightObservers.entries()) {
          if (!activePaths.has(pdfPath)) {
            observer?.disconnect?.();
            this._pdfHighlightObservers.delete(pdfPath);
          }
        }
      }
      if (this._pdfEventBusCleanups) {
        for (const [pdfPath, cleanup] of this._pdfEventBusCleanups.entries()) {
          if (!activePaths.has(pdfPath)) {
            try { cleanup?.(); } catch { /* ignore cleanup error */ }
            this._pdfEventBusCleanups.delete(pdfPath);
          }
        }
      }
    } catch (error) {
      console.error('[MemoFlow] could not sync PDF highlights', error);
    }
  }

  async extractPdfSelection(sourceFile = null, pdfView = null) {
    const view = pdfView || this._findPdfViewForSource(sourceFile);
    const resolvedSource = sourceFile || (view?.file ? this._findSourceForPdf(view.file)?.tfile : null);
    const captured = view ? pdfHighlight.capturePdfSelection(view) : null;
    if (captured && captured.text) {
      const created = await this.createTimestampExtract({
        sourceFile: resolvedSource,
        text: captured.text,
        page: captured.page,
        pdfSelection: captured.selection,
        pdfRects: pdfHighlight.serializeRects(captured.rects),
        fromSelection: false,
        open: false,
      });
      if (created) {
        try {
          globalThis.window?.getSelection?.()?.removeAllRanges?.();
        } catch { /* ignore selection cleanup failures */ }
        this._syncPdfHeaderActions();
        this._promptOpenExtract(created);
      }
      return created;
    }
    return this.clipboardExtract(resolvedSource);
  }

  _cancelPdfRegionCrop() {
    const cleanup = this._activePdfCropCleanup;
    this._activePdfCropCleanup = null;
    if (typeof cleanup === 'function') {
      try { cleanup(); } catch { /* ignore cleanup error */ }
    }
  }

  async startPdfRegionExtract(sourceFile = null, pdfView = null) {
    const view = pdfView || this._findPdfViewForSource(sourceFile);
    if (this._activePdfCropCleanup && (!view || this._activePdfCropView === view)) {
      this._cancelPdfRegionCrop();
      new Notice('已退出框选截图模式。', 3000);
      return false;
    }
    this._cancelPdfRegionCrop();

    const contentEl = view?.contentEl;
    if (!view || !contentEl) {
      new Notice('请先打开对应的 PDF 页面再使用框选截图。', 6000);
      return false;
    }
    const resolvedSource = sourceFile || (view?.file ? this._findSourceForPdf(view.file)?.tfile : null);
    if (!resolvedSource) {
      new Notice('当前 PDF 尚未关联 MemoFlow 来源笔记。', 6000);
      return false;
    }

    const doc = contentEl.ownerDocument || globalThis.document;
    const cropBtn = contentEl.querySelector?.('.mf-pdf-btn[data-mf-action="pdf-region-extract"]') || null;
    contentEl.classList?.add?.('mf-pdf-crop-mode');
    cropBtn?.classList?.add?.('is-active');
    this._activePdfCropView = view;

    let dragging = null;
    let marquee = null;

    const removeMarquee = () => {
      marquee?.remove?.();
      marquee = null;
    };

    const onKeyDown = event => {
      if (event?.key === 'Escape') {
        event.preventDefault?.();
        this._cancelPdfRegionCrop();
        new Notice('已退出框选截图模式。', 3000);
      }
    };

    const onPointerDown = event => {
      if (event?.button !== undefined && event.button !== 0) return;
      const target = event?.target;
      if (target?.closest?.('.mf-pdf-bar') || target?.closest?.('.pdf-toolbar')) return;
      const pageEl = target?.closest?.('.page[data-page-number]');
      if (!pageEl) return;
      const pageNum = Number(pageEl.dataset?.pageNumber || pageEl.getAttribute?.('data-page-number'));
      if (!(pageNum > 0)) return;
      const pageBox = pageEl.getBoundingClientRect?.();
      if (!pageBox || !(pageBox.width > 0) || !(pageBox.height > 0)) return;

      event.preventDefault?.();
      event.stopPropagation?.();
      removeMarquee();
      dragging = {
        pageEl,
        pageNum,
        pageBox,
        start: { x: event.clientX, y: event.clientY },
      };
      if (doc && typeof doc.createElement === 'function') {
        marquee = doc.createElement('div');
        marquee.className = 'mf-pdf-crop-marquee';
        pageEl.appendChild(marquee);
      }
    };

    const onPointerMove = event => {
      if (!dragging || !marquee) return;
      const norm = pdfRegion.normalizeDragBox(
        dragging.start,
        { x: event.clientX, y: event.clientY },
        dragging.pageBox,
        { minPx: 2, minNorm: 0.001 },
      );
      if (!norm) {
        marquee.style.display = 'none';
        return;
      }
      marquee.style.display = 'block';
      marquee.style.left = `${norm.x * 100}%`;
      marquee.style.top = `${norm.y * 100}%`;
      marquee.style.width = `${norm.w * 100}%`;
      marquee.style.height = `${norm.h * 100}%`;
    };

    const onPointerUp = event => {
      if (!dragging) return;
      const activeDrag = dragging;
      dragging = null;
      const normRect = pdfRegion.normalizeDragBox(
        activeDrag.start,
        { x: event.clientX, y: event.clientY },
        activeDrag.pageBox,
      );
      this._cancelPdfRegionCrop();
      if (!normRect) {
        new Notice('框选区域过小，已取消。', 3500);
        return;
      }
      void this._completePdfRegionExtract({
        view,
        sourceFile: resolvedSource,
        pageEl: activeDrag.pageEl,
        pageNum: activeDrag.pageNum,
        normRect,
      });
    };

    contentEl.addEventListener?.('pointerdown', onPointerDown, true);
    doc?.addEventListener?.('pointermove', onPointerMove, true);
    doc?.addEventListener?.('pointerup', onPointerUp, true);
    doc?.addEventListener?.('keydown', onKeyDown, true);

    this._activePdfCropCleanup = () => {
      removeMarquee();
      dragging = null;
      this._activePdfCropView = null;
      contentEl.classList?.remove?.('mf-pdf-crop-mode');
      cropBtn?.classList?.remove?.('is-active');
      contentEl.removeEventListener?.('pointerdown', onPointerDown, true);
      doc?.removeEventListener?.('pointermove', onPointerMove, true);
      doc?.removeEventListener?.('pointerup', onPointerUp, true);
      doc?.removeEventListener?.('keydown', onKeyDown, true);
    };

    new Notice('已进入框选截图模式：在 PDF 页面拖动截取区域，按 Esc 取消。', 5000);
    return true;
  }

  async _completePdfRegionExtract({ view, sourceFile, pageEl, pageNum, normRect } = {}) {
    if (!sourceFile || !pageEl || !normRect) return null;
    const bytes = await pdfRegion.cropPageCanvasToPngBytes(pageEl, normRect);
    if (!bytes || !bytes.byteLength) {
      new Notice('无法截取当前 PDF 页面画布（页面可能尚未渲染完成），请稍后重试。', 6000);
      return null;
    }

    const baseFolder = typeof this.attachmentsFolder === 'function'
      ? this.attachmentsFolder()
      : (this.settings?.paths?.attachments || 'Sources/Incremental Reading/Attachments');
    const dir = `${baseFolder}/${pdfRegion.sanitizeFolderSegment(sourceFile.basename)}`;
    await this._ensureVaultFolder(dir);

    const baseName = pdfRegion.buildRegionAttachmentName(pageNum);
    const stem = baseName.replace(/\.png$/i, '');
    let imgPath = `${dir}/${baseName}`;
    let suffix = 1;
    while (this._fileByPath(imgPath)) {
      imgPath = `${dir}/${stem}-${++suffix}.png`;
    }
    const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    await this.app.vault.createBinary(imgPath, data);

    const created = await this.createTimestampExtract({
      sourceFile,
      text: `![[${imgPath}]]`,
      page: pageNum,
      pdfRects: pdfHighlight.serializeRects([normRect]),
      fromSelection: false,
      open: false,
    });
    if (created) {
      this._syncPdfHeaderActions();
      this._promptOpenExtract(created);
    }
    return created;
  }

  _isAutoSavePdfPageEnabled() {
    return this.settings?.misc?.auto_save_pdf_page !== false;
  }

  _attachPdfPageAutoSave(view, pdfFile, sourceFile) {
    if (!pdfFile || !sourceFile) return;
    if (!this._pdfEventBusCleanups) this._pdfEventBusCleanups = new Map();
    const key = pdfFile.path;
    if (!this._pdfEventBusCleanups.has(key)) {
      const eventBus = pdfPage.getPdfEventBus(view);
      if (eventBus && typeof eventBus.on === 'function') {
        const handler = evt => {
          const nextPage = Number(evt?.pageNumber) || pdfPage.currentPageNumber(view);
          this._schedulePdfReadPointSave(sourceFile, nextPage);
        };
        eventBus.on('pagechanging', handler);
        this._pdfEventBusCleanups.set(key, () => {
          if (typeof eventBus.off === 'function') eventBus.off('pagechanging', handler);
        });
      }
    }
    const current = pdfPage.currentPageNumber(view);
    if (current) this._schedulePdfReadPointSave(sourceFile, current);
  }

  _schedulePdfReadPointSave(sourceFile, page, delayMs = 1200) {
    if (!this._isAutoSavePdfPageEnabled() || !sourceFile) return;
    const fm = this.app.metadataCache.getFileCache(sourceFile)?.frontmatter;
    if (!fm || fm.type !== 'source') return;
    if (!pdfPage.shouldPersistReadPoint({
      currentPage: page,
      storedReadPoint: fm.read_point,
      pageStart: fm.page_start,
      pageEnd: fm.page_end,
      totalPages: fm.total_pages,
    })) {
      return;
    }
    if (!this._pdfPageSaveTimers) this._pdfPageSaveTimers = new Map();
    const key = sourceFile.path;
    if (this._pdfPageSaveTimers.has(key)) {
      if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
        window.clearTimeout(this._pdfPageSaveTimers.get(key));
      }
      this._pdfPageSaveTimers.delete(key);
    }
    if (typeof window === 'undefined' || typeof window.setTimeout !== 'function') {
      void this._persistPdfReadPoint(sourceFile, page);
      return;
    }
    const timer = window.setTimeout(() => {
      this._pdfPageSaveTimers.delete(key);
      void this._persistPdfReadPoint(sourceFile, page);
    }, delayMs);
    this._pdfPageSaveTimers.set(key, timer);
  }

  async _persistPdfReadPoint(sourceFile, page) {
    if (!this._isAutoSavePdfPageEnabled() || !sourceFile) return false;
    const fm = this.app.metadataCache.getFileCache(sourceFile)?.frontmatter;
    if (!fm || fm.type !== 'source') return false;
    const targetPage = Number(page);
    if (!pdfPage.shouldPersistReadPoint({
      currentPage: targetPage,
      storedReadPoint: fm.read_point,
      pageStart: fm.page_start,
      pageEnd: fm.page_end,
      totalPages: fm.total_pages,
    })) {
      return false;
    }
    try {
      await this.app.fileManager.processFrontMatter(sourceFile, fmw => {
        fmw.read_point = targetPage;
      });
      fm.read_point = targetPage;
      return true;
    } catch (error) {
      console.error('[MemoFlow] could not auto-save PDF read_point', error);
      return false;
    }
  }

  async splitPdfByToc(sourceFileOverride = null) {
    let sourceFile = sourceFileOverride;
    if (!sourceFile) {
      const active = this.app.workspace.getActiveFile();
      if (active?.extension === 'pdf') {
        sourceFile = this._findSourceForPdf(active)?.tfile || null;
      } else if (active?.extension === 'md') {
        sourceFile = active;
      }
    } else if (sourceFile.extension === 'pdf') {
      sourceFile = this._findSourceForPdf(sourceFile)?.tfile || null;
    }
    if (!sourceFile) {
      new Notice('请先打开 PDF 来源笔记或对应的 PDF 文件。', 6000);
      return null;
    }
    const fm = this.app.metadataCache.getFileCache(sourceFile)?.frontmatter;
    if (!fm || fm.type !== 'source') {
      new Notice('只能对来源笔记执行目录拆章。', 6000);
      return null;
    }
    if (fm.status === 'container') {
      new Notice('当前来源已经是容器（已拆章）。', 6000);
      return null;
    }
    const unified = typeof this._mfUs1EffectiveMode === 'function' && this._mfUs1EffectiveMode() === 'unified';
    if (unified && (typeof fm.mf_id !== 'string' || !fm.mf_id)) {
      new Notice('Unified：该来源尚未迁移（缺少 mf_id），请先执行迁移。', 9000);
      return null;
    }

    const view = this._findPdfViewForSource(sourceFile);
    const pdfDoc = pdfPage.getPdfDocument(view);
    if (!view || !pdfDoc) {
      new Notice('请先在 Obsidian 中打开对应的 PDF 文件，再执行「从 PDF 目录自动拆章」。', 7000);
      return null;
    }

    const { chapters, tocText } = await pdfToc.extractPdfOutline(pdfDoc);
    if (!chapters.length) {
      new Notice('此 PDF 没有可识别的内置目录（Outline），请使用「按章节拆分书籍」手动输入页码范围。', 7000);
      return null;
    }

    const totalPages = Number(fm.total_pages) || Number(pdfDoc.numPages) || null;
    new PdfTocSplitModal(this.app, {
      sourceTitle: sourceFile.basename,
      totalPages,
      initialTocText: tocText,
      onConfirm: confirmed => this._executePdfTocSplit(sourceFile, fm, confirmed, totalPages),
    }).open();
    return { chapters, tocText, totalPages };
  }

  _collectVaultFilesByExtensions(extensions = []) {
    const allowed = new Set(
      (Array.isArray(extensions) ? extensions : [extensions])
        .map(ext => String(ext || '').replace(/^\./, '').trim().toLowerCase())
        .filter(Boolean),
    );
    if (!allowed.size) return [];
    const roots = [
      typeof this.attachmentsFolder === 'function' ? this.attachmentsFolder() : this.settings?.paths?.attachments,
      typeof this.sourcesFolder === 'function' ? this.sourcesFolder() : this.settings?.paths?.sources,
    ].filter(Boolean);

    const seen = new Set();
    const collected = [];
    const visit = node => {
      if (!node) return;
      if (Array.isArray(node.children)) {
        for (const child of node.children) visit(child);
        return;
      }
      if (!node.path || seen.has(node.path)) return;
      const ext = String(node.extension || '').toLowerCase();
      if (!allowed.has(ext)) return;
      seen.add(node.path);
      collected.push(node);
    };

    for (const rootPath of roots) {
      visit(this._fileByPath(rootPath));
    }
    return collected.sort((a, b) => String(a.path).localeCompare(String(b.path)));
  }

  async importLocalHtml(htmlFileOverride = null) {
    let target = htmlFileOverride;
    if (!target) {
      const active = this.app.workspace.getActiveFile?.();
      const activeExt = String(active?.extension || '').toLowerCase();
      if (active && (activeExt === 'html' || activeExt === 'htm')) {
        target = active;
      }
    }
    if (target) {
      return this._importHtmlFile(target);
    }

    const candidates = this._collectVaultFilesByExtensions(['html', 'htm']);
    if (!candidates.length) {
      const attachDir = typeof this.attachmentsFolder === 'function' ? this.attachmentsFolder() : 'Attachments';
      const sourceDir = typeof this.sourcesFolder === 'function' ? this.sourcesFolder() : 'Sources';
      new Notice(`未找到本地 HTML 文件。请先将 .html / .htm 放入「${attachDir}」或「${sourceDir}」文件夹。`, 7000);
      return null;
    }

    new MemoFlowFilePickerModal(this.app, {
      files: candidates,
      placeholder: '选择要导入为阅读来源的本地 HTML 文件…',
      onChoose: file => { void this._importHtmlFile(file); },
    }).open();
    return candidates;
  }

  async _importHtmlFile(htmlFile, { open = true } = {}) {
    if (!htmlFile) return null;
    let rawHtml = '';
    try {
      rawHtml = await this.app.vault.read(htmlFile);
    } catch (error) {
      new Notice(`读取 HTML 文件失败：${error.message || '未知错误'}`, 7000);
      return null;
    }

    const fallbackTitle = htmlFile.basename || htmlFile.name || '导入网页';
    const meta = htmlImport.extractHtmlMetadata(rawHtml, fallbackTitle);
    const converted = htmlImport.htmlToCleanMarkdown(rawHtml, { baseUrl: meta.baseUrl });
    if (!converted.markdown) {
      new Notice('HTML 文件中未提取到有效正文内容。', 6000);
      return null;
    }

    const folder = typeof this.sourcesFolder === 'function'
      ? this.sourcesFolder()
      : (this.settings?.paths?.sources || 'Sources/Incremental Reading/Sources');
    await this._ensureVaultFolder(folder);

    const baseTitle = htmlImport.sanitizeHtmlNoteTitle(meta.title);
    const usedNames = new Set(this._hierarchyRows().map(row => String(row.tfile?.basename || '').toLowerCase()));
    let name = baseTitle;
    let suffix = 1;
    while (this._fileByPath(`${folder}/${name}.md`) || usedNames.has(name.toLowerCase())) {
      name = `${baseTitle} ${++suffix}`;
    }
    const notePath = `${folder}/${name}.md`;

    const priority = 50;
    const interval = 3;
    const fmt = dateCore.normalizeDateFormat(this.settings?.misc?.date_format);
    const nextDate = new Date();
    nextDate.setHours(0, 0, 0, 0);
    nextDate.setDate(nextDate.getDate() + interval);

    const content = htmlImport.buildHtmlSourceNote({
      title: meta.title,
      markdown: converted.markdown,
      htmlVaultPath: htmlFile.path,
      sourceUrl: meta.sourceUrl,
      author: meta.author,
      priority,
      interval,
      nextReview: dateCore.formatDate(nextDate, fmt),
      dateAdded: this._todayKey(),
      links: converted.links,
    });

    const mfCreation = typeof this._mfUs1CreateTopicFromHost === 'function'
      ? await this._mfUs1CreateTopicFromHost({
        requestId: `html-import:${notePath}`,
        kind: 'source',
        priority,
        parentFile: null,
        path: notePath,
        content,
      })
      : { handled: false };

    let created = null;
    if (mfCreation.handled) {
      if (mfCreation.outcome.status !== 'applied' && mfCreation.outcome.status !== 'duplicate') {
        new Notice(`导入 HTML 失败：${(mfCreation.outcome && mfCreation.outcome.reason) || mfCreation.outcome.status || '未知错误'}`, 8000);
        return null;
      }
      created = this._fileByPath(notePath);
      if (!created) {
        new Notice(`HTML 来源创建结果未确认：${notePath}`, 8000);
        return null;
      }
    } else {
      try {
        created = await this.app.vault.create(notePath, content);
      } catch (error) {
        new Notice(`生成 HTML 来源笔记失败：${error.message || '未知错误'}`, 7000);
        return null;
      }
    }

    if (typeof this._invalidateIRCollection === 'function') this._invalidateIRCollection(true);
    new Notice(`已导入离线 HTML 来源：${name}`, 6000);
    if (open && created) {
      try {
        const leaf = this.app.workspace.getLeaf('tab');
        await leaf.openFile(created);
      } catch (error) {
        console.error('[MemoFlow] could not open imported HTML source', error);
      }
    }
    return created;
  }

  _epubFileForSource(fm) {
    if (!fm) return null;
    for (const raw of [fm.epub_vault_path, fm.epub_path]) {
      if (!raw) continue;
      const clean = sourceLocator.cleanVaultPath(raw);
      const file = this.app.vault.getAbstractFileByPath(clean);
      if (file instanceof TFile && String(file.extension || '').toLowerCase() === 'epub') return file;
    }
    return null;
  }

  _findSourceForEpub(epubFile) {
    if (!epubFile || String(epubFile.extension || '').toLowerCase() !== 'epub') return null;
    const rows = typeof this.getIRRows === 'function' ? this.getIRRows() : [];
    return this._getSourceRegistry().findSourceRowForFile(
      epubFile,
      rows,
      this._sourceAdapterContext({
        getVaultFile: path => {
          const f = this._fileByPath(path);
          return f instanceof TFile ? f : null;
        },
      }),
    );
  }

  async openEpub() {
    const active = this.app.workspace.getActiveFile();
    if (active && String(active.extension || '').toLowerCase() === 'epub') {
      const source = this._findSourceForEpub(active);
      if (source) return this.openEpubForSource(source.tfile);
      return this._importEpubFile(active, { open: true });
    }
    if (active?.extension === 'md') return this.openEpubForSource(active);
    new Notice('请先打开 EPUB 来源笔记或对应的 .epub 文件。');
    return null;
  }

  async openEpubForSource(sourceFile) {
    if (!sourceFile) return null;
    const fm = this.app.metadataCache.getFileCache(sourceFile)?.frontmatter;
    if (!fm || fm.type !== 'source') {
      new Notice('当前文件不是 MemoFlow 来源笔记。');
      return null;
    }
    const epubFile = this._epubFileForSource(fm);
    if (!epubFile) {
      new Notice('未找到来源对应的 Vault 内 EPUB 文件；请检查 epub_vault_path。');
      return null;
    }
    const parsedCfi = epubReader.parseEpubCfi(fm.epub_cfi);
    const chapterIndex = parsedCfi
      ? parsedCfi.chapterIndex
      : Math.max(0, (Number(fm.epub_chapter) || 1) - 1);
    const blockIndex = parsedCfi ? parsedCfi.blockIndex : 0;

    let leaf = (this.app.workspace.getLeavesOfType?.(EPUB_VIEW_TYPE) || [])
      .find(candidate => candidate?.view?.epubFile?.path === epubFile.path) || null;
    if (!leaf) {
      leaf = this.app.workspace.getLeaf('tab');
      await leaf.setViewState({ type: EPUB_VIEW_TYPE, active: true });
    }
    if (leaf?.view?.configure) {
      await leaf.view.configure({ sourceFile, epubFile, chapterIndex, blockIndex });
    }
    this.app.workspace.revealLeaf(leaf);
    return leaf;
  }

  async importLocalEpub(epubFileOverride = null) {
    let target = epubFileOverride;
    if (!target) {
      const active = this.app.workspace.getActiveFile?.();
      if (active && String(active.extension || '').toLowerCase() === 'epub') {
        target = active;
      }
    }
    if (target) return this._importEpubFile(target);

    const candidates = this._collectVaultFilesByExtensions(['epub']);
    if (!candidates.length) {
      const attachDir = typeof this.attachmentsFolder === 'function' ? this.attachmentsFolder() : 'Attachments';
      const sourceDir = typeof this.sourcesFolder === 'function' ? this.sourcesFolder() : 'Sources';
      new Notice(`未找到本地 EPUB 文件。请先将 .epub 放入「${attachDir}」或「${sourceDir}」文件夹。`, 7000);
      return null;
    }

    new MemoFlowFilePickerModal(this.app, {
      files: candidates,
      placeholder: '选择要导入为阅读来源的本地 EPUB 电子书…',
      onChoose: file => { void this._importEpubFile(file); },
    }).open();
    return candidates;
  }

  async _importEpubFile(epubFile, { open = true } = {}) {
    if (!epubFile) return null;
    let book = null;
    try {
      const binary = await this.app.vault.readBinary(epubFile);
      book = await epubReader.parseEpubArchive(binary);
    } catch (error) {
      new Notice(`解析 EPUB 失败：${error.message || '未知错误'}`, 8000);
      return null;
    }
    if (!book.chapters.length) {
      new Notice('该 EPUB 文件没有可读取的正文章节。', 6000);
      return null;
    }

    const folder = typeof this.sourcesFolder === 'function'
      ? this.sourcesFolder()
      : (this.settings?.paths?.sources || 'Sources/Incremental Reading/Sources');
    await this._ensureVaultFolder(folder);

    const rawTitle = book.title || epubFile.basename || '未命名电子书';
    const baseTitle = htmlImport.sanitizeHtmlNoteTitle(rawTitle);
    const usedNames = new Set(this._hierarchyRows().map(row => String(row.tfile?.basename || '').toLowerCase()));
    let name = baseTitle;
    let suffix = 1;
    while (this._fileByPath(`${folder}/${name}.md`) || usedNames.has(name.toLowerCase())) {
      name = `${baseTitle} ${++suffix}`;
    }
    const notePath = `${folder}/${name}.md`;

    const priority = 50;
    const interval = 3;
    const fmt = dateCore.normalizeDateFormat(this.settings?.misc?.date_format);
    const nextDate = new Date();
    nextDate.setHours(0, 0, 0, 0);
    nextDate.setDate(nextDate.getDate() + interval);

    const content = epubReader.buildEpubSourceNote({
      title: rawTitle,
      author: book.author,
      epubVaultPath: epubFile.path,
      chapterCount: book.chapters.length,
      priority,
      interval,
      nextReview: dateCore.formatDate(nextDate, fmt),
      dateAdded: this._todayKey(),
    });

    const mfCreation = typeof this._mfUs1CreateTopicFromHost === 'function'
      ? await this._mfUs1CreateTopicFromHost({
        requestId: `epub-import:${notePath}`,
        kind: 'source',
        priority,
        parentFile: null,
        path: notePath,
        content,
      })
      : { handled: false };

    let created = null;
    if (mfCreation.handled) {
      if (mfCreation.outcome.status !== 'applied' && mfCreation.outcome.status !== 'duplicate') {
        new Notice(`导入 EPUB 失败：${(mfCreation.outcome && mfCreation.outcome.reason) || mfCreation.outcome.status || '未知错误'}`, 8000);
        return null;
      }
      created = this._fileByPath(notePath);
    } else {
      try {
        created = await this.app.vault.create(notePath, content);
      } catch (error) {
        new Notice(`创建 EPUB 来源笔记失败：${error.message || '未知错误'}`, 7000);
        return null;
      }
    }

    if (typeof this._invalidateIRCollection === 'function') this._invalidateIRCollection(true);
    new Notice(`已导入 EPUB 来源：${name}（共 ${book.chapters.length} 章）`, 6000);
    if (open && created) {
      await this.openEpubForSource(created);
    }
    return created;
  }

  _scheduleEpubReadPointSave(sourceFile, { chapterIndex, cfi } = {}, delayMs = 800) {
    if (!sourceFile) return;
    if (!this._epubPageSaveTimers) this._epubPageSaveTimers = new Map();
    const key = sourceFile.path;
    if (this._epubPageSaveTimers.has(key)) {
      if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
        window.clearTimeout(this._epubPageSaveTimers.get(key));
      }
      this._epubPageSaveTimers.delete(key);
    }
    if (typeof window === 'undefined' || typeof window.setTimeout !== 'function') {
      void this._persistEpubReadPoint(sourceFile, { chapterIndex, cfi });
      return;
    }
    const timer = window.setTimeout(() => {
      this._epubPageSaveTimers.delete(key);
      void this._persistEpubReadPoint(sourceFile, { chapterIndex, cfi });
    }, delayMs);
    this._epubPageSaveTimers.set(key, timer);
  }

  async _persistEpubReadPoint(sourceFile, { chapterIndex, cfi } = {}) {
    if (!sourceFile) return false;
    const fm = this.app.metadataCache.getFileCache(sourceFile)?.frontmatter;
    if (!fm || fm.type !== 'source') return false;
    const nextChapter = Math.max(1, (Number(chapterIndex) || 0) + 1);
    const nextCfi = cfi || epubReader.formatEpubCfi(chapterIndex, 0);
    if (Number(fm.epub_chapter) === nextChapter && String(fm.epub_cfi || '') === nextCfi) {
      return false;
    }
    try {
      await this.app.fileManager.processFrontMatter(sourceFile, fmw => {
        fmw.epub_chapter = nextChapter;
        fmw.epub_cfi = nextCfi;
      });
      fm.epub_chapter = nextChapter;
      fm.epub_cfi = nextCfi;
      return true;
    } catch (error) {
      console.error('[MemoFlow] could not auto-save EPUB progress', error);
      return false;
    }
  }

  async _extractFromEpubView({ sourceFile, epubFile, text, chapterIndex = 0, chapterTitle = '', cfi = null } = {}) {
    if (!sourceFile || !text) return null;
    const epubPath = epubFile?.path || null;
    const label = chapterTitle || `第 ${chapterIndex + 1} 章`;
    const citation = epubPath
      ? `[[${epubPath}|${sourceFile.basename} · ${label}]]`
      : `[[${sourceFile.basename}|${sourceFile.basename} · ${label}]]`;
    const created = await this.createTimestampExtract({
      sourceFile,
      text,
      epubPath,
      epubChapter: chapterIndex + 1,
      epubCfi: cfi || epubReader.formatEpubCfi(chapterIndex, 0),
      epubQuote: text,
      citationOverride: citation,
      fromSelection: false,
      open: false,
    });
    if (created) this._promptOpenExtract(created);
    return created;
  }

  async splitEpubChapters(sourceFile, book) {
    if (!sourceFile || !book || !Array.isArray(book.chapters) || !book.chapters.length) {
      return { created: 0, failed: 0, skipped: 0, failures: [] };
    }
    const fm = this.app.metadataCache.getFileCache(sourceFile)?.frontmatter;
    if (!fm || fm.type !== 'source') {
      new Notice('只能对 EPUB 来源笔记执行目录拆章。', 6000);
      return null;
    }
    const unified = typeof this._mfUs1EffectiveMode === 'function' && this._mfUs1EffectiveMode() === 'unified';
    if (unified && (typeof fm.mf_id !== 'string' || !fm.mf_id)) {
      new Notice('Unified：该 EPUB 来源尚未迁移（缺少 mf_id），请先执行迁移。', 9000);
      return null;
    }

    const parentTitle = sourceFile.basename;
    const priority = Math.min(100, Math.max(1, Number(fm.priority) || 50));
    const baseInterval = Math.max(1, Math.ceil(priority * 0.15));
    const epubVaultPath = fm.epub_vault_path || fm.epub_path || '';
    const dateAdded = fm.date_added || this._todayKey();
    const fmt = dateCore.normalizeDateFormat(this.settings?.misc?.date_format);
    const folder = typeof this.sourcesFolder === 'function'
      ? this.sourcesFolder()
      : (this.settings?.paths?.sources || 'Sources/Incremental Reading/Sources');
    await this._ensureVaultFolder(folder);

    let created = 0;
    const skipped = [];
    const failures = [];
    const links = [];

    for (let i = 0; i < book.chapters.length; i++) {
      const ch = book.chapters[i];
      const num = String(i + 1).padStart(2, '0');
      const safeTitle = pdfToc.sanitizeChapterFilename(ch.title) || `Chapter ${i + 1}`;
      const name = pdfToc.sanitizeChapterFilename(`${parentTitle} - Ch${num} ${safeTitle}`) || `${parentTitle} - Ch${num}`;
      const chapterPath = `${folder}/${name}.md`;
      const requestId = `split-epub:${sourceFile.path}:${i + 1}:${ch.title}`;

      if (this._fileByPath(chapterPath)) {
        skipped.push(name);
        links.push(`- [[${name}]]`);
        continue;
      }

      const nextDate = new Date();
      nextDate.setHours(0, 0, 0, 0);
      nextDate.setDate(nextDate.getDate() + baseInterval + i);
      const content = epubReader.buildEpubSourceNote({
        title: book.title,
        author: book.author,
        epubVaultPath,
        chapterCount: book.chapters.length,
        priority,
        interval: baseInterval + i,
        nextReview: dateCore.formatDate(nextDate, fmt),
        dateAdded,
        chapterIndex: i,
        chapterTitle: ch.title,
        parentTitle,
        aFactor: 1.5,
      });

      const outcome = await this._mfUs1CreateSplitNote({
        path: chapterPath,
        content: `${content}\n<!-- mf-split:${requestId} -->\n`,
        kind: 'source',
        priority,
        parentFile: sourceFile,
        requestId,
      });
      if (outcome.status === 'applied' || outcome.status === 'duplicate' || outcome.status === 'created') {
        created += 1;
        links.push(`- [[${name}]]`);
      } else {
        failures.push(`${ch.title}:${outcome.status}`);
      }
    }

    if (failures.length) {
      new Notice(`EPUB 拆章部分失败 ${created}/${book.chapters.length}：${failures.slice(0, 3).join('；')}`, 12000);
      return { created, failed: failures.length, skipped: skipped.length, failures };
    }
    if (links.length && typeof this.app.vault.process === 'function') {
      await this.app.vault.process(sourceFile, cur => {
        if (cur.includes('## Chapters')) return cur;
        return `${String(cur).trimEnd()}\n\n## Chapters\n\n${links.join('\n')}\n`;
      });
    }
    if (typeof this._invalidateIRCollection === 'function') this._invalidateIRCollection(true);
    new Notice(`已按 EPUB 目录拆出 ${created} 个章节${skipped.length ? `（跳过 ${skipped.length} 章）` : ''}。`, 8000);
    return { created, failed: 0, skipped: skipped.length, failures: [] };
  }

  _trackActiveTopicOpen() {
    try {
      const active = this.app.workspace.getActiveFile?.();
      if (!active || active.extension !== 'md') return;
      const fm = this.app.metadataCache.getFileCache(active)?.frontmatter;
      if (!fm || (fm.type !== 'source' && fm.type !== 'extract')) return;
      if (this._activeTopicSession?.path === active.path) return;
      this._activeTopicSession = {
        path: active.path,
        kind: fm.type,
        startedAt: Date.now(),
      };
    } catch { /* ignore tracking failure */ }
  }

  _recordActiveTopicDuration(file, fm, nowMs = Date.now()) {
    if (!file || !fm || (fm.type !== 'source' && fm.type !== 'extract')) return false;
    const session = this._activeTopicSession;
    if (!session || session.path !== file.path) return false;
    const elapsedSec = Math.round((nowMs - session.startedAt) / 1000);
    this._activeTopicSession = null;
    const nextStats = durationCalibration.recordTopicDuration(this.settings?.calibration, {
      kind: fm.type,
      seconds: elapsedSec,
    });
    if (!this.settings) this.settings = {};
    this.settings.calibration = nextStats;
    if (typeof this.saveSettings === 'function') {
      Promise.resolve(this.saveSettings()).catch(() => {});
    }
    return true;
  }

  showCalibrationReport() {
    const budget = Number(
      this.settings?.queueConfig?.dailyBudgetMinutes
      ?? this.settings?.queueBudgetMinutes
      ?? 30,
    ) || 30;
    const summary = durationCalibration.computeCalibrationSummary(this.settings?.calibration, {
      currentDailyBudget: budget,
    });
    new Notice(summary.summaryText, 12000);
    return summary;
  }

  async startNeuralReview(seedFileOverride = null) {
    const seed = seedFileOverride || this.app.workspace.getActiveFile?.();
    if (!seed || seed.extension !== 'md') {
      new Notice('请先打开一篇来源、摘录或卡片笔记作为联想复习起点。', 6000);
      return null;
    }
    const rows = typeof this.getIRRows === 'function' ? this.getIRRows() : [];
    const resolvedLinks = this.app.metadataCache?.resolvedLinks || {};
    const today = typeof this._mfUs1IsoTodayFrom === 'function'
      ? this._mfUs1IsoTodayFrom(this._todayKey())
      : this._todayKey();
    const plan = neuralReview.planNeuralReviewQueue({
      seedPath: seed.path,
      rows,
      resolvedLinks,
      maxItems: 15,
      maxDepth: 3,
      today,
    });
    if (!plan.items.length) {
      new Notice(`未找到与「${seed.basename}」关联的其他学习项（可通过双链、父子来源或共同标签建立关联）。`, 7000);
      return null;
    }
    await this.buildSubsetSession(plan.items.map(item => item.path), {
      openFirst: true,
      label: `联想复习 · ${seed.basename}`,
    });
    return plan;
  }

  async startConceptStudy(conceptFileOverride = null) {
    const active = conceptFileOverride || this.app.workspace.getActiveFile?.();
    if (!active || active.extension !== 'md') {
      new Notice('请先打开一个 Concept 分类笔记或隶属于它的来源/摘录。', 6000);
      return null;
    }
    const rows = typeof this.getIRRows === 'function' ? this.getIRRows() : [];
    const fm = this.app.metadataCache.getFileCache(active)?.frontmatter;
    let conceptFile = null;
    if (fm?.type === 'category') {
      conceptFile = active;
    } else {
      const inherited = conceptCore.resolveInheritedConcept({ file: active, rows });
      if (inherited?.conceptPath) {
        conceptFile = this._fileByPath(inherited.conceptPath);
      }
    }
    if (!conceptFile) {
      new Notice('当前笔记未归属任何 Concept 分类节点；请先在知识树中将其移入某个分类下。', 7000);
      return null;
    }
    const paths = conceptCore.collectConceptSubtreePaths({ conceptFile, rows });
    if (!paths.length) {
      new Notice(`Concept「${conceptFile.basename}」下暂无可学习的活跃条目。`, 6000);
      return null;
    }
    await this.buildSubsetSession(paths, {
      openFirst: true,
      label: `Concept · ${conceptFile.basename}`,
    });
    return paths;
  }

  async openSpreadPriorityDialog(rootFileOverride = null) {
    const rootFile = rootFileOverride || this.app.workspace.getActiveFile?.();
    if (!rootFile || rootFile.extension !== 'md') {
      new Notice('请先打开一个分类、来源或摘录笔记作为重分布根节点。', 6000);
      return null;
    }
    const fm = this.app.metadataCache.getFileCache(rootFile)?.frontmatter;
    if (!fm || !['category', 'source', 'extract'].includes(fm.type)) {
      new Notice('只能对分类、来源或摘录分支执行优先级重分布。', 6000);
      return null;
    }
    const rows = typeof this.getIRRows === 'function' ? this.getIRRows() : [];
    const items = batchOps.collectSubtreeTopics({
      rootFile,
      rows,
      includeRoot: fm.type !== 'category',
    });
    if (!items.length) {
      new Notice(`分支「${rootFile.basename}」下没有可调整优先级的活跃阅读主题。`, 6000);
      return null;
    }
    new SpreadPriorityModal(this.app, {
      rootTitle: rootFile.basename,
      items,
      onConfirm: plan => this._applyPrioritySpreadPlan(plan),
    }).open();
    return items;
  }

  async _applyPrioritySpreadPlan(plan = []) {
    const changed = (Array.isArray(plan) ? plan : []).filter(entry => entry && entry.changed);
    let applied = 0;
    let failed = 0;
    for (const entry of changed) {
      const file = this._fileByPath(entry.path);
      if (!file) { failed += 1; continue; }
      try {
        const outcome = await this.setPriorityFile(file, entry.toPriority, { quiet: true });
        if (!outcome || outcome.status === 'applied' || outcome.status === 'duplicate' || outcome.status === 'legacy') {
          applied += 1;
        } else {
          failed += 1;
        }
      } catch {
        failed += 1;
      }
    }
    if (typeof this._invalidateIRCollection === 'function') this._invalidateIRCollection(true);
    new Notice(`分支优先级重分布完成：已更新 ${applied} 项${failed ? `，失败 ${failed} 项` : ''}。`, 7000);
    return { applied, failed };
  }

  _migrationBackupDir() {
    return vaultMigration.migrationBackupDirFor(this);
  }

  async cleanupOrphanedCardStates(options = {}) {
    if (!this._identityBridge) {
      this.identityIndex = this.identityIndex || new EntityIdentityIndex();
      this._identityBridge = createIdentityIndexBridge({ app: this.app, plugin: this, index: this.identityIndex });
    }
    return this._identityBridge.cleanupOrphanedCardStates(options);
  }

  async previewVaultMigration() {
    return vaultMigration.previewPluginVaultMigration(this);
  }

  async openMigrationWizard() {
    const preview = await this.previewVaultMigration();
    const lastBackup = await vaultMigration.readLastPluginMigrationBackup(this);
    new MigrationWizardModal(this.app, {
      preview,
      lastBackup,
      onExecute: (plan, cardPlan) => this.executeVaultMigration(plan, cardPlan),
      onRollback: () => this.rollbackLastVaultMigration(),
    }).open();
    return preview;
  }

  async executeVaultMigration(plan, cardPlan = null) {
    const result = await vaultMigration.executePluginVaultMigration(this, plan, cardPlan);
    const totalApplied = (result.applied || 0) + (result.cardApplied || 0);
    const totalConflicts = (result.conflicts || 0) + (result.cardConflicts || 0);
    const totalFailed = (result.failed || 0) + (result.cardFailed || 0);
    const storeSuffix = result.storeKeysMigrated ? `，迁移 ${result.storeKeysMigrated} 条 FSRS 进度` : '';
    const rollbackSuffix = result.rolledBackOnFailure ? '（写入失败，已自动回滚确保无半写入）' : '（备份已保存）';
    new Notice(
      `迁移完成：已更新 ${totalApplied} 篇${storeSuffix}${totalConflicts ? `，冲突跳过 ${totalConflicts} 篇` : ''}${totalFailed ? `，失败 ${totalFailed} 篇` : ''}${rollbackSuffix}。`,
      9000,
    );
    return result;
  }

  async rollbackLastVaultMigration() {
    const outcome = await vaultMigration.rollbackPluginVaultMigration(this);
    if (outcome.missingBackup) {
      new Notice('没有可回滚的迁移备份记录。', 6000);
      return null;
    }
    if (outcome.readError) {
      new Notice(`读取迁移备份失败：${outcome.readError.message || '未知错误'}`, 7000);
      return null;
    }
    const result = outcome.result;
    const totalRestored = (result.restored || 0) + (result.cardRestored || 0);
    const totalConflicts = (result.conflicts || 0) + (result.cardConflicts || 0) + (result.storeConflicts || 0);
    const totalFailed = (result.failed || 0) + (result.cardFailed || 0);
    new Notice(
      `回滚完成：已恢复 ${totalRestored} 篇${result.storeKeysRestored ? `（含 ${result.storeKeysRestored} 条 FSRS 进度）` : ''}${totalConflicts ? `，保护已修改项 ${totalConflicts} 条` : ''}${totalFailed ? `，失败 ${totalFailed} 篇` : ''}。`,
      9000,
    );
    return result;
  }

  async _executePdfTocSplit(sourceFile, fm, chapters, totalPages) {
    if (!sourceFile || !fm || !Array.isArray(chapters) || !chapters.length) {
      return { created: 0, failed: 0, skipped: 0, failures: [] };
    }
    const unified = typeof this._mfUs1EffectiveMode === 'function' && this._mfUs1EffectiveMode() === 'unified';
    const parentTitle = sourceFile.basename;
    const priority = Math.min(100, Math.max(1, Number(fm.priority) || 50));
    const baseInterval = Math.max(1, Math.ceil(priority * 0.15));
    const sourceType = fm.source_type || 'pdf';
    const pdfPath = fm.pdf_path || fm.sioyek_path || null;
    const pdfVaultPath = fm.pdf_vault_path || null;
    const dateAdded = fm.date_added || this._todayKey();
    const fmt = dateCore.normalizeDateFormat(this.settings?.misc?.date_format);
    const folder = this.sourcesFolder();
    await this._ensureVaultFolder(folder);

    let created = 0;
    const skipped = [];
    const failures = [];
    const createdLinks = [];

    for (let i = 0; i < chapters.length; i++) {
      const ch = chapters[i];
      const num = String(i + 1).padStart(2, '0');
      const safeTitle = pdfToc.sanitizeChapterFilename(ch.title) || `Chapter ${i + 1}`;
      const name = pdfToc.sanitizeChapterFilename(`${parentTitle} - Ch${num} ${safeTitle}`) || `${parentTitle} - Ch${num}`;
      const chapterPath = `${folder}/${name}.md`;
      const requestId = `split-book:${sourceFile.path}:${i + 1}:${ch.title}`;

      const existing = this._fileByPath(chapterPath);
      if (existing) {
        const existingFm = this.app.metadataCache.getFileCache(existing)?.frontmatter;
        let looksLikeCreated = false;
        if (existingFm && typeof existingFm.mf_id === 'string' && existingFm.mf_id && existingFm.type === 'source') {
          const parentLink = String(existingFm.parent || '').trim();
          if (parentLink === `[[${parentTitle}]]` || parentLink === JSON.stringify(`[[${parentTitle}]]`)) {
            const existingText = await this.app.vault.read(existing);
            looksLikeCreated = existingText.includes(`<!-- mf-split:${requestId} -->`);
          }
        }
        if (!unified || looksLikeCreated) {
          skipped.push(name);
          createdLinks.push(`- [[${name}]] (p.${ch.start}–${ch.end})`);
          continue;
        }
        failures.push(`${ch.title}:E_IDENTITY_CONFLICT`);
        continue;
      }

      const nextDate = new Date();
      nextDate.setHours(0, 0, 0, 0);
      nextDate.setDate(nextDate.getDate() + baseInterval + i);
      const content = pdfToc.buildChapterNoteContent({
        parentTitle,
        chapter: ch,
        index: i,
        totalPages,
        priority,
        interval: baseInterval + i,
        nextReview: dateCore.formatDate(nextDate, fmt),
        dateAdded,
        sourceType,
        pdfPath,
        pdfVaultPath,
        aFactor: 1.5,
      });

      const outcome = await this._mfUs1CreateSplitNote({
        path: chapterPath,
        content: `${content}\n<!-- mf-split:${requestId} -->\n`,
        kind: 'source',
        priority,
        parentFile: sourceFile,
        requestId,
      });
      if (outcome.status === 'applied' || outcome.status === 'duplicate' || outcome.status === 'created') {
        created += 1;
        createdLinks.push(`- [[${name}]] (p.${ch.start}–${ch.end})`);
      } else {
        failures.push(`${ch.title}:${outcome.status}${outcome.reason ? `/${outcome.reason}` : ''}`);
      }
    }

    if (failures.length) {
      new Notice(`目录拆章部分失败 ${created}/${chapters.length}：${failures.slice(0, 3).join('；')}。未修改父来源状态，可重试。`, 12000);
      return { created, failed: failures.length, skipped: skipped.length, failures };
    }

    if (createdLinks.length && typeof this.app.vault.process === 'function') {
      await this.app.vault.process(sourceFile, cur => {
        if (cur.includes('## Chapters')) return cur;
        return `${String(cur).trimEnd()}\n\n## Chapters\n\n${createdLinks.join('\n')}\n`;
      });
    }
    if (typeof this._invalidateIRCollection === 'function') this._invalidateIRCollection(true);
    const skipMsg = skipped.length ? `（跳过已存在 ${skipped.length} 章）` : '';
    new Notice(`已按 PDF 目录拆出 ${created} 个章节${skipMsg}。`, 8000);
    return { created, failed: 0, skipped: skipped.length, failures: [] };
  }


  _activePdfPageNumber(sourceFile = null) {
    let pdfPath = null;
    if (sourceFile) {
      const fm = this.app.metadataCache.getFileCache(sourceFile)?.frontmatter;
      pdfPath = this._pdfFileForSource(fm)?.path || null;
    } else {
      const active = this.app.workspace.getActiveFile();
      if (active?.extension === 'pdf') pdfPath = active.path;
    }
    if (!pdfPath) return null;
    const view = this.app.workspace.getLeavesOfType('pdf')
      .map(leaf => leaf.view)
      .find(candidate => candidate?.file?.path === pdfPath);
    return pdfPage.currentPageNumber(view);
  }

  async clipboardExtract(sourceFile = null) {
    const pageFallback = this._activePdfPageNumber(sourceFile);
    const created = await this.createTimestampExtract({ sourceFile, pageFallback, fromSelection: false, open: false });
    if (created) this._promptOpenExtract(created);
    return created;
  }

  _isSilentExtractEnabled() {
    return Boolean(this.settings?.misc?.silent_extract);
  }

  _promptOpenExtract(file) {
    if (this._isSilentExtractEnabled()) return;
    new ExtractOpenModal(this.app, {
      file,
      onOpenFile: async target => {
        const leaf = this.app.workspace.getLeaf('tab');
        await leaf.openFile(target);
      },
    }).open();
  }


  async buildSubsetSession(paths, { openFirst = true, label = '筛选' } = {}) {
    const queue = [];
    const seen = new Set();
    for (const path of Array.isArray(paths) ? paths : []) {
      if (!path || seen.has(path)) continue;
      seen.add(path);
      const tfile = this.app.vault.getAbstractFileByPath(path);
      if (!(tfile instanceof TFile)) continue;
      const fm = this.app.metadataCache.getFileCache(tfile)?.frontmatter;
      if (!fm || (fm.type !== 'source' && fm.type !== 'extract' && fm.type !== 'card')) continue;
      queue.push({ tfile, fm });
    }
    if (!queue.length) {
      new Notice('筛选结果里没有可复习的阅读项。');
      return;
    }
    await this.persistSessionSnapshot(queue);
    this._markCollectionViewsStale();
    this._flushDeferredCollectionRenders();
    new Notice(`已建立「${label}」复习会话 · ${queue.length} 项`, 6000);
    if (openFirst) await this.nextElement({ fromStart: true });
  }

  async buildSessionQueue(options = {}) {
    await this._maybeAutoOverload();
    return super.buildSessionQueue(options);
  }

  async _maybeAutoOverload() {
    if (!this.settings?.misc?.auto_overload) return;
    // R4: Unified never executes Mercy silently; it only surfaces a suggestion.
    if (this._mfUs1EffectiveMode() === 'unified') {
      const autoThreshold = Math.max(1, Number(this.settings.misc.overload_threshold) || 10);
      const { projectTopic } = require('./integration/topic-projection.js');
      const todayKey = this._todayKey();
      const autoOverdue = this.getIRRows()
        .map(row => projectTopic(row, { mode: this._mfUs1EffectiveMode() }))
        .filter(item => item.queueEligible && item.effectiveDue && item.effectiveDue < todayKey);
      if (autoOverdue.length >= autoThreshold) {
        new Notice(`今日有 ${autoOverdue.length} 个逾期主题。Unified 模式不会自动摊平，请在「Mercy」菜单确认执行。`, 10000);
      }
      return;
    }
    const threshold = Math.max(1, Number(this.settings.misc.overload_threshold) || 10);
    const overdue = this._overdueTopics();
    if (overdue.length <= threshold) return;
    await this.spreadOverdue(overdue, 7);
    new Notice(`自动过载：${overdue.length} 个逾期主题已按 7 天摊平。`, 7000);
  }

  openUserGuide() {
    new MemoFlowUserGuideModal(this.app).open();
  }

  async _openReviewView(mode, paths) {
    const leaf = this.app.workspace.getLeavesOfType(REVIEW_VIEW_TYPE)[0];
    if (leaf?.view?.configure) {
      await leaf.view.configure({ mode, paths });
      this.app.workspace.revealLeaf(leaf);
      return;
    }
    this._reviewConfig = { mode, paths };
    const nextLeaf = this.app.workspace.getLeaf('tab');
    await nextLeaf.setViewState({ type: REVIEW_VIEW_TYPE, active: true });
    this.app.workspace.revealLeaf(nextLeaf);
  }

  async startLearning() {
    await this.buildSessionQueue({ openFirst: true });
  }

  async openUnifiedReview() {
    let session = this.settings?.session;
    if (!session || session.date !== this._todayKey() || !Array.isArray(session.paths) || !session.paths.length) {
      await this.buildSessionQueue({ openFirst: false });
      session = this.settings?.session;
      if (!session || !Array.isArray(session.paths) || !session.paths.length) return;
    }
    await this._openReviewView('learn', session.paths.slice());
  }

  isBuiltInFsrsEnabled() {
    return this.getCardSchedulerRegistry().getActiveId() === 'builtin-fsrs';
  }

  _fsrsConfig() {
    const retention = Number(this.settings?.cards?.desired_retention);
    const threshold = Number(this.settings?.cards?.leech_threshold);
    return {
      desiredRetention: Number.isFinite(retention) && retention >= 0.7 && retention <= 0.97 ? retention : 0.9,
      leechThreshold: Number.isInteger(threshold) && threshold >= 2 && threshold <= 50 ? threshold : 8,
    };
  }

  _ensureFsrsStore() {
    if (!this.settings) this.settings = {};
    if (!this.settings.fsrs_store || typeof this.settings.fsrs_store !== 'object') {
      this.settings.fsrs_store = {};
    }
    return this.settings.fsrs_store;
  }

  _fsrsTodayIso(todayInput = new Date()) {
    if (typeof todayInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(todayInput)) return todayInput;
    const d = todayInput instanceof Date ? todayInput : new Date(todayInput);
    if (!Number.isNaN(d.getTime())) return dateCore.formatDate(d, 'YYYY-MM-DD');
    return typeof this._mfUs1IsoTodayFrom === 'function'
      ? this._mfUs1IsoTodayFrom(this._todayKey())
      : dateCore.formatDate(new Date(), 'YYYY-MM-DD');
  }

  async getDueFsrsSubCards(file, todayInput = new Date()) {
    if (!file) return [];
    const scheduler = this.getCardSchedulerRegistry().get('builtin-fsrs');
    return scheduler.getDueSubCardsForFile(file, this._fsrsTodayIso(todayInput), { includePreviews: true });
  }

  async _fsrsCardNoteIsDue(file, todayInput = new Date()) {
    const scheduler = this.getCardSchedulerRegistry().get('builtin-fsrs');
    return scheduler.isNoteDue(file, this._fsrsTodayIso(todayInput));
  }

  async gradeFsrsSubCard(file, cardId, rating, todayInput = new Date()) {
    if (!file || !cardId) return null;
    const scheduler = this.getCardSchedulerRegistry().get('builtin-fsrs');
    return scheduler.review(cardId, rating, {
      file,
      dateIso: this._fsrsTodayIso(todayInput),
    });
  }

  async forgetCard(cardId, options = {}) {
    return this.getActiveCardScheduler().forget(cardId, options);
  }

  async undoCardReview(eventId, options = {}) {
    const scheduler = this.getActiveCardScheduler();
    const analytics = this.getAnalyticsService();
    await this.flushAnalyticsEvents();

    const targetEventId = eventId ? String(eventId).trim() : null;
    const targetCardId = options.cardId || options.entityId || null;

    if (analytics?.undoService && (targetEventId || targetCardId)) {
      const storedEvent = targetEventId
        ? await analytics.eventStore.getById(targetEventId)
        : await analytics.eventStore.getLatestEvent(targetCardId, { onlyUndoable: true });

      if (storedEvent) {
        const undoRes = await analytics.undoReviewById(storedEvent.eventId, options);
        if (!undoRes?.ok) return undoRes;

        if (typeof scheduler?.markEventUndone === 'function') {
          scheduler.markEventUndone(storedEvent.eventId, undoRes.undoEvent?.eventId || null);
        }
        const resolvedFile = this._resolveCardFileForProjection({
          file: options.file || null,
          filePath: options.filePath || null,
          noteId: storedEvent.noteId || null,
        });
        if (typeof scheduler?.invalidateCache === 'function') {
          scheduler.invalidateCache(resolvedFile?.path || options.filePath || null);
        }
        if (typeof this.saveSettings === 'function') {
          await this.saveSettings();
        }
        if (typeof this._invalidateIRCollection === 'function') {
          this._invalidateIRCollection(false);
        }
        this._triggerCardNoteProjectionAsync({
          file: resolvedFile,
          filePath: options.filePath || null,
          noteId: storedEvent.noteId || null,
        });
        return {
          ok: true,
          eventId: storedEvent.eventId,
          undoEventId: undoRes.undoEvent?.eventId || null,
          undoEvent: undoRes.undoEvent || null,
          cardId: storedEvent.entityId,
          restoredState: undoRes.restoredState,
        };
      }
    }

    const fallbackRes = await scheduler.undoReview(targetEventId, options);
    if (fallbackRes?.ok) {
      this._triggerCardNoteProjectionAsync({
        file: options.file || null,
        filePath: options.filePath || null,
      });
    }
    return fallbackRes;
  }

  async openCardSourceNote(cardFile) {
    if (!cardFile) return null;
    const fm = this.app.metadataCache.getFileCache(cardFile)?.frontmatter;
    const targetName = treeCore.linkTargetName(fm?.source);
    if (!targetName) {
      new Notice('该卡片没有关联的父摘录或来源笔记。', 5000);
      return null;
    }
    const dest = this.app.metadataCache.getFirstLinkpathDest?.(targetName, cardFile.path)
      || (typeof this.getIRRows === 'function'
        ? this.getIRRows().find(row => String(row.tfile?.basename || '').toLowerCase() === targetName.toLowerCase())?.tfile
        : null);
    if (!dest) {
      new Notice(`找不到父笔记：${targetName}`, 5000);
      return null;
    }
    const leaf = this.app.workspace.getLeaf('tab');
    await leaf.openFile(dest);
    return dest;
  }

  async importSrProgressToFsrs() {
    const scheduler = this.getCardSchedulerRegistry().get('builtin-fsrs');
    const result = await scheduler.migrateFromLegacy();
    const upgradedNote = result.upgradedKeys > 0 ? `，升级稳定键 ${result.upgradedKeys} 条` : '';
    new Notice(`SR 进度导入完成：扫描 ${result.scannedNotes} 篇卡片笔记，新导入 ${result.totalImported} 张子卡进度${upgradedNote}（未修改原笔记）。`, 8000);
    return { scannedNotes: result.scannedNotes, totalImported: result.totalImported, upgradedKeys: result.upgradedKeys };
  }

  async openLeechReview() {
    const scheduler = this.getActiveCardScheduler();
    const cfg = this._fsrsConfig();
    const leeches = await scheduler.listLeeches({ threshold: cfg.leechThreshold });
    if (!leeches.length) {
      new Notice(`当前没有达到阈值（≥${cfg.leechThreshold} 次遗忘）的顽固错题（Leech）。`, 6000);
      return [];
    }
    const uniquePaths = Array.from(new Set(leeches.map(entry => entry.path)));
    new Notice(`发现 ${leeches.length} 张顽固错题（涉及 ${uniquePaths.length} 篇卡片笔记），已进入重构复习队列。`, 7000);
    await this._openReviewView('cards', uniquePaths);
    return leeches;
  }

  async openCardReview() {
    const scheduler = this.getActiveCardScheduler();
    if (!scheduler || !scheduler.isReady()) {
      this._notifyCardSchedulerUnavailable(scheduler);
      return;
    }
    const todayIso = this._fsrsTodayIso(new Date());
    const dueCards = await scheduler.listDueCards(todayIso);
    const paths = Array.from(new Set(dueCards.map(item => item.filePath).filter(Boolean)));
    if (!paths.length) {
      new Notice('今天没有到期卡片。');
      return;
    }
    await this._openReviewView('cards', paths);
  }

  async openPriorityDialog(file = this.app.workspace.getActiveFile(), { onApplied = null } = {}) {
    if (!file || file.extension !== 'md') {
      new Notice('请先打开来源或摘录笔记。');
      return;
    }
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    if (!fm || (fm.type !== 'source' && fm.type !== 'extract')) {
      new Notice('只能给来源或摘录设置优先级。');
      return;
    }
    const current = priorityCore.normalizePriority(fm.priority);
    new MemoFlowPriorityModal(this.app, {
      file,
      current,
      onApply: async result => {
        const original = priorityCore.normalizePriority(fm.priority);
        const next = result.boost
          ? priorityCore.boostPriority(original, result.boost)
          : priorityCore.normalizePriority(result.priority, original);
        if (next === original) {
          new Notice(`优先级保持 P${original}。`);
          return;
        }
        const outcome = await this.setPriorityFile(file, next, {
          quiet: true,
          legacy: async () => {
            await this.app.fileManager.processFrontMatter(file, fmw => {
              if (result.boost && fmw.boost_from == null) fmw.boost_from = original;
              fmw.priority = next;
            });
            // metadataCache may still hold the old frontmatter object for a tick;
            // mutate it so the visible chip updates immediately.
            fm.priority = next;
            new Notice(`优先级 P${original} → P${next}`);
            if (typeof this._invalidateIRCollection === 'function') this._invalidateIRCollection(true);
            await this._syncReadingSurface();
            await onApplied?.();
          },
        });
        if (outcome.status === 'legacy') return; // legacy path already applied and notified
        if (outcome.status === 'applied' || outcome.status === 'duplicate') {
          // Only a confirmed write updates the visible state.
          fm.priority = next;
          this._mfUs1ShowActionResult(outcome);
          if (typeof this._invalidateIRCollection === 'function') this._invalidateIRCollection(true);
          await this._syncReadingSurface();
          await onApplied?.();
          return;
        }
        this._mfUs1ShowActionResult(outcome);
      },
    }).open();
  }

  _overdueTopics() {
    const format = dateCore.normalizeDateFormat(this.settings?.misc?.date_format);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return this.getIRRows().filter(row => {
      const fm = row.fm;
      if (!fm || fm.type === 'card') return false;
      if (fm.status === 'done' || fm.status === 'container' || fm.status === 'dismissed' || fm.status === 'inbox') return false;
      const date = dateCore.parseDate(fm.next_review, format);
      return Boolean(date && date < today);
    });
  }

  async latestUndoableMercyBatch() {
    if (!this.mfUs1BatchStore || typeof this.mfUs1BatchStore.latestBatch !== 'function') return null;
    try {
      const batch = await this.mfUs1BatchStore.latestBatch('MERCY');
      if (!batch || !Array.isArray(batch.results) || !Array.isArray(batch.items)) return null;
      const appliedIds = new Set(
        batch.results
          .filter(entry => entry && entry.status === 'applied' && entry.topicId)
          .map(entry => String(entry.topicId).toLowerCase()),
      );
      if (!appliedIds.size) return null;
      const revisions = Array.isArray(batch.revisions)
        ? batch.revisions.filter(entry => entry && entry.topicId && Number.isInteger(entry.revision))
        : [];
      if (!revisions.length) return null;
      const appliedItems = batch.items.filter(item => item && item.topicId && appliedIds.has(String(item.topicId).toLowerCase()));
      let restorableCount = appliedItems.length;
      if (typeof this._mfUs1RowByTopicId === 'function' && typeof this._mfUs1NotBeforeOf === 'function') {
        restorableCount = appliedItems.filter(item => {
          const row = this._mfUs1RowByTopicId(item.topicId);
          return Boolean(row && this._mfUs1NotBeforeOf(row) === item.notBefore);
        }).length;
      }
      if (!restorableCount) return null;
      return {
        batchId: batch.batchId,
        today: batch.today,
        windowDays: batch.windowDays,
        appliedCount: appliedIds.size,
        restorableCount,
      };
    } catch (error) {
      console.error('[MemoFlow] could not inspect latest Mercy batch', error);
      return null;
    }
  }

  previewOverloadMercy(days) {
    if (this._mfUs1EffectiveMode() !== 'unified') return null;
    const { buildMercyPreview } = require('./integration/mercy-host.js');
    const { projectTopic, toQueueTopic } = require('./integration/topic-projection.js');
    if (typeof this._mfUs1RefreshRows === 'function') this._mfUs1RefreshRows();
    const today = typeof this._mfUs1IsoTodayFrom === 'function'
      ? this._mfUs1IsoTodayFrom(this._todayKey())
      : this._todayKey();
    const rows = this.getIRRows();
    const topics = rows
      .map(row => projectTopic(row, { mode: this._mfUs1EffectiveMode() }))
      .filter(item => item.writable && item.status === 'active' && item.effectiveDue && item.effectiveDue <= today)
      .map(toQueueTopic);
    if (!topics.length) return null;
    const budgetMinutes = (this.settings?.queueConfig && this.settings.queueConfig.dailyBudgetMinutes)
      || this.settings?.queueBudgetMinutes
      || 30;
    return buildMercyPreview({
      topics,
      today,
      windowDays: Number(days) || 7,
      budgetPerDay: budgetMinutes,
      config: this.settings?.queueConfig || undefined,
    });
  }

  async undoLastMercy() {
    if (typeof this.mercyUndoLast !== 'function') {
      new Notice('当前环境不支持撤销 Mercy。');
      return null;
    }
    const outcome = await this.mercyUndoLast();
    if (typeof this._invalidateIRCollection === 'function') this._invalidateIRCollection(true);
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      await leaf.view?.refresh?.();
    }
    return outcome;
  }

  async openOverloadDialog() {
    const overdue = this._overdueTopics();
    const latestMercyBatch = await this.latestUndoableMercyBatch();
    if (!overdue.length && !latestMercyBatch) {
      new Notice('当前没有逾期阅读主题。');
      return;
    }
    new MemoFlowOverloadModal(this.app, {
      overdueCount: overdue.length,
      latestMercyBatch,
      buildPreview: days => this.previewOverloadMercy(days),
      onChoose: days => this.spreadOverdue(overdue, days),
      onUndo: () => this.undoLastMercy(),
    }).open();
  }

  async spreadOverdue(overdueRows, days) {
    if (this._mfUs1EffectiveMode() === 'unified') {
      return this.mercyUnified({ windowDays: Number(days) || 7 });
    }
    return this._mfUs1RunLegacy({ action: 'MERCY_APPLY' }, () => this._spreadOverdueLegacy(overdueRows, days));
  }

  async _spreadOverdueLegacy(overdueRows, days) {
    const format = dateCore.normalizeDateFormat(this.settings?.misc?.date_format);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const rows = overdueRows
      .slice()
      .sort((a, b) => {
        const pa = Number(a.fm.priority) || 50;
        const pb = Number(b.fm.priority) || 50;
        if (pa !== pb) return pa - pb;
        return String(a.fm.next_review || '').localeCompare(String(b.fm.next_review || ''));
      });
    let updated = 0;
    for (let rank = 0; rank < rows.length; rank++) {
      const offset = Math.floor((rank * days) / rows.length);
      const date = new Date(today.getTime());
      date.setDate(date.getDate() + offset);
      const nextReview = dateCore.formatDate(date, format);
      await this.app.fileManager.processFrontMatter(rows[rank].tfile, fmw => {
        fmw.next_review = nextReview;
        fmw.interval = Math.max(1, offset);
      });
      updated++;
    }
    new Notice(`Mercy：${updated} 个逾期主题摊平到未来 ${days} 天。`, 7000);
    if (typeof this._invalidateIRCollection === 'function') this._invalidateIRCollection(true);
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      await leaf.view?.refresh?.();
    }
  }

  _posToOffset(editor, content, pos) {
    if (editor && typeof editor.posToOffset === 'function') return editor.posToOffset(pos);
    const lines = String(content || '').split('\n');
    const targetLine = Math.max(0, Math.min(lines.length - 1, Number(pos?.line) || 0));
    let offset = 0;
    for (let i = 0; i < targetLine; i++) offset += lines[i].length + 1;
    return offset + Math.max(0, Number(pos?.ch) || 0);
  }

  async quickCloze(fileOverride = null) {
    const file = fileOverride || this.app.workspace.getActiveFile();
    if (!file) {
      new Notice('请先打开来源或摘录笔记，并选中要挖空的词句。', 5000);
      return null;
    }
    if (file.extension === 'pdf') {
      new Notice('PDF 页面暂不支持直接一键挖空；请先「选区摘录」生成摘录笔记后再一键挖空。', 6000);
      return null;
    }
    if (file.extension !== 'md') {
      new Notice('只能从 Markdown 来源或摘录笔记一键挖空。', 5000);
      return null;
    }
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    if (!fm || (fm.type !== 'source' && fm.type !== 'extract')) {
      new Notice('只能从来源或摘录笔记一键挖空。', 5000);
      return null;
    }

    const activeView = this.app.workspace.getActiveViewOfType?.(MarkdownView);
    const view = activeView?.file?.path === file.path
      ? activeView
      : (this.app.workspace.getLeavesOfType?.('markdown') || [])
        .map(leaf => leaf.view)
        .find(candidate => candidate?.file?.path === file.path) || null;

    let content = null;
    let fromOffset = null;
    let toOffset = null;

    const editorSelection = view?.editor?.getSelection?.() || '';
    if (editorSelection) {
      content = String(view.editor.getValue());
      fromOffset = this._posToOffset(view.editor, content, view.editor.getCursor('from'));
      toOffset = this._posToOffset(view.editor, content, view.editor.getCursor('to'));
    } else {
      const domSel = globalThis.window?.getSelection?.();
      const domText = domSel && !domSel.isCollapsed ? String(domSel.toString() || '') : '';
      const anchorNode = domSel?.anchorNode || null;
      const inView = !view?.contentEl
        || typeof view.contentEl.contains !== 'function'
        || !anchorNode
        || view.contentEl.contains(anchorNode);
      if (domText && inView) {
        content = await this.app.vault.cachedRead(file);
        const located = quickClozeCore.findUniqueSelectionOffsets(content, domText);
        if (!located.ok) {
          new Notice(located.message, 6000);
          return null;
        }
        fromOffset = located.fromOffset;
        toOffset = located.toOffset;
      }
    }

    if (content == null || fromOffset == null || toOffset == null) {
      new Notice('请先选中要挖空的词句，再执行一键挖空。', 5000);
      return null;
    }

    const built = quickClozeCore.buildQuickClozeFromDocument({ content, fromOffset, toOffset });
    if (!built.ok) {
      new Notice(built.message, 6000);
      return null;
    }

    const validated = cardCore.validateCardInput({ format: 'cloze', question: built.question });
    if (!validated.ok) {
      new Notice(validated.message, 6000);
      return null;
    }

    const created = await this._createSpacedRepetitionCard(file, {
      format: 'cloze',
      question: validated.value.question,
    });
    if (typeof this._invalidateIRCollection === 'function') this._invalidateIRCollection(true);
    const preview = built.selected.length > 24 ? `${built.selected.slice(0, 24)}…` : built.selected;
    const activeScheduler = this.getActiveCardScheduler();
    const cardSuffix = activeScheduler?.isReady()
      ? ''
      : (activeScheduler?.id === 'spaced-repetition'
        ? '（启用 Spaced Repetition 或切换为内置 FSRS 后才能复习）'
        : '（闪卡调度引擎未就绪）');
    new Notice(`已生成挖空卡：${created.name} · [${preview}]${cardSuffix}`, 6000);
    return created;
  }

  async openCardDialog(file = this.app.workspace.getActiveFile()) {
    if (!file || file.extension !== 'md') {
      new Notice('请先打开来源或摘录笔记再制卡。');
      return;
    }
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    if (!fm || (fm.type !== 'source' && fm.type !== 'extract')) {
      new Notice('只能从来源或摘录制卡。');
      return;
    }
    const body = await this.app.vault.cachedRead(file).catch(() => '');
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    const selection = activeView?.file?.path === file.path
      ? (activeView.editor?.getSelection?.() || '')
      : '';
    const prefill = { question: cardCore.buildCardPrefill(body, selection, 400), answer: '' };
    new MemoFlowCardModal(this.app, {
      parentFile: file,
      prefill,
      onSubmit: async value => {
        const created = await this._createSpacedRepetitionCard(file, {
          format: value.format,
          question: value.question,
          answer: value.answer,
        });
        const activeScheduler = this.getActiveCardScheduler();
        const cardReady = Boolean(activeScheduler && activeScheduler.isReady());
        const suffix = cardReady
          ? ''
          : (activeScheduler?.id === 'spaced-repetition'
            ? '（启用 Spaced Repetition 或切换为内置 FSRS 后才能复习）'
            : '（闪卡调度引擎未就绪）');
        new Notice(`卡片已创建：${created.name}${suffix}`, 6000);
        if (typeof this._invalidateIRCollection === 'function') this._invalidateIRCollection(true);
        const leaf = this.app.workspace.getLeaf('tab');
        await leaf.openFile(created.file);
        await this._syncReadingSurface();
      },
    }).open();
  }

  // ---------------------------------------------------------------------------
  // Timestamped extract with a citation back to the PDF page
  // ---------------------------------------------------------------------------

  _hierarchyRows() {
    try {
      return this.getIRRows();
    } catch (error) {
      return [];
    }
  }

  _isUniqueIRBasename(name) {
    const key = String(name || '').toLowerCase();
    if (!key) return false;
    return this._hierarchyRows().filter(row => row.tfile.basename.toLowerCase() === key).length === 1;
  }

  // Follow source links from an Extract to the original root Source.
  // Old data may store the direct parent in `source`, so this walks the chain.
  _resolveTopicRoot(file, fm, seen = new Set(), depth = 0) {
    if (!file || !fm || depth > 64) return null;
    if (fm.type === 'source') return { file, fm };
    if (fm.type !== 'extract') return null;
    if (seen.has(file.path)) return null;
    const nextSeen = new Set(seen);
    nextSeen.add(file.path);
    const name = treeCore.linkTargetName(fm.source) || treeCore.linkTargetName(fm.parent);
    if (!name) return null;
    const matches = this._hierarchyRows().filter(row => row.tfile.basename.toLowerCase() === name.toLowerCase());
    if (matches.length !== 1) return null;
    return this._resolveTopicRoot(matches[0].tfile, matches[0].fm, nextSeen, depth + 1);
  }

  // Resolve the current direct parent and the original root without changing
  // how existing priority/A-Factor/interval writes are calculated.
  _resolveExtractContext({ active = null, sourceFile = null } = {}) {
    const candidate = sourceFile || active;
    if (!candidate) return null;
    if (candidate.extension === 'pdf') {
      const source = this._resolveExtractSource(active);
      return source ? { direct: source, root: source } : null;
    }
    if (candidate.extension !== 'md') return null;
    const fm = this.app.metadataCache.getFileCache(candidate)?.frontmatter;
    if (!fm || (fm.type !== 'source' && fm.type !== 'extract')) return null;
    const direct = { file: candidate, fm };
    const root = fm.type === 'source' ? direct : this._resolveTopicRoot(candidate, fm);
    if (!root || root.fm.type !== 'source') return null;
    if (!this._isUniqueIRBasename(direct.file.basename) || !this._isUniqueIRBasename(root.file.basename)) return null;
    return { direct, root };
  }

  _resolveExtractSource(active) {
    if (!active) return null;
    if (active.extension === 'md') {
      const fm = this.app.metadataCache.getFileCache(active)?.frontmatter;
      if (fm?.type === 'source') return { file: active, fm };
      if (fm?.type === 'extract') {
        const link = String(fm.source || fm.parent || '');
        const name = link.replace(/^\[\[/, '').replace(/\]\]$/, '').split('|')[0].split('#')[0].trim();
        const dest = name ? this.app.metadataCache.getFirstLinkpathDest(name, active.path) : null;
        if (dest instanceof TFile) {
          const destFm = this.app.metadataCache.getFileCache(dest)?.frontmatter;
          if (destFm?.type === 'source') return { file: dest, fm: destFm };
        }
      }
      return null;
    }
    if (active.extension === 'pdf') {
      for (const row of this.getIRRows()) {
        const fm = row.fm;
        if (!fm || fm.type !== 'source') continue;
        const candidates = [fm.pdf_vault_path, fm.pdf_path]
          .filter(Boolean)
          .map(value => String(value).replace(/^\/+/, '').split('#')[0]);
        if (candidates.some(path => path === active.path || active.path.endsWith('/' + path))) {
          return { file: row.tfile, fm };
        }
      }
    }
    return null;
  }

  _getRefineStore() {
    if (!this._refineStore) {
      this._refineStore = new RefineHistoryStore({ adapter: this.app.vault.adapter });
    }
    return this._refineStore;
  }

  async openRefineHistory() {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const file = view?.file || this.app.workspace.getActiveFile();
    if (!file || file.extension !== 'md') {
      new Notice('请先打开一个 Markdown 摘录。');
      return;
    }
    try {
      const disk = await this.app.vault.read(file);
      const currentContent = view?.editor?.getValue?.() ?? disk;
      const currentDirty = view?.editor ? currentContent !== disk : false;
      let model = null;
      let error = null;
      try {
        const detailed = await this._getRefineStore().listEntriesDetailed(file.path);
        let trust = null;
        try {
          await assertCurrentTrustedState({
            entries: detailed.entries,
            notePath: file.path,
            currentContent,
            editorContent: view?.editor ? currentContent : null,
          });
          trust = { ok: true };
        } catch (trustError) {
          trust = { ok: false, code: trustError.code || 'UNTRUSTED', message: trustError.message || '当前正文不在可信历史链上' };
        }
        model = buildHistoryView({
          entries: detailed.entries,
          currentContent,
          currentPath: file.path,
          currentDirty,
          errors: detailed.errors,
          orphanPaths: detailed.orphanPaths,
          trust,
        });
      } catch (readError) {
        error = readError;
        model = buildHistoryView({
          entries: [],
          currentContent,
          currentPath: file.path,
          currentDirty,
        });
      }
      let modal = null;
      modal = new RefineHistoryModal(this.app, {
        path: file.path,
        model,
        error,
        onRestore: target => this._restoreHistoryTarget(target, modal),
      });
      modal.open();
    } catch (error) {
      new Notice(`无法打开精简历史：${error.message || '未知错误'}。笔记未修改。`, 8000);
    }
  }

  async _restoreHistoryTarget(target, modal) {
    if (!target) return null;
    const result = await this._getRefineController().restoreVersion({
      targetOperationId: target.operationId,
      targetSide: target.side,
    });
    if (result && result.operationId) {
      modal?.close?.();
      await this.openRefineHistory();
    }
    return result;
  }

  _getRefineController() {
    if (!this._refineController) {
      this._refineStore = this._getRefineStore();
      this._refineController = new RefineEditorController({
        app: this.app,
        store: this._refineStore,
        settings: this.settings,
        notice: (message, duration) => new Notice(message, duration),
        getActiveView: () => this.app.workspace.getActiveViewOfType(MarkdownView),
        promptPreview: options => new Promise(resolve => {
          new RefinePreviewModal(this.app, options).open().then(resolve);
        }),
        promptRestore: options => new Promise(resolve => {
          const current = String(options.currentBody || '').slice(0, 500);
          const restored = String(options.restoredBody || '').slice(0, 500);
          new ConfirmActionModal(this.app, {
            title: '恢复上次精简？',
            body: `当前正文：\n${current}\n\n将恢复为：\n${restored}\n\nFrontmatter、parent/source 和调度数据不会修改。`,
            confirmText: '恢复',
            onConfirm: () => resolve(true),
            onCancel: () => resolve(false),
          }).open();
        }),
        promptVersionRestore: options => new Promise(resolve => {
          new RefineRestoreModal(this.app, {
            ...options,
            targetCreatedAt: options.targetCreatedAt ? formatTime(options.targetCreatedAt) : '',
            onConfirm: () => resolve(true),
            onCancel: () => resolve(false),
          }).open();
        }),
      });
    }
    return this._refineController;
  }

  _selectionOrClipboard(fromSelection) {
    if (fromSelection) {
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      const selected = view?.editor?.getSelection?.() || '';
      if (selected.trim()) return selected.trim();
    }
    return null;
  }

  async _ensureVaultFolder(folder) {
    if (this._fileByPath(folder)) return;
    const parts = String(folder).split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!this._fileByPath(current)) {
        try {
          await this.app.vault.createFolder(current);
        } catch (error) {
          if (!this._fileByPath(current)) throw error;
        }
      }
    }
  }

  async createTimestampExtract(options = {}) {
    // Creation has its own prompt flow and the writer below routes the write
    // through the MF-US-1 creation gateway. Sending CREATE_EXTRACT through the
    // scheduling host produced "eventId must be a UUID" on the reading bar.
    return this._createTimestampExtractLegacy(options);
  }

  async _createTimestampExtractLegacy({ fromSelection = true, text = null, sourceFile = null, page = null, pageFallback = null, pdfSelection = null, pdfRects = null, epubPath = null, epubChapter = null, epubCfi = null, epubQuote = null, citationOverride = null, open = true } = {}) {
    const active = this.app.workspace.getActiveFile();
    const context = this._resolveExtractContext({ active, sourceFile });
    if (!context) {
      new Notice('请先打开 Incremental Reading 来源或摘录，或对应的 PDF。');
      return null;
    }
    const direct = context.direct;
    const root = context.root;
    // Preserve the existing 0.1 scheduling write target per entry point:
    // active extract -> root; explicit sourceFile -> that file.
    const scheduling = sourceFile ? direct : root;
    const parentTitle = direct.fm.type === 'extract' ? direct.file.basename : null;
    let body = text != null ? String(text) : this._selectionOrClipboard(fromSelection);
    if (!body) {
      try {
        body = (await navigator.clipboard.readText()).trim();
      } catch (error) {
        new Notice('无法读取剪贴板。');
        return null;
      }
    }
    body = String(body || '').trim();
    if (!body) {
      new Notice('剪贴板为空，也没有选中文字。');
      return null;
    }

    const parsed = extractCore.parsePdfSelection(body);
    let pdfPath = null;
    if (parsed.target && this._fileByPath(parsed.target)) pdfPath = parsed.target;
    if (!pdfPath) {
      for (const candidate of [root.fm.pdf_vault_path, root.fm.pdf_path]) {
        const path = candidate ? String(candidate).replace(/^\/+/, '').split('#')[0] : '';
        if (path && this._fileByPath(path)) {
          pdfPath = path;
          break;
        }
      }
    }
    const resolvedPage = Number(page) > 0
      ? Number(page)
      : parsed.page
        || (Number(pageFallback) > 0 ? Number(pageFallback) : null)
        || (Number(root.fm.read_point) > 0 ? Number(root.fm.read_point) : null);
    const resolvedSelection = pdfSelection
      || pdfHighlight.formatSelectionTuple(pdfHighlight.parseSelectionTuple(parsed.params))
      || null;
    const citationParams = parsed.params || extractCore.selectionParamFromTuple(resolvedSelection);
    const citation = citationOverride || extractCore.buildCitation({
      sourceTitle: root.file.basename,
      pdfPath,
      page: resolvedPage,
      params: citationParams,
    });

    const folder = this.extractsFolder();
    await this._ensureVaultFolder(folder);
    const baseTitle = extractCore.timestampTitle(new Date());
    let name = baseTitle;
    let suffix = 1;
    const usedNames = new Set(this._hierarchyRows().map(row => row.tfile.basename.toLowerCase()));
    while (this._fileByPath(`${folder}/${name}.md`) || usedNames.has(name.toLowerCase())) {
      name = `${baseTitle} ${++suffix}`;
    }
    const path = `${folder}/${name}.md`;

    const priority = Math.min(100, Math.max(1, Number(scheduling.fm.priority) || 50));
    const interval = Math.max(1, Math.ceil(priority * 0.15));
    const fmt = dateCore.normalizeDateFormat(this.settings?.misc?.date_format);
    const nextDate = new Date();
    nextDate.setHours(0, 0, 0, 0);
    nextDate.setDate(nextDate.getDate() + interval);
    const content = extractCore.buildExtractContent({
      sourceTitle: root.file.basename,
      parentTitle,
      body,
      priority,
      interval,
      nextReview: dateCore.formatDate(nextDate, fmt),
      dateAdded: this._todayKey(),
      page: resolvedPage,
      pdfSelection: resolvedSelection,
      pdfRects: pdfRects || null,
      epubPath: epubPath || null,
      epubChapter: epubChapter != null ? epubChapter : null,
      epubCfi: epubCfi || null,
      epubQuote: epubQuote || null,
      citation,
    });

    // MF-US-1 creation gateway: the creation parent is the DIRECT active
    // topic (an Extract keeps its multi-level hierarchy); root stays only for
    // the legacy scheduling-field write below.
    const mfCreation = await this._mfUs1CreateTopicFromHost({
      requestId: `extract:${path}`,
      kind: 'extract',
      priority,
      parentFile: direct.file,
      path,
      content,
    });

    let created = null;
    let bumpFailed = null;
    if (mfCreation.handled) {
      if (mfCreation.outcome.status !== 'applied' && mfCreation.outcome.status !== 'duplicate') {
        console.error('[MemoFlow] timestamp extract creation failed', mfCreation.outcome);
        new Notice(`摘录创建失败：${(mfCreation.outcome && mfCreation.outcome.reason) || mfCreation.outcome.status || '未知错误'}。详情见控制台。`, 9000);
        return null;
      }
      created = this.app.vault.getAbstractFileByPath(path);
      if (!created) {
        new Notice(`摘录创建结果未确认：${path}。请检查 Vault 后手动恢复。`, 9000);
        return null;
      }
      // Unified creation never bumps the parent via the legacy implicit write:
      // that would change scheduling fields without a revision or an event.
    } else {
      try {
        created = await this.app.vault.create(path, content);
      } catch (error) {
        console.error('[MemoFlow] could not create timestamp extract', error);
        new Notice(`生成摘录失败：${error.message || '未知错误'}。请检查 Vault 写入权限和摘录文件夹。`, 7000);
        return null;
      }

      try {
        await this.app.fileManager.processFrontMatter(scheduling.file, fmWriter => {
          const current = Number(fmWriter.priority) || 50;
          fmWriter.priority = Math.min(100, current + 1);
        });
        if (typeof this._bumpAFactor === 'function') {
          await this._bumpAFactor(scheduling.file, scheduling.fm, this.settings?.scheduling?.extract_bump || 1.05);
        }
      } catch (error) {
        bumpFailed = error;
        console.error('[MemoFlow] extract created, but parent bump failed', error);
        new Notice(`摘录已创建：${name}，但父级 priority/A-Factor 更新失败：${error.message || '未知错误'}。笔记已保留。`, 9000);
      }
    }

    if (typeof this._invalidateIRCollection === 'function') this._invalidateIRCollection(true);
    this._syncPdfHighlights();
    new Notice(`已生成摘录：${name}${resolvedPage ? ` · p.${resolvedPage}` : ''}${bumpFailed ? ' · 父级更新失败，笔记已保留' : ''}`);

    if (open) {
      try {
        const leaf = this.app.workspace.getLeaf('tab');
        await leaf.openFile(created);
      } catch (error) {
        console.error('[MemoFlow] could not open timestamp extract', error);
      }
    }
    return created;
  }
}

module.exports = MemoFlowPlugin;

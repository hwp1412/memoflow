'use strict';

const { Platform, Notice, MarkdownView, TFile, Menu, setIcon } = require('obsidian');
const BasePlugin = require('../main.js');
const dateCore = require('../date-core.js');
const hierarchy = require('./data/hierarchy.js');
const extractCore = require('./data/extract.js');
const pdfTextCleanup = require('./data/pdf-text-cleanup.js');
const pdfPage = require('./data/pdf-page.js');
const pdfRegion = require('./data/pdf-region.js');
const pdfToc = require('./data/pdf-toc.js');
const { VIEW_TYPE, MemoFlowDashboardView } = require('./views/dashboard-view.js');
const { REVIEW_VIEW_TYPE, MemoFlowReviewView } = require('./views/review-view.js');
const { QUEUE_VIEW_TYPE, MemoFlowQueueView } = require('./views/queue-view.js');
const { MemoFlowSettingTab } = require('./views/settings-tab.js');
const { MemoFlowCardModal } = require('./views/card-modal.js');
const { MemoFlowPriorityModal } = require('./views/priority-modal.js');
const { MemoFlowOverloadModal } = require('./views/overload-modal.js');
const { MemoFlowUserGuideModal } = require('./views/user-guide-modal.js');
const { ExtractOpenModal } = require('./views/extract-open-modal.js');
const { PdfTocSplitModal } = require('./views/pdf-toc-modal.js');
const { createDefaultSourceRegistry, locator: sourceLocator } = require('./sources/index.js');
const conceptCore = require('./data/concept.js');
const vaultMigration = require('./data/vault-migration.js');
const { EntityIdentityIndex, createIdentityIndexBridge, generateUuidV4, normalizeUuid, normalizeVaultPath } = require('./data/identity-index.js');
const fsrs = require('./fsrs/index.js');
const { createCardSchedulerRegistry } = require('./cards/index.js');
const { MigrationWizardModal } = require('./views/migration-wizard-modal.js');
const { StateDiagnosticsModal } = require('./views/state-diagnostics-modal.js');
const { ConfirmActionModal } = require('./views/confirm-modal.js');
const priorityCore = require('./data/priority.js');
const quickAdmit = require('./data/quick-admit.js');
const markdownTemplates = require('./data/markdown-templates.js');
const basesPresets = require('./data/bases-presets.js');
const basesStudy = require('./data/bases-study.js');
const wikilinkResonance = require('./data/wikilink-resonance.js');
const cardCore = require('./data/card.js');
const quickClozeCore = require('./data/quick-cloze.js');
const { COMMAND_NAMES, MENU_LABELS } = require('./i18n/zh.js');
const { resolveMobilePdfTarget } = require('./platform/pdf.js');
const { attachObsidianInterop } = require('./integration/obsidian-interop-wiring.js');
const { attachSuperMemoWiring } = require('./integration/supermemo-wiring.js');
const { resolveGradeOutcome, previewReadingGradeActions } = require('./integration/reading-actions-host.js');
const { createAnalyticsService } = require('./analytics/dashboard-adapter.js');

const READER_TYPES = new Set(['source', 'extract', 'card']);

class MemoFlowPlugin extends BasePlugin {
  async onload() {
    await super.onload();
    this._pdfSelectionCleanups = new Map();
    this._lastPdfSelection = null;
    this._pdfPageSaveTimers = new Map();
    this._pdfPendingReadPoints = new Map();
    this._pdfEventBusCleanups = new Map();
    this._autoAdmitInboxReady = false;
    this._autoAdmitInboxTimers = new Map();
    this._mfBasesViewActions = new Map();
    this._activePdfCropCleanup = null;
    this._activeTopicSession = null;
    this._cardProjectionTimers = new Map();
    this._cardProjectionLoadTimer = null;
    this._priorityDiagnostics = new Map();
    this._priorityDiagnosticLog = new Map();
    this._statusBarEl = null;
    this._statusBarRefreshTimer = null;
    this._statusBarRefreshSeq = 0;
    this._autoStartOnOpenRan = false;
    this.identityIndex = new EntityIdentityIndex();
    this._identityBridge = createIdentityIndexBridge({
      app: this.app,
      plugin: this,
      index: this.identityIndex,
      parseCardNoteWithDiagnostics: fsrs.parser.parseCardNoteWithDiagnostics,
    });
    this.applyUiTheme();
    this.applyMfPropertyVisibility();
    this.addSettingTab(new MemoFlowSettingTab(this.app, this));

    this.registerView(VIEW_TYPE, leaf => new MemoFlowDashboardView(leaf, this));
    this.registerView(REVIEW_VIEW_TYPE, leaf => new MemoFlowReviewView(leaf, this));
    this._obsidianInterop = attachObsidianInterop(this);
    this._superMemoWiring = attachSuperMemoWiring(this);
    this.getAnalyticsService();
    this.getCardSchedulerRegistry();
    const ribbonEl = this.addRibbonIcon('layout-dashboard', 'MemoFlow：打开学习面板（右键更多操作）', () => {
      void this.openMemoFlow();
    });
    if (ribbonEl && typeof ribbonEl.addEventListener === 'function') {
      ribbonEl.addEventListener('contextmenu', event => {
        event.preventDefault();
        this._openRibbonMenu(event);
      });
    }
    if (typeof this.addStatusBarItem === 'function') {
      const statusBarEl = this.addStatusBarItem();
      statusBarEl?.addClass?.('mod-clickable', 'mf-status-bar-pill');
      statusBarEl?.setAttribute?.('role', 'button');
      statusBarEl?.setAttribute?.('title', '点击开始 MemoFlow 今日学习');
      statusBarEl?.setText?.('▶ 今日待学 …');
      statusBarEl?.addEventListener?.('click', () => { void this.startLearning(); });
      this._statusBarEl = statusBarEl;
    }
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
      id: 'memoflow-open-source-note-shell',
      name: '打开当前来源的 Markdown 笔记壳',
      callback: () => this.openActiveSourceNoteShell?.(),
    });
    this.addCommand({
      id: 'memoflow-review-leeches',
      name: '查看顽固错题（Leech）清单',
      callback: () => this.openLeechReview(),
    });
    this.addCommand({
      id: 'memoflow-undo-mercy',
      name: '撤销上次过载处理（Mercy）',
      callback: () => this.undoLastMercy(),
    });
    this.addCommand({
      id: 'memoflow-quick-admit',
      name: '加入 MemoFlow 学习队列',
      callback: () => this.quickAdmitFile(),
    });
    this.addCommand({
      id: 'memoflow-generate-bases-presets',
      name: '一键生成 MemoFlow Bases 预设视图',
      callback: () => this.generateBasesPresetFiles(),
    });
    this.addCommand({
      id: 'memoflow-study-current-base',
      name: '学习当前 Bases 视图',
      callback: () => this.startBasesViewStudy(),
    });
    this.addCommand({
      id: 'memoflow-open-bases-console',
      name: '打开 MemoFlow 总控台（Bases）',
      callback: () => this.openBasesConsole(),
    });
    this.addCommand({
      id: 'memoflow-study-linked-notes',
      name: '学习本页双链关联材料',
      callback: () => this.studyLinkedNotes(),
    });
    this.addCommand({
      id: 'memoflow-state-diagnostics',
      name: '状态诊断（重复 ID 与孤儿进度）',
      callback: () => this.openStateDiagnostics(),
    });

    this._applyChineseCommandNames();

    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (!file || (file.extension !== 'md' && file.extension !== 'pdf')) return;
      if (typeof menu?.addItem !== 'function') return;
      menu.addItem(item => {
        item.setTitle('加入 MemoFlow 学习队列')
          .setIcon('plus')
          .onClick(() => { void this.quickAdmitFile(file); });
      });
    }));
    this.registerEvent(this.app.workspace.on('file-open', () => this._syncReadingSurface()));
    this.registerEvent(this.app.workspace.on('active-leaf-change', () => this._syncReadingSurface()));
    this.registerEvent(this.app.workspace.on('layout-change', () => this._syncReadingSurface()));
    if (typeof this.app.metadataCache?.on === 'function') {
      this.registerEvent(this.app.metadataCache.on('changed', file => {
        this._identityBridge?.onMetadataChanged(file);
        this._notePriorityDiagnostic(file);
        this._scheduleStatusBarRefresh();
      }));
    }
    if (typeof this.app.vault?.on === 'function') {
      this.registerEvent(this.app.vault.on('create', file => {
        if (file?.extension === 'md') this._identityBridge?.onMetadataChanged(file);
        this._scheduleStatusBarRefresh();
        this._scheduleAutoAdmitInbox(file);
      }));
      this.registerEvent(this.app.vault.on('delete', file => {
        this._identityBridge?.onDelete(file);
        this._scheduleStatusBarRefresh();
      }));
      this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
        this._identityBridge?.onRename(file, oldPath);
        this._scheduleStatusBarRefresh();
        this._scheduleAutoAdmitInbox(file, oldPath);
      }));
      // MF-QA-03: card body edits change the live sub-card set; recompute the six
      // card projections after a debounce (the unchanged guard stops write loops).
      this.registerEvent(this.app.vault.on('modify', file => {
        if (!file || file.extension !== 'md') return;
        const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
        if (fm?.type !== 'card') return;
        this._scheduleCardNoteProjection(file);
        this._scheduleStatusBarRefresh();
      }));
    }
    this.app.workspace.onLayoutReady(() => {
      this._autoAdmitInboxReady = true;
      this._identityBridge?.syncFromRows();
      void this._scanAutoAdmitInboxOnStartup?.();
      this._syncReadingSurface();
      this._scheduleAllCardNoteProjection();
      this._scheduleStatusBarRefresh(0);
      void this.replayPendingCardEvents?.();
      void this._maybeAutoStartOnOpen();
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
    const builtin = this._cardSchedulerRegistry?.get?.('builtin-fsrs');
    if (builtin && typeof builtin.flushPendingEvents === 'function') {
      await builtin.flushPendingEvents();
    }
    const svc = this._analyticsService;
    if (svc?.eventStore && typeof svc.eventStore.flush === 'function') {
      await svc.eventStore.flush();
    }
  }

  async replayPendingCardEvents() {
    try {
      const builtin = this.getCardSchedulerRegistry().get('builtin-fsrs');
      if (builtin && typeof builtin.replayPendingEvents === 'function') {
        return await builtin.replayPendingEvents();
      }
      return { replayed: 0, cleared: 0, failed: 0, remaining: 0 };
    } catch (error) {
      console.warn('[MemoFlow] replay pending card events failed', error);
      return { replayed: 0, cleared: 0, failed: 1, remaining: 0 };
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

  _runCardNoteProjection(file) {
    if (!file || typeof this.syncCardNoteProjection !== 'function') return Promise.resolve();
    return Promise.resolve(this.syncCardNoteProjection(file)).catch(error => {
      console.warn('[MemoFlow] card note projection sync failed', error);
    });
  }

  // Debounced per-file card projection trigger (MF-QA-03). The sync itself is a
  // no-op when the projection is unchanged, so the follow-up modify event cannot
  // loop forever.
  _scheduleCardNoteProjection(file, delay = 500) {
    if (!file?.path) return;
    if (!this._cardProjectionTimers) this._cardProjectionTimers = new Map();
    const existing = this._cardProjectionTimers.get(file.path);
    if (existing && typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
      window.clearTimeout(existing);
    }
    if (typeof window === 'undefined' || typeof window.setTimeout !== 'function') {
      void this._runCardNoteProjection(file);
      return;
    }
    const timer = window.setTimeout(() => {
      this._cardProjectionTimers.delete(file.path);
      void this._runCardNoteProjection(file);
    }, delay);
    this._cardProjectionTimers.set(file.path, timer);
  }

  // Recompute all card note projections once after plugin load (MF-QA-03).
  _scheduleAllCardNoteProjection(delay = 800) {
    if (typeof window === 'undefined' || typeof window.setTimeout !== 'function') return;
    if (this._cardProjectionLoadTimer) window.clearTimeout(this._cardProjectionLoadTimer);
    this._cardProjectionLoadTimer = window.setTimeout(async () => {
      this._cardProjectionLoadTimer = null;
      if (typeof this.syncCardNoteProjection !== 'function') return;
      const rows = (typeof this.getIRRows === 'function' ? this.getIRRows() : [])
        .filter(row => row?.tfile && row?.fm?.type === 'card');
      for (const row of rows) {
        try { await this.syncCardNoteProjection(row.tfile); } catch (error) {
          console.warn('[MemoFlow] card note projection sync failed', error);
        }
      }
    }, delay);
  }

  _recordPriorityDiagnostic(file, diagnostic) {
    if (!this._priorityDiagnostics) this._priorityDiagnostics = new Map();
    if (!this._priorityDiagnosticLog) this._priorityDiagnosticLog = new Map();
    const record = { ...diagnostic, path: file.path, filePath: file.path };
    this._priorityDiagnostics.set(file.path, record);
    const signature = `${diagnostic.code}|${String(diagnostic.value)}`;
    if (this._priorityDiagnosticLog.get(file.path) !== signature) {
      this._priorityDiagnosticLog.set(file.path, signature);
      console.warn('[MemoFlow] invalid priority diagnostic', record);
    }
    return record;
  }

  _clearPriorityDiagnostic(path) {
    if (!path) return;
    this._priorityDiagnostics?.delete?.(path);
    this._priorityDiagnosticLog?.delete?.(path);
  }

  // MF-QA-07: report an invalid priority (read-only) so the reading bar and the
  // console can show a non-blocking warning. The stored value is never rewritten.
  _notePriorityDiagnostic(file) {
    try {
      if (!file || file.extension !== 'md') return;
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (!fm || (fm.type !== 'source' && fm.type !== 'extract')) return;
      const diagnostic = priorityCore.diagnosePriority(fm.priority);
      if (diagnostic.valid) { this._clearPriorityDiagnostic(file.path); return; }
      this._recordPriorityDiagnostic(file, diagnostic);
      this._syncReadingSurface();
    } catch (error) { /* diagnostics must never break a metadata event */ }
  }

  getPriorityDiagnostics(filePath = null) {
    const values = Array.from(this._priorityDiagnostics?.values?.() || []);
    return filePath == null ? values : values.filter(entry => entry.path === filePath);
  }

  getCardSchedulerRegistry() {
    if (!this._cardSchedulerRegistry) {
      this._cardSchedulerRegistry = createCardSchedulerRegistry({ plugin: this });
      // Agent 2 <-> Agent 4: persist card review/forget/undo events into sharded JSONL log (never data.json)
      // through the durable outbox so crashes before/after log write replay without re-scoring.
      const analytics = this.getAnalyticsService();
      const analyticsHook = analytics.createCardReviewHook();
      const builtin = this._cardSchedulerRegistry.get('builtin-fsrs');
      if (builtin && typeof builtin.setPendingEventSink === 'function') {
        builtin.setPendingEventSink(async entry => {
          if (entry?.eventType === 'undo' && entry?.targetEventId) {
            return analytics.eventStore.appendUndo(entry, entry.targetEventId);
          }
          return analytics.eventStore.append(entry);
        });
      }
      this._cardSchedulerRegistry.onReviewEvent(event => {
        const pendingIds = builtin && typeof builtin.getPendingEventIds === 'function'
          ? builtin.getPendingEventIds()
          : [];
        if (event?.eventId && pendingIds.includes(event.eventId)) {
          // Handled by builtin.flushPendingEvents() triggered right after commit.
        } else {
          Promise.resolve(analyticsHook(event)).catch(error => {
            console.warn('[MemoFlow] review event log write failed', error);
          });
        }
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

  _notifyCardSchedulerUnavailable() {
    new Notice('内置 FSRS 闪卡调度引擎尚未就绪，请检查设置。');
  }

  reviewCards() {
    return this.openCardReview();
  }

  async reviewCardsInNote(file = this.app.workspace.getActiveFile()) {
    if (!file) {
      new Notice('请先打开一张卡片笔记。');
      return;
    }
    this._ensureIdentityBridge().syncFromVault();
    await this._openReviewView('cards', [file.path]);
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
    ]);
  }

  openToolkitView() {
    return this._runActionMenu(MENU_LABELS.toolkitTitle, [
      { label: MENU_LABELS.toolkit[0], run: () => this.openDashboard() },
      { label: MENU_LABELS.toolkit[1], run: () => this.openDashboard('stats') },
      { label: MENU_LABELS.toolkit[2], run: () => this._activateQueueView() },
      { label: MENU_LABELS.toolkit[3], run: () => this.openUserGuide() },
    ]);
  }

  advancedTools() {
    return this._runActionMenu(MENU_LABELS.advancedTitle, [
      { label: '恢复当前主题（重新激活）…', run: () => this.reactivateCurrent() },
      { label: MENU_LABELS.advanced[0], run: () => this.subsetReview() },
      { label: '按当前 Concept 概念专注学习', run: () => this.startConceptStudy() },
      { label: '查看顽固错题（Leech）清单', run: () => this.openLeechReview() },
      { label: '旧库迁移向导（预览 / 备份 / 回滚）', run: () => this.openMigrationWizard() },
      { label: MENU_LABELS.advanced[1], run: () => this.mercy() },
      { label: '撤销上次过载处理（Mercy）', run: () => this.undoLastMercy() },
      { label: MENU_LABELS.advanced[2], run: () => this.postponeSubtree() },
      { label: MENU_LABELS.advanced[3], run: () => this.splitArticle() },
      { label: MENU_LABELS.advanced[4], run: () => this.splitBook() },
      { label: '从 PDF 目录自动拆章', run: () => this.splitPdfByToc() },
      { label: MENU_LABELS.advanced[5], run: () => this.seedInlineCards() },
      { label: MENU_LABELS.advanced[6], run: () => this.migrateLegacyCards() },
      { label: MENU_LABELS.advanced[7], run: () => this.performanceDiagnostics() },
    ]);
  }

  registerView(type, viewCreator) {
    if (type === QUEUE_VIEW_TYPE) {
      return super.registerView(type, leaf => new MemoFlowQueueView(leaf, this));
    }
    return super.registerView(type, viewCreator);
  }

  applyUiTheme(theme = this.settings?.misc?.ui_theme) {
    const resolved = theme === 'paper-ink' ? 'paper-ink' : 'typora-github';
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList?.toggle?.('mf-theme-paper-ink', resolved === 'paper-ink');
      if (document.body.dataset) document.body.dataset.mfTheme = resolved;
    }
    return resolved;
  }

  applyMfPropertyVisibility() {
    if (typeof document === 'undefined' || !document.body) return;
    document.body.classList.toggle('memoflow-hide-mf-properties', Boolean(this.settings.hide_mf_properties_in_note));
  }

  _refreshExcerptViews() {
    if (typeof super._refreshExcerptViews === 'function') super._refreshExcerptViews();
  }

  async onunload() {
    this._cancelPdfRegionCrop?.();
    this._autoAdmitInboxReady = false;
    for (const timer of this._autoAdmitInboxTimers?.values?.() || []) {
      if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') window.clearTimeout(timer);
    }
    this._autoAdmitInboxTimers?.clear?.();
    try { await this._flushAllPdfReadPointsBeforeClose(); } catch (error) {
      console.warn('[MemoFlow] could not flush PDF read point before unload', error);
    }
    if (this._statusBarRefreshTimer) {
      const clear = (typeof window !== 'undefined' && typeof window.clearTimeout === 'function')
        ? window.clearTimeout
        : clearTimeout;
      clear(this._statusBarRefreshTimer);
      this._statusBarRefreshTimer = null;
    }
    for (const timer of this._cardProjectionTimers?.values?.() || []) {
      if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') window.clearTimeout(timer);
    }
    this._cardProjectionTimers?.clear?.();
    if (this._cardProjectionLoadTimer && typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
      window.clearTimeout(this._cardProjectionLoadTimer);
      this._cardProjectionLoadTimer = null;
    }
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
    if (this._pdfSelectionCleanups) {
      for (const entry of this._pdfSelectionCleanups.values()) {
        try { entry?.cleanup?.(); } catch { /* ignore cleanup error */ }
      }
      this._pdfSelectionCleanups.clear();
    }
    this._lastPdfSelection = null;
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList?.remove?.('mf-theme-paper-ink');
      if (document.body.dataset) delete document.body.dataset.mfTheme;
    }
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList?.remove?.('memoflow-hide-mf-properties');
    }
    for (const [view, action] of this._mfBasesViewActions?.entries?.() || []) {
      try { action?.remove?.(); } catch { /* ignore cleanup error */ }
      if (view?.__mfBasesStudyAction === action) view.__mfBasesStudyAction = null;
    }
    this._mfBasesViewActions?.clear?.();
    this.app.workspace.detachLeavesOfType(REVIEW_VIEW_TYPE);
    this._closeReadingPopover?.();
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view;
      if (view?.__mfReadingAction) {
        view.__mfReadingAction.remove?.();
        view.__mfReadingAction = null;
      }
      view?.contentEl?.querySelector(':scope > .mf-reading-bar')?.remove();
      view?.contentEl?.querySelector(':scope > .mf-resonance-strip')?.remove();
    }
    for (const leaf of this.app.workspace.getLeavesOfType?.('pdf') || []) {
      const contentEl = leaf.view?.contentEl;
      contentEl?.querySelector(':scope > .mf-pdf-bar')?.remove();
    }
    this._obsidianInterop?.dispose?.();
    if (typeof super.onunload === 'function') await super.onunload();
  }

  _openRibbonMenu(event) {
    if (typeof Menu !== 'function') return false;
    const menu = new Menu();
    if (typeof menu.addItem !== 'function') return false;
    menu.addItem(item => item
      .setTitle('打开 MemoFlow 面板')
      .setIcon('layout-dashboard')
      .onClick(() => { void this.openMemoFlow(); }));
    menu.addItem(item => item
      .setTitle('开始今日学习')
      .setIcon('play')
      .onClick(() => { void this.startLearning(); }));
    menu.addItem(item => item
      .setTitle('卡片复习')
      .setIcon('layers')
      .onClick(() => { void this.openCardReview(); }));
    if (typeof menu.addSeparator === 'function') menu.addSeparator();
    menu.addItem(item => item
      .setTitle('打开学习队列')
      .setIcon('list-ordered')
      .onClick(() => { void this._activateQueueView?.(); }));
    if (typeof menu.showAtMouseEvent === 'function' && event) {
      menu.showAtMouseEvent(event);
    } else if (typeof menu.showAtPosition === 'function') {
      menu.showAtPosition({ x: event?.clientX ?? 0, y: event?.clientY ?? 0 });
    }
    return menu;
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
    const rawPdfPath = fm.pdf_path || fm.pdf_vault_path || '';
    if (!rawPdfPath) {
      new Notice('此来源的 frontmatter 未配置 pdf_path。请在来源笔记的 Properties 中添加 pdf_path。', 7000);
      return;
    }
    const pdf = this._pdfFileForSource(fm);
    if (!pdf) {
      // MF-QA-06: name the actual missing path instead of telling the user to
      // configure a different (wrong) field.
      const missingPath = sourceLocator.cleanVaultPath(rawPdfPath) || String(rawPdfPath);
      new Notice(`找不到 PDF 文件：${missingPath}。请检查来源的 pdf_path 是否正确，或把文件移回该路径。`, 8000);
      return;
    }
    const page = Math.max(1, Number(fm.read_point) || 1);
    try {
      await this.app.workspace.openLinkText(`${pdf.path}#page=${page}`, file.path, false);
    } catch (error) {
      console.error('[MemoFlow] could not open native PDF', error);
      new Notice(`打开 PDF 失败：${error.message || '未知错误'}。请检查 pdf_path：${pdf.path} 是否仍在 Vault 内。`, 7000);
    }
  }

  // ---- Step 3.2: one-second "加入 MemoFlow 学习队列" -----------------------

  async quickAdmitFile(file = null) {
    const target = file || this.app.workspace.getActiveFile();
    if (!target) { new Notice('请先打开或选择一个 Markdown 笔记或 PDF。'); return null; }
    if (target.extension === 'pdf') return this._quickAdmitPdf(target);
    if (target.extension === 'md') return this._quickAdmitMarkdown(target);
    new Notice('仅支持 Markdown 笔记和 PDF 文件。');
    return null;
  }

  async _getPdfPageCountForAdmission(pdfFile) {
    const currentCount = (extraLeaf = null) => {
      const candidateViews = [];
      if (extraLeaf?.view?.file?.path === pdfFile.path) {
        candidateViews.push(extraLeaf.view);
      }
      for (const leaf of this.app.workspace.getLeavesOfType?.('pdf') || []) {
        if (leaf?.view?.file?.path === pdfFile.path) candidateViews.push(leaf.view);
      }
      for (const view of candidateViews) {
        const num = Number(pdfPage.getPdfDocument(view)?.numPages);
        if (Number.isFinite(num) && num > 0) return Math.trunc(num);
      }
      return 0;
    };
    const alreadyOpen = (this.app.workspace.getLeavesOfType?.('pdf') || [])
      .some(leaf => leaf?.view?.file?.path === pdfFile.path);
    const existing = currentCount();
    if (existing) return existing;
    if (alreadyOpen) return 0;

    let tempLeaf = null;
    try {
      if (typeof this.app.workspace.getLeaf !== 'function') return 0;
      tempLeaf = this.app.workspace.getLeaf('tab');
      if (!tempLeaf || typeof tempLeaf.openFile !== 'function') return 0;
      await tempLeaf.openFile(pdfFile, { active: false });
      const immediate = currentCount(tempLeaf);
      if (immediate) return immediate;
      // The native PDF view loads its document asynchronously. Poll briefly so
      // the one-second admission can still record the real total page count.
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 100));
        const count = currentCount(tempLeaf);
        if (count) return count;
      }
    } catch (error) {
      console.warn('[MemoFlow] could not read PDF page count for admission', error);
    } finally {
      if (tempLeaf && typeof tempLeaf.detach === 'function') {
        try { tempLeaf.detach(); } catch { /* ignore detach error */ }
      }
    }
    return 0;
  }

  async _quickAdmitPdf(pdfFile) {
    const rows = typeof this.getIRRows === 'function' ? this.getIRRows() : [];
    const existing = rows.find(row => quickAdmit.isPdfSourceForFile(row?.fm, pdfFile.path));
    if (existing) {
      new Notice(`该 PDF 已有来源笔记：${existing.tfile.basename}`, 5000);
      return existing.tfile;
    }
    const totalPages = await this._getPdfPageCountForAdmission(pdfFile);
    const todayIso = typeof this._mfUs1IsoToday === 'function'
      ? this._mfUs1IsoToday()
      : dateCore.formatDate(new Date(), 'YYYY-MM-DD');
    const dateFormat = typeof this._mfUs1CreationDateFormatter === 'function'
      ? this._mfUs1CreationDateFormatter()
      : iso => iso;
    const { planTopicCreation, composeCreationContent } = require('./integration/topic-creation-host.js');
    const requestId = `quick-admit:pdf:${pdfFile.path}`;
    const plan = planTopicCreation({ requestId, kind: 'source', priority: quickAdmit.DEFAULT_ADMIT_PRIORITY, today: todayIso });
    const topic = { ...plan.topic, mf_root_id: plan.topic.mf_id };
    const draft = quickAdmit.buildPdfSourceDraft({
      title: pdfFile.basename,
      pdfPath: pdfFile.path,
      totalPages,
      dateAdded: this._todayKey(),
    });
    const content = composeCreationContent({
      content: draft,
      topic,
      nextReview: dateFormat(topic.mf_ideal_due),
    });
    const folder = this.sourcesFolder();
    await this._ensureVaultFolder(folder);
    const baseName = quickAdmit.safeSourceFilename(pdfFile.basename);
    let name = baseName;
    let path = `${folder}/${name}.md`;
    let suffix = 2;
    while (this._fileByPath(path)) {
      name = `${baseName} ${suffix++}`;
      path = `${folder}/${name}.md`;
    }
    // Lazily complete startup authorization in a healthy Unified vault so
    // right-click PDF admission does not hit a transient fail-closed block
    // before onLayoutReady's auto-start finishes. Suspended vaults or genuine
    // blockers (unmigrated topics, duplicate IDs) still fail closed below.
    if (
      !this.mfUs1Suspended
      && typeof this._mfUs1EffectiveMode === 'function'
      && this._mfUs1EffectiveMode() === 'unified'
      && (typeof this._mfUs1CreationAuthorization !== 'function' || !this._mfUs1CreationAuthorization())
      && typeof this._mfUs1AutoStartRuntime === 'function'
    ) {
      try {
        const auto = await this._mfUs1AutoStartRuntime();
        if (auto?.reason === 'E_ALREADY_RUNNING') {
          for (let attempt = 0; attempt < 20 && this.mfUs1AutoStartBusy; attempt += 1) {
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        }
      } catch (error) {
        console.warn('[MemoFlow] lazy runtime auto-start before quickAdmitPdf failed', error);
      }
    }
    let created = null;
    const mfCreation = typeof this._mfUs1CreateTopicFromHost === 'function'
      ? await this._mfUs1CreateTopicFromHost({ requestId, kind: 'source', priority: quickAdmit.DEFAULT_ADMIT_PRIORITY, path, content })
      : { handled: false };
    if (mfCreation.handled) {
      const status = mfCreation.outcome && mfCreation.outcome.status;
      if (status !== 'applied' && status !== 'duplicate') {
        console.error('[MemoFlow] quick admission creation failed', mfCreation.outcome);
        new Notice(`加入学习队列失败：${(mfCreation.outcome && mfCreation.outcome.reason) || status || '未知错误'}。详情见控制台。`, 9000);
        return null;
      }
      created = this._fileByPath(path);
      if (!created) {
        new Notice(`加入学习队列结果未确认：${path}。请检查 Vault。`, 9000);
        return null;
      }
    } else {
      try {
        created = await this.app.vault.create(path, content);
      } catch (error) {
        console.error('[MemoFlow] quick admission could not create source shell', error);
        new Notice(`加入学习队列失败：${error.message || '未知错误'}。`, 7000);
        return null;
      }
    }
    if (typeof this._invalidateIRCollection === 'function') this._invalidateIRCollection(true);
    this._scheduleStatusBarRefresh?.();
    new Notice(`已加入学习队列：${created?.basename || pdfFile.basename}${totalPages ? ` · ${totalPages} 页` : ''}`);
    return created;
  }

  async _quickAdmitMarkdown(file) {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter || null;
    if (fm && (fm.type === 'source' || fm.type === 'extract' || fm.type === 'card')) {
      new Notice(`该笔记已是 MemoFlow 条目（${fm.type}），无需重复纳管。`);
      return null;
    }
    const todayIso = typeof this._mfUs1IsoToday === 'function'
      ? this._mfUs1IsoToday()
      : dateCore.formatDate(new Date(), 'YYYY-MM-DD');
    const dateFormat = typeof this._mfUs1CreationDateFormatter === 'function'
      ? this._mfUs1CreationDateFormatter()
      : iso => iso;
    const { planTopicCreation } = require('./integration/topic-creation-host.js');
    const plan = planTopicCreation({
      requestId: `quick-admit:md:${file.path}`,
      kind: 'source',
      priority: quickAdmit.DEFAULT_ADMIT_PRIORITY,
      today: todayIso,
    });
    const topic = { ...plan.topic, mf_root_id: plan.topic.mf_id };
    const patch = quickAdmit.buildMarkdownAdmissionPatch(topic, {
      nextReview: dateFormat(topic.mf_ideal_due),
      dateAdded: fm?.date_added || this._todayKey(),
      sourceType: fm?.source_type || 'article',
    });
    patch.tags = quickAdmit.admissionTags(fm?.tags);
    await this.app.fileManager.processFrontMatter(file, writer => {
      for (const [key, value] of Object.entries(patch)) writer[key] = value;
    });
    if (typeof this._invalidateIRCollection === 'function') this._invalidateIRCollection(true);
    this._scheduleStatusBarRefresh?.();
    new Notice(`已加入学习队列：${file.basename}`);
    return file;
  }

  _cancelAutoAdmitInboxTimer(path) {
    if (!path || !this._autoAdmitInboxTimers) return;
    const timer = this._autoAdmitInboxTimers.get(path);
    if (timer !== undefined) {
      if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') window.clearTimeout(timer);
      this._autoAdmitInboxTimers.delete(path);
    }
  }

  // Auto-Admit Inbox: only started after onLayoutReady; create/rename events
  // wait ~1.5s for clipper/sync writes to settle, then silently de-dupe first.
  _scheduleAutoAdmitInbox(file, oldPath = null, delayMs = 1500) {
    if (oldPath) this._cancelAutoAdmitInboxTimer(oldPath);
    if (!this._autoAdmitInboxReady || !file || !file.path) return false;
    if (!quickAdmit.isAutoAdmitInboxCandidate(file.path, this.settings)) return false;
    if (!this._autoAdmitInboxTimers) this._autoAdmitInboxTimers = new Map();
    this._cancelAutoAdmitInboxTimer(file.path);
    if (typeof window === 'undefined' || typeof window.setTimeout !== 'function') return false;
    const path = file.path;
    const timer = window.setTimeout(() => {
      this._autoAdmitInboxTimers.delete(path);
      void this._runAutoAdmitInboxFile(path).catch(error => {
        console.warn('[MemoFlow] auto-admit inbox failed', error);
      });
    }, delayMs);
    this._autoAdmitInboxTimers.set(path, timer);
    return true;
  }

  async _scanAutoAdmitInboxOnStartup() {
    if (!this._autoAdmitInboxReady) return { scanned: 0, admitted: 0, skipped: 0 };
    if (this._autoAdmitInboxScanPromise) return this._autoAdmitInboxScanPromise;
    const inboxDir = quickAdmit.normalizeInboxDirectory(this.settings?.paths?.auto_admit_inbox);
    if (!inboxDir) return { scanned: 0, admitted: 0, skipped: 0 };
    const root = this.app?.vault?.getAbstractFileByPath?.(inboxDir);
    if (!root) return { scanned: 0, admitted: 0, skipped: 0 };

    const candidates = [];
    const visit = node => {
      if (!node) return;
      if (Array.isArray(node.children)) {
        for (const child of node.children) visit(child);
        return;
      }
      if (node.path && quickAdmit.isAutoAdmitInboxCandidate(node.path, this.settings)) {
        candidates.push(node.path);
      }
    };
    visit(root);
    candidates.sort((a, b) => a.localeCompare(b));
    if (!candidates.length) return { scanned: 0, admitted: 0, skipped: 0 };

    const run = async () => {
      let admitted = 0;
      let skipped = 0;
      for (const candidatePath of candidates) {
        if (!this._autoAdmitInboxReady) break;
        try {
          const ok = await this._runAutoAdmitInboxFile(candidatePath);
          if (ok) admitted += 1;
          else skipped += 1;
        } catch (error) {
          skipped += 1;
          console.warn('[MemoFlow] startup auto-admit inbox scan failed', candidatePath, error);
        }
        await Promise.resolve();
      }
      return { scanned: candidates.length, admitted, skipped };
    };

    const promise = run().finally(() => {
      if (this._autoAdmitInboxScanPromise === promise) this._autoAdmitInboxScanPromise = null;
    });
    this._autoAdmitInboxScanPromise = promise;
    return promise;
  }

  async _runAutoAdmitInboxFile(path) {
    if (!path) return false;
    if (!quickAdmit.isAutoAdmitInboxCandidate(path, this.settings)) return false;
    if (!this._autoAdmitInboxInFlight) this._autoAdmitInboxInFlight = new Set();
    if (this._autoAdmitInboxInFlight.has(path)) return false;
    this._cancelAutoAdmitInboxTimer(path);

    const file = this._fileByPath(path) || this.app.vault.getAbstractFileByPath?.(path) || null;
    if (!file) return false;
    if (file.extension === 'md') {
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter || null;
      if (quickAdmit.isAdmittedMarkdownFrontmatter(fm)) return false;
    } else if (file.extension === 'pdf') {
      const rows = typeof this.getIRRows === 'function' ? this.getIRRows() : [];
      if (rows.some(row => quickAdmit.isPdfSourceForFile(row?.fm, file.path))) return false;
      if (typeof this._findSourceForPdf === 'function' && this._findSourceForPdf(file)) return false;
    } else {
      return false;
    }

    this._autoAdmitInboxInFlight.add(path);
    try {
      await this.quickAdmitFile(file);
      this._invalidateIRCollection?.(false);
      return true;
    } finally {
      this._autoAdmitInboxInFlight.delete(path);
    }
  }

  async generateBasesPresetFiles() {
    const plan = basesPresets.planBasesPresetWrites(name => Boolean(this.app.vault.getAbstractFileByPath(name)));
    const created = [];
    for (const file of plan.create) {
      try {
        await this.app.vault.create(file.name, file.content);
        created.push(file.name);
      } catch (error) {
        console.error('[MemoFlow] could not create Bases preset', file.name, error);
        new Notice(`创建 Bases 预设失败：${file.name} — ${error.message || '未知错误'}`, 7000);
      }
    }
    if (plan.skipped.length) {
      new Notice(`已存在，已跳过（不覆盖）：${plan.skipped.join('、')}`, 6000);
    }
    if (created.length) new Notice(`已生成 Bases 预设：${created.join('、')}`, 6000);
    return { created, skipped: plan.skipped };
  }

  _isBasesView(view) {
    if (!view) return false;
    try {
      if (typeof view.getViewType === 'function' && view.getViewType() === 'bases') return true;
    } catch { /* fall back to the file extension */ }
    if (view.viewType === 'bases') return true;
    return view.file?.extension === 'base';
  }

  _collectBasesViews() {
    const views = [];
    const seen = new Set();
    const add = view => {
      if (!view || seen.has(view) || !this._isBasesView(view)) return;
      seen.add(view);
      views.push(view);
    };
    const ws = this.app?.workspace;
    if (!ws) return views;
    try { for (const leaf of ws.getLeavesOfType?.('bases') || []) add(leaf?.view); } catch { /* ignore */ }
    try { if (typeof ws.iterateAllLeaves === 'function') ws.iterateAllLeaves(leaf => add(leaf?.view)); } catch { /* ignore */ }
    try { add(ws.activeLeaf?.view); } catch { /* ignore */ }
    if (!views.length) {
      try { for (const leaf of ws.getLeavesOfType?.('markdown') || []) add(leaf?.view); } catch { /* ignore */ }
    }
    return views;
  }

  _findActiveBasesView(viewOverride = null) {
    if (viewOverride) return viewOverride;
    const ws = this.app?.workspace;
    if (!ws) return null;
    const candidates = [];
    try { if (ws.activeLeaf?.view) candidates.push(ws.activeLeaf.view); } catch { /* ignore */ }
    try {
      if (typeof ws.getActiveViewOfType === 'function') {
        const view = ws.getActiveViewOfType();
        if (view) candidates.push(view);
      }
    } catch { /* the real API needs a view class; activeLeaf above is primary */ }
    try {
      if (typeof ws.getMostRecentLeaf === 'function') {
        const leaf = ws.getMostRecentLeaf();
        if (leaf?.view) candidates.push(leaf.view);
      }
    } catch { /* ignore */ }
    for (const view of candidates) if (this._isBasesView(view)) return view;
    try {
      const activeFile = (typeof ws.getActiveFile === 'function' ? ws.getActiveFile() : null) || ws.activeFile || null;
      if (activeFile?.extension === 'base') {
        const views = this._collectBasesViews();
        return views.find(view => view.file?.path === activeFile.path) || views[0] || null;
      }
    } catch { /* ignore */ }
    return null;
  }

  _basesViewTitle(view) {
    let displayName = null;
    try { displayName = typeof view?.getDisplayText === 'function' ? view.getDisplayText() : null; } catch { displayName = null; }
    const candidates = [
      view?.controller?.viewName,
      view?.controller?.view?.name,
      view?.queryController?.viewName,
      view?.viewName,
      view?.name,
      displayName,
      view?.file?.basename,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    }
    return '';
  }

  async startBasesViewStudy(viewOverride = null) {
    const view = this._findActiveBasesView(viewOverride);
    if (!view) {
      new Notice('请先打开一个 Bases 视图，再点击「学习当前 Bases 视图」。', 6000);
      return [];
    }
    const paths = basesStudy.extractPathsFromBaseView(view, this.app);
    if (!paths.length) {
      new Notice('当前 Bases 视图里没有可学习的 MemoFlow 条目（type 为 source / extract / card，且未被 dismissed）。', 6000);
      return [];
    }
    const viewTitle = this._basesViewTitle(view) || 'Bases 视图';
    await this.buildSubsetSession(paths, { openFirst: true, label: viewTitle });
    return paths;
  }

  async studyLinkedNotes() {
    const file = this.app?.workspace?.getActiveFile?.() || null;
    if (!file || file.extension !== 'md') {
      new Notice('请先打开一个 Markdown 笔记，再学习本页双链关联材料。', 6000);
      return [];
    }
    const resolvedLinks = this.app?.metadataCache?.resolvedLinks || {};
    const rows = typeof this.getIRRows === 'function' ? this.getIRRows() : [];
    const paths = wikilinkResonance.collectLinkedStudyPaths({ targetPath: file.path, resolvedLinks, rows });
    if (!paths.length) {
      new Notice('当前笔记的双链关联材料里没有可学习的 MemoFlow 条目。', 6000);
      return [];
    }
    const base = file.basename || String(file.path || '').split('/').pop().replace(/\.md$/i, '');
    await this.buildSubsetSession(paths, { openFirst: true, label: `双链 · ${base}` });
    return paths;
  }

  async openBasesConsole() {
    const name = basesPresets.BASES_CONSOLE_FILE_NAME || 'MemoFlow 总控台.base';
    let file = this.app.vault.getAbstractFileByPath(name);
    if (!file) {
      const preset = basesPresets.BASES_PRESET_FILES.find(entry => entry.name === name);
      if (!preset) {
        new Notice('找不到 MemoFlow 总控台预设。', 6000);
        return null;
      }
      try {
        file = await this.app.vault.create(name, preset.content);
      } catch (error) {
        console.error('[MemoFlow] could not create Bases console', error);
        new Notice(`创建 MemoFlow 总控台失败：${error.message || '未知错误'}`, 7000);
        return null;
      }
    }
    try {
      const leaf = this.app.workspace.getLeaf('tab');
      if (!leaf || typeof leaf.openFile !== 'function') throw new Error('无法打开新标签页');
      await leaf.openFile(file, { active: true });
      return file;
    } catch (error) {
      console.error('[MemoFlow] could not open Bases console', error);
      new Notice(`打开 MemoFlow 总控台失败：${error.message || '未知错误'}`, 7000);
      return null;
    }
  }

  _templateTimeString() {
    const now = new Date();
    return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  }

  // Step 3.3: read the user's configured Source/Extract/Card template and merge
  // it with the system-generated base content. Required properties and mf_id
  // always come from the base; only non-colliding custom properties/body from
  // the template are added.
  async _applyMarkdownTemplate(kind, baseContent, variables = {}) {
    if (!markdownTemplates.TEMPLATE_KINDS.includes(kind)) return baseContent;
    const configured = markdownTemplates.templatePathFromSettings(this.settings, kind);
    if (!configured) return baseContent;
    const path = configured.replace(/\\/g, '/').replace(/^\/+/, '');
    const file = this._fileByPath(path) || this.app.vault.getAbstractFileByPath?.(path);
    if (!file || file.extension !== 'md') {
      new Notice(`模板文件不存在：${configured}。已使用默认格式。`, 6000);
      return baseContent;
    }
    try {
      const template = await this.app.vault.cachedRead(file);
      return markdownTemplates.mergeTemplateContent(template, baseContent, { variables });
    } catch (error) {
      console.warn('[MemoFlow] could not read Markdown template', error);
      new Notice(`读取模板失败：${configured}。已使用默认格式。`, 6000);
      return baseContent;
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
    const skippedMessages = [];
    for (let i = index + 1; i < session.paths.length; i++) {
      const path = session.paths[i];
      if (typeof this._resolveEligibleSessionCandidate === 'function') {
        const verdict = this._resolveEligibleSessionCandidate(path);
        if (verdict && verdict.eligible && verdict.file) {
          if (skippedMessages.length) new Notice(skippedMessages.slice(0, 2).join('；'), 7000);
          return {
            file: verdict.file,
            type: verdict.type || session.types?.[path] || 'source',
            readPoint: Number(verdict.readPoint) || Number(session.readPoints?.[path]) || Number(verdict.fm?.read_point_line) || 0,
            stableId: verdict.stableId || null,
            effectiveDue: verdict.effectiveDue || null,
            revision: verdict.revision ?? null,
          };
        }
        if (verdict && !verdict.eligible && verdict.message && verdict.reason !== 'E_FILE_MISSING') {
          skippedMessages.push(verdict.message);
        }
        continue;
      }
      const file = this._fileByPath(path);
      if (!(file instanceof TFile)) continue;
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
      return {
        file,
        type: session.types?.[path] || fm?.type || 'source',
        readPoint: Number(session.readPoints?.[path]) || Number(fm?.read_point_line) || 0,
      };
    }
    if (skippedMessages.length) new Notice(skippedMessages.slice(0, 2).join('；'), 7000);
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
        const openResult = await adapter.openSource(file, fm, ctx);
        if (openResult && openResult.ok !== false) {
          return openResult;
        }
        const missingTarget = openResult?.targetPath || fm?.pdf_vault_path || fm?.pdf_path || file.path;
        new Notice(`未找到目标文件（${missingTarget}），已回退打开 Markdown 笔记壳。`, 8000);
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

  _getGradeHold(path) {
    if (!path || !this._mfGradeHolds) return null;
    return this._mfGradeHolds.get(path) || null;
  }

  _clearGradeHold(path) {
    if (!path || !this._mfGradeHolds) return;
    this._mfGradeHolds.delete(path);
  }

  _recordGradeHold(file, decision) {
    const path = typeof file === 'string' ? file : file?.path;
    if (!path || !decision) return;
    if (!this._mfGradeHolds) this._mfGradeHolds = new Map();
    if (!decision.advance && ['failed', 'conflict', 'uncertain', 'requires-manual-recovery'].includes(decision.status)) {
      this._mfGradeHolds.set(path, decision);
    } else {
      this._mfGradeHolds.delete(path);
    }
  }

  _isStaleReadingAction(actionToken, activePathBefore, file) {
    const activePathAfter = this.app?.workspace?.getActiveFile?.()?.path ?? null;
    const activeChanged = activePathBefore !== null
      ? (activePathAfter !== activePathBefore && activePathAfter !== file.path)
      : (activePathAfter !== null && activePathAfter !== file.path);
    return actionToken !== this._mfReadingActionToken || activeChanged;
  }

  _handleNonAdvancingGradeOutcome(file, decision) {
    this._recordGradeHold(file, decision);
    if (decision.refreshBeforeRetry) {
      this._mfUs1RefreshRows?.();
      this._markCollectionViewsStale?.();
      this._flushDeferredCollectionRenders?.();
    }
    if (decision.message) {
      new Notice(decision.message, decision.noticeTimeout || 9000);
    }
  }

  async _runGradeDiagnosticsAndRecovery(file) {
    const fm = file ? this.app?.metadataCache?.getFileCache?.(file)?.frontmatter : null;
    const topicId = fm?.mf_id ? String(fm.mf_id).toLowerCase() : null;
    const runtime = this.mfUs1AsyncLifecycle?.runtime || null;
    if (runtime && typeof runtime.recover === 'function') {
      try {
        const recovery = await runtime.recover();
        this._mfUs1RefreshRows?.();
        const blocked = Array.isArray(recovery?.blockedTopicIds)
          ? recovery.blockedTopicIds.map(id => String(id).toLowerCase())
          : [];
        if (file?.path && (!topicId || !blocked.includes(topicId))) {
          this._clearGradeHold(file.path);
          this._syncReadingSurface?.();
          new Notice('已核对事件状态，主题已解除锁定。', 5000);
          return { recovered: true, blocked: false, recovery };
        }
      } catch (error) {
        console.error('[MemoFlow] grade recovery check failed', error);
      }
    }
    if (typeof this.openStateDiagnostics === 'function') {
      await this.openStateDiagnostics();
    } else if (typeof this.mfUs1Diagnostics === 'function') {
      this.mfUs1Diagnostics();
    }
    new Notice('请核对该笔记的评阅事件状态后再操作。', 7000);
    return { recovered: false, blocked: true };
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
    const actionToken = (this._mfReadingActionToken || 0) + 1;
    this._mfReadingActionToken = actionToken;
    const activePathBefore = this.app?.workspace?.getActiveFile?.()?.path ?? null;
    const next = this._nextSessionTarget(file.path);
    try {
      if (
        ['grade', 'complete', 'grade-hold', 'grade-soon', 'skip', 'postpone', 'dismiss', 'mark-done'].includes(action)
        && fm.type === 'source'
        && (fm.pdf_path || fm.pdf_vault_path || fm.source_type === 'pdf')
      ) {
        // Save the current PDF page before the debounce could be cancelled by
        // the navigation that follows (fast page flip → immediately switch).
        await this._flushPdfReadPointBeforeTransition(file);
      }
      switch (action) {
        case 'grade-diagnostics':
          await this._runGradeDiagnosticsAndRecovery(file);
          return;
        case 'start-session':
          await this.buildSessionQueue({ openFirst: true });
          return;
        case 'open-bases-console':
          await this.openBasesConsole();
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
        case 'complete':
        case 'grade-hold':
        case 'grade-soon': {
          if (fm.type === 'card') {
            new Notice('卡片复习由内置 FSRS 管理；请点击「复习此卡」或用「下一项」继续。');
            return;
          }
          if (typeof this._resolveEligibleSessionCandidate === 'function' && this.app?.vault?.getAbstractFileByPath) {
            const verdict = this._resolveEligibleSessionCandidate(file.path, { intent: 'explicit' });
            const shouldBlock = verdict && !verdict.eligible && (
              verdict.reason !== 'E_TOPIC_NOT_WRITABLE'
              || Boolean(fm.mf_id)
              || this._sessionRuntime?.intent === 'explicit'
            );
            if (shouldBlock) {
              new Notice(verdict.message || '当前主题状态不可评阅。', 7000);
              return;
            }
          }
          const gradeAction = action === 'grade-hold' ? 'HOLD' : (action === 'grade-soon' ? 'SOON' : 'ADVANCED');
          const expectedRevision = Number.isInteger(fm.mf_revision) ? fm.mf_revision : null;
          const graded = await this._gradeTopic(file, fm, this._todayKey(), { action: gradeAction });
          if (this._isStaleReadingAction(actionToken, activePathBefore, file)) return;
          const latestFm = this.app?.metadataCache?.getFileCache?.(file)?.frontmatter || fm;
          const decision = resolveGradeOutcome(graded, {
            action: gradeAction,
            topicId: fm.mf_id ?? null,
            expectedRevision,
            currentRevision: Number.isInteger(latestFm?.mf_revision) ? latestFm.mf_revision : null,
          });
          if (!decision.advance) {
            this._handleNonAdvancingGradeOutcome(file, decision);
            return;
          }
          this._clearGradeHold(file.path);
          if (decision.message) new Notice(decision.message, 5000);
          // MF-QA-05: finish the reading in one atomic flow — grade → consume the
          // session path (saveSettings) → refresh queue/session surfaces → then
          // decide what to show based on the updated session length.
          if (this.settings?.session && typeof this.consumeSessionItem === 'function') {
            await this.consumeSessionItem(file.path);
          }
          if (typeof this._markCollectionViewsStale === 'function') this._markCollectionViewsStale();
          if (typeof this._flushDeferredCollectionRenders === 'function') this._flushDeferredCollectionRenders();
          await this._syncReadingSurface?.();
          const remaining = Array.isArray(this.settings?.session?.paths) ? this.settings.session.paths.length : null;
          if (remaining === 0) {
            new Notice('今日队列已清空。');
            return;
          }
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
      if (this._isStaleReadingAction(actionToken, activePathBefore, file)) {
        console.error('[MemoFlow] stale reading action failed', action, error);
        return;
      }
      console.error('[MemoFlow] reading action failed', action, error);
      new Notice(`${({ grade: '评阅推进', complete: '评阅推进', skip: '下一项', postpone: '延后', dismiss: '移出队列', 'mark-done': '标记完成', 'clipboard-extract': '剪贴摘录', 'pdf-selection-extract': '选区摘录', 'pdf-region-extract': '框选截图摘录', 'split-pdf-toc': '目录拆章', 'create-card': '制卡', 'quick-cloze': '一键挖空', priority: '设置优先级', 'open-pdf': '打开 PDF' })[action] || '操作'}失败：${error.message || '未知错误'}。可重试；仍失败时打开原笔记或重载 Obsidian。`, 8000);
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
      // The card bar already exposes review + next; the overflow menu keeps
      // only low-frequency entry points.
      if (!session) add('开始今日学习', 'start-session');
      separator();
      add('打开 MemoFlow 总览', 'dashboard');
    } else if (this.app.workspace.getActiveFile()?.extension === 'pdf') {
      if (!session) add('开始今日学习', 'start-session');
      add('剪贴摘录（平板兜底）', 'clipboard-extract');
      add('从 PDF 目录自动拆章', 'split-pdf-toc');
      separator();
      add('手动排期…', 'schedule');
      add('延后 1 天', 'postpone', { days: 1 });
      add('延后 3 天', 'postpone', { days: 3 });
      add('延后 7 天', 'postpone', { days: 7 });
      add('移出队列', 'dismiss');
      add('仅标记完成（永久完成，不再复习）', 'mark-done');
      separator();
      add('打开 MemoFlow 总览', 'dashboard');
    } else {
      if (!session) add('开始今日学习', 'start-session');
      separator();
      add('手动排期…', 'schedule');
      add('延后 1 天', 'postpone', { days: 1 });
      add('延后 3 天', 'postpone', { days: 3 });
      add('延后 7 天', 'postpone', { days: 7 });
      add('移出队列', 'dismiss');
      if (fm.type !== 'extract') add('仅标记完成（永久完成，不再复习）', 'mark-done');
      separator();
      add('打开 MemoFlow 总览', 'dashboard');
    }

    if (!delayOnly) {
      separator();
      add('打开 MemoFlow 总控台（Bases）', 'open-bases-console');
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

  _applyBarIcon(button, iconName) {
    if (button?.dataset) button.dataset.icon = iconName;
    button.setAttribute?.('data-icon', iconName);
    if (typeof setIcon === 'function') {
      try {
        setIcon(button, iconName);
        return;
      } catch (error) {
        console.warn('[MemoFlow] could not render bar icon', iconName, error);
      }
    }
    // Unit-test / older-host fallback: keep the button safe and label-led.
    button.textContent = '';
  }

  _buildReadingBar(file, fm, info) {
    const bar = document.createElement('div');
    bar.className = 'mf-reading-bar';
    bar.dataset.path = file.path;
    bar.dataset.session = `${info.index}/${info.total}`;

    const main = document.createElement('div');
    main.className = 'mf-rb-main';
    if (!info.standalone) {
      const label = document.createElement('span');
      label.className = 'mf-rb-label';
      label.textContent = `${info.index} / ${info.total}`;
      main.appendChild(label);
    }

    if (fm.type !== 'card') {
      const priorityDiagnostic = priorityCore.diagnosePriority(fm.priority);
      const priority = document.createElement('button');
      priority.type = 'button';
      priority.className = 'mf-rb-priority';
      priority.textContent = priorityDiagnostic.valid ? `P${priorityDiagnostic.normalized}` : 'P?';
      priority.title = priorityDiagnostic.valid ? '设置优先级' : priorityDiagnostic.message;
      priority.setAttribute?.('aria-label', priorityDiagnostic.valid ? '设置优先级' : '优先级无效');
      priority.setAttribute?.('data-tooltip-position', 'bottom');
      if (!priorityDiagnostic.valid) {
        // MF-QA-07: non-blocking micro-badge; never rewrite the stored value here.
        priority.classList.add('is-invalid');
        this._recordPriorityDiagnostic(file, priorityDiagnostic);
        const warning = document.createElement('span');
        warning.className = 'mf-rb-warning';
        warning.textContent = 'P 无效';
        warning.title = `priority 无效：${String(fm.priority)}（已保留原值）\n${priorityDiagnostic.message}`;
        main.appendChild(warning);
      } else {
        this._clearPriorityDiagnostic(file.path);
      }
      priority.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        this.openPriorityDialog(file);
      });
      main.appendChild(priority);
    }

    if (fm.type === 'source' && (fm.total_pages || fm.pdf_path || fm.pdf_vault_path)) {
      const page = document.createElement('button');
      page.type = 'button';
      page.className = 'mf-rb-page';
      const current = Number(fm.read_point) || 1;
      page.textContent = `p.${current}${fm.total_pages ? ` / ${fm.total_pages}` : ''}`;
      page.title = '打开 PDF 阅读点';
      page.setAttribute?.('aria-label', '打开 PDF 阅读点');
      page.setAttribute?.('data-tooltip-position', 'bottom');
      page.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        this.openPdfForSource(file);
      });
      main.appendChild(page);
    }

    const actions = document.createElement('div');
    actions.className = 'mf-rb-actions';

    const addIconButton = (icon, action, ariaLabel, { primary = false, data = null, onClick = null } = {}) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `mf-rb-btn${primary ? ' is-primary' : ''}`;
      if (button.dataset) {
        button.dataset.mfAction = action;
        button.dataset.tooltipPosition = 'bottom';
      }
      button.setAttribute?.('data-mf-action', action);
      button.setAttribute?.('aria-label', ariaLabel);
      button.setAttribute?.('data-tooltip-position', 'bottom');
      button.ariaLabel = ariaLabel;
      this._applyBarIcon(button, icon);
      button.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        if (onClick) onClick(event);
        else this._runReadingAction(action, file, data || {});
      });
      actions.appendChild(button);
      return button;
    };

    if (fm.type === 'card') {
      addIconButton('layers', 'review-card', '复习此卡');
      addIconButton('arrow-right', 'skip', '下一步', { primary: true });
    } else {
      const todayIso = typeof this._fsrsTodayIso === 'function'
        ? this._fsrsTodayIso(new Date())
        : (typeof this._mfUs1IsoToday === 'function' ? this._mfUs1IsoToday() : this._todayKey?.());
      const previews = previewReadingGradeActions(fm, todayIso);
      const annotateGradeBtn = (btn, actionKey, fallbackTitle) => {
        if (btn.dataset) btn.dataset.mfGradeAction = actionKey;
        btn.setAttribute?.('data-mf-grade-action', actionKey);
        const infoPreview = previews?.[actionKey] || null;
        if (infoPreview) {
          if (btn.dataset) btn.dataset.mfNextDue = infoPreview.nextDue;
          btn.setAttribute?.('data-mf-next-due', infoPreview.nextDue);
          if (infoPreview.shortensInterval) {
            if (btn.dataset) btn.dataset.mfShortens = 'true';
            btn.setAttribute?.('data-mf-shortens', 'true');
          }
          btn.title = infoPreview.summary;
        } else {
          btn.title = fallbackTitle;
        }
        return btn;
      };

      addIconButton('scissors', 'clipboard-extract', '摘录');
      const quickClozeBtn = addIconButton('brackets', 'quick-cloze', '一键挖空');
      quickClozeBtn.addEventListener('mousedown', event => event.preventDefault());
      addIconButton('square-plus', 'create-card', '制卡');
      const sep = document.createElement('span');
      sep.className = 'mf-bar-sep';
      sep.setAttribute?.('aria-hidden', 'true');
      actions.appendChild(sep);
      addIconButton('skip-forward', 'skip', '跳过');
      const soonLabel = previews?.SOON?.shortensInterval
        ? `近期再读（间隔将从 ${previews.SOON.previousInterval} 天缩短为 ${previews.SOON.nextInterval} 天）`
        : '近期再读';
      const soonBtn = annotateGradeBtn(addIconButton('clock', 'grade-soon', soonLabel), 'SOON', '近期再读');
      const holdBtn = annotateGradeBtn(addIconButton('pause', 'grade-hold', '保持'), 'HOLD', '保持当前间隔');
      const gradeBtn = annotateGradeBtn(addIconButton('arrow-right', 'grade', '下一步', { primary: true }), 'ADVANCED', '推进并下一步');
      const gradeHold = this._getGradeHold?.(file.path) || null;
      if (gradeHold) {
        if (gradeHold.lockGrade) {
          for (const btn of [soonBtn, holdBtn, gradeBtn]) {
            btn.disabled = true;
            btn.classList.add('is-disabled');
            if (btn.dataset) btn.dataset.mfGradeLocked = 'true';
            btn.setAttribute?.('data-mf-grade-locked', 'true');
            btn.title = gradeHold.message || '评阅写入结果不确定，请先核对原事件';
          }
          gradeBtn.setAttribute?.('aria-label', '评阅待核对（已暂时禁用）');
        } else if (gradeHold.status === 'conflict' || gradeHold.status === 'failed') {
          gradeBtn.title = gradeHold.message || gradeBtn.title;
        }
        if (gradeHold.status === 'uncertain' || gradeHold.status === 'requires-manual-recovery') {
          const diagLabel = gradeHold.status === 'uncertain' ? '核对原事件与状态' : '打开诊断与恢复';
          const diagBtn = addIconButton('alert-triangle', 'grade-diagnostics', diagLabel);
          diagBtn.title = gradeHold.message || diagLabel;
        }
      }
      if (fm.type === 'extract') {
        const termSep = document.createElement('span');
        termSep.className = 'mf-bar-sep mf-bar-sep-terminal';
        termSep.setAttribute?.('aria-hidden', 'true');
        actions.appendChild(termSep);
        const doneBtn = addIconButton('check', 'mark-done', '标记完成');
        if (doneBtn.dataset) doneBtn.dataset.mfTerminalAction = 'mark-done';
        doneBtn.setAttribute?.('data-mf-terminal-action', 'mark-done');
        doneBtn.title = '永久完成（标记为 done，不再安排后续复习）';
      }
      addIconButton('more-horizontal', 'more', '更多操作', {
        onClick: event => this._openReadingPopover(event, file),
      });
    }

    bar.append(main, actions);
    return bar;
  }

  _buildResonanceStrip(file, fm) {
    if (!file || (fm?.type !== 'extract' && fm?.type !== 'card')) return null;
    let resonances = [];
    try {
      const resolvedLinks = this.app?.metadataCache?.resolvedLinks || {};
      const rows = typeof this.getIRRows === 'function' ? this.getIRRows() : [];
      resonances = wikilinkResonance.findCrossBookResonances({ filePath: file.path, resolvedLinks, rows });
    } catch (error) {
      console.warn('[MemoFlow] could not compute wikilink resonances', error);
      return null;
    }
    if (!Array.isArray(resonances) || resonances.length === 0) return null;
    const strip = document.createElement('div');
    strip.className = 'mf-resonance-strip';
    strip.dataset.path = file.path;
    const label = document.createElement('span');
    label.className = 'mf-resonance-label';
    label.textContent = '共振 ·';
    strip.appendChild(label);
    for (const resonance of resonances) {
      const link = document.createElement('a');
      link.className = 'internal-link mf-resonance-link';
      if (link.dataset) link.dataset.href = resonance.path;
      link.setAttribute?.('data-href', resonance.path);
      link.setAttribute?.('href', resonance.path);
      link.setAttribute?.('aria-label', `${resonance.title} · via ${resonance.sharedConcept}`);
      link.textContent = resonance.title;
      const via = document.createElement('span');
      via.className = 'mf-resonance-via';
      via.textContent = `via ${resonance.sharedConcept}`;
      link.appendChild(via);
      link.addEventListener('click', event => {
        event.preventDefault?.();
        event.stopPropagation?.();
        void this.app.workspace.openLinkText?.(resonance.path, file.path, true);
      });
      link.addEventListener('mouseover', event => {
        this.app.workspace.trigger?.('hover-link', {
          event,
          source: 'preview',
          hoverParent: this,
          targetEl: link,
          linktext: resonance.path,
          sourcePath: file.path,
        });
      });
      strip.appendChild(link);
    }
    return strip;
  }

  _syncReadingSurface() {
    try {
      for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
        const view = leaf.view;
        const contentEl = view?.contentEl;
        const file = view?.file;
        if (!contentEl || !(file instanceof TFile)) continue;
        const existing = contentEl.querySelector(':scope > .mf-reading-bar');
        const existingResonance = contentEl.querySelector(':scope > .mf-resonance-strip');
        const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
        // A Source/Extract always gets its action bar, even when it is opened
        // outside today's session (needed for multi-level Extract: open an
        // Extract and continue extracting from it).
        const info = fm && READER_TYPES.has(fm.type)
          ? (this._sessionInfo(file.path) || { index: 0, total: 0, standalone: true })
          : null;
        if (!info) {
          existing?.remove();
          existingResonance?.remove();
          continue;
        }
        existing?.remove();
        existingResonance?.remove();
        const bar = this._buildReadingBar(file, fm, info);
        contentEl.prepend(bar);
        const resonanceStrip = this._buildResonanceStrip(file, fm);
        if (resonanceStrip) {
          if (typeof bar.after === 'function') bar.after(resonanceStrip);
          else if (typeof contentEl.insertBefore === 'function') contentEl.insertBefore(resonanceStrip, bar.nextSibling || null);
          else if (typeof contentEl.appendChild === 'function') contentEl.appendChild(resonanceStrip);
          else if (typeof contentEl.append === 'function') contentEl.append(resonanceStrip);
        }
      }
      this._syncReadingHeaderActions();
      this._syncBasesViewActions();
      this._syncPdfHeaderActions();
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

  _syncBasesViewActions() {
    try {
      if (!this._mfBasesViewActions) this._mfBasesViewActions = new Map();
      const views = this._collectBasesViews();
      const current = new Set(views);
      for (const view of views) {
        if (!view || typeof view.addAction !== 'function') continue;
        if (this._mfBasesViewActions.has(view)) continue;
        if (view.__mfBasesStudyAction) {
          this._mfBasesViewActions.set(view, view.__mfBasesStudyAction);
          continue;
        }
        const action = view.addAction('play', '学习当前 Bases 视图', () => {
          void this.startBasesViewStudy(view);
        });
        view.__mfBasesStudyAction = action;
        this._mfBasesViewActions.set(view, action);
      }
      for (const [view, action] of [...this._mfBasesViewActions.entries()]) {
        if (current.has(view)) continue;
        try { action?.remove?.(); } catch { /* ignore cleanup error */ }
        if (view?.__mfBasesStudyAction === action) view.__mfBasesStudyAction = null;
        this._mfBasesViewActions.delete(view);
      }
    } catch (error) {
      console.error('[MemoFlow] could not sync Bases view action', error);
    }
  }

  _syncPdfHeaderActions() {
    try {
      const activePdfPaths = new Set();
      for (const leaf of this.app.workspace.getLeavesOfType('pdf')) {
        const view = leaf.view;
        const contentEl = view?.contentEl;
        const pdfFile = view?.file;
        if (!contentEl || !pdfFile || pdfFile.extension !== 'pdf') continue;
        activePdfPaths.add(pdfFile.path);
        this._attachPdfSelectionCache(view, pdfFile);
        contentEl.querySelector(':scope > .mf-pdf-bar')?.remove();
        const source = this._findSourceForPdf(pdfFile);
        if (!source) continue;
        const bar = this._buildPdfActionBar(view, source.tfile, source.fm);
        const toolbar = contentEl.querySelector(':scope > .pdf-toolbar');
        contentEl.insertBefore(bar, toolbar?.nextSibling || contentEl.firstChild);
        this._attachPdfPageAutoSave(view, pdfFile, source.tfile);
      }
      if (this._pdfSelectionCleanups) {
        for (const [pdfPath, entry] of this._pdfSelectionCleanups.entries()) {
          if (!activePdfPaths.has(pdfPath)) {
            try { entry?.cleanup?.(); } catch { /* ignore cleanup error */ }
            this._pdfSelectionCleanups.delete(pdfPath);
          }
        }
      }
      if (this._pdfEventBusCleanups) {
        for (const [pdfPath, cleanup] of this._pdfEventBusCleanups.entries()) {
          if (!activePdfPaths.has(pdfPath)) {
            // The PDF leaf/view is gone: flush its last pending page before
            // dropping the pagechanging listener and its debounce timer.
            try {
              const pdfFile = this._fileByPath(pdfPath);
              const source = pdfFile ? this._findSourceForPdf(pdfFile) : null;
              if (source?.tfile) {
                void this._flushPdfReadPointBeforeTransition(source.tfile).catch(error => {
                  console.warn('[MemoFlow] could not flush PDF read point on view close', error);
                });
              }
            } catch (error) { console.warn('[MemoFlow] could not flush PDF read point on view close', error); }
            try { cleanup?.(); } catch { /* ignore cleanup error */ }
            this._pdfEventBusCleanups.delete(pdfPath);
          }
        }
      }
    } catch (error) {
      console.error('[MemoFlow] could not sync PDF reading actions', error);
    }
  }

  _readLivePdfSelection(view, win = null) {
    if (!view) return null;
    const contentEl = view.contentEl;
    const targetWin = win || contentEl?.ownerDocument?.defaultView || globalThis.window;
    const sel = targetWin?.getSelection?.();
    if (!sel || sel.isCollapsed || (typeof sel.rangeCount === 'number' && sel.rangeCount === 0)) return null;
    const text = String(sel.toString?.() || '').trim();
    if (!text) return null;

    let range = null;
    try {
      range = sel.getRangeAt?.(0) || null;
    } catch {
      range = null;
    }
    const anchor = range?.commonAncestorContainer || range?.startContainer || sel.anchorNode || null;
    const anchorEl = anchor?.nodeType === 3 ? (anchor.parentElement || anchor.parentNode) : anchor;
    if (anchorEl?.closest?.('.mf-pdf-bar') || anchorEl?.closest?.('.pdf-toolbar')) return null;
    if (contentEl && anchor && typeof contentEl.contains === 'function' && !contentEl.contains(anchor)) return null;

    const startNode = range?.startContainer || anchor;
    const startEl = startNode?.nodeType === 3 ? (startNode.parentElement || startNode.parentNode) : startNode;
    const pageEl = startEl?.closest?.('.page[data-page-number]')
      || anchorEl?.closest?.('.page[data-page-number]')
      || null;
    const pageFromEl = Number(pageEl?.dataset?.pageNumber || pageEl?.getAttribute?.('data-page-number'));
    const extracted = pdfTextCleanup.extractCrossPagePdfSelectionText({
      range,
      contentEl,
      win: targetWin,
      fallbackText: text,
    });
    const page = (Number.isInteger(pageFromEl) && pageFromEl > 0)
      ? pageFromEl
      : (extracted.page || pdfPage.currentPageNumber(view) || null);
    return {
      text: extracted.text || text,
      page,
      crossPage: Boolean(extracted.crossPage),
    };
  }

  _cachePdfSelectionFromView(view, pdfFile = view?.file) {
    if (!view) return null;
    const win = view?.contentEl?.ownerDocument?.defaultView || globalThis.window;
    const live = this._readLivePdfSelection(view, win);
    if (!live || !live.text) return null;
    const cached = {
      pdfPath: pdfFile?.path || view?.file?.path || null,
      page: live.page || pdfPage.currentPageNumber(view) || null,
      text: live.text,
      crossPage: Boolean(live.crossPage),
      capturedAt: Date.now(),
    };
    this._lastPdfSelection = cached;
    return cached;
  }

  _attachPdfSelectionCache(view, pdfFile) {
    const contentEl = view?.contentEl;
    const key = pdfFile?.path || view?.file?.path;
    if (!contentEl || !key) return;
    if (!this._pdfSelectionCleanups) this._pdfSelectionCleanups = new Map();
    const existing = this._pdfSelectionCleanups.get(key);
    if (existing && existing.contentEl === contentEl) return;
    if (existing) {
      try { existing.cleanup?.(); } catch { /* ignore cleanup error */ }
      this._pdfSelectionCleanups.delete(key);
    }

    const doc = contentEl.ownerDocument || globalThis.document;
    const onMouseUp = event => {
      const target = event?.target;
      const targetEl = target?.nodeType === 3 ? target.parentElement || target.parentNode : target;
      if (targetEl?.closest?.('.mf-pdf-bar') || targetEl?.closest?.('.pdf-toolbar')) return;
      if (targetEl?.closest?.('.textLayer') || !targetEl?.closest) {
        this._cachePdfSelectionFromView(view, pdfFile);
      } else {
        this._cachePdfSelectionFromView(view, pdfFile);
      }
    };
    const onSelectionChange = () => {
      this._cachePdfSelectionFromView(view, pdfFile);
    };

    contentEl.addEventListener?.('mouseup', onMouseUp, true);
    doc?.addEventListener?.('selectionchange', onSelectionChange);
    this._pdfSelectionCleanups.set(key, {
      contentEl,
      cleanup: () => {
        contentEl.removeEventListener?.('mouseup', onMouseUp, true);
        doc?.removeEventListener?.('selectionchange', onSelectionChange);
      },
    });
  }

  _buildPdfActionBar(view, file, fm) {
    const bar = document.createElement('div');
    bar.className = 'mf-pdf-bar';
    bar.dataset.path = file.path;

    const priorityDiagnostic = priorityCore.diagnosePriority(fm.priority);
    const priority = document.createElement('button');
    priority.type = 'button';
    priority.className = 'mf-rb-priority';
    priority.textContent = priorityDiagnostic.valid ? `P${priorityDiagnostic.normalized}` : 'P?';
    priority.title = priorityDiagnostic.valid ? '设置优先级' : priorityDiagnostic.message;
    priority.setAttribute?.('aria-label', priorityDiagnostic.valid ? '设置优先级' : '优先级无效');
    priority.setAttribute?.('data-tooltip-position', 'bottom');
    if (!priorityDiagnostic.valid) {
      priority.classList.add('is-invalid');
      this._recordPriorityDiagnostic(file, priorityDiagnostic);
    } else {
      this._clearPriorityDiagnostic(file.path);
    }
    priority.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      this.openPriorityDialog(file);
    });
    bar.appendChild(priority);
    if (!priorityDiagnostic.valid) {
      const warning = document.createElement('span');
      warning.className = 'mf-rb-warning';
      warning.textContent = 'P 无效';
      warning.title = `priority 无效：${String(fm.priority)}（已保留原值）\n${priorityDiagnostic.message}`;
      bar.appendChild(warning);
    }

    const pageNumber = Number(pdfPage.currentPageNumber(view));
    const currentPage = pageNumber > 0 ? pageNumber : (Number(fm.read_point) > 0 ? Number(fm.read_point) : null);
    const totalPages = Number(fm.total_pages) > 0 ? Number(fm.total_pages) : null;
    if (currentPage) {
      const page = document.createElement('span');
      page.className = 'mf-pdf-page mf-rb-page';
      page.textContent = `p.${currentPage}${totalPages ? ` / ${totalPages}` : ''}`;
      bar.appendChild(page);
    }

    const spacer = document.createElement('span');
    spacer.className = 'mf-pdf-spacer';
    bar.appendChild(spacer);

    const addIconButton = (icon, action, ariaLabel, { primary = false, preserveSelection = false } = {}) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `mf-pdf-btn${primary ? ' is-primary' : ''}`;
      if (button.dataset) {
        button.dataset.mfAction = action;
        button.dataset.tooltipPosition = 'bottom';
      }
      button.setAttribute?.('data-mf-action', action);
      button.setAttribute?.('aria-label', ariaLabel);
      button.setAttribute?.('data-tooltip-position', 'bottom');
      button.ariaLabel = ariaLabel;
      this._applyBarIcon(button, icon);
      if (preserveSelection) button.addEventListener('mousedown', event => event.preventDefault());
      button.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        if (action === 'more') this.openReadingActionMenu(event, file);
        else this._runReadingAction(action, file);
      });
      bar.appendChild(button);
      return button;
    };

    const extractBtn = addIconButton('scissors', 'pdf-selection-extract', '选区摘录', { preserveSelection: true });
    extractBtn.addEventListener('mousedown', () => {
      this._cachePdfSelectionFromView?.(view, view?.file);
    });
    addIconButton('crop', 'pdf-region-extract', '框选截图');
    const sep = document.createElement('span');
    sep.className = 'mf-bar-sep';
    sep.setAttribute?.('aria-hidden', 'true');
    bar.appendChild(sep);
    const todayIso = typeof this._fsrsTodayIso === 'function'
      ? this._fsrsTodayIso(new Date())
      : (typeof this._mfUs1IsoToday === 'function' ? this._mfUs1IsoToday() : this._todayKey?.());
    const previews = previewReadingGradeActions(fm, todayIso);
    const annotatePdfGradeBtn = (btn, actionKey, fallbackTitle) => {
      if (btn.dataset) btn.dataset.mfGradeAction = actionKey;
      btn.setAttribute?.('data-mf-grade-action', actionKey);
      const infoPreview = previews?.[actionKey] || null;
      if (infoPreview) {
        if (btn.dataset) btn.dataset.mfNextDue = infoPreview.nextDue;
        btn.setAttribute?.('data-mf-next-due', infoPreview.nextDue);
        if (infoPreview.shortensInterval) {
          if (btn.dataset) btn.dataset.mfShortens = 'true';
          btn.setAttribute?.('data-mf-shortens', 'true');
        }
        btn.title = infoPreview.summary;
      } else {
        btn.title = fallbackTitle;
      }
      return btn;
    };

    addIconButton('skip-forward', 'skip', '跳过');
    const soonLabel = previews?.SOON?.shortensInterval
      ? `近期再读（间隔将从 ${previews.SOON.previousInterval} 天缩短为 ${previews.SOON.nextInterval} 天）`
      : '近期再读';
    const soonBtn = annotatePdfGradeBtn(addIconButton('clock', 'grade-soon', soonLabel), 'SOON', '近期再读');
    const holdBtn = annotatePdfGradeBtn(addIconButton('pause', 'grade-hold', '保持'), 'HOLD', '保持当前间隔');
    const completeBtn = annotatePdfGradeBtn(addIconButton('arrow-right', 'complete', '下一步', { primary: true }), 'ADVANCED', '推进并下一步');
    const gradeHold = this._getGradeHold?.(file.path) || null;
    if (gradeHold) {
      if (gradeHold.lockGrade) {
        for (const btn of [soonBtn, holdBtn, completeBtn]) {
          btn.disabled = true;
          btn.classList.add('is-disabled');
          if (btn.dataset) btn.dataset.mfGradeLocked = 'true';
          btn.setAttribute?.('data-mf-grade-locked', 'true');
          btn.title = gradeHold.message || '评阅写入结果不确定，请先核对原事件';
        }
        completeBtn.setAttribute?.('aria-label', '评阅待核对（已暂时禁用）');
      } else if (gradeHold.status === 'conflict' || gradeHold.status === 'failed') {
        completeBtn.title = gradeHold.message || completeBtn.title;
      }
      if (gradeHold.status === 'uncertain' || gradeHold.status === 'requires-manual-recovery') {
        const diagLabel = gradeHold.status === 'uncertain' ? '核对原事件与状态' : '打开诊断与恢复';
        const diagBtn = addIconButton('alert-triangle', 'grade-diagnostics', diagLabel);
        diagBtn.title = gradeHold.message || diagLabel;
      }
    }
    addIconButton('more-horizontal', 'more', '更多操作');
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

  async extractPdfSelection(sourceFile = null, pdfView = null) {
    const view = pdfView || this._findPdfViewForSource(sourceFile);
    const resolvedSource = sourceFile || (view?.file ? this._findSourceForPdf(view.file)?.tfile : null);
    const win = view?.contentEl?.ownerDocument?.defaultView || globalThis.window;
    const expectedPdfPath = view?.file?.path || null;
    const liveCaptured = view ? this._readLivePdfSelection(view, win) : null;
    const cached = this._lastPdfSelection;
    const usableCached = cached && cached.text
      && (!expectedPdfPath || !cached.pdfPath || cached.pdfPath === expectedPdfPath)
      ? cached
      : null;
    const effective = (liveCaptured && liveCaptured.text) ? liveCaptured : usableCached;
    if (effective && effective.text) {
      // PDF selections are hard-wrapped by the text layer. Clean the text
      // before creating the extract and always append [[<pdfPath>#page=N]].
      const pdfPath = view?.file?.path || effective.pdfPath || expectedPdfPath || null;
      const page = (Number(effective.page) > 0 ? Number(effective.page) : null)
        || (view ? pdfPage.currentPageNumber(view) : null)
        || (typeof this._activePdfPageNumber === 'function' ? this._activePdfPageNumber(resolvedSource) : null)
        || null;
      const cleanedText = pdfTextCleanup.appendPdfPageBacklink(
        pdfTextCleanup.cleanPdfSelectionText(effective.text, { crossPage: Boolean(effective.crossPage) }),
        { pdfPath, page }
      );
      const created = await this.createTimestampExtract({
        sourceFile: resolvedSource,
        text: cleanedText,
        page,
        fromSelection: false,
        open: false,
      });
      if (created) {
        this._lastPdfSelection = null;
        try {
          win?.getSelection?.()?.removeAllRanges?.();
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
    const key = sourceFile.path;
    if (!pdfPage.shouldPersistReadPoint({
      currentPage: page,
      storedReadPoint: fm.read_point,
      pageStart: fm.page_start,
      pageEnd: fm.page_end,
      totalPages: fm.total_pages,
    })) {
      // The view returned to the already-persisted page: drop a stale timer so
      // it can never write the abandoned page later.
      if (this._pdfPageSaveTimers?.has?.(key)) {
        const stale = this._pdfPageSaveTimers.get(key);
        if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') window.clearTimeout(stale);
        this._pdfPageSaveTimers.delete(key);
      }
      this._pdfPendingReadPoints?.delete?.(key);
      return;
    }
    if (!this._pdfPageSaveTimers) this._pdfPageSaveTimers = new Map();
    if (!this._pdfPendingReadPoints) this._pdfPendingReadPoints = new Map();
    if (this._pdfPageSaveTimers.has(key)) {
      if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') {
        window.clearTimeout(this._pdfPageSaveTimers.get(key));
      }
      this._pdfPageSaveTimers.delete(key);
    }
    this._pdfPendingReadPoints.set(key, page);
    if (typeof window === 'undefined' || typeof window.setTimeout !== 'function') {
      void this._persistPdfReadPoint(sourceFile, page);
      return;
    }
    const timer = window.setTimeout(() => {
      this._pdfPageSaveTimers.delete(key);
      if (this._pdfPendingReadPoints?.get?.(key) === page) this._pdfPendingReadPoints.delete(key);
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

  // Cancel the trailing 1.2s debounce and persist the current page right now.
  // Called before any PDF reading action leaves this source, when a PDF view
  // is cleaned up, and during onunload so fast page flips are never lost.
  async _flushPdfReadPointBeforeTransition(sourceFile) {
    if (!sourceFile) return false;
    const key = sourceFile.path;
    const hadTimer = Boolean(this._pdfPageSaveTimers?.has?.(key));
    if (hadTimer) {
      const timer = this._pdfPageSaveTimers.get(key);
      if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') window.clearTimeout(timer);
      this._pdfPageSaveTimers.delete(key);
    }
    const fm = this.app.metadataCache.getFileCache(sourceFile)?.frontmatter;
    if (!fm || fm.type !== 'source') {
      this._pdfPendingReadPoints?.delete?.(key);
      return false;
    }
    const view = typeof this._findPdfViewForSource === 'function'
      ? this._findPdfViewForSource(sourceFile)
      : null;
    const fromView = view ? pdfPage.currentPageNumber(view) : null;
    const pending = this._pdfPendingReadPoints?.get?.(key) ?? null;
    const currentPage = Number(fromView) > 0 ? Number(fromView) : (Number(pending) > 0 ? Number(pending) : null);
    this._pdfPendingReadPoints?.delete?.(key);
    if (!currentPage) return false;
    if (!hadTimer && Number(currentPage) === Number(fm.read_point)) return false;
    return await this._persistPdfReadPoint(sourceFile, currentPage);
  }

  async _flushAllPdfReadPointsBeforeClose() {
    const paths = new Set(this._pdfPageSaveTimers?.keys?.() || []);
    for (const leaf of this.app.workspace.getLeavesOfType?.('pdf') || []) {
      const source = this._findSourceForPdf?.(leaf?.view?.file);
      if (source?.tfile) paths.add(source.tfile.path);
    }
    for (const path of paths) {
      const file = this._fileByPath(path);
      if (file) await this._flushPdfReadPointBeforeTransition(file);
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

  _migrationBackupDir() {
    return vaultMigration.migrationBackupDirFor(this);
  }

  _ensureIdentityBridge() {
    if (!this.identityIndex) {
      this.identityIndex = new EntityIdentityIndex();
    }
    if (!this._identityBridge) {
      this._identityBridge = createIdentityIndexBridge({
        app: this.app,
        plugin: this,
        index: this.identityIndex,
        parseCardNoteWithDiagnostics: fsrs.parser.parseCardNoteWithDiagnostics,
      });
    }
    return this._identityBridge;
  }

  getDuplicateMfIdConflict(fileOrNoteId, { refresh = false } = {}) {
    const bridge = this._ensureIdentityBridge();
    if (refresh) {
      bridge.syncFromVault();
    }
    if (!fileOrNoteId) return null;

    let file = null;
    let filePath = null;
    let noteId = null;
    let fm = null;

    if (typeof fileOrNoteId === 'string') {
      const normalized = normalizeUuid(fileOrNoteId);
      if (normalized) {
        noteId = normalized;
      } else {
        filePath = fileOrNoteId;
        file = this.app?.vault?.getAbstractFileByPath?.(fileOrNoteId) || null;
      }
    } else if (typeof fileOrNoteId === 'object') {
      file = fileOrNoteId;
      filePath = file.path || null;
    }

    if (file) {
      fm = this.app?.metadataCache?.getFileCache?.(file)?.frontmatter || null;
      noteId = normalizeUuid(fm?.mf_id) || noteId;
    }

    const scheduler = typeof this.getActiveCardScheduler === 'function'
      ? this.getActiveCardScheduler()
      : null;
    if (typeof scheduler?.getDuplicateConflict === 'function') {
      return scheduler.getDuplicateConflict({ file, filePath, fm, noteId });
    }

    if (noteId && this.identityIndex.isDuplicateId(noteId)) {
      const paths = this.identityIndex.getDuplicatePaths(noteId);
      return {
        blocked: true,
        code: 'E_DUPLICATE_MF_ID',
        noteId,
        paths,
        currentPath: filePath ? normalizeVaultPath(filePath) : null,
        reason: `检测到重复 mf_id（${noteId}），冲突文件：${paths.join(' / ')}`,
        message: `检测到重复 mf_id（${noteId}），已阻断写入以防止互相覆盖进度。冲突文件：${paths.join('、')}`,
      };
    }
    if (filePath) {
      const hit = this.identityIndex.getDuplicateForPath(filePath);
      if (hit) {
        return {
          blocked: true,
          code: 'E_DUPLICATE_MF_ID',
          noteId: hit.id,
          paths: hit.paths,
          currentPath: normalizeVaultPath(filePath),
          reason: `检测到重复 mf_id（${hit.id}），冲突文件：${hit.paths.join(' / ')}`,
          message: `检测到重复 mf_id（${hit.id}），已阻断写入以防止互相覆盖进度。冲突文件：${hit.paths.join('、')}`,
        };
      }
    }
    return null;
  }

  async regenerateNoteMfId(fileOrPath, { resetProgress = true } = {}) {
    const file = typeof fileOrPath === 'string'
      ? this.app?.vault?.getAbstractFileByPath?.(fileOrPath)
      : fileOrPath;
    if (!file || typeof file.path !== 'string') {
      return { ok: false, code: 'E_FILE_NOT_FOUND', message: '找不到目标笔记文件。' };
    }

    const bridge = this._ensureIdentityBridge();
    bridge.syncFromVault();

    const fm = this.app?.metadataCache?.getFileCache?.(file)?.frontmatter || {};
    const oldMfId = normalizeUuid(fm.mf_id);

    let newMfId = generateUuidV4();
    while (this.identityIndex.hasId(newMfId) || (oldMfId && newMfId === oldMfId)) {
      newMfId = generateUuidV4();
    }

    if (typeof this.app?.fileManager?.processFrontMatter !== 'function') {
      return { ok: false, code: 'E_PROCESS_FRONTMATTER_UNAVAILABLE', message: '当前环境不支持安全写入 Frontmatter。' };
    }

    await this.app.fileManager.processFrontMatter(file, draft => {
      draft.mf_id = newMfId;
    });

    // Update cached frontmatter object synchronously so immediate UI re-renders see the new ID.
    if (fm && typeof fm === 'object') {
      fm.mf_id = newMfId;
    }

    // Clear ONLY legacy path-keyed entries for this file; NEVER touch `${oldMfId}::*`
    // because those belong to the surviving original note.
    let removedLegacyKeys = 0;
    if (resetProgress && this.settings?.fsrs_store && typeof this.settings.fsrs_store === 'object') {
      const normPath = normalizeVaultPath(file.path);
      const prefix = `${normPath}#`;
      for (const key of Object.keys(this.settings.fsrs_store)) {
        const keyNorm = normalizeVaultPath(key.slice(0, Math.max(0, key.lastIndexOf('#'))));
        if (key.startsWith(prefix) || (key.includes('#') && keyNorm === normPath)) {
          delete this.settings.fsrs_store[key];
          removedLegacyKeys += 1;
        }
      }
      if (removedLegacyKeys > 0 && typeof this.saveSettings === 'function') {
        await this.saveSettings();
      }
    }

    this.identityIndex.upsertFromFrontmatter(file.path, { ...fm, mf_id: newMfId });

    const scheduler = typeof this.getActiveCardScheduler === 'function'
      ? this.getActiveCardScheduler()
      : null;
    if (typeof scheduler?.invalidateCache === 'function') {
      scheduler.invalidateCache();
    }
    if (typeof this._invalidateIRCollection === 'function') {
      this._invalidateIRCollection(true);
    }

    this._triggerCardNoteProjectionAsync({ file });
    if (oldMfId && !this.identityIndex.isDuplicateId(oldMfId)) {
      const survivorPath = this.identityIndex.getPath(oldMfId);
      if (survivorPath) {
        this._triggerCardNoteProjectionAsync({ filePath: survivorPath, noteId: oldMfId });
      }
    }

    new Notice('已为当前副本生成新的 mf_id，已作为独立新卡重置。', 6000);
    return {
      ok: true,
      path: file.path,
      oldMfId,
      newMfId,
      removedLegacyKeys,
      conflictCleared: !oldMfId || !this.identityIndex.isDuplicateId(oldMfId),
    };
  }

  async diagnoseVaultState(options = {}) {
    return this._ensureIdentityBridge().diagnoseVaultState(options);
  }

  async openStateDiagnostics() {
    const report = await this.diagnoseVaultState();
    new StateDiagnosticsModal(this.app, { plugin: this, report }).open();
    return report;
  }

  async cleanupOrphanedCardStates(options = {}) {
    return this._ensureIdentityBridge().cleanupOrphanedCardStates(options);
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
    const pdfPath = fm.pdf_path || null;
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


  async buildSubsetSession(paths, { openFirst = true, label = '筛选', intent = 'explicit' } = {}) {
    const queue = [];
    const seen = new Set();
    const skipped = [];
    for (const path of Array.isArray(paths) ? paths : []) {
      if (!path || seen.has(path)) continue;
      seen.add(path);
      if (typeof this._resolveEligibleSessionCandidate === 'function') {
        const verdict = this._resolveEligibleSessionCandidate(path, { intent });
        if (verdict && verdict.eligible && verdict.file) {
          if (seen.has(verdict.path) && verdict.path !== path) continue;
          seen.add(verdict.path);
          queue.push({
            tfile: verdict.file,
            fm: verdict.fm,
            stableId: verdict.stableId,
            effectiveDue: verdict.effectiveDue,
            revision: verdict.revision,
          });
        } else if (verdict && !verdict.eligible && verdict.message && verdict.reason !== 'E_FILE_MISSING') {
          skipped.push(verdict.message);
        }
        continue;
      }
      const tfile = this.app.vault.getAbstractFileByPath(path);
      if (!(tfile instanceof TFile)) continue;
      const fm = this.app.metadataCache.getFileCache(tfile)?.frontmatter;
      if (!fm || (fm.type !== 'source' && fm.type !== 'extract' && fm.type !== 'card')) continue;
      queue.push({ tfile, fm });
    }
    if (!queue.length) {
      new Notice(skipped.length ? `筛选结果均不可评阅：${skipped.slice(0, 2).join('；')}` : '筛选结果里没有可复习的阅读项。', 7000);
      return;
    }
    if (skipped.length) {
      new Notice(`已过滤 ${skipped.length} 项不可读/冲突笔记：${skipped.slice(0, 2).join('；')}`, 7000);
    }
    await this.persistSessionSnapshot(queue, { intent });
    this._markCollectionViewsStale();
    this._flushDeferredCollectionRenders();
    new Notice(`已建立「${label}」复习会话 · ${queue.length} 项`, 6000);
    if (openFirst) await this.nextElement({ fromStart: true });
  }

  async getTodayDueCount() {
    try {
      const rows = typeof this.getIRRows === 'function' ? this.getIRRows() : [];
      const todayIso = this._fsrsTodayIso(new Date());
      const mode = typeof this._mfUs1EffectiveMode === 'function' ? this._mfUs1EffectiveMode() : 'legacy';
      let topicsCount = 0;
      if (mode === 'unified') {
        try {
          const { buildUnifiedQueue } = require('./integration/unified-queue-source.js');
          const unified = buildUnifiedQueue({
            rows,
            mode,
            today: todayIso,
            config: this.settings?.queueConfig || undefined,
          });
          topicsCount = Array.isArray(unified?.queue?.selected) ? unified.queue.selected.length : 0;
        } catch {
          topicsCount = 0;
        }
      } else {
        const selectors = require('./data/selectors.js');
        topicsCount = Number(selectors.buildCounts(rows, new Date(), this.settings)?.due) || 0;
      }
      let cardNotesCount = 0;
      if (this.settings?.queue?.mix_cards !== false) {
        const scheduler = this.getActiveCardScheduler?.();
        if (scheduler?.isReady?.()) {
          const dueCards = await scheduler.listDueCards(todayIso, { rows });
          cardNotesCount = new Set((dueCards || []).map(item => item?.filePath).filter(Boolean)).size;
        }
      }
      return topicsCount + cardNotesCount;
    } catch (error) {
      console.warn('[MemoFlow] getTodayDueCount failed', error);
      return 0;
    }
  }

  async refreshStatusBar() {
    const seq = ++this._statusBarRefreshSeq;
    const count = await this.getTodayDueCount();
    if (seq !== this._statusBarRefreshSeq || !this._statusBarEl) {
      return { count, skipped: true };
    }
    const label = count > 0 ? `▶ 今日待学 ${count}` : '今日已清空';
    this._statusBarEl.setText?.(label);
    this._statusBarEl.toggleClass?.('is-empty', count === 0);
    return { count, label };
  }

  _scheduleStatusBarRefresh(delayMs = 250) {
    if (!this._statusBarEl) return;
    const clear = (typeof window !== 'undefined' && typeof window.clearTimeout === 'function')
      ? window.clearTimeout
      : clearTimeout;
    const schedule = (typeof window !== 'undefined' && typeof window.setTimeout === 'function')
      ? window.setTimeout
      : setTimeout;
    if (this._statusBarRefreshTimer) clear(this._statusBarRefreshTimer);
    this._statusBarRefreshTimer = schedule(() => {
      this._statusBarRefreshTimer = null;
      void this.refreshStatusBar();
    }, Math.max(0, Number(delayMs) || 0));
  }

  async _maybeAutoStartOnOpen() {
    if (!this.settings?.misc?.auto_start_on_open) return { started: false, reason: 'disabled' };
    if (this._autoStartOnOpenRan) return { started: false, reason: 'already-ran' };
    this._autoStartOnOpenRan = true;
    const count = await this.getTodayDueCount();
    if (count <= 0) return { started: false, reason: 'empty' };
    await this.startLearning();
    return { started: true, count };
  }

  async consumeSessionItem(path, options) {
    const result = await super.consumeSessionItem(path, options);
    this._scheduleStatusBarRefresh?.(0);
    return result;
  }

  async buildSessionQueue(options = {}) {
    await this._maybeAutoOverload();
    const res = await super.buildSessionQueue(options);
    this._scheduleStatusBarRefresh?.(0);
    return res;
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

  async gradeFsrsSubCard(file, cardId, rating, todayInput = new Date(), options = {}) {
    if (!file || !cardId) return null;
    const scheduler = this.getCardSchedulerRegistry().get('builtin-fsrs');
    const result = await scheduler.review(cardId, rating, {
      ...options,
      file,
      dateIso: options.reviewDay || options.dateIso || this._fsrsTodayIso(todayInput),
    });
    this._scheduleStatusBarRefresh?.(0);
    return result;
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
        if (storedEvent.eventType === 'undo' || storedEvent.rating === 'undo') {
          return {
            ok: false,
            code: 'E_CANNOT_UNDO_UNDO_EVENT',
            message: '不能对撤销补偿记录再次执行撤销。',
            targetEventId: storedEvent.eventId,
          };
        }
        if (storedEvent.undoneByEventId != null) {
          return {
            ok: false,
            code: 'E_ALREADY_UNDONE',
            message: `复习事件 ${storedEvent.eventId} 已被事件 ${storedEvent.undoneByEventId} 撤销。`,
            targetEventId: storedEvent.eventId,
            undoneByEventId: storedEvent.undoneByEventId,
          };
        }
        if (storedEvent.entityKind !== 'card') {
          return {
            ok: false,
            code: 'E_UNSUPPORTED_ENTITY_KIND',
            message: '卡片评分撤销服务仅支持 card 实体。',
            targetEventId: storedEvent.eventId,
          };
        }
        const { events: activeEvents } = await analytics.eventStore.query({
          entityId: storedEvent.entityId,
          includeUndone: false,
          includeUndoEvents: false,
        });
        const latestActive = activeEvents.length ? activeEvents[activeEvents.length - 1] : null;
        if (latestActive && latestActive.eventId !== storedEvent.eventId) {
          return {
            ok: false,
            code: 'E_SUBSEQUENT_REVIEW_EXISTS',
            message: '该卡片在此事件之后已有更新的有效复习记录，已拒绝撤销以避免覆盖后续复习。',
            targetEventId: storedEvent.eventId,
            blockingEventId: latestActive.eventId,
          };
        }

        // Persist the restored card state with receipt & read-back check FIRST.
        // Never write a compensating undo log if state restoration was not confirmed.
        const schedUndo = await scheduler.undoReview(storedEvent.eventId, {
          ...options,
          event: storedEvent,
          skipPendingUndo: true,
        });
        if (!schedUndo?.ok) return schedUndo;

        const timestamp = options.nowIso || new Date().toISOString();
        const reviewDay = timestamp.slice(0, 10);
        const compensationEvent = {
          schemaVersion: 1,
          eventId: schedUndo.undoEventId,
          eventType: 'undo',
          targetEventId: storedEvent.eventId,
          entityKind: 'card',
          entityId: storedEvent.entityId,
          noteId: storedEvent.noteId ?? null,
          reviewedAt: timestamp,
          reviewDay,
          rating: 'undo',
          durationMs: 0,
          scheduler: storedEvent.scheduler,
          algorithmVersion: storedEvent.algorithmVersion,
          previousState: storedEvent.nextState ? JSON.parse(JSON.stringify(storedEvent.nextState)) : null,
          nextState: schedUndo.restoredState ? JSON.parse(JSON.stringify(schedUndo.restoredState)) : null,
          explain: options.reason || `撤销卡片评分（原评分：${storedEvent.rating}，事件 ${storedEvent.eventId}），已恢复至评分前状态。`,
          undoneByEventId: null,
        };
        let undoEvent = compensationEvent;
        try {
          const appended = await analytics.eventStore.appendUndo(compensationEvent, storedEvent.eventId);
          undoEvent = appended?.event || compensationEvent;
        } catch (error) {
          console.warn('[MemoFlow] undo compensating log write failed after state restore', error);
        }

        const resolvedFile = this._resolveCardFileForProjection({
          file: options.file || null,
          filePath: options.filePath || null,
          noteId: storedEvent.noteId || null,
        });
        if (typeof scheduler?.invalidateCache === 'function') {
          scheduler.invalidateCache(resolvedFile?.path || options.filePath || null);
        }
        this._triggerCardNoteProjectionAsync({
          file: resolvedFile,
          filePath: options.filePath || null,
          noteId: storedEvent.noteId || null,
        });
        this._scheduleStatusBarRefresh?.(0);
        return {
          ok: true,
          eventId: storedEvent.eventId,
          undoEventId: undoEvent.eventId,
          undoEvent,
          cardId: storedEvent.entityId,
          restoredState: schedUndo.restoredState,
        };
      }
    }

    const fallbackRes = await scheduler.undoReview(targetEventId, options);
    if (fallbackRes?.ok) {
      this._triggerCardNoteProjectionAsync({
        file: options.file || null,
        filePath: options.filePath || null,
      });
      this._scheduleStatusBarRefresh?.(0);
    }
    return fallbackRes;
  }

  async openCardSourceNote(cardFile) {
    if (!cardFile) return null;
    const fm = this.app.metadataCache.getFileCache(cardFile)?.frontmatter;
    const targetName = hierarchy.linkTargetName(fm?.source);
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
    this._ensureIdentityBridge().syncFromVault();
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
      const revisionByTopic = new Map(revisions.map(entry => [String(entry.topicId).toLowerCase(), entry.revision]));
      const appliedItems = batch.items.filter(item => item && item.topicId && appliedIds.has(String(item.topicId).toLowerCase()));
      let restorableCount = appliedItems.length;
      if (typeof this._mfUs1RowByTopicId === 'function' && typeof this._mfUs1NotBeforeOf === 'function') {
        restorableCount = appliedItems.filter(item => {
          const row = this._mfUs1RowByTopicId(item.topicId);
          if (!row) return false;
          if (this._mfUs1NotBeforeOf(row) !== item.notBefore) return false;
          const expectedRev = revisionByTopic.get(String(item.topicId).toLowerCase());
          const rawRev = row.fm && row.fm.mf_revision;
          if (Number.isInteger(expectedRev) && rawRev != null) {
            const actualRev = Number.isInteger(rawRev) ? rawRev : Number(rawRev);
            if (Number.isFinite(actualRev) && actualRev !== expectedRev) return false;
          }
          return true;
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
    this._scheduleStatusBarRefresh?.(0);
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
      onChoose: async (days, preview = null) => {
        this._pendingOverloadPreview = preview || null;
        try {
          const res = await this.spreadOverdue(overdue, days);
          this._scheduleStatusBarRefresh?.(0);
          return res;
        } finally {
          this._pendingOverloadPreview = null;
        }
      },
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
    const cardSuffix = this.getActiveCardScheduler()?.isReady() ? '' : '（闪卡调度引擎未就绪）';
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
        const cardReady = Boolean(this.getActiveCardScheduler()?.isReady());
        new Notice(`卡片已创建：${created.name}${cardReady ? '' : '（闪卡调度引擎未就绪）'}`, 6000);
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
    const name = hierarchy.linkTargetName(fm.source) || hierarchy.linkTargetName(fm.parent);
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

  async _createTimestampExtractLegacy({ fromSelection = true, text = null, sourceFile = null, page = null, pageFallback = null, pdfSelection = null, pdfRects = null, citationOverride = null, open = true } = {}) {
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
    const citation = citationOverride || extractCore.buildCitation({
      sourceTitle: root.file.basename,
      pdfPath,
      page: resolvedPage,
      params: parsed.params || '',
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
    let content = extractCore.buildExtractContent({
      sourceTitle: root.file.basename,
      parentTitle,
      body,
      priority,
      interval,
      nextReview: dateCore.formatDate(nextDate, fmt),
      dateAdded: this._todayKey(),
      page: resolvedPage,
      citation,
    });
    content = await this._applyMarkdownTemplate('extract', content, {
      title: name,
      filename: name,
      date: this._todayKey(),
      time: this._templateTimeString ? this._templateTimeString() : '',
      type: 'extract',
      content: extractCore.cleanExtractBody(body),
      source: root.file.basename,
      parent: parentTitle || '',
      page: resolvedPage || '',
      priority,
      interval,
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

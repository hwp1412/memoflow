'use strict';

const { ItemView, Notice, MarkdownRenderer, TFile } = require('obsidian');
const { formatIntervalLabel, RATINGS } = require('../fsrs/fsrs-engine.js');
const { createCardSchedulerRegistry, normalizeDateIso } = require('../cards/index.js');
const {
  buildContextBreadcrumb,
  extractEditableCard,
  applyCardEditInPlace,
} = require('../cards/card-edit-in-place.js');
const { resolveGradeOutcome, previewReadingGradeActions } = require('../integration/reading-actions-host.js');

const REVIEW_VIEW_TYPE = 'memoflow-review';

function el(tag, { cls = '', text = '', attrs = null } = {}, children = []) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  if (attrs) for (const [key, value] of Object.entries(attrs)) {
    if (value == null) continue;
    node.setAttribute(key, String(value));
  }
  for (const child of children) if (child) node.appendChild(child);
  return node;
}

function stripFrontmatter(content) {
  const source = String(content || '');
  if (!source.startsWith('---')) return source;
  const end = source.indexOf('\n---', 3);
  if (end === -1) return source;
  return source.slice(end + 4).replace(/^\n+/, '');
}

class MemoFlowReviewView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.mode = 'learn';
    this.paths = [];
    this.index = 0;
    this.token = 0;
    this.busy = false;
    this.answerShown = false;
    this._lastCardReview = null;
    this.editing = false;
    this._currentCardCtx = null;
    this._preferredCardId = null;
    this._preserveAnswerOnNextRender = false;
    this._boundKeydown = null;
    this._inlineEditorEl = null;
    this._topicGradeFeedback = new Map();
    this._activeCardAttempt = null;
  }

  getViewType() {
    return REVIEW_VIEW_TYPE;
  }

  getDisplayText() {
    return 'MemoFlow 学习';
  }

  getIcon() {
    return 'book';
  }

  async onOpen() {
    this.contentEl.addClass('mf-review-view');
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function' && !this._boundKeydown) {
      this._boundKeydown = event => this._handleKeydown(event);
      document.addEventListener('keydown', this._boundKeydown);
    }
    const config = this.plugin._reviewConfig || null;
    this.plugin._reviewConfig = null;
    if (config) {
      this.mode = config.mode === 'cards' ? 'cards' : 'learn';
      this.paths = Array.isArray(config.paths) ? config.paths.slice() : [];
      this.index = 0;
    } else {
      this.mode = 'learn';
      await this.loadSession();
    }
    await this.render();
  }

  async configure({ mode = 'learn', paths = [] } = {}) {
    this._lastCardReview = null;
    this.editing = false;
    this._preferredCardId = null;
    this._preserveAnswerOnNextRender = false;
    this._topicGradeFeedback.clear();
    this._activeCardAttempt = null;
    this.mode = mode === 'cards' ? 'cards' : 'learn';
    this.paths = Array.isArray(paths) ? paths.slice() : [];
    this.index = 0;
    await this.render();
  }

  async onClose() {
    if (this._boundKeydown && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('keydown', this._boundKeydown);
    }
    this._boundKeydown = null;
    this.editing = false;
    this._currentCardCtx = null;
  }

  _handleKeydown(event) {
    if (!event) return;
    if (this.containerEl && this.containerEl.isConnected === false) return;
    const activeView = this.app?.workspace?.getActiveViewOfType?.(MemoFlowReviewView);
    if (activeView && activeView !== this) return;
    if (typeof document !== 'undefined' && typeof document.querySelector === 'function' && document.querySelector('.modal-container')) {
      return;
    }

    if (this.editing) {
      if (event.key === 'Escape') {
        event.preventDefault?.();
        this._cancelInlineEdit();
      } else if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault?.();
        void this._saveInlineEdit();
      }
      return;
    }

    const target = event.target;
    const tag = String(target?.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (this.busy) return;

    const key = String(event.key || '');
    if (key === 'z' || key === 'Z') {
      if (this._lastCardReview) {
        event.preventDefault?.();
        void this.undoLastCardReview();
      }
      return;
    }

    if (!this._currentCardCtx) return;

    if (event.code === 'Space' || key === ' ') {
      if (!this.answerShown) {
        event.preventDefault?.();
        void this._revealCurrentAnswer();
      }
      return;
    }

    if (key === '1' || key === '2' || key === '3' || key === '4') {
      if (this.answerShown) {
        event.preventDefault?.();
        void this._gradeCurrentCard(Number(key));
      }
      return;
    }

    if (key === 'e' || key === 'E') {
      event.preventDefault?.();
      void this._enterInlineEdit();
    }
  }

  async loadSession() {
    const plugin = this.plugin;
    let session = plugin.settings?.session;
    const today = typeof plugin._todayKey === 'function' ? plugin._todayKey() : null;
    if (!session || (today && session.date !== today) || !Array.isArray(session.paths) || !session.paths.length) {
      if (typeof plugin.buildSessionQueue === 'function') {
        try { await plugin.buildSessionQueue({ openFirst: false }); } catch (error) { console.error('[MemoFlow] review session build failed', error); }
      }
      session = plugin.settings?.session;
    }
    this.paths = Array.isArray(session?.paths) ? session.paths.slice() : [];
    this.index = 0;
  }

  _header(panel) {
    const total = Math.max(1, this.paths.length);
    const position = Math.min(this.index + 1, total);
    const progressChildren = [el('span', { text: `${position} / ${total}` })];
    const scheduler = this._getCardScheduler();
    if (this._lastCardReview && scheduler?.getCapabilities?.().supportsUndo) {
      const undoBtn = el('button', {
        cls: 'mf-rv-btn is-subtle mf-rv-undo',
        text: '撤销上次评分',
        attrs: { type: 'button', title: '撤销上一张卡片的 FSRS 评分' },
      });
      undoBtn.addEventListener('click', () => {
        void this.undoLastCardReview();
      });
      progressChildren.push(undoBtn);
    }
    progressChildren.push(el('button', {
      cls: 'mf-rv-close',
      text: '✕',
      attrs: { type: 'button', title: '关闭学习页' },
    }));
    const head = el('div', { cls: 'mf-rv-header' }, [
      el('div', { cls: 'mf-rv-brand' }, [
        el('span', { cls: 'mf-rv-pill', text: 'MemoFlow' }),
        el('strong', { text: this.mode === 'cards' ? '卡片复习' : '开始学习' }),
      ]),
      el('div', { cls: 'mf-rv-progress' }, progressChildren),
    ]);
    head.querySelector('.mf-rv-close')?.addEventListener('click', () => {
        this.app.workspace.detachLeavesOfType(REVIEW_VIEW_TYPE);
    });
    panel.appendChild(head);
  }

  async undoLastCardReview() {
    if (this.busy || !this._lastCardReview) {
      return { ok: false, code: 'E_NOTHING_TO_UNDO' };
    }
    const last = this._lastCardReview;
    this.busy = true;
    try {
      const scheduler = this._getCardScheduler();
      let result = null;
      if (typeof this.plugin?.undoCardReview === 'function') {
        result = await this.plugin.undoCardReview(last.eventId, {
          cardId: last.cardId,
          filePath: last.filePath,
        });
      } else if (typeof scheduler?.undoReview === 'function') {
        result = await scheduler.undoReview(last.eventId);
      } else {
        result = { ok: false, code: 'E_UNDO_UNAVAILABLE', message: '当前调度引擎不支持撤销。' };
      }
      if (result?.ok) {
        this._lastCardReview = null;
        if (typeof last.index === 'number' && last.index >= 0 && last.index < this.paths.length) {
          this.index = last.index;
        }
        new Notice('已撤销上次卡片评分并恢复原状态。');
        await this.render();
      } else {
        new Notice(result?.message || result?.reason || '无法撤销上次评分。', 6000);
        this.busy = false;
      }
      return result;
    } catch (error) {
      console.error('[MemoFlow] card undo failed', error);
      new Notice(`撤销卡片评分失败：${error.message || '未知错误'}`, 6000);
      this.busy = false;
      return { ok: false, code: 'E_UNDO_EXCEPTION', message: error.message };
    }
  }

  _getCardScheduler() {
    if (typeof this.plugin?.getActiveCardScheduler === 'function') {
      return this.plugin.getActiveCardScheduler();
    }
    if (typeof this.plugin?.getCardSchedulerRegistry === 'function') {
      return this.plugin.getCardSchedulerRegistry().getActive();
    }
    if (!this._fallbackCardRegistry && this.plugin) {
      this._fallbackCardRegistry = createCardSchedulerRegistry({ plugin: this.plugin });
    }
    return this._fallbackCardRegistry?.getActive?.() || null;
  }

  _todayIso() {
    if (typeof this.plugin?._fsrsTodayIso === 'function') {
      return this.plugin._fsrsTodayIso(new Date());
    }
    return normalizeDateIso(new Date());
  }

  async render() {
    const token = ++this.token;
    this.busy = false;
    this.answerShown = false;
    this.editing = false;
    this._currentCardCtx = null;
    this._inlineEditorEl = null;
    const root = this.contentEl;
    root.empty();
    const shell = el('div', { cls: 'mf-rv-shell' });
    this._header(shell);
    root.appendChild(shell);

    if (!this.paths.length) {
      shell.appendChild(this._emptyState(
        this.mode === 'cards' ? '今天没有到期卡片' : '今天没有可学习项',
        this.mode === 'cards' ? '今天没有到期卡片。' : '先构建今日学习队列，或回到总览。',
      ));
      return;
    }
    if (this.index >= this.paths.length) {
      shell.appendChild(this._emptyState(
        this.mode === 'cards' ? '卡片复习完成' : '今天的学习完成',
        '队列已走到末尾。关闭后可以回到总览查看统计。',
      ));
      return;
    }

    let file = null;
    let fm = null;
    let type = null;
    const skippedReasons = [];
    while (this.index < this.paths.length) {
      const candidatePath = this.paths[this.index];
      if (typeof this.plugin._resolveEligibleSessionCandidate === 'function') {
        const verdict = this.plugin._resolveEligibleSessionCandidate(candidatePath);
        if (verdict && verdict.eligible && verdict.file) {
          file = verdict.file;
          fm = verdict.fm;
          type = verdict.type || this.plugin.settings?.session?.types?.[candidatePath] || fm?.type;
          break;
        }
        // In card review mode, let _renderCard display the MF-QA-02 duplicate
        // mf_id conflict banner and "regenerate mf_id" repair button.
        if (this.mode === 'cards' && verdict?.reason === 'E_DUPLICATE_TOPIC_ID' && verdict.file) {
          file = verdict.file;
          fm = this.app.metadataCache.getFileCache(verdict.file)?.frontmatter || null;
          type = 'card';
          break;
        }
        if (verdict && !verdict.eligible && verdict.message && verdict.reason !== 'E_FILE_MISSING') {
          skippedReasons.push(verdict.message);
        }
        this.index += 1;
        continue;
      }
      const candidateFile = this.app.vault.getAbstractFileByPath(candidatePath);
      if (!(candidateFile instanceof TFile)) {
        this.index += 1;
        continue;
      }
      file = candidateFile;
      fm = this.app.metadataCache.getFileCache(candidateFile)?.frontmatter;
      type = this.plugin.settings?.session?.types?.[candidatePath] || fm?.type;
      break;
    }
    if (skippedReasons.length) {
      new Notice(skippedReasons.slice(0, 2).join('；'), 7000);
    }
    if (!file) {
      shell.appendChild(this._emptyState(
        this.mode === 'cards' ? '卡片复习完成' : '今天的学习完成',
        '队列已走到末尾。关闭后可以回到总览查看统计。',
      ));
      return;
    }
    if (type === 'card') await this._renderCard(shell, file, fm, token);
    else await this._renderTopic(shell, file, fm, token);
  }

  _emptyState(title, text) {
    const wrap = el('div', { cls: 'mf-rv-panel mf-rv-empty' }, [
      el('h2', { text: title }),
      el('p', { text }),
    ]);
    const actions = el('div', { cls: 'mf-rv-actions', style: 'justify-content:center' });
    const dashboard = el('button', { cls: 'mf-rv-btn is-primary mod-cta', text: '打开 MemoFlow 总览', attrs: { type: 'button' } });
    dashboard.addEventListener('click', () => this.plugin.openMemoFlow());
    actions.appendChild(dashboard);
    if (!this.paths.length && this.mode !== 'cards') {
      const build = el('button', { cls: 'mf-rv-btn', text: '构建今日队列', attrs: { type: 'button' } });
      build.addEventListener('click', async () => {
        await this.plugin.buildSessionQueue({ openFirst: false });
        await this.loadSession();
        await this.render();
      });
      actions.appendChild(build);
    }
    wrap.appendChild(actions);
    return wrap;
  }

  _actionButton(label, handler, { primary = false, subtle = false } = {}) {
    const button = el('button', {
      cls: `mf-rv-btn${primary ? ' is-primary mod-cta' : ''}${subtle ? ' is-subtle' : ''}`,
      text: label,
      attrs: { type: 'button' },
    });
    button.addEventListener('click', async () => {
      if (this.busy) return;
      this.busy = true;
      button.disabled = true;
      try { await handler(); } catch (error) {
        console.error('[MemoFlow] unified review action failed', error);
        new Notice(`复习操作失败：${error.message || '未知错误'}。可返回原笔记后重试。`, 7000);
        button.disabled = false;
        this.busy = false;
      }
    });
    return button;
  }

  async _renderTopic(shell, file, fm, token) {
    const content = await this.app.vault.cachedRead(file).catch(() => '');
    if (token !== this.token) return;
    const panel = el('div', { cls: 'mf-rv-panel' });
    const meta = el('div', { cls: 'mf-rv-meta' }, [
      el('span', { cls: 'mf-rv-type', text: fm?.type === 'source' ? '阅读主题' : '摘录' }),
      el('span', { cls: 'mf-rv-pill', text: `P${Number(fm?.priority) || 50}` }),
      fm?.read_point ? el('span', { cls: 'mf-rv-pill', text: `p.${fm.read_point}${fm.total_pages ? ` / ${fm.total_pages}` : ''}` }) : null,
      fm?.source ? el('span', { text: `来源：${String(fm.source).replace(/^\[\[|\]\]$/g, '').split('|')[0]}` }) : null,
    ]);
    panel.appendChild(meta);
    panel.appendChild(el('h1', { cls: 'mf-rv-title', text: file.basename }));
    const contentEl = el('div', { cls: 'mf-rv-content' });
    panel.appendChild(contentEl);
    try {
      await MarkdownRenderer.render(this.app, stripFrontmatter(content), contentEl, file.path, this);
    } catch {
      contentEl.textContent = stripFrontmatter(content);
    }
    this._bindInternalLinks(contentEl, file.path);
    const feedback = this._topicGradeFeedback.get(file.path) || this.plugin._getGradeHold?.(file.path) || null;
    if (feedback && !feedback.advance) {
      const alert = el('div', {
        cls: 'mf-rv-grade-alert',
        attrs: { 'data-mf-grade-status': feedback.status },
      }, [
        feedback.message ? el('p', { cls: 'mf-rv-grade-alert-text', text: feedback.message }) : null,
      ]);
      const alertActions = el('div', { cls: 'mf-rv-grade-alert-actions' });
      if (feedback.status === 'conflict') {
        alertActions.appendChild(this._actionButton('刷新状态', async () => {
          this.plugin._mfUs1RefreshRows?.();
          this.busy = false;
          await this.render();
        }, { subtle: true }));
      } else if (feedback.status === 'uncertain' || feedback.status === 'requires-manual-recovery') {
        const diagText = feedback.status === 'uncertain' ? '核对原事件 / 诊断' : '诊断与恢复';
        alertActions.appendChild(this._actionButton(diagText, async () => {
          if (typeof this.plugin._runGradeDiagnosticsAndRecovery === 'function') {
            const res = await this.plugin._runGradeDiagnosticsAndRecovery(file);
            if (res?.recovered) this._topicGradeFeedback.delete(file.path);
          } else if (typeof this.plugin.openStateDiagnostics === 'function') {
            await this.plugin.openStateDiagnostics();
          } else if (typeof this.plugin.mfUs1Diagnostics === 'function') {
            this.plugin.mfUs1Diagnostics();
          }
          this.busy = false;
          await this.render();
        }, { subtle: true }));
      }
      if (alertActions.children?.length) alert.appendChild(alertActions);
      panel.appendChild(alert);
    }
    const previews = previewReadingGradeActions(fm, this._todayIso());
    const runTopicGrade = async gradeAction => {
      const expectedPath = file.path;
      const startIndex = this.index;
      const expectedRevision = Number.isInteger(fm?.mf_revision) ? fm.mf_revision : null;
      let graded;
      try {
        graded = await this.plugin._gradeTopic(file, fm, this.plugin._todayKey(), { action: gradeAction });
      } catch (error) {
        if (token !== this.token || this.paths[this.index] !== expectedPath || this.index !== startIndex) return;
        throw error;
      }
      if (token !== this.token || this.paths[this.index] !== expectedPath || this.index !== startIndex) return;
      const latestFm = this.app?.metadataCache?.getFileCache?.(file)?.frontmatter || fm;
      const decision = resolveGradeOutcome(graded, {
        action: gradeAction,
        topicId: fm?.mf_id ?? null,
        expectedRevision,
        currentRevision: Number.isInteger(latestFm?.mf_revision) ? latestFm.mf_revision : null,
      });
      if (!decision.advance) {
        if (decision.refreshBeforeRetry) this.plugin._mfUs1RefreshRows?.();
        if (['failed', 'conflict', 'uncertain', 'requires-manual-recovery'].includes(decision.status)) {
          this._topicGradeFeedback.set(file.path, decision);
          this.plugin._recordGradeHold?.(file, decision);
        } else {
          this._topicGradeFeedback.delete(file.path);
        }
        if (decision.message) new Notice(decision.message, decision.noticeTimeout || 9000);
        this.busy = false;
        await this.render();
        return;
      }
      this._topicGradeFeedback.delete(file.path);
      this.plugin._clearGradeHold?.(file.path);
      if (decision.message) new Notice(decision.message, 5000);
      await this.plugin.consumeSessionItem(file.path, { background: true });
      this.index += 1;
      await this.render();
    };

    const makeGradeButton = (label, gradeAction, { primary = false, fallbackPreview = '' } = {}) => {
      const info = previews?.[gradeAction] || null;
      const btn = this._actionButton(label, () => runTopicGrade(gradeAction), { primary });
      btn.setAttribute('data-mf-grade-action', gradeAction);
      if (info) {
        btn.setAttribute('data-mf-next-due', info.nextDue);
        if (info.shortensInterval) btn.setAttribute('data-mf-shortens', 'true');
        btn.setAttribute('title', info.summary);
      } else if (fallbackPreview) {
        btn.setAttribute('title', fallbackPreview);
      }
      if (feedback?.lockGrade) {
        btn.disabled = true;
        btn.classList.add('is-disabled');
        btn.setAttribute('data-mf-grade-locked', 'true');
      }
      const wrap = el('div', { cls: 'mf-rv-grade-option' }, [
        btn,
        info
          ? el('span', {
            cls: `mf-rv-grade-preview${info.shortensInterval ? ' is-shortening' : ''}`,
            text: info.summary,
          })
          : (fallbackPreview ? el('span', { cls: 'mf-rv-grade-preview', text: fallbackPreview }) : null),
      ]);
      return { btn, wrap };
    };

    const gradeGroup = el('div', { cls: 'mf-rv-grade-group' });
    const adv = makeGradeButton('评阅并下一项', 'ADVANCED', { primary: true });
    const hold = makeGradeButton('保持', 'HOLD', { fallbackPreview: '沿用当前间隔 I' });
    const soon = makeGradeButton('近期再读', 'SOON', { fallbackPreview: '间隔取 min(I, 2)' });
    gradeGroup.appendChild(adv.wrap);
    gradeGroup.appendChild(hold.wrap);
    gradeGroup.appendChild(soon.wrap);

    const actions = el('div', { cls: 'mf-rv-actions mf-rv-secondary-actions' });
    actions.appendChild(this._actionButton('跳过', async () => {
      this.index += 1;
      await this.render();
    }));
    actions.appendChild(this._actionButton('打开原笔记', async () => {
      this.busy = false;
      await this.app.workspace.getLeaf(false).openFile(file);
    }, { subtle: true }));

    const terminalGroup = el('div', { cls: 'mf-rv-terminal-group' });
    const doneBtn = this._actionButton('标记完成', async () => {
      if (typeof this.plugin._confirmDestructive === 'function') {
        const ok = await this.plugin._confirmDestructive(
          '仅标记完成？',
          `「${file.basename}」会被标记为 done，并清除后续复习排期。笔记不会删除。`,
          '标记完成',
        );
        if (!ok) {
          this.busy = false;
          await this.render();
          return;
        }
      }
      await this.plugin.markPathsDone([file.path], { confirm: false });
      await this.plugin.consumeSessionItem(file.path, { background: true });
      this.index += 1;
      await this.render();
    }, { subtle: true });
    doneBtn.setAttribute('data-mf-terminal-action', 'mark-done');
    doneBtn.setAttribute('title', '永久完成（标记为 done，不再安排后续复习）');
    terminalGroup.appendChild(doneBtn);

    panel.appendChild(gradeGroup);
    actions.appendChild(terminalGroup);
    panel.appendChild(actions);
    shell.appendChild(panel);
  }

  async _renderCard(shell, file, fm, token) {
    return this._renderFsrsCard(shell, file, fm, token, this._getCardScheduler());
  }

  _buildBreadcrumbChain(file, fm) {
    const resolveById = id => {
      const idx = this.plugin?.identityIndex;
      const p = idx && typeof idx.getPath === 'function' ? idx.getPath(id) : null;
      if (p) {
        const f = this.app?.vault?.getAbstractFileByPath?.(p);
        if (f) return { file: f, fm: this.app?.metadataCache?.getFileCache?.(f)?.frontmatter || null };
      }
      if (typeof this.plugin?.getIRRows === 'function') {
        const row = this.plugin.getIRRows().find(r => String(r?.fm?.mf_id || '').toLowerCase() === id);
        if (row?.tfile) return { file: row.tfile, fm: row.fm };
      }
      return null;
    };
    const resolveByLink = (linkName, fromFile) => {
      const dest = this.app?.metadataCache?.getFirstLinkpathDest?.(linkName, fromFile?.path || '');
      if (dest) return { file: dest, fm: this.app?.metadataCache?.getFileCache?.(dest)?.frontmatter || null };
      if (typeof this.plugin?.getIRRows === 'function') {
        const needle = String(linkName || '').toLowerCase();
        const row = this.plugin.getIRRows().find(r => String(r?.tfile?.basename || '').toLowerCase() === needle);
        if (row?.tfile) return { file: row.tfile, fm: row.fm };
      }
      return null;
    };
    return buildContextBreadcrumb({ file, fm, resolveById, resolveByLink });
  }

  _renderBreadcrumb(panel, file, fm) {
    const chain = this._buildBreadcrumbChain(file, fm);
    if (!chain.length) return null;
    const nav = el('nav', { cls: 'mf-rv-breadcrumb', attrs: { 'aria-label': '来源上下文' } });
    chain.forEach((node, idx) => {
      if (idx > 0) nav.appendChild(el('span', { cls: 'mf-rv-breadcrumb-sep', text: '›' }));
      const link = el('a', {
        cls: 'internal-link mf-rv-breadcrumb-link',
        text: node.title,
        attrs: { 'data-href': node.linkText || node.path || node.title, href: node.linkText || node.path || node.title },
      });
      nav.appendChild(link);
    });
    this._bindInternalLinks(nav, file.path);
    panel.appendChild(nav);
    return nav;
  }

  _findInternalLink(target, container) {
    if (!target) return null;
    if (typeof target.closest === 'function') {
      const hit = target.closest('a.internal-link');
      if (hit && (!container?.contains || container.contains(hit))) return hit;
    }
    const cls = String(target.className || '');
    if (String(target.tagName || '').toUpperCase() === 'A' && /\binternal-link\b/.test(cls)) {
      return target;
    }
    return null;
  }

  _bindInternalLinks(container, sourcePath = '') {
    if (!container || typeof container.addEventListener !== 'function') return;
    container.addEventListener('click', event => {
      const link = this._findInternalLink(event?.target, container);
      if (!link) return;
      const href = link.getAttribute?.('data-href') || link.getAttribute?.('href') || String(link.textContent || '').trim();
      if (!href) return;
      event.preventDefault?.();
      void this.app?.workspace?.openLinkText?.(href, sourcePath || '', Boolean(event?.metaKey || event?.ctrlKey));
    });
    container.addEventListener('mouseover', event => {
      const link = this._findInternalLink(event?.target, container);
      if (!link) return;
      const href = link.getAttribute?.('data-href') || link.getAttribute?.('href') || String(link.textContent || '').trim();
      if (!href) return;
      this.app?.workspace?.trigger?.('hover-link', {
        event,
        source: 'preview',
        hoverParent: this,
        targetEl: link,
        linktext: href,
        sourcePath: sourcePath || '',
      });
    });
  }

  _separatorOptions(fm = null) {
    const sep = this.plugin?.settings?.spaced_repetition || {};
    const opts = {
      singleLineCardSeparator: sep.singleLineCardSeparator || '::',
      singleLineReversedCardSeparator: sep.singleLineReversedCardSeparator || ':::',
      multilineCardSeparator: sep.multilineCardSeparator || '?',
      multilineReversedCardSeparator: sep.multilineReversedCardSeparator || '??',
    };
    if (fm) opts.frontmatter = fm;
    return opts;
  }

  async _renderFsrsCard(shell, file, fm, token, scheduler = this._getCardScheduler()) {
    const panel = el('div', { cls: 'mf-rv-panel' });
    this._renderBreadcrumb(panel, file, fm);
    const metaChildren = [
      el('span', { cls: 'mf-rv-type', text: 'FSRS 卡片' }),
      el('span', { cls: 'mf-rv-pill', text: fm?.source ? String(fm.source).replace(/^\[\[|\]\]$/g, '').split('|')[0] : '卡片' }),
    ];
    const meta = el('div', { cls: 'mf-rv-meta' }, metaChildren);
    panel.appendChild(meta);
    const stage = el('div', { cls: 'mf-rv-card-stage' });
    panel.appendChild(stage);
    shell.appendChild(panel);

    const conflict = (typeof this.plugin?.getDuplicateMfIdConflict === 'function'
      ? this.plugin.getDuplicateMfIdConflict(file, { refresh: true })
      : null) || scheduler?.getDuplicateConflict?.({ file, fm }) || null;
    if (conflict) {
      const box = el('div', { cls: 'mf-rv-conflict-box' }, [
        el('div', { cls: 'mf-rv-conflict-title', text: '检测到重复 mf_id，已阻断复习与写入' }),
        el('p', {
          cls: 'mf-rv-conflict-desc',
          text: `以下笔记共用了同一个 mf_id（${conflict.noteId}）。继续评分会导致两篇笔记互相覆盖 FSRS 记忆进度，系统已阻断本次写入。`,
        }),
      ]);
      const pathList = el('div', { cls: 'mf-rv-conflict-paths' });
      for (const conflictPath of conflict.paths || []) {
        const isCurrent = conflictPath === file.path;
        const row = el('div', { cls: 'mf-rv-conflict-path-row' }, [
          el('span', { text: isCurrent ? `${conflictPath}（当前文件）` : conflictPath }),
        ]);
        if (!isCurrent) {
          const openBtn = el('button', {
            cls: 'mf-rv-btn is-subtle',
            text: '打开',
            attrs: { type: 'button' },
          });
          openBtn.addEventListener('click', () => {
            const target = this.app.vault.getAbstractFileByPath(conflictPath);
            if (target) void this.app.workspace.getLeaf('tab').openFile(target);
          });
          row.appendChild(openBtn);
        }
        pathList.appendChild(row);
      }
      box.appendChild(pathList);

      const regenBtn = el('button', {
        cls: 'mf-rv-btn is-primary mod-cta mf-rv-regenerate-id',
        text: '为当前副本重新生成 mf_id（重置为新卡）',
        attrs: { type: 'button' },
      });
      regenBtn.addEventListener('click', async () => {
        if (this.busy) return;
        this.busy = true;
        regenBtn.disabled = true;
        try {
          const res = await this.plugin.regenerateNoteMfId?.(file);
          if (res?.ok) {
            await this.render();
            return;
          }
          new Notice(res?.message || '重新生成 mf_id 失败，请重试。', 7000);
        } catch (error) {
          console.error('[MemoFlow] regenerate mf_id failed', error);
          new Notice(`重新生成 mf_id 失败：${error.message || '未知错误'}`, 7000);
        }
        regenBtn.disabled = false;
        this.busy = false;
      });
      box.appendChild(regenBtn);
      stage.appendChild(box);

      const actions = el('div', { cls: 'mf-rv-actions' });
      actions.appendChild(this._actionButton('跳过', async () => {
        this.index += 1;
        await this.render();
      }, { subtle: true }));
      actions.appendChild(this._actionButton('打开原笔记', async () => {
        this.busy = false;
        await this.app.workspace.getLeaf(false).openFile(file);
      }, { subtle: true }));
      panel.appendChild(actions);
      return;
    }

    const todayIso = this._todayIso();
    const dueCards = typeof scheduler?.getDueSubCardsForFile === 'function'
      ? await scheduler.getDueSubCardsForFile(file, todayIso, { fm, includePreviews: true })
      : (typeof scheduler?.listDueCards === 'function'
        ? await scheduler.listDueCards(todayIso, { rows: [{ tfile: file, fm }], includePreviews: true })
        : []);
    if (token !== this.token) return;

    if (!dueCards.length) {
      stage.appendChild(el('p', { cls: 'mf-rv-note', text: '此卡片今天已复习完。' }));
      const actions = el('div', { cls: 'mf-rv-actions' });
      actions.appendChild(this._actionButton('下一项', async () => {
        await this.plugin.consumeSessionItem?.(file.path, { background: true });
        this.index += 1;
        await this.render();
      }, { primary: true }));
      actions.appendChild(this._actionButton('打开原笔记', async () => {
        this.busy = false;
        await this.app.workspace.getLeaf(false).openFile(file);
      }, { subtle: true }));
      panel.appendChild(actions);
      return;
    }

    let card = dueCards[0];
    if (this._preferredCardId) {
      const preferred = dueCards.find(entry => entry.cardId === this._preferredCardId);
      if (preferred) card = preferred;
      this._preferredCardId = null;
    }

    const editBtn = el('button', {
      cls: 'mf-rv-btn is-subtle mf-rv-edit-btn',
      text: '编辑',
      attrs: { type: 'button', title: '原地编辑当前卡片（快捷键 E）' },
    }, [el('kbd', { cls: 'mf-rv-kbd', text: 'E' })]);
    editBtn.addEventListener('click', () => {
      void this._enterInlineEdit();
    });
    meta.appendChild(el('span', { cls: 'mf-rv-meta-spacer' }));
    meta.appendChild(editBtn);

    if (card.isLeech) {
      const banner = el('div', { cls: 'mf-rv-leech-banner' }, [
        el('span', { text: `顽固错题（已遗忘 ${card.state.lapses} 次）— 建议回到父摘录重新精简或拆卡` }),
      ]);
      const backBtn = el('button', {
        cls: 'mf-rv-btn',
        text: '回溯父摘录重构',
        attrs: { type: 'button' },
      });
      backBtn.addEventListener('click', () => {
        void this.plugin.openCardSourceNote?.(file);
      });
      banner.appendChild(backBtn);
      stage.appendChild(banner);
    }

    const kicker = el('div', {
      cls: 'mf-rv-card-kicker',
      text: dueCards.length > 1 ? `先回忆，再显示答案 · 本笔记剩余 ${dueCards.length} 张` : '先回忆，再显示答案',
    });
    stage.appendChild(kicker);
    const front = el('div', { cls: 'mf-rv-card-face' });
    const back = el('div', { cls: 'mf-rv-card-face is-answer' });
    back.hidden = true;
    stage.append(front, back);
    await this._renderCardFace(front, card.front, file.path);
    if (token !== this.token) return;

    const actions = el('div', { cls: 'mf-rv-actions' });
    const reveal = this._actionButton('显示答案', async () => {
      await this._revealCurrentAnswer();
    }, { primary: true });
    actions.appendChild(reveal);
    actions.appendChild(this._actionButton('跳过', async () => {
      this.index += 1;
      await this.render();
    }, { subtle: true }));
    actions.appendChild(this._actionButton('打开原笔记', async () => {
      this.busy = false;
      await this.app.workspace.getLeaf(false).openFile(file);
    }, { subtle: true }));
    panel.appendChild(actions);

    this._currentCardCtx = {
      file,
      fm,
      card,
      scheduler,
      stage,
      kickerEl: kicker,
      frontEl: front,
      backEl: back,
      actionsEl: actions,
      revealBtn: reveal,
      editBtn,
      gradeRowEl: null,
    };

    if (this._preserveAnswerOnNextRender) {
      this._preserveAnswerOnNextRender = false;
      await this._revealCurrentAnswer();
    }
  }

  async _revealCurrentAnswer() {
    const ctx = this._currentCardCtx;
    if (!ctx || this.answerShown || this.editing) return;
    this.busy = true;
    try {
      ctx.revealBtn?.remove?.();
      await this._renderCardFace(ctx.backEl, ctx.card.back, ctx.file.path);
      ctx.backEl.hidden = false;
      this.answerShown = true;
      const gradeRow = this._fsrsGradeRow(ctx.file, ctx.fm, ctx.card, ctx.scheduler);
      ctx.gradeRowEl = gradeRow;
      ctx.stage.appendChild(gradeRow);
    } finally {
      this.busy = false;
    }
  }

  async _gradeCurrentCard(rating) {
    const ctx = this._currentCardCtx;
    if (!ctx || this.busy || this.editing) return;
    this.busy = true;
    const { file, fm, card, scheduler } = ctx;
    const todayIso = this._todayIso();

    // FIX-02B: one answer attempt generates a single eventId + original timestamp
    // and reviewDay. Retries (including across month boundaries) reuse them.
    const prevAttempt = this._activeCardAttempt;
    const reuseAttempt = Boolean(
      prevAttempt
      && prevAttempt.cardId === card.cardId
      && (prevAttempt.rating === rating || prevAttempt.lastResult?.persisted !== false)
    );
    const attempt = reuseAttempt
      ? prevAttempt
      : {
        cardId: card.cardId,
        rating,
        eventId: (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function')
          ? globalThis.crypto.randomUUID().toLowerCase()
          : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}-4000-8000-${Math.random().toString(16).slice(2, 14).padEnd(12, '0')}`,
        reviewedAt: new Date().toISOString(),
        reviewDay: todayIso,
        expectedVersion: Number.isInteger(card?.state?.stateVersion) ? card.state.stateVersion : 0,
        lastResult: null,
      };
    this._activeCardAttempt = attempt;

    const reviewOpts = {
      file,
      fm,
      dateIso: attempt.reviewDay,
      reviewDay: attempt.reviewDay,
      reviewedAt: attempt.reviewedAt,
      eventId: attempt.eventId,
      expectedVersion: attempt.expectedVersion,
    };

    let result;
    try {
      result = typeof scheduler?.review === 'function'
        ? await scheduler.review(card.cardId, rating, reviewOpts)
        : await this.plugin.gradeFsrsSubCard(file, card.cardId, rating, attempt.reviewDay, reviewOpts);
    } catch (error) {
      console.error('[MemoFlow] card review failed', error);
      attempt.lastResult = { ok: false, persisted: null, uncertain: true };
      new Notice(`卡片评分失败：${error.message || '未知错误'}。已保留当前卡片，请重试。`, 9000);
      this._preferredCardId = card.cardId;
      this._preserveAnswerOnNextRender = true;
      this.busy = false;
      await this.render();
      return;
    }
    if (!result || result.ok !== true) {
      attempt.lastResult = result || { ok: false, persisted: null, uncertain: true };
      const msg = result?.message || result?.reason || '卡片评分未能确认保存，已保留当前卡片，请核对后重试。';
      new Notice(msg, 9000);
      this._preferredCardId = card.cardId;
      this._preserveAnswerOnNextRender = true;
      this.busy = false;
      await this.render();
      return;
    }
    this._activeCardAttempt = null;
    this.plugin._scheduleStatusBarRefresh?.(0);
    if (result?.event?.eventId) {
      this._lastCardReview = {
        eventId: result.event.eventId,
        cardId: result.cardId || card.cardId,
        filePath: file.path,
        index: this.index,
      };
    }
    if (result?.isLeech) {
      new Notice('检测到顽固错题（Leech）：建议点「回溯父摘录重构」精简或拆卡。', 7000);
    }
    const remaining = typeof scheduler?.getDueSubCardsForFile === 'function'
      ? await scheduler.getDueSubCardsForFile(file, todayIso, { fm, includePreviews: false })
      : await this.plugin.getDueFsrsSubCards(file, todayIso);
    if (remaining.length > 0) {
      this.busy = false;
      await this.render();
      return;
    }
    await this.plugin.consumeSessionItem?.(file.path, { background: true });
    this.index += 1;
    await this.render();
  }

  async _enterInlineEdit() {
    const ctx = this._currentCardCtx;
    if (!ctx || this.editing || this.busy) return;
    const readContent = typeof this.app.vault.read === 'function'
      ? this.app.vault.read(ctx.file)
      : this.app.vault.cachedRead(ctx.file);
    const content = await readContent.catch(() => '');
    const sepOpts = this._separatorOptions(ctx.fm);
    const extracted = extractEditableCard(content, ctx.card, sepOpts);
    if (!extracted.editable) {
      new Notice(extracted.reason || '当前卡片暂不支持原地编辑，请打开原笔记修改。', 6000);
      return;
    }

    this.editing = true;
    ctx.editState = extracted;
    if (ctx.kickerEl) ctx.kickerEl.hidden = true;
    if (ctx.frontEl) ctx.frontEl.hidden = true;
    if (ctx.backEl) ctx.backEl.hidden = true;
    if (ctx.gradeRowEl) ctx.gradeRowEl.hidden = true;
    if (ctx.actionsEl) ctx.actionsEl.hidden = true;

    const editor = el('div', { cls: 'mf-rv-inline-editor' });
    let frontInput = null;
    let backInput = null;
    let clozeInput = null;

    if (extracted.mode === 'cloze') {
      editor.appendChild(el('label', { cls: 'mf-rv-edit-label', text: '挖空正文（保留 {{c1::...}} 或 ==...==）' }));
      clozeInput = el('textarea', { cls: 'mf-rv-edit-textarea mf-rv-edit-cloze', attrs: { rows: '5' } });
      clozeInput.value = extracted.clozeText;
      editor.appendChild(clozeInput);
    } else {
      editor.appendChild(el('label', { cls: 'mf-rv-edit-label', text: '题面' }));
      frontInput = el('textarea', { cls: 'mf-rv-edit-textarea mf-rv-edit-front', attrs: { rows: '3' } });
      frontInput.value = extracted.front;
      editor.appendChild(frontInput);
      editor.appendChild(el('label', { cls: 'mf-rv-edit-label', text: '答案' }));
      backInput = el('textarea', { cls: 'mf-rv-edit-textarea mf-rv-edit-back', attrs: { rows: '4' } });
      backInput.value = extracted.back;
      editor.appendChild(backInput);
    }

    const btnRow = el('div', { cls: 'mf-rv-edit-actions' });
    const cancelBtn = el('button', {
      cls: 'mf-rv-btn is-subtle mf-rv-edit-cancel',
      text: '取消（Esc）',
      attrs: { type: 'button' },
    });
    cancelBtn.addEventListener('click', () => this._cancelInlineEdit());
    const saveBtn = el('button', {
      cls: 'mf-rv-btn is-primary mod-cta mf-rv-edit-save',
      text: '保存（⌘/Ctrl+Enter）',
      attrs: { type: 'button' },
    });
    saveBtn.addEventListener('click', () => {
      void this._saveInlineEdit();
    });
    btnRow.append(cancelBtn, saveBtn);
    editor.appendChild(btnRow);

    ctx.editorInputs = { frontInput, backInput, clozeInput, saveBtn };
    this._inlineEditorEl = editor;
    ctx.stage.appendChild(editor);
    (frontInput || clozeInput)?.focus?.();
  }

  _cancelInlineEdit() {
    const ctx = this._currentCardCtx;
    if (!this.editing) return;
    this.editing = false;
    this._inlineEditorEl?.remove?.();
    this._inlineEditorEl = null;
    if (ctx) {
      if (ctx.kickerEl) ctx.kickerEl.hidden = false;
      if (ctx.frontEl) ctx.frontEl.hidden = false;
      if (ctx.backEl) ctx.backEl.hidden = !this.answerShown;
      if (ctx.gradeRowEl) ctx.gradeRowEl.hidden = false;
      if (ctx.actionsEl) ctx.actionsEl.hidden = false;
      ctx.editState = null;
      ctx.editorInputs = null;
    }
  }

  async _saveInlineEdit() {
    const ctx = this._currentCardCtx;
    if (!this.editing || !ctx || this.busy) return;
    const { file, fm, card, scheduler, editState, editorInputs } = ctx;
    const edits = editState.mode === 'cloze'
      ? { clozeText: editorInputs.clozeInput?.value ?? '' }
      : { front: editorInputs.frontInput?.value ?? '', back: editorInputs.backInput?.value ?? '' };
    const sepOpts = this._separatorOptions(fm);
    const wasAnswerShown = this.answerShown;

    this.busy = true;
    if (editorInputs.saveBtn) editorInputs.saveBtn.disabled = true;

    let patchResult = null;
    try {
      await this.app.vault.process(file, current => {
        patchResult = applyCardEditInPlace(current, card, edits, sepOpts);
        return patchResult.ok ? patchResult.content : current;
      });
    } catch (error) {
      console.error('[MemoFlow] inline card edit failed', error);
      new Notice(`保存失败：${error.message || '未知错误'}`, 7000);
      this.busy = false;
      if (editorInputs.saveBtn) editorInputs.saveBtn.disabled = false;
      return;
    }

    if (!patchResult || !patchResult.ok) {
      new Notice(patchResult?.message || '修改未通过校验，未写入笔记。', 7000);
      this.busy = false;
      if (editorInputs.saveBtn) editorInputs.saveBtn.disabled = false;
      return;
    }

    scheduler?.invalidateCache?.(file.path);
    this.plugin._triggerCardNoteProjectionAsync?.({ file });
    this.editing = false;
    this._inlineEditorEl = null;
    this._preferredCardId = card.cardId;
    this._preserveAnswerOnNextRender = wasAnswerShown;
    new Notice('卡片已保存');
    await this.render();
  }

  _fsrsGradeRow(file, fm, card, scheduler = this._getCardScheduler()) {
    const labels = [
      ['重来', RATINGS.AGAIN, '1'],
      ['较难', RATINGS.HARD, '2'],
      ['记得', RATINGS.GOOD, '3'],
      ['简单', RATINGS.EASY, '4'],
    ];
    const row = el('div', { cls: 'mf-rv-grade' });
    for (const [label, rating, shortcut] of labels) {
      const preview = card.previews?.[rating];
      const hint = preview ? formatIntervalLabel(preview.intervalDays, preview.scheduledMinutes) : '';
      const button = el('button', { attrs: { type: 'button', 'data-rating': String(rating) } }, [
        el('div', { cls: 'mf-rv-grade-head' }, [
          el('strong', { text: label }),
          el('kbd', { cls: 'mf-rv-kbd', text: shortcut }),
        ]),
        el('span', { text: hint }),
      ]);
      button.addEventListener('click', () => {
        button.disabled = true;
        void this._gradeCurrentCard(rating);
      });
      row.appendChild(button);
    }
    return row;
  }

  async _renderCardFace(target, markdown, sourcePath = '') {
    target.empty();
    try {
      await MarkdownRenderer.render(this.app, String(markdown || ''), target, sourcePath || '', this);
    } catch {
      target.textContent = String(markdown || '');
    }
    this._bindInternalLinks(target, sourcePath || '');
  }

}

module.exports = { REVIEW_VIEW_TYPE, MemoFlowReviewView };

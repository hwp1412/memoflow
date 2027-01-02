'use strict';

// MF-QA-10: Dedicated preview modal for Auto-policy (automatic overload
// postponement). Strictly preview-only until the user explicitly clicks
// "确认应用"; Cancel or closing the modal performs zero writes.

const { Modal, Notice } = require('obsidian');

const WINDOWS = [3, 7, 14, 30];

class AutoPolicyPreviewModal extends Modal {
  constructor(app, {
    plugin = null,
    windowDays = 7,
    initialPlan = null,
    buildPlan = null,
    onConfirm = null,
  } = {}) {
    super(app);
    this.plugin = plugin;
    this.windowDays = WINDOWS.includes(Number(windowDays)) ? Number(windowDays) : 7;
    this.plan = initialPlan || null;
    this.buildPlan = typeof buildPlan === 'function' ? buildPlan : null;
    this.onConfirm = typeof onConfirm === 'function' ? onConfirm : null;
    this.applying = false;
    this.lastOutcome = null;
  }

  onOpen() {
    if (!this.plan && this.buildPlan) {
      this._refreshPlan(this.windowDays);
      return;
    }
    this._render();
  }

  _refreshPlan(days) {
    if (!this.buildPlan) return;
    this.windowDays = Number(days) || 7;
    this.lastOutcome = null;
    try {
      this.plan = this.buildPlan(this.windowDays);
    } catch (error) {
      console.error('[MemoFlow] auto-policy preview failed', error);
      this.plan = { ok: false, message: `预演失败：${error.message || '未知错误'}` };
    }
    this._render();
  }

  _changedPostponedItems(plan) {
    if (!plan || !Array.isArray(plan.postponedItems)) return [];
    return plan.postponedItems.filter(item => item && item.changed !== false);
  }

  _itemLabel(item) {
    return item?.title || item?.path || item?.stableId || '未命名主题';
  }

  _renderItemRow(listEl, { windowLabel, priority, title, datesText, reason, tone = 'normal' }) {
    const row = listEl.createDiv({ cls: `mf-auto-policy-row is-${tone}` });
    const head = row.createDiv({ cls: 'mf-auto-policy-row-head' });
    head.createSpan({ cls: 'mf-auto-policy-prio', text: `P${priority ?? 50}` });
    head.createSpan({ cls: 'mf-auto-policy-title', text: title });
    head.createSpan({ cls: 'mf-auto-policy-window', text: windowLabel });
    const meta = row.createDiv({ cls: 'mf-auto-policy-row-meta' });
    meta.createSpan({ cls: 'mf-auto-policy-dates', text: datesText });
    meta.createSpan({ cls: 'mf-auto-policy-reason', text: reason });
  }

  _render() {
    this.titleEl.setText('自动过载延期预览（Auto-policy）');
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('mf-auto-policy-modal');

    const windowBar = contentEl.createDiv({ cls: 'mf-auto-policy-windows' });
    windowBar.createSpan({ cls: 'mf-auto-policy-window-label', text: '延期窗口：' });
    for (const days of WINDOWS) {
      const btn = windowBar.createEl('button', {
        text: `未来 ${days} 天`,
        cls: `mf-auto-policy-window-btn${this.windowDays === days ? ' is-active' : ''}`,
        attr: { type: 'button' },
      });
      btn.addEventListener('click', () => {
        if (this.applying) return;
        this._refreshPlan(days);
      });
    }

    contentEl.createDiv({
      cls: 'mf-card-modal-info',
      text: '仅预览不写入：仅在点击「确认应用」后更新 mf_not_before，绝不修改 interval、A-Factor、review_count 或 mf_ideal_due。',
    });

    const plan = this.plan;
    if (!plan || !plan.ok) {
      contentEl.createDiv({
        cls: 'mf-diag-empty',
        text: plan?.message || '当前无法生成自动过载延期预演。',
      });
      const actions = contentEl.createDiv({ cls: 'mf-diag-actions' });
      const cancelBtn = actions.createEl('button', { text: '取消', attr: { type: 'button' } });
      cancelBtn.addEventListener('click', () => this.close());
      return;
    }

    const summary = plan.summary || {};
    const changedItems = this._changedPostponedItems(plan);
    const protectedItems = Array.isArray(plan.protectedItems) ? plan.protectedItems : [];
    const keptTodayItems = Array.isArray(plan.keptTodayItems) ? plan.keptTodayItems : [];
    const protectP = Number.isInteger(plan.protectTopPriority) ? plan.protectTopPriority : 20;

    contentEl.createDiv({
      cls: 'mf-diag-summary',
      text: [
        `模式：${plan.mode || 'unified'}`,
        `窗口：未来 ${plan.windowDays || this.windowDays} 天`,
        `候选：${summary.candidateCount ?? (changedItems.length + protectedItems.length + keptTodayItems.length)} 项`,
        `拟推迟：${changedItems.length} 项`,
        `高优保护：${protectedItems.length} 项`,
        `今日保留：${keptTodayItems.length} 项`,
        `超载日：${summary.overloadedSlotCount ?? 0} 天`,
      ].join(' · '),
    });

    const totalShown = changedItems.length + protectedItems.length + keptTodayItems.length;
    if (!totalShown) {
      contentEl.createDiv({
        cls: 'mf-diag-empty',
        text: plan.explain || '当前没有需要处理的逾期阅读主题。',
      });
    } else {
      const list = contentEl.createDiv({ cls: 'mf-auto-policy-list' });
      for (const item of changedItems) {
        const before = item.effectiveDueBefore || item.idealDue || '—';
        const after = item.effectiveDueAfter || item.notBeforeAfter || item.slotDate || '—';
        const overloadNote = item.overloaded ? '（该日仍超载）' : '';
        this._renderItemRow(list, {
          windowLabel: `未来 ${plan.windowDays || this.windowDays} 天`,
          priority: item.priority,
          title: this._itemLabel(item),
          datesText: `${before} → ${after}`,
          reason: `超出今日预算（${item.estimatedMinutes ?? 0}m），行政推迟至 ${item.slotDate || after}${overloadNote}`,
          tone: 'postponed',
        });
      }
      for (const item of protectedItems) {
        const due = item.effectiveDue || item.idealDue || '—';
        this._renderItemRow(list, {
          windowLabel: '今日保留',
          priority: item.priority,
          title: this._itemLabel(item),
          datesText: `${due} → 保持今日`,
          reason: `高优先级保护（P ≤ ${protectP}），保留在今日`,
          tone: 'protected',
        });
      }
      for (const item of keptTodayItems) {
        const due = item.effectiveDue || item.idealDue || '—';
        this._renderItemRow(list, {
          windowLabel: '今日保留',
          priority: item.priority,
          title: this._itemLabel(item),
          datesText: `${due} → 保持今日`,
          reason: '在今日预算内，保留在今日',
          tone: 'kept',
        });
      }
    }

    const outcome = this.lastOutcome;
    const outcomeResult = outcome && outcome.result ? outcome.result : outcome;
    const problemResults = Array.isArray(outcomeResult?.results)
      ? outcomeResult.results.filter(r => r && ['conflict', 'uncertain', 'failed', 'blocked', 'unknown'].includes(r.status || r.state))
      : [];
    const hasOutcomeProblems = Boolean(
      outcome && (
        outcome.ok === false
        || outcome.hasConflicts
        || outcome.hasUncertain
        || problemResults.length > 0
      ),
    );
    if (hasOutcomeProblems) {
      const conflictBox = contentEl.createDiv({ cls: 'mf-auto-policy-conflicts' });
      conflictBox.createDiv({
        cls: 'mf-auto-policy-conflicts-title',
        text: outcomeResult?.message || outcome?.message || '部分条目在预览后已变动，已跳过写入，请重建预览。',
      });
      if (problemResults.length > 0) {
        const conflictList = conflictBox.createDiv({ cls: 'mf-auto-policy-conflict-list' });
        for (const item of problemResults) {
          const label = item.basename || item.path || item.topicId || item.stableId || '未命名主题';
          const status = item.status || item.state || 'conflict';
          const reason = item.reason ? `（${item.reason}）` : '';
          conflictList.createDiv({
            cls: 'mf-auto-policy-conflict-row',
            text: `已跳过：${label} — ${status}${reason}`,
          });
        }
      }
    }

    const actions = contentEl.createDiv({ cls: 'mf-diag-actions' });
    const cancelBtn = actions.createEl('button', {
      text: hasOutcomeProblems ? '关闭' : '取消',
      cls: 'mf-auto-policy-cancel',
      attr: { type: 'button' },
    });
    cancelBtn.addEventListener('click', () => {
      if (this.applying) return;
      this.close();
    });

    if (hasOutcomeProblems && this.buildPlan) {
      const rebuildBtn = actions.createEl('button', {
        text: '重建预览',
        cls: 'mod-cta mf-auto-policy-rebuild',
        attr: { type: 'button' },
      });
      rebuildBtn.addEventListener('click', () => {
        if (this.applying) return;
        this._refreshPlan(this.windowDays);
      });
    } else if (changedItems.length > 0 && plan.canApplyInMode !== false && this.onConfirm) {
      const confirmBtn = actions.createEl('button', {
        text: `确认应用（${changedItems.length} 项）`,
        cls: 'mod-cta mf-auto-policy-confirm',
        attr: { type: 'button' },
      });
      confirmBtn.addEventListener('click', () => {
        void this._confirmApply(confirmBtn);
      });
    }
  }

  async _confirmApply(confirmBtn) {
    if (this.applying || !this.plan || !this.onConfirm) return;
    this.applying = true;
    if (confirmBtn) confirmBtn.disabled = true;
    try {
      const res = await this.onConfirm(this.plan);
      const result = res && res.result ? res.result : null;
      const conflictCount = result?.conflictCount ?? result?.counts?.conflict ?? 0;
      const uncertainCount = result?.uncertainCount ?? result?.counts?.uncertain ?? 0;
      const failedCount = result?.counts?.failed ?? 0;
      const blockedCount = result?.counts?.blocked ?? 0;
      const needsReview = Boolean(
        res && (
          res.ok === false
          || res.hasConflicts
          || res.hasUncertain
          || conflictCount > 0
          || uncertainCount > 0
          || failedCount > 0
          || blockedCount > 0
          || (result && ['partial', 'uncertain', 'failed'].includes(result.status))
        ),
      );
      if (needsReview) {
        this.lastOutcome = res;
        this.applying = false;
        this._render();
        if (res && res.ok === false) {
          new Notice(res.message || '应用自动过载延期方案失败。', 7000);
        }
        return;
      }
      this.close();
    } catch (error) {
      console.error('[MemoFlow] auto-policy confirm failed', error);
      new Notice(`应用失败：${error.message || '未知错误'}`, 7000);
      this.applying = false;
      if (confirmBtn) confirmBtn.disabled = false;
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

module.exports = { AutoPolicyPreviewModal };

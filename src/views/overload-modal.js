'use strict';

const { Modal, Notice } = require('obsidian');

const MAX_PREVIEW_ITEMS = 30;

class MemoFlowOverloadModal extends Modal {
  constructor(app, { overdueCount = 0, latestMercyBatch = null, buildPreview = null, onChoose, onUndo = null } = {}) {
    super(app);
    this.overdueCount = overdueCount;
    this.latestMercyBatch = latestMercyBatch;
    this.buildPreview = typeof buildPreview === 'function' ? buildPreview : null;
    this.onChoose = onChoose;
    this.onUndo = typeof onUndo === 'function' ? onUndo : null;
    this.chosen = false;
    this.preview = null;
    this.previewDays = null;
  }

  onOpen() {
    this._renderWindowStep();
  }

  _renderWindowStep() {
    this.preview = null;
    this.previewDays = null;
    this.titleEl.setText('过载处理（Mercy）');
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('mf-overload-modal');

    if (this.latestMercyBatch && this.onUndo) {
      const undoBox = contentEl.createDiv({ cls: 'mf-overload-undo-box' });
      const info = undoBox.createDiv({ cls: 'mf-overload-undo-info' });
      info.createDiv({ cls: 'mf-overload-undo-title', text: '可撤销上次过载处理' });
      info.createDiv({
        cls: 'mf-overload-hint',
        text: `批次 ${this.latestMercyBatch.today} · 未来 ${this.latestMercyBatch.windowDays} 天 · 可恢复 ${this.latestMercyBatch.restorableCount ?? this.latestMercyBatch.appliedCount} 个主题的原最早可见日`,
      });
      const undoBtn = undoBox.createEl('button', {
        text: '撤销上次 Mercy',
        cls: 'mf-overload-undo-btn',
        attr: { type: 'button' },
      });
      undoBtn.addEventListener('click', () => {
        if (this.chosen) return;
        this.chosen = true;
        this.close();
        Promise.resolve(this.onUndo()).catch(error => console.error('[MemoFlow] mercy undo failed', error));
      });
    }

    if (this.overdueCount > 0) {
      contentEl.createDiv({
        cls: 'mf-card-modal-info',
        text: `当前有 ${this.overdueCount} 个逾期阅读主题。Mercy 仅调整最早可见日（不改真实间隔与 A-Factor），卡片不参与。选择窗口后可先预览每日负荷。`,
      });
      const grid = contentEl.createDiv({ cls: 'mf-overload-options' });
      for (const days of [3, 7, 14, 30]) {
        const button = grid.createEl('button', {
          attr: { type: 'button' },
        });
        button.createSpan({ cls: 'mf-overload-days', text: `未来 ${days} 天` });
        button.createSpan({ cls: 'mf-overload-hint', text: days === 3 ? '适合轻度积压' : (days === 30 ? '适合长假后' : '把逾期均匀摊开') });
        button.addEventListener('click', () => this._handleSelectWindow(days));
      }
    } else {
      contentEl.createDiv({
        cls: 'mf-card-modal-info',
        text: '当前没有新的逾期阅读主题。如需恢复上次 Mercy 调整前的排期，可直接点击上方「撤销上次 Mercy」。',
      });
    }

    const actions = contentEl.createDiv({ cls: 'mf-card-modal-actions' });
    const cancel = actions.createEl('button', { text: '先不处理', attr: { type: 'button' } });
    cancel.addEventListener('click', () => this.close());
  }

  _handleSelectWindow(days) {
    if (this.chosen) return;
    if (!this.buildPreview) {
      this._commitWindow(days);
      return;
    }
    let preview;
    try {
      preview = this.buildPreview(days);
    } catch (error) {
      console.error('[MemoFlow] overload preview failed', error);
      new Notice(`Mercy 预览失败：${error.message || '未知错误'}`, 8000);
      return;
    }
    if (!preview || !Array.isArray(preview.items) || !preview.items.length) {
      new Notice('Mercy 预览没有需要调整的逾期主题。');
      return;
    }
    this.preview = preview;
    this.previewDays = days;
    this._renderPreviewStep(preview, days);
  }

  _renderPreviewStep(preview, days) {
    this.titleEl.setText(`Mercy 预览 · 未来 ${days} 天`);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('mf-overload-modal');

    const summary = preview.summary || {};
    const budget = preview.explain?.data?.budgetMinutes ?? 30;
    const overloadedCount = summary.overloadedSlotCount ?? 0;

    contentEl.createDiv({
      cls: 'mf-card-modal-info',
      text: `将调整 ${preview.items.length} 个逾期主题（共约 ${summary.totalPlannedMinutes ?? 0} 分钟 · 每日预算 ${budget} 分钟 · 超载 ${overloadedCount} 天）。仅修改最早可见日，真实间隔、A-Factor 与评阅次数不变。`,
    });

    if (summary.highestPriorityDelayed) {
      const hi = summary.highestPriorityDelayed;
      const hiItem = preview.items.find(item => item.topicId === hi.stableId || item.stableId === hi.stableId);
      const label = (hiItem && (hiItem.title || hiItem.path)) || hi.stableId;
      contentEl.createDiv({
        cls: 'mf-overload-warning',
        text: `高优先级延期提醒：P${hi.priority}「${label}」有效到期将从 ${hi.from} 延至 ${hi.to}。`,
      });
    }

    const slots = Array.isArray(preview.slots) ? preview.slots : [];
    if (slots.length) {
      contentEl.createDiv({ cls: 'mf-overload-section-title', text: '每日预计负荷' });
      const slotList = contentEl.createDiv({ cls: 'mf-overload-slots' });
      for (const slot of slots) {
        const row = slotList.createDiv({ cls: `mf-overload-slot${slot.overloaded ? ' is-overloaded' : ''}` });
        row.createSpan({ cls: 'mf-overload-slot-date', text: slot.date });
        row.createSpan({ cls: 'mf-overload-slot-count', text: `${slot.topicCount} 项` });
        row.createSpan({ cls: 'mf-overload-slot-mins', text: `${slot.plannedMinutes} / ${slot.budgetMinutes} 分钟` });
        row.createSpan({
          cls: 'mf-overload-slot-status',
          text: slot.overloaded ? `超载 +${slot.overloadMinutes}m` : '正常',
        });
      }
    }

    contentEl.createDiv({ cls: 'mf-overload-section-title', text: '预计排期变化（原有效到期 → 预期有效到期）' });
    const itemList = contentEl.createDiv({ cls: 'mf-overload-items' });
    const shown = preview.items.slice(0, MAX_PREVIEW_ITEMS);
    for (const item of shown) {
      const beforeDue = item.effectiveDueBefore
        || (item.currentNotBefore && item.idealDue && item.currentNotBefore > item.idealDue ? item.currentNotBefore : item.idealDue)
        || item.currentNotBefore
        || '—';
      const afterDue = item.effectiveDueAfter
        || (item.notBefore && item.idealDue && item.notBefore > item.idealDue ? item.notBefore : item.notBefore)
        || '—';
      const row = itemList.createDiv({ cls: 'mf-overload-item' });
      row.createSpan({ cls: 'mf-overload-item-prio', text: `P${item.priority ?? 50}` });
      row.createSpan({ cls: 'mf-overload-item-title', text: item.title || item.path || item.topicId });
      row.createSpan({
        cls: 'mf-overload-item-dates',
        text: `${beforeDue} → ${afterDue}`,
      });
    }
    if (preview.items.length > MAX_PREVIEW_ITEMS) {
      itemList.createDiv({
        cls: 'mf-overload-hint',
        text: `另有 ${preview.items.length - MAX_PREVIEW_ITEMS} 项未展开。`,
      });
    }

    const actions = contentEl.createDiv({ cls: 'mf-card-modal-actions' });
    const back = actions.createEl('button', { text: '返回重选', attr: { type: 'button' } });
    back.addEventListener('click', () => this._renderWindowStep());
    const cancel = actions.createEl('button', { text: '取消', attr: { type: 'button' } });
    cancel.addEventListener('click', () => this.close());
    const confirm = actions.createEl('button', {
      text: `确认摊平（${preview.items.length} 项）`,
      cls: 'mod-cta',
      attr: { type: 'button' },
    });
    confirm.addEventListener('click', () => this._commitWindow(days));
  }

  _commitWindow(days) {
    if (this.chosen) return;
    const confirmedPreview = this.preview || null;
    this.chosen = true;
    this.close();
    Promise.resolve(this.onChoose?.(days, confirmedPreview)).catch(error => console.error('[MemoFlow] overload failed', error));
  }

  onClose() {
    this.contentEl.empty();
  }
}

module.exports = { MemoFlowOverloadModal };

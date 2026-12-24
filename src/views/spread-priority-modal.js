'use strict';

const { Modal, Setting } = require('obsidian');
const batchOps = require('../data/batch-ops.js');

class SpreadPriorityModal extends Modal {
  constructor(app, { rootTitle = '', items = [], onConfirm } = {}) {
    super(app);
    this.rootTitle = rootTitle;
    this.items = Array.isArray(items) ? items : [];
    this.onConfirm = onConfirm;
    this.minPriority = 10;
    this.maxPriority = 70;
    this.previewEl = null;
    this.confirmBtn = null;
    this.submitted = false;
  }

  onOpen() {
    this.titleEl.setText('分支优先级重分布（Spread Priority）');
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('mf-spread-priority-modal');

    contentEl.createDiv({
      cls: 'mf-highlight-confirm-meta',
      text: `分支：${this.rootTitle || '当前'} · 共 ${this.items.length} 个活跃主题（只调整优先级，不修改间隔或理想日期）`,
    });

    new Setting(contentEl)
      .setName('最高优先级（最小数字）')
      .setDesc('1 为最重要。')
      .addText(text => {
        text.inputEl.type = 'number';
        text.inputEl.min = '1';
        text.inputEl.max = '100';
        text.setValue(String(this.minPriority)).onChange(value => {
          this.minPriority = Number(value);
          this._renderPreview();
        });
      });

    new Setting(contentEl)
      .setName('最低优先级（最大数字）')
      .setDesc('100 为最低。')
      .addText(text => {
        text.inputEl.type = 'number';
        text.inputEl.min = '1';
        text.inputEl.max = '100';
        text.setValue(String(this.maxPriority)).onChange(value => {
          this.maxPriority = Number(value);
          this._renderPreview();
        });
      });

    this.previewEl = contentEl.createDiv({ cls: 'mf-highlight-confirm-text' });

    const actions = contentEl.createDiv({ cls: 'mf-highlight-confirm-actions' });
    const cancel = actions.createEl('button', { text: '取消', attr: { type: 'button' } });
    cancel.addEventListener('click', () => this.close());
    this.confirmBtn = actions.createEl('button', {
      text: '应用优先级重分布',
      cls: 'mod-cta',
      attr: { type: 'button' },
    });
    this.confirmBtn.addEventListener('click', () => this._submit());

    this._renderPreview();
  }

  _renderPreview() {
    if (!this.previewEl) return null;
    this.previewEl.empty();
    const res = batchOps.planPrioritySpread({
      items: this.items,
      minPriority: this.minPriority,
      maxPriority: this.maxPriority,
    });
    if (!res.ok) {
      this.previewEl.createDiv({ text: res.message });
      if (this.confirmBtn) this.confirmBtn.disabled = true;
      return res;
    }
    this.previewEl.createDiv({
      text: `预计变更 ${res.changedCount} / ${res.plan.length} 项：`,
    });
    for (const entry of res.plan.slice(0, 12)) {
      this.previewEl.createDiv({
        text: `${entry.basename} · P${entry.fromPriority} → P${entry.toPriority}${entry.changed ? '' : '（不变）'}`,
      });
    }
    if (res.plan.length > 12) {
      this.previewEl.createDiv({ text: `…其余 ${res.plan.length - 12} 项省略` });
    }
    if (this.confirmBtn) this.confirmBtn.disabled = res.changedCount === 0;
    return res;
  }

  _submit() {
    if (this.submitted) return;
    const res = this._renderPreview();
    if (!res || !res.ok || !res.changedCount) return;
    this.submitted = true;
    this.close();
    Promise.resolve(this.onConfirm?.(res.plan)).catch(error => {
      console.error('[MemoFlow] priority spread failed', error);
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}

module.exports = { SpreadPriorityModal };

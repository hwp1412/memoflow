'use strict';

const { Modal } = require('obsidian');

const STATUS_LABELS = {
  migratable: '可迁移',
  'already-migrated': '已迁移',
  'manual-review': '需人工检查',
  blocked: '已阻断',
  conflict: '冲突',
};

class MigrationWizardModal extends Modal {
  constructor(app, { preview, lastBackup = null, onExecute, onRollback } = {}) {
    super(app);
    this.preview = preview || null;
    this.lastBackup = lastBackup || null;
    this.onExecute = onExecute;
    this.onRollback = onRollback;
    this.submitted = false;
  }

  onOpen() {
    this.titleEl.setText('旧库受控迁移向导（MF-US-1）');
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('mf-migration-wizard');

    if (this.lastBackup) {
      const rollbackBox = contentEl.createDiv({ cls: 'mf-rv-leech-banner' });
      rollbackBox.createSpan({
        text: `检测到可回滚的迁移备份：${this.lastBackup.batchId || '上次批次'}`,
      });
      const rollbackBtn = rollbackBox.createEl('button', {
        text: '撤销上次迁移',
        attr: { type: 'button' },
      });
      rollbackBtn.addEventListener('click', async () => {
        if (this.submitted) return;
        this.submitted = true;
        rollbackBtn.disabled = true;
        this.close();
        await this.onRollback?.();
      });
    }

    const summary = this.preview?.summary || {
      total: 0,
      migratable: 0,
      alreadyMigrated: 0,
      manualReview: 0,
      blocked: 0,
      conflict: 0,
    };
    const executable = Array.isArray(this.preview?.executable) ? this.preview.executable : [];

    contentEl.createDiv({
      cls: 'mf-highlight-confirm-meta',
      text: `扫描 ${summary.total} 篇主题 · 可迁移 ${executable.length} · 已迁移 ${summary.alreadyMigrated} · 需人工检查 ${summary.manualReview} · 阻断 ${summary.blocked} · 冲突 ${summary.conflict}`,
    });

    contentEl.createDiv({
      cls: 'mf-highlight-confirm-meta',
      text: '安全保障：迁移只做增量字段补充（不覆盖原有 Frontmatter 和正文），执行前自动保存完整回滚备份，不会触碰卡片笔记。',
    });

    const listEl = contentEl.createDiv({ cls: 'mf-highlight-confirm-text' });
    const entries = this.preview?.plan?.entries || [];
    if (!entries.length) {
      listEl.createDiv({ text: '当前库中没有需要扫描的阅读主题。' });
    } else {
      for (const entry of entries.slice(0, 15)) {
        const label = STATUS_LABELS[entry.status] || entry.status;
        const fields = entry.fieldsToAdd ? Object.keys(entry.fieldsToAdd).length : 0;
        const reason = Array.isArray(entry.reasons) && entry.reasons.length
          ? `（${entry.reasons[0].code || entry.reasons[0].message}）`
          : '';
        listEl.createDiv({
          text: `[${label}] ${entry.path}${fields ? ` · +${fields} 字段` : ''}${reason}`,
        });
      }
      if (entries.length > 15) {
        listEl.createDiv({ text: `…其余 ${entries.length - 15} 篇省略` });
      }
    }

    const actions = contentEl.createDiv({ cls: 'mf-highlight-confirm-actions' });
    const closeBtn = actions.createEl('button', { text: '关闭', attr: { type: 'button' } });
    closeBtn.addEventListener('click', () => this.close());

    const runBtn = actions.createEl('button', {
      text: executable.length ? `备份并执行迁移（${executable.length} 篇）` : '暂无可迁移主题',
      cls: 'mod-cta',
      attr: { type: 'button' },
    });
    runBtn.disabled = executable.length === 0;
    runBtn.addEventListener('click', async () => {
      if (this.submitted || !executable.length) return;
      this.submitted = true;
      runBtn.disabled = true;
      this.close();
      await this.onExecute?.(this.preview.plan);
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}

module.exports = { MigrationWizardModal };

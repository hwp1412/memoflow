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
    this.titleEl.setText('旧库受控迁移向导（MF-US-1 + 稳定卡片 ID）');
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
    const cardPlan = this.preview?.cardPlan || null;
    const cardSummary = this.preview?.cardSummary || cardPlan?.summary || null;
    const cardExecutable = Array.isArray(this.preview?.cardExecutable)
      ? this.preview.cardExecutable
      : (Array.isArray(cardPlan?.executable) ? cardPlan.executable : []);

    contentEl.createDiv({
      cls: 'mf-highlight-confirm-meta',
      text: `阅读主题：扫描 ${summary.total} 篇 · 可迁移 ${executable.length} · 已迁移 ${summary.alreadyMigrated} · 需人工检查 ${summary.manualReview} · 阻断 ${summary.blocked} · 冲突 ${summary.conflict}`,
    });

    if (cardSummary) {
      contentEl.createDiv({
        cls: 'mf-highlight-confirm-meta',
        text: `记忆卡片：扫描 ${cardSummary.total} 篇 · 可迁移 ${cardExecutable.length}（+${cardSummary.anchorsToAdd || 0} 子卡锚点 / ${cardSummary.storeKeysToMigrate || 0} 条 FSRS 进度键）· 已迁移 ${cardSummary.alreadyMigrated} · 需人工检查 ${cardSummary.manualReview} · 阻断 ${cardSummary.blocked}`,
      });
    }

    contentEl.createDiv({
      cls: 'mf-highlight-confirm-meta',
      text: '安全保障：通过原子 vault.process() + SHA-256 前置校验执行增量字段与子卡锚点补充，保留缩进 YAML（如 tags 列表）与原文；执行前自动保存完整笔记与 FSRS 备份，失败不留半写入，回滚遇人工编辑自动保护跳过。',
    });

    const listEl = contentEl.createDiv({ cls: 'mf-highlight-confirm-text' });
    const entries = this.preview?.plan?.entries || [];
    const cardEntries = cardPlan?.entries || [];

    if (!entries.length && !cardEntries.length) {
      listEl.createDiv({ text: '当前库中没有需要扫描的阅读主题或卡片笔记。' });
    } else {
      for (const entry of entries.slice(0, 12)) {
        const label = STATUS_LABELS[entry.status] || entry.status;
        const fields = entry.fieldsToAdd ? Object.keys(entry.fieldsToAdd).length : 0;
        const reason = Array.isArray(entry.reasons) && entry.reasons.length
          ? `（${entry.reasons[0].code || entry.reasons[0].message}）`
          : '';
        listEl.createDiv({
          text: `[主题·${label}] ${entry.path}${fields ? ` · +${fields} 字段` : ''}${reason}`,
        });
      }
      if (entries.length > 12) {
        listEl.createDiv({ text: `…其余 ${entries.length - 12} 篇主题省略` });
      }

      for (const entry of cardEntries.slice(0, 12)) {
        const label = STATUS_LABELS[entry.status] || entry.status;
        const fields = entry.fieldsToAdd ? Object.keys(entry.fieldsToAdd).length : 0;
        const anchors = Array.isArray(entry.anchorsToAdd) ? entry.anchorsToAdd.length : 0;
        const storeKeys = Array.isArray(entry.storeMigrations) ? entry.storeMigrations.length : 0;
        const parts = [];
        if (fields) parts.push(`+${fields} 字段`);
        if (anchors) parts.push(`+${anchors} 锚点`);
        if (storeKeys) parts.push(`${storeKeys} 进度键`);
        const reason = Array.isArray(entry.reasons) && entry.reasons.length
          ? `（${entry.reasons[0].code || entry.reasons[0].message}）`
          : '';
        listEl.createDiv({
          text: `[卡片·${label}] ${entry.path}${parts.length ? ` · ${parts.join(' / ')}` : ''}${reason}`,
        });
      }
      if (cardEntries.length > 12) {
        listEl.createDiv({ text: `…其余 ${cardEntries.length - 12} 篇卡片省略` });
      }
    }

    const totalExecutable = executable.length + cardExecutable.length;
    const actions = contentEl.createDiv({ cls: 'mf-highlight-confirm-actions' });
    const closeBtn = actions.createEl('button', { text: '关闭', attr: { type: 'button' } });
    closeBtn.addEventListener('click', () => this.close());

    const runBtn = actions.createEl('button', {
      text: totalExecutable ? `备份并执行迁移（${totalExecutable} 篇）` : '暂无可迁移项',
      cls: 'mod-cta',
      attr: { type: 'button' },
    });
    runBtn.disabled = totalExecutable === 0;
    runBtn.addEventListener('click', async () => {
      if (this.submitted || !totalExecutable) return;
      this.submitted = true;
      runBtn.disabled = true;
      this.close();
      await this.onExecute?.(this.preview.plan, cardPlan);
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}

module.exports = { MigrationWizardModal };

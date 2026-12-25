'use strict';

const { Modal, Notice } = require('obsidian');

const ORPHAN_REASON_LABELS = {
  'deleted-subcard': '已删子卡',
  'missing-note': '笔记已删',
  'orphaned-marker': '孤儿标记',
};

function formatStateSummary(summary) {
  if (!summary || typeof summary !== 'object') return '';
  const parts = [];
  if (summary.reps > 0) parts.push(`复习 ${summary.reps}`);
  if (summary.lapses > 0) parts.push(`遗忘 ${summary.lapses}`);
  if (summary.due) parts.push(`到期 ${summary.due}`);
  return parts.join(' · ');
}

function reasonLabel(reason) {
  return ORPHAN_REASON_LABELS[reason] || '孤儿进度';
}

class OrphanCleanupConfirmModal extends Modal {
  constructor(app, { entries = [], onConfirm, onCancel } = {}) {
    super(app);
    this.entries = Array.isArray(entries) ? entries : [];
    this.onConfirm = onConfirm;
    this.onCancel = onCancel;
    this.settled = false;
  }

  onOpen() {
    this.titleEl.setText(`确认清理 ${this.entries.length} 条孤儿进度？`);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('mf-diag-modal');

    contentEl.createDiv({
      cls: 'mf-card-modal-info',
      text: `执行清理前，系统会自动将当前 data.json 备份到插件目录的 data-backups/ 下；如果备份失败，清理会立即中止且不会删除任何进度。`,
    });

    const listEl = contentEl.createDiv({ cls: 'mf-diag-list' });
    for (const entry of this.entries) {
      const row = listEl.createDiv({ cls: 'mf-diag-row' });
      const info = row.createDiv({ cls: 'mf-diag-row-main' });
      info.createSpan({ cls: 'mf-diag-badge', text: reasonLabel(entry.reason) });
      info.createSpan({ cls: 'mf-diag-key', text: entry.cardId });
      const meta = [];
      if (entry.filePath) meta.push(entry.filePath);
      const summary = formatStateSummary(entry.stateSummary);
      if (summary) meta.push(summary);
      if (meta.length) {
        row.createDiv({ cls: 'mf-diag-row-meta', text: meta.join(' · ') });
      }
    }

    const actions = contentEl.createDiv({ cls: 'mf-diag-actions' });
    const cancel = actions.createEl('button', { text: '取消', attr: { type: 'button' } });
    cancel.addEventListener('click', () => this._finish(false));

    const confirm = actions.createEl('button', {
      text: '确认备份并清理',
      cls: 'mod-warning',
      attr: { type: 'button' },
    });
    confirm.addEventListener('click', () => {
      confirm.disabled = true;
      cancel.disabled = true;
      void this._finish(true);
    });
  }

  async _finish(confirmed) {
    if (this.settled) return;
    this.settled = true;
    try {
      if (confirmed) await this.onConfirm?.();
      else await this.onCancel?.();
    } finally {
      this.close();
    }
  }

  onClose() {
    this.contentEl.empty();
    if (!this.settled) {
      this.settled = true;
      this.onCancel?.();
    }
  }
}

class StateDiagnosticsModal extends Modal {
  constructor(app, { plugin, report = null } = {}) {
    super(app);
    this.plugin = plugin;
    this.report = report;
    this.busy = false;
  }

  onOpen() {
    this.titleEl.setText('MemoFlow 状态诊断（只读）');
    this.render();
  }

  async refresh() {
    if (this.busy || typeof this.plugin?.diagnoseVaultState !== 'function') return;
    this.busy = true;
    try {
      this.report = await this.plugin.diagnoseVaultState();
    } catch (error) {
      new Notice(`状态诊断失败：${error?.message || '未知错误'}`, 7000);
    } finally {
      this.busy = false;
      this.render();
    }
  }

  _openFilePath(filePath) {
    const file = this.app?.vault?.getAbstractFileByPath?.(filePath);
    if (!file) {
      new Notice(`找不到文件：${filePath}`, 5000);
      return;
    }
    void this.app.workspace.getLeaf('tab').openFile(file);
  }

  render() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('mf-diag-modal');

    const report = this.report;
    if (!report) {
      contentEl.createDiv({ cls: 'mf-card-modal-info', text: '正在扫描全 Vault 状态…' });
      void this.refresh();
      return;
    }

    const duplicates = Array.isArray(report.duplicates) ? report.duplicates : [];
    const orphanEntries = Array.isArray(report.orphans?.entries) ? report.orphans.entries : [];
    const skippedNotes = Array.isArray(report.skippedNotes) ? report.skippedNotes : [];
    const deletedSubCards = orphanEntries.filter(entry => entry.reason === 'deleted-subcard').length;
    const missingNotes = orphanEntries.filter(entry => entry.reason === 'missing-note').length;

    const summaryText = [
      `全 Vault Markdown：${report.totalMarkdownFiles ?? 0}`,
      `已索引 mf_id：${report.indexedEntities ?? 0}`,
      `FSRS 条目：${report.totalStoreKeys ?? 0}`,
      `重复 ID 冲突：${duplicates.length}`,
      `孤儿进度：${orphanEntries.length}（已删子卡 ${deletedSubCards} / 笔记已删 ${missingNotes}）`,
      skippedNotes.length ? `受保护跳过：${skippedNotes.length}` : '',
    ].filter(Boolean).join(' · ');

    contentEl.createDiv({ cls: 'mf-diag-summary', text: summaryText });

    // Section 1: duplicate mf_id conflicts
    const dupSection = contentEl.createDiv({ cls: 'mf-diag-section' });
    dupSection.createDiv({ cls: 'mf-overload-section-title', text: `重复 mf_id 冲突（${duplicates.length}）` });
    if (!duplicates.length) {
      dupSection.createDiv({ cls: 'mf-diag-empty', text: '未检测到重复 mf_id。' });
    } else {
      const dupList = dupSection.createDiv({ cls: 'mf-diag-list' });
      for (const dup of duplicates) {
        const group = dupList.createDiv({ cls: 'mf-diag-dup-group' });
        group.createDiv({ cls: 'mf-diag-row-meta', text: `mf_id：${dup.id}` });
        for (const filePath of dup.paths) {
          const row = group.createDiv({ cls: 'mf-diag-row mf-diag-row-inline' });
          row.createSpan({ cls: 'mf-diag-path', text: filePath });
          const btns = row.createDiv({ cls: 'mf-diag-inline-actions' });
          const openBtn = btns.createEl('button', { text: '打开', attr: { type: 'button' } });
          openBtn.addEventListener('click', () => this._openFilePath(filePath));
          const regenBtn = btns.createEl('button', {
            text: '重新生成 mf_id（重置为新卡）',
            cls: 'mod-cta',
            attr: { type: 'button' },
          });
          regenBtn.addEventListener('click', async () => {
            if (this.busy) return;
            regenBtn.disabled = true;
            try {
              const res = await this.plugin.regenerateNoteMfId?.(filePath);
              if (!res?.ok) {
                new Notice(res?.message || `重新生成 mf_id 失败：${res?.code || '未知错误'}`, 7000);
              }
            } finally {
              await this.refresh();
            }
          });
        }
      }
    }

    // Section 2: orphaned fsrs_store entries
    const orphanSection = contentEl.createDiv({ cls: 'mf-diag-section' });
    orphanSection.createDiv({
      cls: 'mf-overload-section-title',
      text: `孤儿 FSRS 进度明细（${orphanEntries.length}）`,
    });
    if (!orphanEntries.length) {
      orphanSection.createDiv({ cls: 'mf-diag-empty', text: '未检测到可清理的孤儿进度。' });
    } else {
      const orphanList = orphanSection.createDiv({ cls: 'mf-diag-list' });
      for (const entry of orphanEntries) {
        const row = orphanList.createDiv({ cls: 'mf-diag-row' });
        const main = row.createDiv({ cls: 'mf-diag-row-main' });
        main.createSpan({ cls: 'mf-diag-badge', text: reasonLabel(entry.reason) });
        main.createSpan({ cls: 'mf-diag-key', text: entry.cardId });
        const meta = [];
        if (entry.filePath) meta.push(entry.filePath);
        const stateText = formatStateSummary(entry.stateSummary);
        if (stateText) meta.push(stateText);
        if (meta.length) {
          row.createDiv({ cls: 'mf-diag-row-meta', text: meta.join(' · ') });
        }
      }
    }

    if (skippedNotes.length) {
      const skippedBox = contentEl.createDiv({ cls: 'mf-diag-skipped' });
      skippedBox.createDiv({
        cls: 'mf-diag-row-meta',
        text: `以下 ${skippedNotes.length} 篇笔记因解析或读取异常已跳过并受保护，不会被误判为孤儿：${skippedNotes.map(n => n.path).join('、')}`,
      });
    }

    const actions = contentEl.createDiv({ cls: 'mf-diag-actions' });
    const refreshBtn = actions.createEl('button', { text: '重新扫描（只读）', attr: { type: 'button' } });
    refreshBtn.addEventListener('click', () => { void this.refresh(); });

    const closeBtn = actions.createEl('button', { text: '关闭', attr: { type: 'button' } });
    closeBtn.addEventListener('click', () => this.close());

    if (orphanEntries.length > 0) {
      const cleanBtn = actions.createEl('button', {
        text: '清理孤儿进度…',
        cls: 'mod-warning',
        attr: { type: 'button' },
      });
      cleanBtn.addEventListener('click', () => {
        new OrphanCleanupConfirmModal(this.app, {
          entries: orphanEntries,
          onConfirm: async () => {
            if (typeof this.plugin?.cleanupOrphanedCardStates !== 'function') return;
            const res = await this.plugin.cleanupOrphanedCardStates({ dryRun: false, requireBackup: true });
            if (res?.ok) {
              const backupTip = res.backupPath ? `（${res.backupPath}）` : '';
              new Notice(`已自动备份 data.json${backupTip}，清理 ${res.removedCount} 条孤儿进度。`, 9000);
            } else {
              new Notice(`清理已中止：data.json 自动备份失败（${res?.error || res?.code || '未知错误'}），未删除任何数据。`, 9000);
            }
            await this.refresh();
          },
        }).open();
      });
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

module.exports = { StateDiagnosticsModal, OrphanCleanupConfirmModal };

'use strict';

// Manual update confirmation dialog. Colours/spacing use only Obsidian theme
// CSS variables so the modal follows the current theme (and both UI themes).

const { Modal } = require('obsidian');

class MemoFlowUpdateModal extends Modal {
  constructor(app, { currentVersion, release, onConfirm } = {}) {
    super(app);
    this.currentVersion = currentVersion || '?';
    this.release = release || {};
    this.onConfirm = onConfirm;
    this.busy = false;
    this.confirmButton = null;
  }

  onOpen() {
    const { contentEl } = this;
    this.titleEl.setText('发现新版本');
    contentEl.empty();
    contentEl.addClass('mf-update-modal');

    contentEl.createDiv({
      cls: 'mf-update-versions',
      text: `v${this.currentVersion} → v${this.release.version || '?'}`,
    });
    contentEl.createDiv({
      cls: 'mf-update-meta',
      text: '更新前会先把现有插件文件备份到 update-backup/；安装后自动尝试重载插件。',
    });

    contentEl.createDiv({ cls: 'mf-update-notes-label', text: 'Release 说明' });
    const notes = String(this.release.notes || '').trim();
    contentEl.createDiv({
      cls: 'mf-update-notes',
      text: notes || '（本次 Release 没有提供说明）',
    });

    const actions = contentEl.createDiv({ cls: 'mf-update-actions' });
    const cancel = actions.createEl('button', { text: '取消', attr: { type: 'button' } });
    cancel.addEventListener('click', () => { if (!this.busy) this.close(); });
    const confirm = actions.createEl('button', {
      text: '立即更新',
      cls: 'mod-cta',
      attr: { type: 'button' },
    });
    confirm.addEventListener('click', () => { void this._confirm(confirm); });
    this.confirmButton = confirm;
  }

  async _confirm(button) {
    if (this.busy) return;
    this.busy = true;
    const previousText = button.textContent;
    button.disabled = true;
    button.textContent = '更新中…';
    try {
      const result = await this.onConfirm?.();
      if (result && result.ok === false) {
        this.busy = false;
        button.disabled = false;
        button.textContent = previousText || '立即更新';
        return;
      }
      this.close();
    } catch (error) {
      this.busy = false;
      button.disabled = false;
      button.textContent = previousText || '立即更新';
      console.error('[MemoFlow] plugin update confirmation failed', error);
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

module.exports = { MemoFlowUpdateModal };

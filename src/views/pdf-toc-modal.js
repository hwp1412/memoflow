'use strict';

const { Modal } = require('obsidian');
const pdfToc = require('../data/pdf-toc.js');

class PdfTocSplitModal extends Modal {
  constructor(app, { sourceTitle = '', totalPages = null, initialTocText = '', onConfirm } = {}) {
    super(app);
    this.sourceTitle = sourceTitle;
    this.totalPages = totalPages;
    this.initialTocText = initialTocText;
    this.onConfirm = onConfirm;
    this.textareaEl = null;
    this.statusEl = null;
    this.submitBtn = null;
    this.submitted = false;
  }

  onOpen() {
    this.titleEl.setText('从 PDF 目录自动拆章');
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('mf-pdf-toc-modal');

    const totalText = this.totalPages ? ` · 共 ${this.totalPages} 页` : '';
    contentEl.createDiv({
      cls: 'mf-highlight-confirm-meta',
      text: `来源：${this.sourceTitle || '未命名'}${totalText} · 格式：起始页-结束页: 章节标题（可编辑后确认）`,
    });

    this.textareaEl = contentEl.createEl('textarea', {
      cls: 'mf-pdf-toc-textarea',
      attr: {
        rows: '12',
        placeholder: '1-20: 第一章 引言\n21-45: 第二章 核心概念',
      },
    });
    this.textareaEl.value = this.initialTocText || '';
    this.textareaEl.addEventListener('input', () => this._syncValidation());

    this.statusEl = contentEl.createDiv({ cls: 'mf-pdf-toc-status' });

    const actions = contentEl.createDiv({ cls: 'mf-highlight-confirm-actions' });
    const cancel = actions.createEl('button', { text: '取消', attr: { type: 'button' } });
    cancel.addEventListener('click', () => this.close());
    this.submitBtn = actions.createEl('button', {
      text: '按此目录拆章',
      cls: 'mod-cta',
      attr: { type: 'button' },
    });
    this.submitBtn.addEventListener('click', () => this._submit());

    this._syncValidation();
  }

  _syncValidation() {
    const parsed = pdfToc.parseTocText(this.textareaEl?.value || '', { totalPages: this.totalPages });
    if (this.statusEl) {
      this.statusEl.toggleClass?.('is-error', !parsed.ok);
      this.statusEl.textContent = parsed.ok
        ? `已识别 ${parsed.chapters.length} 个章节，确认后将为每章创建独立 Source 笔记。`
        : parsed.message;
    }
    if (this.submitBtn) this.submitBtn.disabled = !parsed.ok;
    return parsed;
  }

  _submit() {
    if (this.submitted) return;
    const parsed = this._syncValidation();
    if (!parsed.ok) return;
    this.submitted = true;
    this.close();
    Promise.resolve(this.onConfirm?.(parsed.chapters)).catch(error => {
      console.error('[MemoFlow] PDF TOC split failed', error);
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}

module.exports = { PdfTocSplitModal };

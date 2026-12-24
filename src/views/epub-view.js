'use strict';

const { ItemView, Notice } = require('obsidian');
const epubReader = require('../data/epub-reader.js');
const { normalizeLocator } = require('../sources/locator.js');

const EPUB_VIEW_TYPE = 'memoflow-epub';

class MemoFlowEpubView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.sourceFile = null;
    this.epubFile = null;
    this.book = null;
    this.chapterIndex = 0;
    this.blockIndex = 0;
    this.bodyEl = null;
  }

  getViewType() {
    return EPUB_VIEW_TYPE;
  }

  getDisplayText() {
    return this.book?.title || this.epubFile?.basename || 'EPUB 阅读器';
  }

  getIcon() {
    return 'book-open';
  }

  getCurrentLocator() {
    return normalizeLocator({
      kind: 'epub',
      path: this.epubFile?.path || null,
      cfi: epubReader.formatEpubCfi(this.chapterIndex, this.blockIndex),
      chapter: this.book?.chapters?.[this.chapterIndex]?.title || null,
    });
  }

  async configure({ sourceFile, epubFile, chapterIndex = 0, blockIndex = 0 } = {}) {
    if (!sourceFile || !epubFile) return;
    this.sourceFile = sourceFile;
    this.epubFile = epubFile;
    const binary = await this.app.vault.readBinary(epubFile);
    this.book = await epubReader.parseEpubArchive(binary);
    const maxChapter = Math.max(0, this.book.chapters.length - 1);
    this.chapterIndex = Math.max(0, Math.min(maxChapter, Number(chapterIndex) || 0));
    this.blockIndex = Math.max(0, Number(blockIndex) || 0);
    await this.render();
  }

  async onOpen() {
    this.contentEl?.classList?.add?.('mf-epub-view');
    if (this.book && this.sourceFile) {
      await this.render();
    }
  }

  async onClose() {
    this.contentEl?.empty?.();
    this.bodyEl = null;
  }

  async goToChapter(nextIndex, { persist = true } = {}) {
    if (!this.book || !this.book.chapters.length) return;
    const maxChapter = this.book.chapters.length - 1;
    const clamped = Math.max(0, Math.min(maxChapter, Number(nextIndex) || 0));
    this.chapterIndex = clamped;
    this.blockIndex = 0;
    await this.render();
    if (persist && this.sourceFile && typeof this.plugin?._scheduleEpubReadPointSave === 'function') {
      this.plugin._scheduleEpubReadPointSave(this.sourceFile, {
        chapterIndex: this.chapterIndex,
        cfi: epubReader.formatEpubCfi(this.chapterIndex, 0),
      });
    }
  }

  async render() {
    const root = this.contentEl;
    if (!root) return;
    root.empty();
    root.classList?.add?.('mf-epub-view');

    if (!this.book || !this.book.chapters.length) {
      const empty = document.createElement('div');
      empty.className = 'mf-epub-empty';
      empty.textContent = '无法解析该 EPUB 文件的正文章节。';
      root.appendChild(empty);
      return;
    }

    const rows = typeof this.plugin?.getIRRows === 'function' ? this.plugin.getIRRows() : [];
    const { total, byChapter } = epubReader.collectEpubHighlightsForBook({
      rows,
      epubPath: this.epubFile?.path || null,
      sourceBasename: this.sourceFile?.basename || null,
    });

    const bar = document.createElement('div');
    bar.className = 'mf-pdf-bar mf-epub-bar';

    const stage = document.createElement('span');
    stage.className = 'mf-pdf-stage mf-stage';
    stage.textContent = 'EPUB';
    bar.appendChild(stage);

    const makeBtn = (label, onClick, { primary = false, disabled = false, title = '', preserveSelection = false } = {}) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `mf-pdf-btn${primary ? ' is-primary' : ''}`;
      btn.textContent = label;
      btn.disabled = disabled;
      if (title) btn.title = title;
      if (!disabled) {
        if (preserveSelection) btn.addEventListener('mousedown', event => event.preventDefault());
        btn.addEventListener('click', onClick);
      }
      bar.appendChild(btn);
      return btn;
    };

    makeBtn('上一章', () => { void this.goToChapter(this.chapterIndex - 1); }, {
      disabled: this.chapterIndex <= 0,
    });

    const select = document.createElement('select');
    select.className = 'mf-epub-select';
    for (const ch of this.book.chapters) {
      const opt = document.createElement('option');
      opt.value = String(ch.index);
      opt.textContent = `${ch.index + 1}. ${ch.title}`;
      if (ch.index === this.chapterIndex) opt.selected = true;
      select.appendChild(opt);
    }
    select.addEventListener('change', () => {
      void this.goToChapter(Number(select.value));
    });
    bar.appendChild(select);

    makeBtn('下一章', () => { void this.goToChapter(this.chapterIndex + 1); }, {
      disabled: this.chapterIndex >= this.book.chapters.length - 1,
    });

    makeBtn('选区摘录', () => { void this.extractSelection(); }, {
      preserveSelection: true,
      title: '选中章节文字后点击生成摘录并高亮',
    });

    makeBtn('完成阅读', () => { void this.plugin?._runReadingAction?.('complete', this.sourceFile); }, {
      primary: true,
    });
    makeBtn('下一项', () => { void this.plugin?._runReadingAction?.('skip', this.sourceFile); });
    makeBtn('目录拆章', () => { void this.plugin?.splitEpubChapters?.(this.sourceFile, this.book); }, {
      title: '按 EPUB 目录拆分为多个独立章节 Source',
    });

    if (total > 0) {
      const count = document.createElement('span');
      count.className = 'mf-pdf-hl-count';
      count.textContent = `已高亮 ${total}`;
      bar.appendChild(count);
    }
    root.appendChild(bar);

    const body = document.createElement('div');
    body.className = 'mf-epub-body';
    const content = document.createElement('div');
    content.className = 'mf-epub-content';
    const color = this.plugin?.settings?.misc?.extract_highlight_color || '#ffd166';
    content.style?.setProperty?.('--mf-epub-hl-color', color);

    const blocks = await this.book.readChapterBlocks(this.chapterIndex);
    const chapterHighlights = byChapter.get(this.chapterIndex) || [];
    let targetEl = null;

    for (const block of blocks) {
      const tagName = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre'].includes(block.tag)
        ? block.tag
        : 'p';
      const el = document.createElement(tagName);
      el.className = `mf-epub-block mf-epub-${block.tag}`;
      el.dataset.blockIndex = String(block.blockIndex);

      const parts = epubReader.splitTextWithHighlights(block.text, chapterHighlights);
      for (const part of parts) {
        if (!part.highlight) {
          el.appendChild(document.createTextNode(part.text));
        } else {
          const mark = document.createElement('mark');
          mark.className = 'mf-epub-hl';
          mark.textContent = part.text;
          mark.title = `摘录：${part.highlight.title}`;
          mark.addEventListener('click', event => {
            event.stopPropagation();
            void this.plugin?._openExtractByPath?.(part.highlight.path);
          });
          el.appendChild(mark);
        }
      }

      content.appendChild(el);
      if (block.blockIndex === this.blockIndex) targetEl = el;
    }

    body.appendChild(content);
    root.appendChild(body);
    this.bodyEl = body;

    if (targetEl && this.blockIndex > 0 && typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ block: 'start' });
    }
  }

  async extractSelection() {
    const sel = globalThis.window?.getSelection?.();
    const text = sel && !sel.isCollapsed ? String(sel.toString() || '').trim() : '';
    if (!text) {
      new Notice('请先在 EPUB 正文中选中要摘录的文字。', 5000);
      return null;
    }
    if (this.bodyEl && sel?.anchorNode && typeof this.bodyEl.contains === 'function' && !this.bodyEl.contains(sel.anchorNode)) {
      new Notice('请在当前 EPUB 阅读器正文中选中文字。', 5000);
      return null;
    }

    let blockIndex = 0;
    let cursor = sel?.anchorNode || null;
    while (cursor) {
      const idx = cursor.dataset?.blockIndex ?? cursor.getAttribute?.('data-block-index');
      if (idx != null && Number.isInteger(Number(idx))) {
        blockIndex = Number(idx);
        break;
      }
      cursor = cursor.parentElement || cursor.parentNode || null;
    }

    const cfi = epubReader.formatEpubCfi(this.chapterIndex, blockIndex);
    const chapterTitle = this.book?.chapters?.[this.chapterIndex]?.title || `第 ${this.chapterIndex + 1} 章`;
    const created = await this.plugin?._extractFromEpubView?.({
      sourceFile: this.sourceFile,
      epubFile: this.epubFile,
      text,
      chapterIndex: this.chapterIndex,
      chapterTitle,
      cfi,
    });
    if (created) {
      try { sel?.removeAllRanges?.(); } catch { /* ignore */ }
      await this.render();
    }
    return created;
  }
}

module.exports = { EPUB_VIEW_TYPE, MemoFlowEpubView };

'use strict';

const { ItemView, Notice, MarkdownRenderer, TFile } = require('obsidian');
const { formatIntervalLabel, RATINGS } = require('../fsrs/fsrs-engine.js');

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
    this.mode = mode === 'cards' ? 'cards' : 'learn';
    this.paths = Array.isArray(paths) ? paths.slice() : [];
    this.index = 0;
    await this.render();
  }

  async onClose() {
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
    const head = el('div', { cls: 'mf-rv-header' }, [
      el('div', { cls: 'mf-rv-brand' }, [
        el('span', { cls: 'mf-rv-pill', text: 'MemoFlow' }),
        el('strong', { text: this.mode === 'cards' ? '卡片复习' : '开始学习' }),
      ]),
      el('div', { cls: 'mf-rv-progress' }, [
        el('span', { text: `${position} / ${total}` }),
        el('button', {
          cls: 'mf-rv-close',
          text: '✕',
          attrs: { type: 'button', title: '关闭学习页' },
        }),
      ]),
    ]);
    head.querySelector('.mf-rv-close')?.addEventListener('click', () => {
        this.app.workspace.detachLeavesOfType(REVIEW_VIEW_TYPE);
    });
    panel.appendChild(head);
  }

  async render() {
    const token = ++this.token;
    this.busy = false;
    this.answerShown = false;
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

    const path = this.paths[this.index];
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      this.index += 1;
      if (this.index >= this.paths.length) return this.render();
      return this.render();
    }
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    const type = this.plugin.settings?.session?.types?.[path] || fm?.type;
    if (type === 'card') await this._renderCard(shell, file, fm, token);
    else await this._renderTopic(shell, file, fm, token);
  }

  _emptyState(title, text) {
    const wrap = el('div', { cls: 'mf-rv-panel mf-rv-empty' }, [
      el('h2', { text: title }),
      el('p', { text }),
    ]);
    const actions = el('div', { cls: 'mf-rv-actions', style: 'justify-content:center' });
    const dashboard = el('button', { cls: 'mf-rv-btn is-primary', text: '打开 MemoFlow 总览', attrs: { type: 'button' } });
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
      cls: `mf-rv-btn${primary ? ' is-primary' : ''}${subtle ? ' is-subtle' : ''}`,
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
    const actions = el('div', { cls: 'mf-rv-actions' });
    actions.appendChild(this._actionButton('评阅并下一项', async () => {
      const graded = await this.plugin._gradeTopic(file, fm, this.plugin._todayKey());
      if (!graded) {
        this.busy = false;
        await this.render();
        return;
      }
      await this.plugin.consumeSessionItem(file.path, { background: true });
      this.index += 1;
      await this.render();
    }, { primary: true }));
    actions.appendChild(this._actionButton('标记完成', async () => {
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
    }));
    actions.appendChild(this._actionButton('跳过', async () => {
      this.index += 1;
      await this.render();
    }));
    actions.appendChild(this._actionButton('打开原笔记', async () => {
      this.busy = false;
      await this.app.workspace.getLeaf(false).openFile(file);
    }, { subtle: true }));
    panel.appendChild(actions);
    shell.appendChild(panel);
  }

  async _renderCard(shell, file, fm, token) {
    return this._renderFsrsCard(shell, file, fm, token);
  }

  async _renderFsrsCard(shell, file, fm, token) {
    const panel = el('div', { cls: 'mf-rv-panel' });
    panel.appendChild(el('div', { cls: 'mf-rv-meta' }, [
      el('span', { cls: 'mf-rv-type', text: 'FSRS 卡片' }),
      el('span', { cls: 'mf-rv-pill', text: fm?.source ? String(fm.source).replace(/^\[\[|\]\]$/g, '').split('|')[0] : '卡片' }),
    ]));
    const stage = el('div', { cls: 'mf-rv-card-stage' });
    panel.appendChild(stage);
    shell.appendChild(panel);

    const dueCards = typeof this.plugin.getDueFsrsSubCards === 'function'
      ? await this.plugin.getDueFsrsSubCards(file)
      : [];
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

    const card = dueCards[0];
    if (card.isLeech) {
      const banner = el('div', { cls: 'mf-rv-leech-banner' }, [
        el('span', { text: `⚠️ 顽固错题（已遗忘 ${card.state.lapses} 次）— 建议回到父摘录重新精简或拆卡` }),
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

    stage.appendChild(el('div', {
      cls: 'mf-rv-card-kicker',
      text: dueCards.length > 1 ? `先回忆，再显示答案 · 本笔记剩余 ${dueCards.length} 张` : '先回忆，再显示答案',
    }));
    const front = el('div', { cls: 'mf-rv-card-face' });
    const back = el('div', { cls: 'mf-rv-card-face is-answer' });
    back.hidden = true;
    stage.append(front, back);
    await this._renderCardFace(front, card.front);
    if (token !== this.token) return;

    const actions = el('div', { cls: 'mf-rv-actions' });
    const reveal = this._actionButton('显示答案', async () => {
      reveal.remove();
      await this._renderCardFace(back, card.back);
      back.hidden = false;
      this.answerShown = true;
      stage.appendChild(this._fsrsGradeRow(file, card));
      this.busy = false;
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
  }

  _fsrsGradeRow(file, card) {
    const labels = [
      ['重来', RATINGS.AGAIN],
      ['较难', RATINGS.HARD],
      ['记得', RATINGS.GOOD],
      ['简单', RATINGS.EASY],
    ];
    const row = el('div', { cls: 'mf-rv-grade' });
    for (const [label, rating] of labels) {
      const preview = card.previews?.[rating];
      const hint = preview ? formatIntervalLabel(preview.intervalDays) : '';
      const button = el('button', { attrs: { type: 'button' } }, [
        el('strong', { text: label }),
        el('span', { text: hint }),
      ]);
      button.addEventListener('click', async () => {
        if (this.busy) return;
        this.busy = true;
        button.disabled = true;
        const result = await this.plugin.gradeFsrsSubCard(file, card.cardId, rating);
        if (result?.isLeech) {
          new Notice('检测到顽固错题（Leech）：建议点「回溯父摘录重构」精简或拆卡。', 7000);
        }
        const remaining = await this.plugin.getDueFsrsSubCards(file);
        if (remaining.length > 0) {
          this.busy = false;
          await this.render();
          return;
        }
        await this.plugin.consumeSessionItem?.(file.path, { background: true });
        this.index += 1;
        await this.render();
      });
      row.appendChild(button);
    }
    return row;
  }

  async _renderCardFace(target, markdown) {
    target.empty();
    try {
      await MarkdownRenderer.render(this.app, String(markdown || ''), target, '', this);
    } catch {
      target.textContent = String(markdown || '');
    }
  }

}

module.exports = { REVIEW_VIEW_TYPE, MemoFlowReviewView };

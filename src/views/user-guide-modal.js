'use strict';

const { Modal } = require('obsidian');

class MemoFlowUserGuideModal extends Modal {
  onOpen() {
    this.titleEl.setText('MemoFlow V1 使用指南');
    const root = this.contentEl;
    root.empty();
    root.addClass('mf-guide-modal');

    const section = (title, text) => {
      root.createEl('h3', { text: title });
      root.createEl('p', { text });
    };

    section(
      '1. 1 秒加入学习',
      '右键任意 PDF 或 Markdown 笔记 →「加入 MemoFlow 学习队列」，自动分配稳定 mf_id 并进入每日调度。',
    );

    section(
      '2. 零阻力开跑',
      '点击右下角「▶ 今日待学」胶囊或左侧播放图标，按优先级与混排比例直接推进今日学习流。',
    );

    section(
      '3. 原地加工与双链',
      '在 PDF 中选中文字后直接点顶部「选区摘录」，自动清洗断行并附带 [[<pdfPath>#page=N]] 回页双链；在摘录页可自由改写、建立 [[双链]]、继续多级摘录或选中词句一键挖空制卡。',
    );

    section(
      '4. 卡片键盘流与 Bases 管理',
      '复习页按 Space 翻面、1-4 评分、E 原地改题、Z 撤销上次评分；用命令面板或设置页一键生成 .base 预设视图，通过 Obsidian 原生 Bases 管理优先级与顽固错题。',
    );

    root.createEl('p', {
      cls: 'mf-guide-footnote',
      text: 'MemoFlow V1 · 内置 MF-US-1 增量阅读调度与 FSRS-5.1 闪卡引擎。',
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}

module.exports = { MemoFlowUserGuideModal };

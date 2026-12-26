'use strict';

const { Modal } = require('obsidian');
const { openHotkeySettings } = require('./hotkey-settings-link.js');

class MemoFlowUserGuideModal extends Modal {
  onOpen() {
    this.titleEl.setText('MemoFlow 使用指南');
    const root = this.contentEl;
    root.empty();
    root.addClass('mf-guide-modal');

    const addList = (parent, items, tag = 'ul') => {
      const list = parent.createEl(tag, { cls: 'mf-guide-list' });
      for (const text of items) list.createEl('li', { text });
      return list;
    };

    root.createEl('h3', { text: '完整工作流（4 步闭环）' });
    addList(root, [
      '采集：右键 1 秒加入队列（「加入 MemoFlow 学习队列」），或把 .md / .pdf 文件丢进设置好的「自动纳入收件箱目录」静默入队。',
      '渐进阅读：点右下角「▶ 今日待学」或双栏工作台开跑；PDF 自动记住阅读页码，支持选区摘录（自动清洗断行 + #page=N 回链）与框选截图。',
      '加工与沉淀：在摘录页纯纸面改写、打 [[双链]] 触发顶部「跨书共振」悬停预览；选中词句一键挖空或弹窗制卡，消化完点 ✓ 归档退出队列。',
      '全局掌控与专项冲刺：用 MemoFlow 总控台.base（学习队列 / 在读书架 / 5分钟轻刷 / 错题与清理）或任意 [[概念页]] 一键发起专题学习流。',
    ], 'ol');

    root.createEl('h3', { text: '核心功能与极简顶栏图标速查' });
    addList(root, [
      '摘录（scissors）：生成选区摘录或剪贴摘录。',
      '一键挖空（brackets）：把选中词句原地变成 Cloze 填空卡，不弹窗。',
      '制卡（square-plus）：从当前摘录打开制卡对话框。',
      '框选截图（crop）：在 PDF 页面拖动画框，截图作为摘录。',
      '标记完成（check · ✓）：只在摘录显示，归档并退出队列。',
      '跳过（skip-forward）：保留在队列里，直接看下一项。',
      '下一步（arrow-right · →）：评阅推进 / 完成当前项并进入下一项。',
      '更多（more-horizontal · ···）：手动排期、延后 1/3/7 天、移出队列、目录拆章、总览等低频操作。',
    ]);
    root.createEl('p', {
      text: 'Bases 总控台：命令面板执行「打开 MemoFlow 总控台（Bases）」，或从顶栏 ··· 菜单进入；在任意 Bases 视图右上角点 ▶ 可「学习当前 Bases 视图」。',
    });
    root.createEl('p', {
      text: '双链反链开刷：任意 Markdown 概念页运行命令「学习本页双链关联材料」，汇总反链与出链中的活跃 MemoFlow 条目。',
    });

    root.createEl('h3', { text: '快捷键速查与自定义入口' });
    root.createEl('p', { text: '卡片复习内置单键：' });
    addList(root, [
      'Space：翻面。',
      '1-4：评分。',
      'E：就地改题。',
      'Cmd/Ctrl+Enter：保存。',
      'Z：撤销上次评分。',
    ]);
    root.createEl('p', { text: '最值得自定义快捷键的高频命令：' });
    addList(root, [
      '开始学习',
      '从 PDF 选区生成摘录并高亮（选区摘录）',
      '原地一键挖空制卡（选中词句）',
      '从当前摘录制卡',
      '学习当前 Bases 视图',
      '学习本页双链关联材料',
      '打开 MemoFlow 总控台（Bases）',
      '打开 MemoFlow 学习面板',
    ]);

    const button = root.createEl('button', {
      cls: 'mf-guide-hotkey-btn',
      text: '前往配置快捷键',
    });
    const onHotkeyClick = event => {
      event?.preventDefault?.();
      openHotkeySettings(this.app);
      this.close?.();
    };
    if (typeof button.addEventListener === 'function') button.addEventListener('click', onHotkeyClick);
    else button.onclick = onHotkeyClick;

    root.createEl('p', {
      cls: 'mf-guide-footnote',
      text: 'MemoFlow 使用指南 · 当前功能与快捷键入口',
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}

module.exports = { MemoFlowUserGuideModal };

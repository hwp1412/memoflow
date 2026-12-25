'use strict';

const { PluginSettingTab, Setting, Notice } = require('obsidian');
const dateCore = require('../../date-core.js');
const { createCardSchedulerRegistry } = require('../cards/index.js');

const PATH_DEFAULTS = {
  sources: 'Sources/Incremental Reading/Sources',
  extracts: 'Sources/Incremental Reading/Extracts',
  cards: 'Sources/Incremental Reading/Cards',
  attachments: 'Sources/Incremental Reading/Attachments',
  categories: 'Sources/Incremental Reading/Categories',
  dashboard: 'Sources/Incremental Reading/Incremental-Reading-Dashboard.md',
  review_log: 'Sources/Incremental Reading/Review Log.md',
};

const DEFAULT_HIGHLIGHT = '#ffd166';
const DATE_LABELS = {
  'DD-MM-YYYY': 'DD-MM-YYYY（日-月-年）',
  'MM-DD-YYYY': 'MM-DD-YYYY（月-日-年）',
  'YYYY-MM-DD': 'YYYY-MM-DD（年-月-日）',
};
const UI_THEME_LABELS = {
  'typora-github': 'Typora GitHub（默认 · 极简文档风）',
  'paper-ink': '纸墨（经典暖纸风）',
};

function configuredDateFormat(settings) {
  return dateCore.normalizeDateFormat(settings?.misc?.date_format);
}

function normalizeColor(value) {
  const candidate = String(value || '').trim();
  if (/^#[0-9a-f]{6}$/i.test(candidate)) return candidate.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(candidate)) {
    return `#${candidate.slice(1).split('').map(char => char + char).join('')}`.toLowerCase();
  }
  return DEFAULT_HIGHLIGHT;
}

class MemoFlowSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    this._about(containerEl);
    this._schedulerMode(containerEl);
    this._updateCheck(containerEl);
    this._scheduling(containerEl);
    this._queue(containerEl);
    this._inlineCards(containerEl);
    this._spacedRepetition(containerEl);
    this._knowledgeTree(containerEl);
    this._paths(containerEl);
    this._misc(containerEl);
  }

  _getCardRegistry() {
    if (typeof this.plugin?.getCardSchedulerRegistry === 'function') {
      return this.plugin.getCardSchedulerRegistry();
    }
    if (!this._fallbackCardRegistry) {
      this._fallbackCardRegistry = createCardSchedulerRegistry({ plugin: this.plugin });
    }
    return this._fallbackCardRegistry;
  }

  _about(root) {
    const section = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(section)
      .setName(`MemoFlow ${this.plugin.manifest.version}`)
      .setDesc('作者：三斤的多多 / DeepSeek。基于 Incremental Reading Toolkit 1.1.8（MIT）构建，采用 MF-US-1 统一增量阅读调度。')
      .setHeading();
    new Setting(section)
      .setName('使用指南')
      .setDesc('在 Obsidian 内打开快捷上手、建议快捷键、每日流程与故障排查。')
      .addButton(button => button
        .setButtonText('打开使用指南')
        .setCta()
        .onClick(() => this.plugin.openUserGuide()));
    const cardRegistry = this._getCardRegistry();
    const activeCardScheduler = cardRegistry.getActive();
    const activeReady = Boolean(activeCardScheduler && activeCardScheduler.isReady());
    new Setting(section)
      .setName('环境状态')
      .setDesc(activeCardScheduler?.id === 'builtin-fsrs'
        ? `内置 FSRS 闪卡引擎（${activeCardScheduler.algorithmVersion}）已就绪（无需安装 Spaced Repetition）。`
        : (activeReady
          ? 'Spaced Repetition 已就绪，可以复习卡片。'
          : '尚未检测到 Spaced Repetition；复习卡片前请先安装并启用它，或切回内置 FSRS 引擎。'))
      .addButton(button => button
        .setButtonText('运行环境检查')
        .onClick(() => this._runSetupCheck()));
  }

  _numberSetting(section, name, description, target, key, { min, max, step = 'any' } = {}) {
    const save = () => this.plugin.saveSettings();
    new Setting(section).setName(name).setDesc(description).addText(text => {
      text.inputEl.type = 'number';
      text.inputEl.step = String(step);
      if (min != null) text.inputEl.min = String(min);
      if (max != null) text.inputEl.max = String(max);
      text.setValue(String(target[key])).onChange(value => {
        const number = Number(value);
        const valid = Number.isFinite(number)
          && (min == null || number >= min)
          && (max == null || number <= max);
        text.inputEl.toggleClass('is-invalid', !valid);
        if (!valid) return;
        target[key] = number;
        save();
      });
    });
  }

  _schedulerMode(root) {
    const sec = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(sec).setName('调度算法').setHeading();
    const plugin = this.plugin;
    const current = plugin._mfUs1EffectiveMode();
    let status = null;
    try {
      status = plugin.mfUs1ActivationDiagnostics();
    } catch (error) {
      status = null;
    }
    const authorized = Boolean(status && status.authorized);
    const blockers = status && Array.isArray(status.activationBlockers) ? status.activationBlockers : [];
    const lines = ['当前算法：MF-US-1（MemoFlow 1.0 唯一的调度算法）。'];
    if (current === 'unified') {
      lines.push(authorized ? '调度服务已就绪。' : '写入当前被阻断；请查看下方提示处理后再试。');
      if (blockers.length) lines.push(`提示：${blockers.join('、')}`);
    }
    lines.push('未来新增算法时会在此处扩展；旧格式数据不会被自动迁移。');
    new Setting(sec)
      .setName('选择算法')
      .setDesc(lines.join(' '))
      .addDropdown(dropdown => dropdown
        .addOption('unified', 'MF-US-1（当前唯一算法）')
        .setValue('unified')
        .onChange(async value => {
          await this.plugin.setSchedulerMode(value);
          this.display();
        }));
    new Setting(sec)
      .setName('旧库受控迁移向导')
      .setDesc('若你的库中存在旧格式 MemoFlow/Toolkit 阅读主题，可在此预览差异、自动备份后执行增量迁移，或随时一键回滚。')
      .addButton(button => button
        .setButtonText('打开迁移向导')
        .onClick(() => { void this.plugin.openMigrationWizard?.(); }));
  }

  _updateCheck(root) {
    const sec = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(sec).setName('版本更新').setHeading();
    const current = (this.plugin.manifest && this.plugin.manifest.version) || '0.0.0';
    const state = this._updateState || null;
    let description = `当前版本：${current}`;
    if (state) {
      if (state.state === 'update') description += ` · 最新版本：${state.latest} · 有可用更新`;
      else if (state.state === 'latest') description += ' · 已是最新版本';
      else if (state.state === 'no-release') description += ' · 尚未发布正式 Release';
      else description += ` · 检查失败：${state.message || '未知错误'}`;
    }
    if (state && state.state === 'update' && state.notes) description += `\n更新说明：${state.notes.slice(0, 600)}`;
    description += '\n更新通过 Obsidian 官方渠道或项目 GitHub Releases 页面完成，不会修改你的笔记或设置。';
    const setting = new Setting(sec)
      .setName('检查更新')
      .setDesc(description)
      .addButton(button => button.setButtonText('检查更新').onClick(async () => {
        button.setDisabled(true);
        button.setButtonText('检查中…');
        this._updateState = await this.plugin.checkForUpdates();
        this.display();
      }));
    // Always offer the Releases page: when the GitHub API is rate-limited (403)
    // users must still be able to check releases manually.
    setting.addButton(button => button.setButtonText('打开发布页').onClick(() => window.open(
      (state && state.url) || 'https://github.com/hwp1412/memoflow/releases',
    )));
  }

  _scheduling(root) {
    const section = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(section).setName('阅读排程').setHeading();
    const save = () => this.plugin.saveSettings();
    const currentBudget = (() => {
      const candidate = Number(
        this.plugin.settings?.queueConfig?.dailyBudgetMinutes
        ?? this.plugin.settings?.queueBudgetMinutes
        ?? 30
      );
      return Number.isInteger(candidate) && candidate >= 1 && candidate <= 1440 ? candidate : 30;
    })();
    const applyBudget = value => {
      this.plugin.settings.queueConfig = { dailyBudgetMinutes: value };
      this.plugin.settings.queueBudgetMinutes = value;
      save();
    };

    new Setting(section)
      .setName('每日学习时间预算（分钟）')
      .setDesc('MF-US-1 每日队列与 Mercy 过载分配共用此预算（1–1440 分钟，默认 30；默认来源 10 分钟、摘录 5 分钟，单条笔记可用 estimated_minutes 覆盖）。')
      .addText(text => {
        text.inputEl.type = 'number';
        text.inputEl.step = '1';
        text.inputEl.min = '1';
        text.inputEl.max = '1440';
        text.setValue(String(currentBudget)).onChange(value => {
          const trimmed = String(value ?? '').trim();
          const number = Number(trimmed);
          const valid = trimmed !== '' && Number.isInteger(number) && number >= 1 && number <= 1440;
          text.inputEl.toggleClass('is-invalid', !valid);
          if (!valid) return;
          applyBudget(number);
        });
      })
      .addExtraButton(button => button
        .setIcon('rotate-ccw')
        .setTooltip('重置每日预算为 30 分钟')
        .onClick(async () => {
          applyBudget(30);
          this.display();
        }));

    new Setting(section)
      .setName('MF-US-1 固定算法参数')
      .setDesc('首次间隔：P1=1天 / P50=3天 / P80=7天 / P100=21天（摘录系数 0.75）；初始 A-Factor：来源 1.5 / 摘录 1.8。旧版上游排程参数已停用，不再影响 MF-US-1 排期。');

    new Setting(section).setName('过载与 Mercy').setHeading();
    const misc = this.plugin.settings.misc;
    if (misc.overload_threshold == null) misc.overload_threshold = 10;
    new Setting(section)
      .setName('自动过载（Mercy）')
      .setDesc('开始今日学习前，如果逾期阅读主题超过阈值，自动按 7 天摊平。默认关闭。')
      .addToggle(toggle => toggle.setValue(Boolean(misc.auto_overload)).onChange(value => {
        misc.auto_overload = value;
        save();
      }));
    this._numberSetting(section, '自动过载阈值', '逾期主题超过这个数量时触发自动 Mercy。', misc, 'overload_threshold', { min: 1, max: 1000, step: 1 });
  }

  _queue(root) {
    const section = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(section).setName('队列').setHeading();
    const settings = this.plugin.settings.queue;
    const save = () => this.plugin.saveSettings();

    new Setting(section)
      .setName('启用阅读队列侧栏')
      .setDesc('允许阅读队列在侧栏打开，并随笔记变化刷新。')
      .addToggle(toggle => toggle.setValue(settings.sidebar_enabled).onChange(value => {
        settings.sidebar_enabled = value;
        save();
      }));

    new Setting(section)
      .setName('默认标签过滤')
      .setDesc('侧栏的初始过滤条件。留空表示显示全部已排期主题。')
      .addText(text => text.setValue(settings.default_tag_filter).onChange(value => {
        settings.default_tag_filter = value;
        save();
      }));

    new Setting(section)
      .setName('补充列表排序')
      .setDesc('控制逾期、新素材和未排期分区；今日会话仍保持自己的排期顺序。')
      .addDropdown(dropdown => {
        dropdown
          .addOption('urgency', '紧急度')
          .addOption('priority', '优先级')
          .addOption('due_date', '到期日')
          .setValue(settings.sort_key)
          .onChange(value => {
            settings.sort_key = value;
            save();
          });
      });

    new Setting(section)
      .setName('卡片与阅读主题混合')
      .setDesc('在每日学习流中交替出现卡片与阅读主题；卡片评分由当前所选闪卡调度引擎负责。')
      .addToggle(toggle => toggle.setValue(settings.mix_cards !== false).onChange(value => {
        settings.mix_cards = value;
        save();
      }));

    new Setting(section)
      .setName('阅读主题与卡片混排比例')
      .setDesc('控制每日混合队列中 Topic 与闪卡的穿插节奏（默认 1:1 均衡）。')
      .addDropdown(dropdown => dropdown
        .addOption('1:1', '均衡 1:1（默认）')
        .addOption('1:3', '卡片优先 1:3')
        .addOption('2:1', '阅读优先 2:1')
        .addOption('topics-first', '先阅读后卡片')
        .addOption('cards-first', '先卡片后阅读')
        .setValue(settings.topic_item_ratio || '1:1')
        .onChange(value => {
          settings.topic_item_ratio = value || '1:1';
          save();
        }));
  }

  _inlineCards(root) {
    const section = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(section).setName('内联卡片导出').setHeading();
    const settings = this.plugin.settings.inline_cards;
    const save = () => this.plugin.saveSettings();

    new Setting(section)
      .setName('启用')
      .setDesc('允许“导出内联卡片”识别问答、填空和高亮文本形式。')
      .addToggle(toggle => toggle.setValue(settings.enabled).onChange(value => {
        settings.enabled = value;
        save();
      }));

    new Setting(section)
      .setName('Q::A 正则')
      .setDesc('用于单行 Q::问题::A::答案 卡片的高级匹配规则。')
      .addText(text => text.setValue(settings.qa_regex).onChange(value => {
        settings.qa_regex = value;
        save();
      }));

    new Setting(section)
      .setName('填空正则')
      .setDesc('用于 {{c1::答案::提示}} 卡片的高级匹配规则。')
      .addText(text => text.setValue(settings.cloze_regex).onChange(value => {
        settings.cloze_regex = value;
        save();
      }));
  }

  _spacedRepetition(root) {
    const section = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(section).setName('闪卡复习引擎（内置 FSRS / SR 兼容）').setHeading();
    if (!this.plugin.settings.cards) this.plugin.settings.cards = {};
    const cardSettings = this.plugin.settings.cards;
    if (cardSettings.engine !== 'sr') cardSettings.engine = 'fsrs';
    if (cardSettings.desired_retention == null) cardSettings.desired_retention = 0.9;
    if (cardSettings.leech_threshold == null) cardSettings.leech_threshold = 8;
    const settings = this.plugin.settings.spaced_repetition;
    const save = () => this.plugin.saveSettings();

    const cardRegistry = this._getCardRegistry();
    const srScheduler = cardRegistry.get('spaced-repetition');
    const selectedEngine = cardRegistry.getActiveId() === 'spaced-repetition' ? 'sr' : 'fsrs';
    cardSettings.engine = selectedEngine;

    new Setting(section)
      .setName('闪卡调度引擎')
      .setDesc('默认使用 MemoFlow 内置 FSRS-5 引擎，无需安装第三方 Spaced Repetition 插件；也可切回 SR 兼容模式。')
      .addDropdown(dropdown => dropdown
        .addOption('fsrs', 'MemoFlow 内置 FSRS（默认）')
        .addOption('sr', 'Spaced Repetition 插件（兼容模式）')
        .setValue(selectedEngine)
        .onChange(async value => {
          cardSettings.engine = value === 'sr' ? 'sr' : 'fsrs';
          cardRegistry.invalidateCache();
          await save();
          this.display();
        }));

    this._numberSetting(
      section,
      'FSRS 目标保留率',
      '范围 0.70–0.97，默认 0.90（越高间隔越短、记忆越牢）。',
      cardSettings,
      'desired_retention',
      { min: 0.7, max: 0.97, step: 0.01 },
    );

    this._numberSetting(
      section,
      'Leech 顽固错题阈值',
      '单张卡片累计遗忘（点「重来」）达到该次数后标记为顽固错题，并提示回溯父摘录重构。',
      cardSettings,
      'leech_threshold',
      { min: 2, max: 50, step: 1 },
    );

    new Setting(section)
      .setName('导入已有 SR 卡片进度')
      .setDesc('只读解析卡片笔记中的 <!--SR:...--> 注释并导入内置 FSRS（不会修改原有 Markdown 笔记）。')
      .addButton(button => button
        .setButtonText('立即导入')
        .onClick(() => { void this.plugin.importSrProgressToFsrs?.(); }));

    new Setting(section)
      .setName('SR 插件依赖状态')
      .setDesc(srScheduler?.isReady()
        ? '已检测到 Spaced Repetition 插件（兼容模式可用）。'
        : '未检测到 Spaced Repetition 插件（内置 FSRS 模式下不影响使用）。');

    new Setting(section)
      .setName('卡片 deck 标签')
      .setDesc('与 Spaced Repetition 中配置的 flashcard 标签保持一致；不要包含开头的 #。')
      .addText(text => text.setValue(settings.flashcardTag).onChange(value => {
        settings.flashcardTag = value.replace(/^#/, '').trim() || 'flashcards/incremental-reading';
        save();
      }));

    new Setting(section)
      .setName('多行卡片分隔符')
      .setDesc('与 Spaced Repetition 的多行卡片分隔符一致。')
      .addText(text => text.setValue(settings.multilineCardSeparator).onChange(value => {
        settings.multilineCardSeparator = value.trim() || '?';
        save();
      }));

    new Setting(section)
      .setName('双向卡片分隔符')
      .setDesc('与 Spaced Repetition 的多行双向分隔符一致。')
      .addText(text => text.setValue(settings.multilineReversedCardSeparator).onChange(value => {
        settings.multilineReversedCardSeparator = value.trim() || '??';
        save();
      }));
  }

  _knowledgeTree(root) {
    const section = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(section).setName('知识树').setHeading();
    this._numberSetting(
      section,
      '大分支提醒阈值',
      '当分类子项数量超过此值时，在知识树中高亮提醒。',
      this.plugin.settings.tree,
      'child_warn_threshold',
      { min: 1, max: 100000, step: 1 },
    );
    new Setting(section)
      .setName('显示已完成内容')
      .setDesc('在知识树中显示已完成和已移出队列的主题。')
      .addToggle(toggle => toggle.setValue(this.plugin.settings.tree.show_completed).onChange(value => {
        this.plugin.settings.tree.show_completed = value;
        this.plugin.saveSettings();
        this.plugin._refreshTreeViews();
      }));
  }

  _paths(root) {
    const section = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(section).setName('路径').setHeading();
    const settings = this.plugin.settings.paths;
    const save = () => {
      this.plugin._invalidateIRCollection(true);
      return this.plugin.saveSettings();
    };
    const paths = [
      ['sources', '来源文件夹', '来源笔记与本地视频文件。'],
      ['extracts', '摘录文件夹', '作为独立阅读主题排期的段落。'],
      ['cards', '卡片文件夹', '供 Spaced Repetition 使用的 Markdown 卡片。'],
      ['attachments', '附件文件夹', '剪贴板图片与视觉学习素材。'],
      ['categories', '分类文件夹', '知识树分类笔记。'],
      ['dashboard', '总览笔记', '可选的会话快照与总览笔记路径。'],
      ['review_log', '复习日志', '记录已完成主题复习的 Markdown 表格。'],
    ];
    for (const [key, name, description] of paths) {
      new Setting(section).setName(name).setDesc(description)
        .addText(text => text
          .setPlaceholder(PATH_DEFAULTS[key])
          .setValue(settings[key] || PATH_DEFAULTS[key])
          .onChange(value => {
            settings[key] = value.trim() || PATH_DEFAULTS[key];
            save();
          }))
        .addExtraButton(button => button
          .setIcon('rotate-ccw')
          .setTooltip(`重置${name}`)
          .onClick(async () => {
            settings[key] = PATH_DEFAULTS[key];
            await save();
            this.display();
          }));
    }
  }

  _misc(root) {
    const section = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(section).setName('通用').setHeading();
    const settings = this.plugin.settings.misc;
    const save = () => this.plugin.saveSettings();

    new Setting(section)
      .setName('界面主题')
      .setDesc('控制学习面板、统一复习页、精简弹窗与阅读条的视觉风格，切换后立即生效。')
      .addDropdown(dropdown => {
        for (const [value, label] of Object.entries(UI_THEME_LABELS)) {
          dropdown.addOption(value, label);
        }
        const currentTheme = settings.ui_theme === 'paper-ink' ? 'paper-ink' : 'typora-github';
        dropdown.setValue(currentTheme).onChange(async value => {
          settings.ui_theme = value === 'paper-ink' ? 'paper-ink' : 'typora-github';
          await save();
          this.plugin.applyUiTheme?.(settings.ui_theme);
        });
      });

    new Setting(section)
      .setName('日期格式')
      .setDesc('用于排期字段、提示、检查点和复习日志。')
      .addDropdown(dropdown => {
        for (const format of dateCore.SUPPORTED_DATE_FORMATS) {
          dropdown.addOption(format, DATE_LABELS[format] || format);
        }
        dropdown.setValue(configuredDateFormat(this.plugin.settings)).onChange(async value => {
          const previous = configuredDateFormat(this.plugin.settings);
          if (previous === value) return;
          try {
            const changed = await this.plugin.migrateDateFormat(previous, value);
            settings.date_format = value;
            await save();
            new Notice(`日期格式已切换为 ${value}；迁移了 ${changed} 个已存日期。`);
          } catch (error) {
            new Notice(`日期迁移失败：${error.message}`);
          }
        });
      });

    new Setting(section)
      .setName('摘录高亮颜色')
      .setDesc('编辑视图与阅读视图中摘录片段和摘录笔记的强调色。')
      .addColorPicker(picker => picker
        .setValue(normalizeColor(settings.extract_highlight_color))
        .onChange(async value => {
          settings.extract_highlight_color = normalizeColor(value);
          await save();
          this.plugin._refreshExcerptViews();
        }))
      .addExtraButton(button => button
        .setIcon('rotate-ccw')
        .setTooltip('重置摘录高亮颜色')
        .onClick(async () => {
          settings.extract_highlight_color = DEFAULT_HIGHLIGHT;
          await save();
          this.plugin._refreshExcerptViews();
          this.display();
        }));

    new Setting(section)
      .setName('静默摘录（不弹窗）')
      .setDesc('开启后，PDF 选区摘录、剪贴摘录与时间戳摘录会在后台直接完成，仅显示轻提示，不弹出「是否打开」确认框也不自动跳转新标签页（类似 SuperMemo Alt+X）。默认关闭。')
      .addToggle(toggle => toggle.setValue(Boolean(settings.silent_extract)).onChange(value => {
        settings.silent_extract = value;
        save();
      }));

    new Setting(section)
      .setName('自动保存 PDF 阅读页码')
      .setDesc('在 Obsidian 原生 PDF 阅读器翻页时，后台防抖自动保存当前页码到来源笔记的 read_point（仅更新页码，不触发评阅或改动调度字段）。默认开启。')
      .addToggle(toggle => toggle.setValue(settings.auto_save_pdf_page !== false).onChange(value => {
        settings.auto_save_pdf_page = value;
        save();
      }));

    new Setting(section).setName('诊断').setHeading();
    new Setting(section)
      .setName('调试日志')
      .setDesc('把额外细节写入开发者控制台；日常使用请保持关闭。')
      .addToggle(toggle => toggle.setValue(settings.debug).onChange(value => {
        settings.debug = value;
        save();
      }));
  }

  _runSetupCheck() {
    const plugin = this.plugin;
    const issues = [];
    const notes = [];

    const cardRegistry = this._getCardRegistry();
    const activeCardScheduler = cardRegistry.getActive();
    if (activeCardScheduler?.id === 'builtin-fsrs' && activeCardScheduler.isReady()) {
      notes.push(`内置 FSRS 闪卡引擎（${activeCardScheduler.algorithmVersion}）已就绪（无需第三方 SR 插件）。`);
    } else if (!activeCardScheduler || !activeCardScheduler.isReady()) {
      issues.push('未检测到可用的 Spaced Repetition 插件；请先安装并启用，或切换至内置 FSRS 引擎。');
    } else {
      notes.push('Spaced Repetition 兼容模式已就绪。');
    }

    const folders = [
      ['sources', '来源文件夹'],
      ['extracts', '摘录文件夹'],
      ['cards', '卡片文件夹'],
      ['categories', '分类文件夹'],
    ];
    for (const [key, label] of folders) {
      const path = plugin.settings.paths?.[key];
      if (!path || !plugin.app.vault.getAbstractFileByPath(path)) {
        issues.push(`${label}不存在：${path || '(未设置)'}`);
      }
    }

    if (!dateCore.SUPPORTED_DATE_FORMATS.includes(configuredDateFormat(plugin.settings))) {
      issues.push('日期格式不在支持范围内。');
    }
    for (const [label, source] of [
      ['Q::A 正则', plugin.settings.inline_cards?.qa_regex],
      ['填空正则', plugin.settings.inline_cards?.cloze_regex],
    ]) {
      try {
        new RegExp(String(source || ''));
      } catch (error) {
        issues.push(`${label}无法编译：${error.message}`);
      }
    }

    const lines = ['MemoFlow 环境检查'];
    if (issues.length === 0) {
      lines.push('✅ 一切就绪。');
      lines.push(...notes);
    } else {
      lines.push('⚠️ 需要处理：');
      for (const issue of issues) lines.push(`- ${issue}`);
    }
    new Notice(lines.join('\n'), 10000);
  }
}

module.exports = { MemoFlowSettingTab, PATH_DEFAULTS };

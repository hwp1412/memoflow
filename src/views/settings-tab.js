'use strict';

const { PluginSettingTab, Setting, Notice } = require('obsidian');
const { createPluginUpdater, tryReloadPlugin } = require('../core/plugin-updater.js');
const { openHotkeySettings } = require('./hotkey-settings-link.js');

const PATH_DEFAULTS = {
  sources: 'Sources/Incremental Reading/Sources',
  extracts: 'Sources/Incremental Reading/Extracts',
  cards: 'Sources/Incremental Reading/Cards',
  attachments: 'Sources/Incremental Reading/Attachments',
  categories: 'Sources/Incremental Reading/Categories',
  dashboard: 'Sources/Incremental Reading/Incremental-Reading-Dashboard.md',
  review_log: 'Sources/Incremental Reading/Review Log.md',
};

const UI_THEME_LABELS = {
  'typora-github': '跟随主题（默认 · 简洁书桌风）',
  'paper-ink': '阅读字体模式（继承当前主题配色）',
};

class MemoFlowSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    this._studyFlow(containerEl);
    this._fsrsCards(containerEl);
    this._pathsAndTemplates(containerEl);
    this._integrationAndDiagnostics(containerEl);
    this._aboutAndMaintenance(containerEl);
  }

  _ensureSectionObj(key, defaults = {}) {
    if (!this.plugin.settings[key] || typeof this.plugin.settings[key] !== 'object') {
      this.plugin.settings[key] = { ...defaults };
    }
    return this.plugin.settings[key];
  }

  _numberSetting(section, name, description, target, key, { min, max, step = 'any' } = {}) {
    const save = () => this.plugin.saveSettings();
    new Setting(section).setName(name).setDesc(description).addText(text => {
      text.inputEl.type = 'number';
      text.inputEl.step = String(step);
      if (min != null) text.inputEl.min = String(min);
      if (max != null) text.inputEl.max = String(max);
      text.setValue(String(target[key])).onChange(value => {
        const trimmed = String(value ?? '').trim();
        const number = Number(trimmed);
        const valid = trimmed !== ''
          && Number.isFinite(number)
          && (step === 1 ? Number.isInteger(number) : true)
          && (min == null || number >= min)
          && (max == null || number <= max);
        text.inputEl.toggleClass('is-invalid', !valid);
        if (!valid) return;
        target[key] = number;
        save();
      });
    });
  }

  _studyFlow(root) {
    const section = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(section).setName('日常学习流').setHeading();
    const misc = this._ensureSectionObj('misc');
    const queue = this._ensureSectionObj('queue');
    if (misc.overload_threshold == null) misc.overload_threshold = 10;
    const save = () => this.plugin.saveSettings();

    new Setting(section)
      .setName('打开 Obsidian 时自动进入今日第 1 项')
      .setDesc('工作区就绪后自动构建今日队列并打开第 1 项；今日无待学项时静默跳过。默认关闭。')
      .addToggle(toggle => toggle.setValue(Boolean(misc.auto_start_on_open)).onChange(value => {
        misc.auto_start_on_open = value;
        save();
      }));

    new Setting(section)
      .setName('卡片与阅读混排')
      .setDesc('在每日学习流中穿插 FSRS 闪卡与阅读主题。')
      .addToggle(toggle => toggle.setValue(queue.mix_cards !== false).onChange(value => {
        queue.mix_cards = value;
        save();
      }));

    new Setting(section)
      .setName('混排比例')
      .setDesc('控制每日学习流中阅读主题与闪卡的穿插节奏。')
      .addDropdown(dropdown => dropdown
        .addOption('1:1', '均衡 1:1（默认）')
        .addOption('1:3', '卡片优先 1:3')
        .addOption('2:1', '阅读优先 2:1')
        .addOption('topics-first', '先阅读后卡片')
        .addOption('cards-first', '先卡片后阅读')
        .setValue(queue.topic_item_ratio || '1:1')
        .onChange(value => {
          queue.topic_item_ratio = value || '1:1';
          save();
        }));

    this._numberSetting(
      section,
      '过载阈值',
      '逾期阅读主题超过该数量时提示或触发过载延期（1–1000，默认 10）。',
      misc,
      'overload_threshold',
      { min: 1, max: 1000, step: 1 },
    );
  }

  _fsrsCards(root) {
    const section = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(section).setName('内置 FSRS 卡片').setHeading();
    const cards = this._ensureSectionObj('cards');
    if (cards.desired_retention == null) cards.desired_retention = 0.9;
    if (cards.leech_threshold == null) cards.leech_threshold = 8;

    this._numberSetting(
      section,
      '目标留存率（desired_retention）',
      '范围 0.70–0.97，默认 0.90。值越高复习间隔越短、记忆越牢。',
      cards,
      'desired_retention',
      { min: 0.7, max: 0.97, step: 0.01 },
    );

    this._numberSetting(
      section,
      '顽固错题阈值（leech_threshold）',
      '单张卡片累计遗忘达到该次数后标记为顽固错题并提示回溯父摘录（2–50，默认 8）。',
      cards,
      'leech_threshold',
      { min: 2, max: 50, step: 1 },
    );
  }

  _pathsAndTemplates(root) {
    const section = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(section).setName('目录与自定义模板').setHeading();
    const paths = this._ensureSectionObj('paths');
    const templates = this._ensureSectionObj('templates', { source: '', extract: '', card: '' });
    const savePaths = () => {
      this.plugin._invalidateIRCollection?.(true);
      return this.plugin.saveSettings();
    };
    const saveTemplates = () => this.plugin.saveSettings();

    const dirEntries = [
      ['sources', 'Sources 目录', '来源笔记默认存放目录。'],
      ['extracts', 'Extracts 目录', '摘录笔记默认存放目录。'],
      ['cards', 'Cards 目录', 'FSRS 闪卡笔记默认存放目录。'],
    ];
    for (const [key, name, desc] of dirEntries) {
      new Setting(section)
        .setName(name)
        .setDesc(desc)
        .addText(text => text
          .setPlaceholder(PATH_DEFAULTS[key])
          .setValue(paths[key] || PATH_DEFAULTS[key])
          .onChange(value => {
            paths[key] = value.trim() || PATH_DEFAULTS[key];
            savePaths();
          }))
        .addExtraButton(button => button
          .setIcon('rotate-ccw')
          .setTooltip(`重置${name}`)
          .onClick(async () => {
            paths[key] = PATH_DEFAULTS[key];
            await savePaths();
            this.display();
          }));
    }

    new Setting(section)
      .setName('自动纳入收件箱目录')
      .setDesc('填入 Vault 相对目录后，新建或移入该目录的 .md / .pdf 文件会自动加入学习队列；留空关闭，不移动原文件、不重复纳管。')
      .addText(text => text
        .setPlaceholder('Inbox/Reading')
        .setValue(paths.auto_admit_inbox || '')
        .onChange(value => {
          paths.auto_admit_inbox = value.trim();
          savePaths();
        }));

    const templateEntries = [
      ['source', 'Source Markdown 模板', '新建来源时的模板路径（Vault 相对路径，留空使用内置格式）。'],
      ['extract', 'Extract Markdown 模板', '新建摘录时的模板路径（Vault 相对路径，留空使用内置格式）。'],
      ['card', 'Card Markdown 模板', '新建卡片时的模板路径（Vault 相对路径，留空使用内置格式）。'],
    ];
    for (const [key, name, desc] of templateEntries) {
      new Setting(section)
        .setName(name)
        .setDesc(desc)
        .addText(text => text
          .setPlaceholder(`Templates/${key}.md`)
          .setValue(templates[key] || '')
          .onChange(value => {
            templates[key] = value.trim();
            saveTemplates();
          }));
    }
  }

  _integrationAndDiagnostics(root) {
    const section = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(section).setName('原生联动与诊断').setHeading();
    const misc = this._ensureSectionObj('misc');
    const save = () => this.plugin.saveSettings();

    new Setting(section)
      .setName('生成 Bases 预设视图')
      .setDesc('一键创建 .base 预设文件，通过 Obsidian 原生 Bases 管理优先级队列与顽固错题。')
      .addButton(button => button
        .setButtonText('一键生成 Bases 预设')
        .onClick(() => { void this.plugin.generateBasesPresetFiles?.(); }));

    new Setting(section)
      .setName('外观字体模式')
      .setDesc('切换界面字体风格（始终继承当前 Obsidian 主题配色）。')
      .addDropdown(dropdown => {
        for (const [value, label] of Object.entries(UI_THEME_LABELS)) {
          dropdown.addOption(value, label);
        }
        const currentTheme = misc.ui_theme === 'paper-ink' ? 'paper-ink' : 'typora-github';
        dropdown.setValue(currentTheme).onChange(async value => {
          misc.ui_theme = value === 'paper-ink' ? 'paper-ink' : 'typora-github';
          await save();
          this.plugin.applyUiTheme?.(misc.ui_theme);
        });
      });

    new Setting(section)
      .setName('隐藏笔记顶部的 mf_* 调度属性')
      .setDesc('在笔记顶部隐藏 MemoFlow 内部调度字段，让正文直接顶格；不影响普通属性，侧边栏「文件属性」面板仍可随时查看。')
      .addToggle(toggle => toggle
        .setValue(this.plugin.settings.hide_mf_properties_in_note !== false)
        .onChange(async value => {
          this.plugin.settings.hide_mf_properties_in_note = value;
          await save();
          this.plugin.applyMfPropertyVisibility?.();
        }));

    new Setting(section)
      .setName('状态诊断（重复 ID 与孤儿进度）')
      .setDesc('扫描全 Vault 的重复 mf_id 冲突与失效子卡孤儿进度，支持自动备份 data.json 后清理。')
      .addButton(button => button
        .setButtonText('打开状态诊断')
        .onClick(() => { void this.plugin.openStateDiagnostics?.(); }));

    new Setting(section)
      .setName('调试日志')
      .setDesc('将调试信息输出到开发者控制台，日常使用保持关闭。')
      .addToggle(toggle => toggle.setValue(Boolean(misc.debug)).onChange(value => {
        misc.debug = value;
        save();
      }));
  }
  _aboutAndMaintenance(root) {
    const section = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(section).setName('关于与维护').setHeading();
    const currentVersion = this.plugin.manifest?.version || '未知';
    new Setting(section)
      .setName('当前版本')
      .setDesc(`MemoFlow v${currentVersion} · 仅在点击「检查更新」后读取 GitHub Releases；不会在启动时自动检查或安装。`)
      .addButton(button => button
        .setButtonText('检查更新')
        .onClick(() => { void this._checkForPluginUpdate(button); }));

    new Setting(section)
      .setName('使用指南')
      .setDesc('查看 MemoFlow 完整工作流、功能图标说明与快捷键速查')
      .addButton(button => button
        .setButtonText('打开指南')
        .onClick(() => { this.plugin.openUserGuide(); }));

    new Setting(section)
      .setName('快捷键设置')
      .setDesc('为开始学习、选区摘录、一键挖空、Bases / 双链开刷等命令自定义快捷键')
      .addButton(button => button
        .setButtonText('前往快捷键设置')
        .onClick(() => { this._openHotkeySettings(); }));
  }

  _openHotkeySettings() {
    // Shared helper performs app.setting?.open?.() / app.setting?.openTabById?.('hotkeys')
    // and filters the hotkey search box; it shows a Notice when the API is unavailable.
    return openHotkeySettings(this.app);
  }

  async _checkForPluginUpdate(button) {
    if (this._pluginUpdateChecking) return null;
    this._pluginUpdateChecking = true;
    if (button?.setDisabled) button.setDisabled(true);
    try {
      const updater = createPluginUpdater({
        app: this.app,
        manifest: this.plugin.manifest || { id: 'memoflow', version: '0.0.0' },
      });
      const result = await updater.checkForUpdate();
      if (result.state === 'latest') {
        new Notice('已是最新版本');
        return result;
      }
      if (result.state === 'no-release') {
        new Notice('还没有可用的 MemoFlow Release。');
        return result;
      }
      if (result.state !== 'update') {
        new Notice(`检查更新失败：${result.message || '未知错误'}`);
        return result;
      }

      // Lazy-load the modal so settings-tab-only unit mocks (without Modal)
      // can still load and inspect the settings sections.
      const { MemoFlowUpdateModal } = require('./plugin-update-modal.js');
      const modal = new MemoFlowUpdateModal(this.app, {
        currentVersion: result.currentVersion,
        release: result.release,
        onConfirm: async () => {
          const update = await updater.installUpdate(result.release);
          if (!update.ok) {
            new Notice(`更新失败：${update.message || '未知错误'}`, 10000);
            return update;
          }
          new Notice(`更新成功：v${result.currentVersion} → v${result.latestVersion}`, 6000);
          const reloaded = await tryReloadPlugin(this.app, this.plugin.manifest?.id || 'memoflow');
          if (!reloaded) {
            new Notice('插件已更新，但自动重载失败。请手动重启 Obsidian 使新版本生效。', 10000);
          }
          return update;
        },
      });
      modal.open();
      return result;
    } catch (error) {
      console.error('[MemoFlow] manual update check failed', error);
      new Notice(`检查更新失败：${(error && error.message) || '未知错误'}`);
      return null;
    } finally {
      this._pluginUpdateChecking = false;
      if (button?.setDisabled) button.setDisabled(false);
    }
  }

}

module.exports = { MemoFlowSettingTab, PATH_DEFAULTS };

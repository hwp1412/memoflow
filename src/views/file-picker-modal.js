'use strict';

const { FuzzySuggestModal } = require('obsidian');

class MemoFlowFilePickerModal extends FuzzySuggestModal {
  constructor(app, { files = [], placeholder = '选择文件…', onChoose } = {}) {
    super(app);
    this.files = Array.isArray(files) ? files : [];
    this.onChoose = onChoose;
    this.setPlaceholder(placeholder);
  }

  getItems() {
    return this.files;
  }

  getItemText(file) {
    return file?.path || '';
  }

  onChooseItem(file) {
    this.onChoose?.(file);
  }
}

module.exports = { MemoFlowFilePickerModal };

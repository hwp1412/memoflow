'use strict';

const COMPACT_BREAKPOINT_PX = 640;

function isCompactViewport({ width = 1024, isMobile = false } = {}) {
  if (isMobile) return true;
  const w = Number(width);
  return Number.isFinite(w) && w > 0 && w <= COMPACT_BREAKPOINT_PX;
}

function formatMobilePdfTip({ hasVaultPath = false, hasExternalPath = false } = {}) {
  if (hasVaultPath) {
    return '移动端已支持 Vault 内 PDF 翻页与剪贴摘录；选区高亮建议在桌面端使用。';
  }
  if (hasExternalPath) {
    return '移动端仅支持 Vault 内 PDF。请将 PDF 放入 Vault 并设置 pdf_vault_path。';
  }
  return '请先为来源设置 Vault 内 PDF 路径（pdf_vault_path）。';
}

module.exports = {
  COMPACT_BREAKPOINT_PX,
  isCompactViewport,
  formatMobilePdfTip,
};

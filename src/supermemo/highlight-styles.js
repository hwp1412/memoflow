'use strict';

// Semantic & multi-color extract highlight presets and pure style/markup helpers.
//
// Keeps the existing `ir-excerpt-text` class on `<mark>` elements so quick-cloze
// and refine-editor sanitization remain 100% compatible.

const SAFE_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const SAFE_COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|hsla?\(\s*\d{1,3}\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\))$/;
const HIGHLIGHT_SPAN_RE = /<mark\b([^>]*)>([\s\S]*?)<\/mark>/gi;
const DATA_STYLE_ATTR_RE = /\bdata-mf-hl\s*=\s*["']([a-z][a-z0-9-]{0,31})["']/i;
const CLASS_STYLE_RE = /\bmf-hl-([a-z][a-z0-9-]{0,31})\b/i;

const DEFAULT_HIGHLIGHT_STYLE_ID = 'keypoint';

const BUILTIN_HIGHLIGHT_PRESETS = Object.freeze([
  Object.freeze({
    id: 'keypoint',
    label: '重点',
    shortLabel: '重',
    description: '核心论点、关键结论与高频复盘内容',
    lightBg: 'rgba(245, 197, 66, 0.34)',
    lightBorder: '#d49b1a',
    lightFg: 'inherit',
    darkBg: 'rgba(245, 197, 66, 0.24)',
    darkBorder: '#f0c24b',
    darkFg: 'inherit',
    defaultRole: null,
  }),
  Object.freeze({
    id: 'question',
    label: '疑问',
    shortLabel: '疑',
    description: '尚未理解、待查证或需要追问的片段',
    lightBg: 'rgba(79, 156, 249, 0.24)',
    lightBorder: '#2f7de1',
    lightFg: 'inherit',
    darkBg: 'rgba(79, 156, 249, 0.22)',
    darkBorder: '#6eb0ff',
    darkFg: 'inherit',
    defaultRole: 'task',
  }),
  Object.freeze({
    id: 'definition',
    label: '定义',
    shortLabel: '定',
    description: '概念界定、公式定理与术语解释',
    lightBg: 'rgba(56, 178, 122, 0.24)',
    lightBorder: '#248f5c',
    lightFg: 'inherit',
    darkBg: 'rgba(56, 178, 122, 0.22)',
    darkBorder: '#52c991',
    darkFg: 'inherit',
    defaultRole: null,
  }),
  Object.freeze({
    id: 'to-card',
    label: '待制卡',
    shortLabel: '卡',
    description: '适合拆解为 Cloze 或问答记忆卡的知识点',
    lightBg: 'rgba(155, 107, 235, 0.24)',
    lightBorder: '#7c4dcc',
    lightFg: 'inherit',
    darkBg: 'rgba(155, 107, 235, 0.26)',
    darkBorder: '#b794f4',
    darkFg: 'inherit',
    defaultRole: null,
  }),
  Object.freeze({
    id: 'quote',
    label: '引文',
    shortLabel: '引',
    description: '值得保留原话的经典表述或案例摘录',
    lightBg: 'rgba(235, 118, 146, 0.24)',
    lightBorder: '#c84b6b',
    lightFg: 'inherit',
    darkBg: 'rgba(235, 118, 146, 0.22)',
    darkBorder: '#f28ca5',
    darkFg: 'inherit',
    defaultRole: null,
  }),
  Object.freeze({
    id: 'warning',
    label: '易错',
    shortLabel: '警',
    description: '反直觉陷阱、边界条件或常见误区',
    lightBg: 'rgba(235, 106, 74, 0.24)',
    lightBorder: '#cc4425',
    lightFg: 'inherit',
    darkBg: 'rgba(235, 106, 74, 0.24)',
    darkBorder: '#f28266',
    darkFg: 'inherit',
    defaultRole: null,
  }),
]);

function isSafeColorToken(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed === 'inherit' || trimmed === 'transparent' || trimmed === 'currentColor') return true;
  return SAFE_COLOR_RE.test(trimmed);
}

function validatePreset(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'E_PRESET_OBJECT', message: '高亮样式预设必须为对象。' };
  }
  const id = String(raw.id || '').trim().toLowerCase();
  if (!SAFE_ID_RE.test(id)) {
    return {
      ok: false,
      code: 'E_PRESET_ID_INVALID',
      message: '高亮样式 ID 必须以小写字母开头，仅包含小写字母、数字和连字符（最多 32 字符）。',
    };
  }
  const label = String(raw.label || '').trim();
  if (!label || label.length > 32) {
    return { ok: false, code: 'E_PRESET_LABEL_INVALID', message: '高亮样式名称不能为空且不超过 32 字符。' };
  }
  const lightBg = String(raw.lightBg || '').trim();
  const lightBorder = String(raw.lightBorder || lightBg).trim();
  const lightFg = String(raw.lightFg || 'inherit').trim();
  const darkBg = String(raw.darkBg || lightBg).trim();
  const darkBorder = String(raw.darkBorder || lightBorder).trim();
  const darkFg = String(raw.darkFg || lightFg).trim();

  for (const [field, color] of [
    ['lightBg', lightBg],
    ['lightBorder', lightBorder],
    ['lightFg', lightFg],
    ['darkBg', darkBg],
    ['darkBorder', darkBorder],
    ['darkFg', darkFg],
  ]) {
    if (!isSafeColorToken(color)) {
      return {
        ok: false,
        code: 'E_PRESET_COLOR_INVALID',
        message: `高亮样式字段 ${field} 包含不合法的颜色值：${color}`,
      };
    }
  }

  return {
    ok: true,
    preset: Object.freeze({
      id,
      label,
      shortLabel: String(raw.shortLabel || label.slice(0, 1)).trim().slice(0, 4) || label.slice(0, 1),
      description: String(raw.description || '').trim().slice(0, 120),
      lightBg,
      lightBorder,
      lightFg,
      darkBg,
      darkBorder,
      darkFg,
      defaultRole: raw.defaultRole === 'task' ? 'task' : null,
    }),
  };
}

function listHighlightPresets(customPresets = []) {
  const byId = new Map();
  for (const preset of BUILTIN_HIGHLIGHT_PRESETS) {
    byId.set(preset.id, preset);
  }
  if (Array.isArray(customPresets)) {
    for (const raw of customPresets) {
      const checked = validatePreset(raw);
      if (checked.ok) {
        byId.set(checked.preset.id, checked.preset);
      }
    }
  }
  return Array.from(byId.values());
}

function resolveHighlightPreset(styleId, customPresets = []) {
  const presets = listHighlightPresets(customPresets);
  const needle = String(styleId || '').trim().toLowerCase();
  if (!needle) {
    return presets.find(p => p.id === DEFAULT_HIGHLIGHT_STYLE_ID) || presets[0];
  }
  return presets.find(p => p.id === needle) || null;
}

function wrapHighlightMarkup(text, styleId = DEFAULT_HIGHLIGHT_STYLE_ID, { customPresets = [], preserveExisting = false } = {}) {
  const raw = String(text == null ? '' : text);
  if (!raw.trim()) {
    return { ok: false, code: 'E_EMPTY_TEXT', message: '无法为空白文本生成高亮标记。' };
  }
  const preset = resolveHighlightPreset(styleId, customPresets);
  if (!preset) {
    return { ok: false, code: 'E_UNKNOWN_STYLE', message: `未找到高亮样式预设：${styleId}` };
  }
  const inner = preserveExisting ? raw : stripHighlightMarkup(raw);
  const markup = `<mark class="ir-excerpt-text mf-hl-${preset.id}" data-mf-hl="${preset.id}">${inner}</mark>`;
  return {
    ok: true,
    styleId: preset.id,
    preset,
    markup,
    frontmatterMeta: buildHighlightFrontmatterMeta(preset.id),
  };
}

function stripHighlightMarkup(text) {
  return String(text == null ? '' : text).replace(HIGHLIGHT_SPAN_RE, '$2');
}

function parseHighlightSpans(text, { styleId = null } = {}) {
  const source = String(text == null ? '' : text);
  const filterId = styleId ? String(styleId).trim().toLowerCase() : null;
  const spans = [];
  HIGHLIGHT_SPAN_RE.lastIndex = 0;
  let match;
  while ((match = HIGHLIGHT_SPAN_RE.exec(source))) {
    const attrs = match[1] || '';
    const innerText = match[2] || '';
    const dataMatch = DATA_STYLE_ATTR_RE.exec(attrs);
    const classMatch = CLASS_STYLE_RE.exec(attrs);
    const detectedId = (dataMatch && dataMatch[1])
      || (classMatch && classMatch[1])
      || DEFAULT_HIGHLIGHT_STYLE_ID;
    const normalizedId = detectedId.toLowerCase();
    if (filterId && normalizedId !== filterId) continue;
    spans.push({
      styleId: normalizedId,
      text: innerText,
      start: match.index,
      end: match.index + match[0].length,
      raw: match[0],
    });
  }
  return spans;
}

function buildHighlightFrontmatterMeta(styleId = DEFAULT_HIGHLIGHT_STYLE_ID, customPresets = []) {
  const preset = resolveHighlightPreset(styleId, customPresets);
  if (!preset) return null;
  return { mf_highlight_style: preset.id };
}

function buildHighlightStyleCss(customPresets = [], { scopeSelector = '' } = {}) {
  const presets = listHighlightPresets(customPresets);
  const prefix = scopeSelector ? `${String(scopeSelector).trim()} ` : '';
  const rootVars = [];
  const darkVars = [];
  const rules = [];

  for (const preset of presets) {
    rootVars.push(
      `  --mf-hl-${preset.id}-bg: ${preset.lightBg};`,
      `  --mf-hl-${preset.id}-border: ${preset.lightBorder};`,
      `  --mf-hl-${preset.id}-fg: ${preset.lightFg};`,
    );
    darkVars.push(
      `  --mf-hl-${preset.id}-bg: ${preset.darkBg};`,
      `  --mf-hl-${preset.id}-border: ${preset.darkBorder};`,
      `  --mf-hl-${preset.id}-fg: ${preset.darkFg};`,
    );
    rules.push(
      `${prefix}mark.mf-hl-${preset.id}, ${prefix}mark[data-mf-hl="${preset.id}"] {\n`
      + `  background-color: var(--mf-hl-${preset.id}-bg);\n`
      + `  border-bottom: 2px solid var(--mf-hl-${preset.id}-border);\n`
      + `  color: var(--mf-hl-${preset.id}-fg);\n`
      + '  border-radius: 2px;\n'
      + '  padding: 0 2px;\n'
      + '}',
    );
  }

  return [
    '/* MemoFlow Semantic Highlight Presets (generated) */',
    ':root {',
    ...rootVars,
    '}',
    '.theme-dark {',
    ...darkVars,
    '}',
    ...rules,
  ].join('\n');
}

module.exports = {
  DEFAULT_HIGHLIGHT_STYLE_ID,
  BUILTIN_HIGHLIGHT_PRESETS,
  isSafeColorToken,
  validatePreset,
  listHighlightPresets,
  resolveHighlightPreset,
  wrapHighlightMarkup,
  stripHighlightMarkup,
  parseHighlightSpans,
  buildHighlightFrontmatterMeta,
  buildHighlightStyleCss,
};

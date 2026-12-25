'use strict';

// Step 3.3: user Markdown template merge.
// Template files may define custom properties and a custom body. Required
// properties (type, source/parent links, scheduling fields, mf_id, ...) always
// come from the system-generated base content and are never overridden by a
// template. Custom template properties that do not collide are kept verbatim.

const TEMPLATE_KINDS = Object.freeze(['source', 'extract', 'card']);

function templatePathFromSettings(settings, kind) {
  const value = settings && settings.templates ? settings.templates[kind] : '';
  return typeof value === 'string' ? value.trim() : '';
}

function renderTemplateVariables(text, variables = {}) {
  const map = new Map();
  for (const [key, value] of Object.entries(variables || {})) {
    map.set(String(key).toLowerCase(), value == null ? '' : String(value));
  }
  return String(text == null ? '' : text).replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (match, key) => {
    const lookup = String(key).toLowerCase();
    return map.has(lookup) ? map.get(lookup) : match;
  });
}

function splitMarkdown(content) {
  const text = String(content == null ? '' : content).replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  if (lines[0] !== undefined && lines[0].trim() === '---') {
    let end = -1;
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i].trim() === '---') { end = i; break; }
    }
    if (end > 0) {
      return {
        hasFrontmatter: true,
        frontmatterLines: lines.slice(1, end),
        body: lines.slice(end + 1).join('\n'),
      };
    }
  }
  return { hasFrontmatter: false, frontmatterLines: [], body: text };
}

function splitFrontmatterBlocks(frontmatterLines) {
  const blocks = [];
  let current = null;
  for (const line of frontmatterLines) {
    const match = /^([A-Za-z0-9_-]+)\s*:/.exec(line);
    if (match && !/^\s/.test(line)) {
      if (current) blocks.push(current);
      current = { key: match[1], lines: [line] };
    } else if (current) {
      current.lines.push(line);
    } else {
      blocks.push({ key: null, lines: [line] });
    }
  }
  if (current) blocks.push(current);
  return blocks;
}

function mergeTemplateContent(templateText, baseContent, { variables = {} } = {}) {
  if (typeof templateText !== 'string' || !templateText.trim()) return baseContent;
  const rendered = renderTemplateVariables(templateText, variables);
  const base = splitMarkdown(baseContent);
  if (!base.hasFrontmatter) return baseContent;
  const template = splitMarkdown(rendered);
  const baseBlocks = splitFrontmatterBlocks(base.frontmatterLines);
  const templateBlocks = template.hasFrontmatter ? splitFrontmatterBlocks(template.frontmatterLines) : [];
  const baseKeys = new Set(baseBlocks.map(block => block.key).filter(Boolean));
  const seenCustomKeys = new Set();
  const merged = [];
  for (const block of templateBlocks) {
    if (block.key == null) { merged.push(...block.lines); continue; }
    if (baseKeys.has(block.key)) continue; // required/base property wins
    if (seenCustomKeys.has(block.key)) continue; // keep first template declaration
    seenCustomKeys.add(block.key);
    merged.push(...block.lines);
  }
  for (const block of baseBlocks) merged.push(...block.lines);
  let body = template.hasFrontmatter ? template.body : rendered;
  if (!String(body || '').trim()) body = base.body;
  return `---\n${merged.join('\n')}\n---\n${body}`;
}

module.exports = {
  TEMPLATE_KINDS,
  templatePathFromSettings,
  renderTemplateVariables,
  splitMarkdown,
  splitFrontmatterBlocks,
  mergeTemplateContent,
};

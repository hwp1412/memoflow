'use strict';

// Minimal, format-preserving frontmatter merge for migration (PR-08 + ARCH-01).
//
// Only approved keys are updated; existing order, unknown fields, comments,
// indented/list YAML blocks (such as `tags:\n  - ...`) and the body are preserved
// verbatim. LF and CRLF are handled separately, a UTF-8 BOM is kept, and files
// without a closed YAML block are refused instead of guessing.
//
// Strict add-only semantics are enforced: existing top-level keys (plain, quoted,
// or structured/nested) are NEVER overwritten during migration.

const { fail } = require('./errors.js');

function serializeValue(value) {
  if (value === null) return 'null';
  return String(value);
}

function detectNewline(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

// Strict, read-only frontmatter inspection used for add-only migration checks.
// Mirrors obsidian-process-storage.js's `allowNestedBlocks` strategy:
// indented continuation lines belong to the previous top-level key, which is
// marked read-only/structured and preserved byte-for-byte.
function parseFrontmatter(content, { allowNestedBlocks = true } = {}) {
  if (typeof content !== 'string') {
    fail('E_CONTENT_INVALID', 'file content must be a string', { field: 'content' });
  }
  let text = content;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (text.includes('\uFFFD')) {
    fail('E_ENCODING_UNSUPPORTED', 'replacement characters prevent a safe frontmatter check');
  }
  const newline = detectNewline(text);
  const lines = text.split(newline);
  if (lines.length === 0 || lines[0].trim() !== '---') {
    fail('E_FRONTMATTER_MISSING', 'migration requires a YAML frontmatter block');
  }
  let end = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === '---') {
      end = index;
      break;
    }
  }
  if (end < 0) fail('E_FRONTMATTER_UNCLOSED', 'the YAML frontmatter block is not closed');

  const keys = new Map();
  const structuredKeys = new Set();
  const duplicates = new Set();
  let lastKey = null;

  for (let index = 1; index < end; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#')) continue;
    if (/^\s+/.test(line)) {
      if (!allowNestedBlocks) {
        fail('E_FRONTMATTER_UNSUPPORTED_STRUCTURE', 'nested or indented frontmatter is not safe to migrate');
      }
      if (lastKey == null) {
        fail('E_FRONTMATTER_UNSUPPORTED_STRUCTURE', 'indented YAML without a parent key is not safe to migrate');
      }
      structuredKeys.add(lastKey);
      continue;
    }
    // Quoted and plain keys are the same semantic key for add-only checks.
    const quoted = line.match(/^(['"])([A-Za-z0-9_-]+)\1\s*:/);
    const plain = line.match(/^([A-Za-z0-9_-]+)\s*:/);
    let key = null;
    if (quoted) key = quoted[2];
    else if (plain) key = plain[1];
    if (!key) {
      fail('E_FRONTMATTER_UNSUPPORTED_STRUCTURE', `unsupported frontmatter line: ${trimmed.slice(0, 40)}`);
    }
    if (keys.has(key)) duplicates.add(key);
    keys.set(key, (keys.get(key) || 0) + 1);
    lastKey = key;
  }
  if (duplicates.size > 0) {
    fail('E_FRONTMATTER_DUPLICATE_KEY', `duplicate frontmatter keys: ${[...duplicates].join(', ')}`);
  }
  return { keys, structuredKeys, newline, hasFrontmatter: true };
}

function mergeFrontmatter(content, fields, { allowNestedBlocks = true } = {}) {
  if (typeof content !== 'string') {
    fail('E_CONTENT_INVALID', 'file content must be a string', { field: 'content' });
  }
  let bom = '';
  let text = content;
  if (text.charCodeAt(0) === 0xfeff) {
    bom = '\uFEFF';
    text = text.slice(1);
  }
  if (text.includes('\uFFFD')) {
    fail('E_ENCODING_UNSUPPORTED', 'the content contains replacement characters; exact byte recovery cannot be guaranteed');
  }

  const newline = detectNewline(text);
  const lines = text.split(newline);
  if (lines.length === 0 || lines[0].trim() !== '---') {
    fail('E_FRONTMATTER_MISSING', 'migration requires a YAML frontmatter block; no header was inserted');
  }
  let end = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === '---') {
      end = index;
      break;
    }
  }
  if (end < 0) {
    fail('E_FRONTMATTER_UNCLOSED', 'the YAML frontmatter block is not closed');
  }

  // Detect structured (indented/list) top-level keys so they are never overwritten.
  const structuredKeys = new Set();
  let lastKey = null;
  for (let index = 1; index < end; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^\s+/.test(line)) {
      if (!allowNestedBlocks) {
        fail('E_FRONTMATTER_UNSUPPORTED_STRUCTURE', 'nested or indented frontmatter is not safe to migrate');
      }
      if (lastKey != null) structuredKeys.add(lastKey);
      continue;
    }
    const quoted = line.match(/^(['"])([A-Za-z0-9_-]+)\1\s*:/);
    const plain = line.match(/^([A-Za-z0-9_-]+)\s*:/);
    lastKey = quoted ? quoted[2] : (plain ? plain[1] : null);
  }

  for (const key of Object.keys(fields || {})) {
    if (structuredKeys.has(key)) {
      fail('E_FRONTMATTER_UNSUPPORTED_STRUCTURE', `cannot overwrite structured/nested frontmatter key: ${key}`);
    }
  }

  const frontmatter = lines.slice(1, end);
  const rendered = new Map(Object.entries(fields || {}).map(([key, value]) => [key, `${key}: ${serializeValue(value)}`]));
  const applied = new Set();
  const next = frontmatter.map(line => {
    const match = line.match(/^([A-Za-z0-9_-]+)\s*:/);
    if (!match || !rendered.has(match[1])) return line;
    applied.add(match[1]);
    return rendered.get(match[1]);
  });
  for (const [key, line] of rendered) {
    if (!applied.has(key)) next.push(line);
  }

  return bom + ['---', ...next, ...lines.slice(end)].join(newline);
}

// Migration is add-only: a field the plan wants to add must not already exist.
function assertAddOnly(content, fields, options = {}) {
  const parsed = parseFrontmatter(content, options);
  const present = Object.keys(fields || {}).filter(key => parsed.keys.has(key));
  if (present.length > 0) {
    fail('E_FIELD_ALREADY_PRESENT', `frontmatter already contains: ${present.join(', ')}; migration refuses to overwrite`, {
      fields: present,
    });
  }
  return parsed;
}

function hasClosedFrontmatter(content) {
  try {
    mergeFrontmatter(content, {});
    return true;
  } catch (error) {
    return !(error && (error.code === 'E_FRONTMATTER_MISSING' || error.code === 'E_FRONTMATTER_UNCLOSED' || error.code === 'E_ENCODING_UNSUPPORTED'));
  }
}

module.exports = { mergeFrontmatter, parseFrontmatter, assertAddOnly, hasClosedFrontmatter };

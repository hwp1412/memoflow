'use strict';

// Pure-ish helpers behind 「学习当前 Bases 视图」. They are deliberately
// independent from Obsidian's private Bases classes: read known result shapes
// first, then fall back to the rendered row links in order.

const LEARNABLE_TYPES = new Set(['source', 'extract', 'card']);

function asList(value) {
  if (value == null) return null;
  if (Array.isArray(value)) return value;
  if (value instanceof Map) return [...value.values()];
  if (value instanceof Set) return [...value];
  if (typeof value === 'object') {
    if (Array.isArray(value.data)) return value.data;
    if (Array.isArray(value.results)) return value.results;
    if (Array.isArray(value.rows)) return value.rows;
    if (typeof value.length === 'number') {
      try { return Array.from(value); } catch { return null; }
    }
  }
  return null;
}

function pathCandidatesFromEntry(entry) {
  if (typeof entry === 'string') return [entry];
  if (!entry || typeof entry !== 'object') return [];
  const out = [];
  const push = value => { if (typeof value === 'string' && value.trim()) out.push(value); };
  push(entry.file?.path);
  push(entry.file?.file?.path);
  push(entry.path);
  push(entry.filePath);
  if (typeof entry.file === 'string') push(entry.file);
  push(entry.note?.path);
  push(entry.entry?.file?.path);
  return out;
}

function collectResultPaths(entries, out, depth = 0) {
  if (entries == null || depth > 8) return;
  const list = asList(entries);
  if (list) {
    for (const item of list) collectResultPaths(item, out, depth + 1);
    return;
  }
  if (typeof entries !== 'object') return;
  for (const candidate of pathCandidatesFromEntry(entries)) out.push(candidate);
  // Query results may be grouped ({ data: [{ entries: [...] }] }) or a Map;
  // recurse only through known container keys to preserve the view's order.
  for (const key of ['data', 'results', 'rows', 'entries', 'items', 'values', 'groupedData', 'groups', 'children']) {
    if (entries[key] != null) collectResultPaths(entries[key], out, depth + 1);
  }
}

function normalizeExtractedPath(value) {
  let s = String(value == null ? '' : value).trim();
  if (!s) return '';
  s = s.replace(/^\[\[|\]\]$/g, '').split('|')[0].split('#')[0].trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/g, '');
  return s;
}

function resolveLinkPath(app, href, baseFilePath) {
  let raw = normalizeExtractedPath(href);
  if (!raw) return '';
  let dest = null;
  try {
    if (typeof app?.metadataCache?.getFirstLinkpathDest === 'function') {
      dest = app.metadataCache.getFirstLinkpathDest(raw, baseFilePath || '');
    }
  } catch { dest = null; }
  const resolved = typeof dest === 'string' ? dest : (dest?.path || dest?.file?.path || '');
  if (resolved) return normalizeExtractedPath(resolved);
  if (/\.md$/i.test(raw)) {
    let exists = null;
    try { exists = app?.vault?.getAbstractFileByPath?.(raw) || null; } catch { exists = null; }
    if (exists) return normalizeExtractedPath(exists.path || raw);
  }
  return '';
}

function domPathCandidates(view, app) {
  const contentEl = view?.contentEl;
  if (!contentEl || typeof contentEl.querySelectorAll !== 'function') return [];
  let nodes = [];
  try {
    nodes = Array.from(contentEl.querySelectorAll('[data-path], a.internal-link[data-href]'));
  } catch { nodes = []; }
  if (!nodes.length) {
    try { nodes = Array.from(contentEl.querySelectorAll('[data-path]')); } catch { nodes = []; }
    try { nodes = nodes.concat(Array.from(contentEl.querySelectorAll('a.internal-link[data-href]'))); } catch { /* ignore */ }
  }
  const baseFilePath = view?.file?.path || view?.filePath || '';
  const paths = [];
  for (const node of nodes) {
    const href = node?.getAttribute?.('data-path')
      || node?.getAttribute?.('data-href')
      || node?.dataset?.path
      || node?.dataset?.href
      || '';
    if (!href) continue;
    const resolved = resolveLinkPath(app, href, baseFilePath);
    if (resolved) paths.push(resolved);
  }
  return paths;
}

function getFrontmatter(app, path) {
  let file = null;
  try { file = app?.vault?.getAbstractFileByPath?.(path) || null; } catch { file = null; }
  const attempts = [];
  if (file) attempts.push(file);
  attempts.push(path);
  for (const value of attempts) {
    try {
      const cache = app?.metadataCache?.getFileCache?.(value);
      if (cache?.frontmatter) return cache.frontmatter;
    } catch { /* try the next lookup form */ }
  }
  return null;
}

function isLearnableMemoFlowPath(app, path) {
  if (!path || !/\.md$/i.test(path)) return false;
  const fm = getFrontmatter(app, path);
  if (!fm || !LEARNABLE_TYPES.has(fm.type)) return false;
  return fm.status !== 'dismissed';
}

function extractPathsFromBaseView(view, app) {
  if (!view) return [];
  const resultCandidates = [
    view?.controller?.results,
    view?.queryController?.results,
    view?.data?.data,
    view?.results,
    view?.data?.results,
    view?.controller?.data,
    view?.queryController?.data,
  ];
  let candidates = [];
  for (const candidate of resultCandidates) {
    const entries = asList(candidate);
    if (!entries) continue;
    const collected = [];
    collectResultPaths(entries, collected);
    if (collected.length) { candidates = collected; break; }
  }
  if (!candidates.length) candidates = domPathCandidates(view, app);
  const seen = new Set();
  const paths = [];
  for (const raw of candidates) {
    const path = normalizeExtractedPath(raw);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    if (!isLearnableMemoFlowPath(app, path)) continue;
    paths.push(path);
  }
  return paths;
}

module.exports = { extractPathsFromBaseView, isLearnableMemoFlowPath };

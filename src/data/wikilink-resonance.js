'use strict';

// Read-only helpers for cross-book wikilink resonances and double-link study.
// Both functions work on Obsidian's metadataCache.resolvedLinks and MemoFlow's
// getIRRows() array, so they stay pure and easy to unit test.

const STUDY_TYPES = new Set(['source', 'extract', 'card']);
const DEFAULT_MAX_ITEMS = 5;

function rowPath(row) {
  return row?.tfile?.path || row?.file?.path || row?.path || '';
}

function rowFrontmatter(row) {
  return row?.fm || row?.frontmatter || {};
}

function rowTitle(row, fallbackPath = rowPath(row)) {
  const tfile = row?.tfile || row?.file;
  return row?.title || rowFrontmatter(row).title || tfile?.basename
    || String(fallbackPath || '').split('/').pop().replace(/\.md$/i, '')
    || String(fallbackPath || '');
}

function isActiveStudyRow(row) {
  const fm = rowFrontmatter(row);
  return STUDY_TYPES.has(fm.type) && fm.status !== 'dismissed';
}

function normalizeLinkText(value) {
  return String(value == null ? '' : value)
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .toLowerCase();
}

function linkValues(value) {
  const out = [];
  const visit = raw => {
    if (raw == null) return;
    if (Array.isArray(raw)) { for (const item of raw) visit(item); return; }
    const text = String(raw);
    const bracketed = text.match(/\[\[([^\[\]]+)\]\]/g);
    if (bracketed && bracketed.length) {
      for (const match of bracketed) visit(match.slice(2, -2));
      return;
    }
    const target = text.split('|')[0].split('#')[0];
    const clean = normalizeLinkText(target);
    if (clean) out.push(clean);
  };
  visit(value);
  return out;
}

function linkMatchesPath(link, targetPath) {
  const linkNorm = normalizeLinkText(link);
  const pathNorm = normalizeLinkText(targetPath);
  if (!linkNorm || !pathNorm) return false;
  const noExt = pathNorm.replace(/\.md$/i, '');
  const base = noExt.split('/').pop();
  return linkNorm === pathNorm || linkNorm === noExt || linkNorm === base;
}

function sourceIdentityTokens(row) {
  const fm = rowFrontmatter(row);
  const tokens = new Set();
  const add = (prefix, value) => {
    const clean = String(value == null ? '' : value).trim().toLowerCase();
    if (clean && clean !== 'null' && clean !== 'undefined') tokens.add(`${prefix}:${clean}`);
  };
  add('id', fm.mf_root_id);
  add('id', fm.mf_id);
  for (const link of linkValues(fm.source)) {
    const normalized = normalizeLinkText(link);
    if (!normalized) continue;
    tokens.add(`link:${normalized}`);
    tokens.add(`name:${normalized.split('/').pop().replace(/\.md$/i, '')}`);
  }
  if (fm.type === 'source') {
    const pathNorm = normalizeLinkText(rowPath(row));
    if (pathNorm) {
      tokens.add(`path:${pathNorm}`);
      tokens.add(`name:${pathNorm.split('/').pop().replace(/\.md$/i, '')}`);
    }
  }
  return tokens;
}

function isCrossSource(currentRow, candidateRow) {
  const a = sourceIdentityTokens(currentRow);
  const b = sourceIdentityTokens(candidateRow);
  if (!a.size || !b.size) return false;
  for (const token of a) if (b.has(token)) return false;
  return true;
}

function conceptName(targetPath) {
  return String(targetPath || '').split('/').pop().replace(/\.md$/i, '') || String(targetPath || '');
}

function normalizedResolvedEntries(resolvedLinks) {
  if (!resolvedLinks) return [];
  if (typeof resolvedLinks.entries === 'function' && !Array.isArray(resolvedLinks)) return [...resolvedLinks.entries()];
  return Object.entries(resolvedLinks);
}

function linksMapFor(resolvedLinks, filePath) {
  if (!resolvedLinks || !filePath) return {};
  if (typeof resolvedLinks.get === 'function') return resolvedLinks.get(filePath) || {};
  if (resolvedLinks[filePath]) return resolvedLinks[filePath];
  const lower = String(filePath).toLowerCase();
  for (const key of Object.keys(resolvedLinks)) {
    if (key.toLowerCase() === lower) return resolvedLinks[key] || {};
  }
  return {};
}

function findCrossBookResonances({ filePath, resolvedLinks, rows, maxItems = DEFAULT_MAX_ITEMS } = {}) {
  if (!filePath || !resolvedLinks) return [];
  const rowList = Array.isArray(rows) ? rows : [];
  const rowsByPath = new Map();
  for (const row of rowList) {
    const p = rowPath(row).toLowerCase();
    if (p && !rowsByPath.has(p)) rowsByPath.set(p, row);
  }
  const currentRow = rowsByPath.get(String(filePath).toLowerCase()) || null;
  const currentFm = rowFrontmatter(currentRow);
  if (currentRow && currentFm.type !== 'extract' && currentFm.type !== 'card') return [];
  const blockedLinks = [...linkValues(currentFm.source), ...linkValues(currentFm.parent)];
  const currentOutlinks = Object.keys(linksMapFor(resolvedLinks, filePath));
  const sharedTargets = currentOutlinks.filter(target => {
    if (typeof target !== 'string' || !/\.md$/i.test(target)) return false;
    if (target.toLowerCase() === String(filePath).toLowerCase()) return false;
    if (blockedLinks.some(link => linkMatchesPath(link, target))) return false;
    return true;
  });
  if (!sharedTargets.length) return [];

  const candidates = new Map();
  let order = 0;
  for (const [candidatePath, links] of normalizedResolvedEntries(resolvedLinks)) {
    if (String(candidatePath).toLowerCase() === String(filePath).toLowerCase()) continue;
    const row = rowsByPath.get(String(candidatePath).toLowerCase());
    if (!row || !isActiveStudyRow(row)) continue;
    const targetKeys = Object.keys(links || {});
    if (!targetKeys.length) continue;
    const targetSet = new Set(targetKeys);
    const shared = sharedTargets.find(target => targetSet.has(target));
    if (!shared) continue;
    const path = rowPath(row) || candidatePath;
    const key = String(path).toLowerCase();
    if (candidates.has(key)) continue;
    candidates.set(key, {
      path,
      title: rowTitle(row, path),
      sharedConcept: conceptName(shared),
      crossSource: isCrossSource(currentRow, row),
      _order: order++,
    });
  }
  const limit = Number.isFinite(Number(maxItems)) && Number(maxItems) >= 0 ? Math.floor(Number(maxItems)) : DEFAULT_MAX_ITEMS;
  return [...candidates.values()]
    .sort((a, b) => (Number(b.crossSource) - Number(a.crossSource)) || (a._order - b._order))
    .slice(0, limit)
    .map(item => ({ path: item.path, title: item.title, sharedConcept: item.sharedConcept, crossSource: item.crossSource }));
}

function collectLinkedStudyPaths({ targetPath, resolvedLinks, rows } = {}) {
  if (!targetPath || !resolvedLinks) return [];
  const rowList = Array.isArray(rows) ? rows : [];
  const rowsByPath = new Map();
  for (const row of rowList) {
    const p = rowPath(row).toLowerCase();
    if (p && !rowsByPath.has(p)) rowsByPath.set(p, row);
  }
  const targetLower = String(targetPath).toLowerCase();
  const candidates = new Set();
  for (const [fromPath, links] of normalizedResolvedEntries(resolvedLinks)) {
    if (String(fromPath).toLowerCase() === targetLower) continue;
    if (links && Object.keys(links).some(key => key.toLowerCase() === targetLower)) candidates.add(fromPath);
  }
  for (const outPath of Object.keys(linksMapFor(resolvedLinks, targetPath))) {
    if (String(outPath).toLowerCase() !== targetLower) candidates.add(outPath);
  }

  let order = 0;
  const ranked = [];
  for (const candidatePath of candidates) {
    const row = rowsByPath.get(String(candidatePath).toLowerCase());
    if (!row || !isActiveStudyRow(row)) continue;
    const rawPriority = Number(rowFrontmatter(row).priority);
    ranked.push({
      path: rowPath(row) || candidatePath,
      priority: Number.isFinite(rawPriority) ? rawPriority : Number.POSITIVE_INFINITY,
      order: order++,
    });
  }
  ranked.sort((a, b) => (a.priority - b.priority) || (a.order - b.order));
  const seen = new Set();
  const result = [];
  for (const item of ranked) {
    const key = String(item.path).toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(item.path);
  }
  return result;
}

module.exports = {
  findCrossBookResonances,
  collectLinkedStudyPaths,
  // exported for focused unit tests and reuse
  linkValues,
};

'use strict';

const hierarchy = require('./hierarchy.js');

const TERMINAL_STATUSES = new Set(['done', 'dismissed', 'container']);

function toPriorityInt(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : null;
}

function toMinutesInt(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 120 ? n : null;
}

function normalizeTagList(raw) {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const clean = String(item || '').replace(/^#/, '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function toTreePages(rows = []) {
  return (Array.isArray(rows) ? rows : [])
    .filter(row => row?.tfile && row?.fm)
    .map(row => ({
      path: row.tfile.path,
      basename: row.tfile.basename || row.tfile.path,
      fm: row.fm,
      row,
    }));
}

function extractConceptPolicy(fm) {
  if (!fm || fm.type !== 'category') return null;
  const priority = toPriorityInt(fm.concept_priority ?? fm.default_priority);
  const estimatedMinutes = toMinutesInt(fm.concept_estimated_minutes);
  const tags = normalizeTagList(fm.concept_tags);
  const active = fm.concept_active !== false;
  return { priority, estimatedMinutes, tags, active };
}

function resolveInheritedConcept({ file, rows = [], treeIndex = null } = {}) {
  if (!file) return null;
  const idx = treeIndex || hierarchy.buildTreeIndex(toTreePages(rows));
  const startPage = idx.pages.find(p => p.path === file.path)
    || idx.byName.get(String(file.basename || '').toLowerCase())
    || null;
  if (!startPage) return null;

  let curName = hierarchy.effectiveParent(startPage.fm);
  const seen = new Set([startPage.path]);
  let conceptName = null;
  let conceptPath = null;
  let priority = null;
  let estimatedMinutes = null;
  const tagSet = new Set();
  const tags = [];

  while (curName) {
    const key = curName.toLowerCase();
    if (idx.duplicates?.has?.(key)) break;
    const page = idx.byName.get(key);
    if (!page || seen.has(page.path)) break;
    seen.add(page.path);

    const policy = extractConceptPolicy(page.fm);
    if (policy && policy.active) {
      if (!conceptName) {
        conceptName = page.basename;
        conceptPath = page.path;
      }
      if (priority == null && policy.priority != null) priority = policy.priority;
      if (estimatedMinutes == null && policy.estimatedMinutes != null) {
        estimatedMinutes = policy.estimatedMinutes;
      }
      for (const tag of policy.tags) {
        const tl = tag.toLowerCase();
        if (!tagSet.has(tl)) {
          tagSet.add(tl);
          tags.push(tag);
        }
      }
    }
    curName = hierarchy.effectiveParent(page.fm);
  }

  if (!conceptName) return null;
  return { conceptName, conceptPath, priority, estimatedMinutes, tags };
}

function collectConceptSubtreePaths({ conceptFile, rows = [], treeIndex = null, includeDone = false } = {}) {
  if (!conceptFile) return [];
  const idx = treeIndex || hierarchy.buildTreeIndex(toTreePages(rows));
  const startKey = String(conceptFile.basename || '').toLowerCase();
  if (!startKey) return [];

  const queue = [...(idx.childrenOf.get(startKey) || [])];
  const seen = new Set([conceptFile.path]);
  const collected = [];

  while (queue.length) {
    const page = queue.shift();
    if (!page || seen.has(page.path)) continue;
    seen.add(page.path);
    const fm = page.fm || {};
    const status = String(fm.status || '').toLowerCase();
    const isStudyItem = fm.type === 'source' || fm.type === 'extract' || fm.type === 'card';
    if (isStudyItem && (includeDone || !TERMINAL_STATUSES.has(status))) {
      collected.push({
        path: page.path,
        priority: toPriorityInt(fm.priority) ?? 50,
      });
    }
    const children = idx.childrenOf.get(String(page.basename || '').toLowerCase()) || [];
    for (const child of children) {
      if (!seen.has(child.path)) queue.push(child);
    }
  }

  collected.sort((a, b) => a.priority - b.priority || a.path.localeCompare(b.path));
  return collected.map(item => item.path);
}

function applyConceptDefaults({ basePriority = 50, explicitPriority = false, conceptPolicy = null } = {}) {
  if (!explicitPriority && conceptPolicy && toPriorityInt(conceptPolicy.priority) != null) {
    return conceptPolicy.priority;
  }
  const n = Number(basePriority);
  if (!Number.isFinite(n)) return 50;
  return Math.min(100, Math.max(1, Math.round(n)));
}

module.exports = {
  extractConceptPolicy,
  resolveInheritedConcept,
  collectConceptSubtreePaths,
  applyConceptDefaults,
};

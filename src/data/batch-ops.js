'use strict';

const treeCore = require('../../tree-core.js');

const TERMINAL_STATUSES = new Set(['done', 'dismissed', 'container']);

function toPriority(value, fallback = 50) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(100, Math.max(1, Math.round(n)));
}

function toTreePages(rows = []) {
  return (Array.isArray(rows) ? rows : [])
    .filter(row => row?.tfile && row?.fm)
    .map(row => ({
      path: row.tfile.path,
      basename: row.tfile.basename || row.tfile.path,
      fm: row.fm,
      tfile: row.tfile,
    }));
}

function isActiveTopic(fm) {
  if (!fm) return false;
  if (fm.type !== 'source' && fm.type !== 'extract') return false;
  return !TERMINAL_STATUSES.has(String(fm.status || '').toLowerCase());
}

function collectSubtreeTopics({ rootFile, rows = [], treeIndex = null, includeRoot = true } = {}) {
  if (!rootFile) return [];
  const idx = treeIndex || treeCore.buildTreeIndex(toTreePages(rows));
  const startPage = idx.pages.find(p => p.path === rootFile.path)
    || idx.byName.get(String(rootFile.basename || '').toLowerCase())
    || null;
  if (!startPage) return [];

  const queue = includeRoot
    ? [startPage]
    : [...(idx.childrenOf.get(String(startPage.basename || '').toLowerCase()) || [])];
  const seen = new Set();
  const collected = [];

  while (queue.length) {
    const page = queue.shift();
    if (!page || seen.has(page.path)) continue;
    seen.add(page.path);
    if (isActiveTopic(page.fm)) {
      collected.push({
        path: page.path,
        basename: page.basename,
        type: page.fm.type,
        priority: toPriority(page.fm.priority),
        due: String(page.fm.mf_ideal_due || page.fm.next_review || ''),
        tfile: page.tfile || { path: page.path, basename: page.basename },
        fm: page.fm,
      });
    }
    const children = idx.childrenOf.get(String(page.basename || '').toLowerCase()) || [];
    for (const child of children) {
      if (!seen.has(child.path)) queue.push(child);
    }
  }

  return collected;
}

function planPrioritySpread({ items = [], minPriority = 10, maxPriority = 70 } = {}) {
  const minP = Number(minPriority);
  const maxP = Number(maxPriority);
  if (!Number.isInteger(minP) || !Number.isInteger(maxP) || minP < 1 || maxP > 100 || minP > maxP) {
    return { ok: false, message: '优先级区间必须是 1–100 之间的整数，且最小值不能大于最大值。' };
  }
  if (!Array.isArray(items) || !items.length) {
    return { ok: false, message: '当前分支没有可调整优先级的活跃阅读主题。' };
  }

  const sorted = items.slice().sort((a, b) => {
    const pa = toPriority(a?.priority ?? a?.fm?.priority);
    const pb = toPriority(b?.priority ?? b?.fm?.priority);
    if (pa !== pb) return pa - pb;
    const da = String(a?.due || a?.fm?.mf_ideal_due || a?.fm?.next_review || '');
    const db = String(b?.due || b?.fm?.mf_ideal_due || b?.fm?.next_review || '');
    if (da !== db) return da.localeCompare(db);
    return String(a?.path || '').localeCompare(String(b?.path || ''));
  });

  const n = sorted.length;
  const plan = sorted.map((item, idx) => {
    const fromPriority = toPriority(item?.priority ?? item?.fm?.priority);
    const to = n === 1
      ? minP
      : Math.round(minP + (idx * (maxP - minP)) / (n - 1));
    return {
      path: item.path,
      basename: item.basename || item.path,
      fromPriority,
      toPriority: to,
      changed: fromPriority !== to,
    };
  });

  return {
    ok: true,
    minPriority: minP,
    maxPriority: maxP,
    plan,
    changedCount: plan.filter(entry => entry.changed).length,
  };
}

function normalizeTags(raw) {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/);
  return arr.map(t => String(t || '').replace(/^#/, '').trim().toLowerCase()).filter(Boolean);
}

function filterTopicsByQuery(
  rows = [],
  {
    type = null,
    minPriority = null,
    maxPriority = null,
    overdueOnly = false,
    text = '',
    tag = '',
    today = null,
  } = {},
) {
  const needle = String(text || '').trim().toLowerCase();
  const tagNeedle = String(tag || '').replace(/^#/, '').trim().toLowerCase();
  const minP = minPriority != null && Number.isFinite(Number(minPriority)) ? Number(minPriority) : null;
  const maxP = maxPriority != null && Number.isFinite(Number(maxPriority)) ? Number(maxPriority) : null;

  return (Array.isArray(rows) ? rows : []).filter(row => {
    const fm = row?.fm;
    const tfile = row?.tfile;
    if (!fm || !tfile) return false;
    if (fm.type !== 'source' && fm.type !== 'extract' && fm.type !== 'card') return false;
    if (TERMINAL_STATUSES.has(String(fm.status || '').toLowerCase())) return false;
    if (type && fm.type !== type) return false;

    const prio = toPriority(fm.priority);
    if (minP != null && prio < minP) return false;
    if (maxP != null && prio > maxP) return false;

    if (overdueOnly && today) {
      const due = String(fm.mf_ideal_due || fm.next_review || '');
      if (!due || due >= today) return false;
    }

    if (needle) {
      const haystack = `${tfile.basename || ''} ${tfile.path || ''}`.toLowerCase();
      if (!haystack.includes(needle)) return false;
    }

    if (tagNeedle) {
      const tags = normalizeTags(fm.tags);
      if (!tags.some(t => t === tagNeedle || t.startsWith(`${tagNeedle}/`))) return false;
    }

    return true;
  });
}

module.exports = {
  collectSubtreeTopics,
  planPrioritySpread,
  filterTopicsByQuery,
};

'use strict';

const treeCore = require('../../tree-core.js');

const EXCLUDED_STATUSES = new Set(['done', 'dismissed', 'container']);

function extractNonGenericTags(fm) {
  const raw = fm?.tags;
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/);
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const clean = String(item || '').replace(/^#/, '').trim().toLowerCase();
    if (!clean) continue;
    if (clean === 'incremental-reading' || clean.startsWith('ir/') || clean.startsWith('flashcards')) {
      continue;
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function addWeightedEdge(adj, fromPath, toPath, weight, reason) {
  if (!fromPath || !toPath || fromPath === toPath) return;
  const connect = (a, b) => {
    if (!adj.has(a)) adj.set(a, new Map());
    const neighbors = adj.get(a);
    const prev = neighbors.get(b);
    if (!prev || weight > prev.weight) {
      neighbors.set(b, { weight, reason });
    }
  };
  connect(fromPath, toPath);
  connect(toPath, fromPath);
}

function buildKnowledgeGraph({ rows = [], resolvedLinks = {} } = {}) {
  const nodes = new Map();
  const byBasename = new Map();
  const adj = new Map();

  for (const row of Array.isArray(rows) ? rows : []) {
    const fm = row?.fm;
    const tfile = row?.tfile;
    if (!fm || !tfile?.path) continue;
    if (fm.type !== 'source' && fm.type !== 'extract' && fm.type !== 'card') continue;
    if (EXCLUDED_STATUSES.has(String(fm.status || '').toLowerCase())) continue;

    const prioRaw = Number(fm.priority);
    const priority = Number.isFinite(prioRaw) ? Math.min(100, Math.max(1, Math.round(prioRaw))) : 50;
    const node = {
      path: tfile.path,
      basename: tfile.basename || tfile.path,
      type: fm.type,
      priority,
      due: String(fm.mf_ideal_due || fm.next_review || ''),
      tags: extractNonGenericTags(fm),
      fm,
    };
    nodes.set(node.path, node);
    adj.set(node.path, new Map());
    const key = node.basename.toLowerCase();
    if (!byBasename.has(key)) byBasename.set(key, []);
    byBasename.get(key).push(node);
  }

  // Structural parent / source edges (weight 2)
  for (const node of nodes.values()) {
    for (const rawLink of [node.fm.parent, node.fm.source]) {
      const targetName = treeCore.linkTargetName(rawLink);
      if (!targetName) continue;
      const matches = byBasename.get(targetName.toLowerCase()) || [];
      if (matches.length === 1) {
        addWeightedEdge(adj, node.path, matches[0].path, 2, '父子来源');
      }
    }
  }

  // Obsidian resolved wikilink edges (weight 3)
  if (resolvedLinks && typeof resolvedLinks === 'object') {
    for (const [fromPath, targets] of Object.entries(resolvedLinks)) {
      if (!nodes.has(fromPath) || !targets || typeof targets !== 'object') continue;
      for (const toPath of Object.keys(targets)) {
        if (nodes.has(toPath)) {
          addWeightedEdge(adj, fromPath, toPath, 3, '双链关联');
        }
      }
    }
  }

  // Shared non-generic tags (weight 1)
  const tagBuckets = new Map();
  for (const node of nodes.values()) {
    for (const tag of node.tags) {
      if (!tagBuckets.has(tag)) tagBuckets.set(tag, []);
      tagBuckets.get(tag).push(node.path);
    }
  }
  for (const paths of tagBuckets.values()) {
    if (paths.length < 2 || paths.length > 80) continue;
    for (let i = 0; i < paths.length; i++) {
      for (let j = i + 1; j < paths.length; j++) {
        addWeightedEdge(adj, paths[i], paths[j], 1, '共同标签');
      }
    }
  }

  return { nodes, adj };
}

function planNeuralReviewQueue({
  seedPath,
  rows = [],
  resolvedLinks = {},
  maxItems = 15,
  maxDepth = 3,
  today = null,
} = {}) {
  const { nodes, adj } = buildKnowledgeGraph({ rows, resolvedLinks });
  if (!seedPath || !nodes.has(seedPath)) {
    return { seedPath: seedPath || null, items: [], totalReachable: 0 };
  }

  const visited = new Set([seedPath]);
  const frontier = [{ path: seedPath, depth: 0 }];
  const candidates = [];

  while (frontier.length) {
    const current = frontier.shift();
    if (current.depth >= maxDepth) continue;
    const neighbors = adj.get(current.path);
    if (!neighbors) continue;
    for (const [neighborPath, edge] of neighbors.entries()) {
      if (visited.has(neighborPath)) continue;
      visited.add(neighborPath);
      const node = nodes.get(neighborPath);
      if (!node) continue;
      const depth = current.depth + 1;
      const isOverdue = Boolean(today && node.due && node.due < today);
      const score = (edge.weight * 10) + (101 - node.priority) + (isOverdue ? 25 : 0) - (depth * 15);
      candidates.push({
        path: node.path,
        basename: node.basename,
        type: node.type,
        priority: node.priority,
        depth,
        reason: edge.reason,
        score,
      });
      frontier.push({ path: neighborPath, depth });
    }
  }

  candidates.sort((a, b) =>
    b.score - a.score
    || a.depth - b.depth
    || a.priority - b.priority
    || a.path.localeCompare(b.path));

  const limit = Math.max(1, Math.floor(Number(maxItems) || 15));
  return {
    seedPath,
    items: candidates.slice(0, limit),
    totalReachable: candidates.length,
  };
}

module.exports = {
  extractNonGenericTags,
  buildKnowledgeGraph,
  planNeuralReviewQueue,
};

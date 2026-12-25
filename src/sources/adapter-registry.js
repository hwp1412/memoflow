'use strict';

const { normalizeVaultPath } = require('./locator.js');

class SourceAdapterRegistry {
  constructor() {
    this._adapters = new Map();
    this._sorted = [];
  }

  register(adapter) {
    if (!adapter || typeof adapter.kind !== 'string' || !adapter.kind.trim()) {
      throw new TypeError('Source adapter must declare a non-empty string kind');
    }
    if (typeof adapter.matchesFrontmatter !== 'function') {
      throw new TypeError(`Source adapter "${adapter.kind}" must implement matchesFrontmatter()`);
    }
    const normalized = {
      ...adapter,
      kind: adapter.kind.trim().toLowerCase(),
      priority: Number.isFinite(Number(adapter.priority)) ? Number(adapter.priority) : 10,
    };
    this._adapters.set(normalized.kind, normalized);
    this._sorted = Array.from(this._adapters.values())
      .sort((a, b) => b.priority - a.priority || a.kind.localeCompare(b.kind));
    return normalized;
  }

  unregister(kind) {
    const key = String(kind || '').trim().toLowerCase();
    const removed = this._adapters.delete(key);
    if (removed) {
      this._sorted = Array.from(this._adapters.values())
        .sort((a, b) => b.priority - a.priority || a.kind.localeCompare(b.kind));
    }
    return removed;
  }

  get(kind) {
    return this._adapters.get(String(kind || '').trim().toLowerCase()) || null;
  }

  list() {
    return this._sorted.slice();
  }

  resolveForFrontmatter(fm, ctx = {}) {
    if (!fm) return this.get('md');
    for (const adapter of this._sorted) {
      if (adapter.matchesFrontmatter(fm, ctx)) return adapter;
    }
    return this.get('md');
  }

  resolveForFile(file, ctx = {}) {
    if (!file) return null;
    for (const adapter of this._sorted) {
      if (typeof adapter.matchesFile === 'function' && adapter.matchesFile(file, ctx)) {
        return adapter;
      }
    }
    return null;
  }

  findSourceRowForFile(file, rows = [], ctx = {}) {
    if (!file) return null;
    const adapter = this.resolveForFile(file, ctx);
    if (!adapter || typeof adapter.resolveTargetFile !== 'function') return null;
    const fileNorm = normalizeVaultPath(file.path, { normalizePath: ctx.normalizePath });
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row?.fm?.type !== 'source') continue;
      const target = adapter.resolveTargetFile(row.fm, ctx);
      if (!target) continue;
      const targetNorm = normalizeVaultPath(target.path, { normalizePath: ctx.normalizePath });
      if (targetNorm && targetNorm === fileNorm) return row;
    }
    return null;
  }
}

module.exports = { SourceAdapterRegistry };

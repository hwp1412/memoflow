'use strict';

const DEFAULT_CONCURRENCY = 8;
const DEFAULT_MAX_CACHE_ENTRIES = 50000;

function normalizeVaultPath(rawPath) {
  return String(rawPath || '')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '');
}

function getFileStatSignature(file) {
  const stat = file && file.stat;
  if (!stat || (stat.mtime == null && stat.size == null)) return null;
  const mtime = Number(stat.mtime);
  const size = Number(stat.size);
  return `${Number.isFinite(mtime) ? mtime : 0}:${Number.isFinite(size) ? size : 0}`;
}

async function mapBoundedConcurrent(items, workerFn, concurrency = DEFAULT_CONCURRENCY) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];
  const limit = Math.min(list.length, Math.max(1, Math.floor(Number(concurrency) || DEFAULT_CONCURRENCY)));
  const results = new Array(list.length);
  let cursor = 0;

  const worker = async () => {
    while (cursor < list.length) {
      const idx = cursor++;
      results[idx] = await workerFn(list[idx], idx);
    }
  };

  await Promise.all(Array.from({ length: limit }, worker));
  return results;
}

class CardDueScanner {
  constructor({ concurrency = DEFAULT_CONCURRENCY, maxCacheEntries = DEFAULT_MAX_CACHE_ENTRIES } = {}) {
    this.concurrency = Math.max(1, Math.floor(Number(concurrency) || DEFAULT_CONCURRENCY));
    this.maxCacheEntries = Math.max(1000, Math.floor(Number(maxCacheEntries) || DEFAULT_MAX_CACHE_ENTRIES));
    this.cache = new Map(); // cacheKey -> { statSig, configSignature, value }
    this.inflight = new Map(); // cacheKey -> { statSig, configSignature, promise }
    this.stats = {
      hits: 0,
      misses: 0,
      scans: 0,
      evictions: 0,
    };
  }

  _cacheKey(schedulerId, dateIso, filePath) {
    return `${schedulerId || 'default'}|${dateIso || ''}|${normalizeVaultPath(filePath)}`;
  }

  _pruneIfNeeded() {
    if (this.cache.size <= this.maxCacheEntries) return;
    const excess = this.cache.size - this.maxCacheEntries;
    let removed = 0;
    for (const key of this.cache.keys()) {
      this.cache.delete(key);
      removed += 1;
      if (removed >= excess) break;
    }
    this.stats.evictions += removed;
  }

  async evaluateFile(file, { schedulerId, dateIso, configSignature = '', evaluate }) {
    if (!file || !file.path || typeof evaluate !== 'function') return null;
    const statSig = getFileStatSignature(file);
    const cacheKey = this._cacheKey(schedulerId, dateIso, file.path);

    // Only serve cached results when the file exposes stat (mtime/size).
    // Synthetic mocks without stat bypass cache so content mutations are never stale.
    if (statSig !== null) {
      const cached = this.cache.get(cacheKey);
      if (cached && cached.statSig === statSig && cached.configSignature === configSignature) {
        this.stats.hits += 1;
        return cached.value;
      }
      const pending = this.inflight.get(cacheKey);
      if (pending && pending.statSig === statSig && pending.configSignature === configSignature) {
        this.stats.hits += 1;
        return pending.promise;
      }
    }

    this.stats.misses += 1;
    const promise = Promise.resolve().then(() => evaluate(file));
    if (statSig !== null) {
      this.inflight.set(cacheKey, { statSig, configSignature, promise });
    }
    try {
      const value = await promise;
      if (statSig !== null) {
        this.cache.set(cacheKey, { statSig, configSignature, value });
        this._pruneIfNeeded();
      }
      return value;
    } finally {
      const pending = this.inflight.get(cacheKey);
      if (pending && pending.promise === promise) {
        this.inflight.delete(cacheKey);
      }
    }
  }

  async scan(rows, { schedulerId, dateIso, configSignature = '', evaluate, concurrency } = {}) {
    this.stats.scans += 1;
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length) return [];
    const limit = Math.max(1, Math.floor(Number(concurrency) || this.concurrency));
    return mapBoundedConcurrent(
      list,
      row => this.evaluateFile(row.tfile || row.file || row, {
        schedulerId,
        dateIso,
        configSignature,
        evaluate: file => evaluate(row, file),
      }),
      limit,
    );
  }

  invalidate(filePath = null) {
    if (!filePath) {
      this.cache.clear();
      this.inflight.clear();
      return;
    }
    const normalized = normalizeVaultPath(filePath);
    const suffix = `|${normalized}`;
    for (const key of this.cache.keys()) {
      if (key.endsWith(suffix)) this.cache.delete(key);
    }
    for (const key of this.inflight.keys()) {
      if (key.endsWith(suffix)) this.inflight.delete(key);
    }
  }

  clear() {
    this.cache.clear();
    this.inflight.clear();
  }

  getStats() {
    return {
      ...this.stats,
      size: this.cache.size,
      concurrency: this.concurrency,
    };
  }
}

module.exports = {
  DEFAULT_CONCURRENCY,
  DEFAULT_MAX_CACHE_ENTRIES,
  normalizeVaultPath,
  getFileStatSignature,
  mapBoundedConcurrent,
  CardDueScanner,
};

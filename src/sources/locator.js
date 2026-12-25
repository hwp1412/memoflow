'use strict';

const LOCATOR_KINDS = Object.freeze(['md', 'pdf', 'epub', 'media', 'html']);

function fallbackNormalizePath(value) {
  let s = String(value == null ? '' : value).trim();
  if (!s) return '';
  s = s.replace(/\\/g, '/');
  s = s.replace(/\/+/g, '/');
  s = s.replace(/^(?:\.\/)+/, '');
  s = s.replace(/^\/+|\/+$/g, '');
  if (!s) return '';
  const parts = [];
  for (const part of s.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
      else parts.push(part);
    } else {
      parts.push(part);
    }
  }
  return parts.join('/');
}

let obsidianLookupResolved = false;
let cachedObsidianNormalizePath = null;

function resolveObsidianNormalizePath(injected) {
  if (typeof injected === 'function') return injected;
  if (obsidianLookupResolved) return cachedObsidianNormalizePath;
  obsidianLookupResolved = true;
  try {
    const obsidian = require('obsidian');
    if (obsidian && typeof obsidian.normalizePath === 'function') {
      cachedObsidianNormalizePath = obsidian.normalizePath;
    }
  } catch {
    cachedObsidianNormalizePath = null;
  }
  return cachedObsidianNormalizePath;
}

function stripVaultPathSyntax(value) {
  let s = String(value == null ? '' : value).trim();
  if (!s) return '';
  s = s.replace(/^['"]|['"]$/g, '').trim();
  s = s.replace(/^\[\[|\]\]$/g, '');
  s = s.split('|')[0];
  s = s.split('#')[0];
  return s.trim();
}

function normalizeVaultPath(value, options = {}) {
  const stripped = stripVaultPathSyntax(value);
  if (!stripped) return '';
  const obsNormalize = resolveObsidianNormalizePath(options.normalizePath);
  if (obsNormalize) {
    try {
      const normalized = String(obsNormalize(stripped) || '').trim();
      if (!normalized || normalized === '/') return '';
      return fallbackNormalizePath(normalized);
    } catch {
      return fallbackNormalizePath(stripped);
    }
  }
  return fallbackNormalizePath(stripped);
}

function cleanVaultPath(value, options = {}) {
  return normalizeVaultPath(value, options);
}

function createOpenResult({
  ok = false,
  kind = 'unknown',
  mode = ok ? 'note-shell' : 'failed',
  sourceId = null,
  notePath = null,
  targetPath = null,
  locator = null,
  usedFallback = false,
  code = ok ? 'OK' : 'OPEN_FAILED',
  message = null,
  diagnostics = [],
} = {}) {
  return {
    ok: Boolean(ok),
    kind: String(kind || 'unknown'),
    mode: String(mode || (ok ? 'note-shell' : 'failed')),
    sourceId: sourceId ? String(sourceId) : null,
    notePath: notePath ? normalizeVaultPath(notePath) || null : null,
    targetPath: targetPath ? normalizeVaultPath(targetPath) || null : null,
    locator: locator ? normalizeLocator(locator) : null,
    usedFallback: Boolean(usedFallback),
    code: code ? String(code) : null,
    message: message ? String(message) : null,
    diagnostics: Array.isArray(diagnostics) ? diagnostics.slice() : [],
  };
}

function positiveInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function nonNegNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function formatClock(seconds) {
  const sec = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = v => String(v).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function normalizeLocator(raw, options = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = String(raw.kind || '').trim().toLowerCase();
  if (!LOCATOR_KINDS.includes(kind)) return null;

  if (kind === 'pdf') {
    return {
      kind: 'pdf',
      path: normalizeVaultPath(raw.path, options) || null,
      page: positiveInt(raw.page) || 1,
      selection: raw.selection ? String(raw.selection).trim() : null,
      rects: raw.rects ? String(raw.rects).trim() : null,
    };
  }
  if (kind === 'epub') {
    return {
      kind: 'epub',
      path: normalizeVaultPath(raw.path, options) || null,
      cfi: raw.cfi ? String(raw.cfi).trim() : null,
      chapter: raw.chapter != null && raw.chapter !== '' ? String(raw.chapter).trim() : null,
      quote: raw.quote ? String(raw.quote).trim() : null,
    };
  }
  if (kind === 'media') {
    const startSec = nonNegNumber(raw.startSec);
    const endSec = nonNegNumber(raw.endSec);
    return {
      kind: 'media',
      path: normalizeVaultPath(raw.path, options) || null,
      url: raw.url ? String(raw.url).trim() : null,
      startSec: startSec == null ? 0 : startSec,
      endSec: endSec != null && (startSec == null || endSec >= startSec) ? endSec : null,
      cueId: raw.cueId != null && raw.cueId !== '' ? String(raw.cueId).trim() : null,
    };
  }
  if (kind === 'html') {
    return {
      kind: 'html',
      path: normalizeVaultPath(raw.path, options) || null,
      url: raw.url ? String(raw.url).trim() : null,
      selector: raw.selector ? String(raw.selector).trim() : null,
      quote: raw.quote ? String(raw.quote).trim() : null,
    };
  }
  return {
    kind: 'md',
    line: positiveInt(raw.line) || null,
    quote: raw.quote ? String(raw.quote).trim() : null,
  };
}

function locatorFromFrontmatter(fm, options = {}) {
  if (!fm || typeof fm !== 'object') return normalizeLocator({ kind: 'md' }, options);
  const sourceType = String(fm.source_type || '').trim().toLowerCase();

  if (fm.pdf_vault_path || fm.pdf_path || fm.sioyek_path || sourceType === 'pdf') {
    const path = normalizeVaultPath(fm.pdf_vault_path || fm.pdf_path || fm.sioyek_path, options);
    const page = positiveInt(fm.read_point) || positiveInt(fm.page) || positiveInt(fm.page_start) || 1;
    return normalizeLocator({
      kind: 'pdf',
      path: path || null,
      page,
      selection: fm.pdf_selection || null,
      rects: fm.pdf_rects || null,
    }, options);
  }

  if (fm.epub_vault_path || fm.epub_path || sourceType === 'epub') {
    const path = normalizeVaultPath(fm.epub_vault_path || fm.epub_path, options);
    return normalizeLocator({
      kind: 'epub',
      path: path || null,
      cfi: fm.epub_cfi || null,
      chapter: fm.chapter != null ? fm.chapter : (fm.epub_chapter != null ? String(fm.epub_chapter) : null),
      quote: fm.epub_quote || null,
    }, options);
  }

  if (
    fm.video_path
    || fm.audio_path
    || fm.video_url
    || fm.audio_url
    || sourceType === 'video'
    || sourceType === 'youtube'
    || sourceType === 'audio'
    || sourceType === 'media'
    || fm.read_point_seconds != null
  ) {
    const path = normalizeVaultPath(fm.video_path || fm.audio_path, options);
    return normalizeLocator({
      kind: 'media',
      path: path || null,
      url: fm.video_url || fm.audio_url || null,
      startSec: nonNegNumber(fm.read_point_seconds) ?? 0,
      endSec: nonNegNumber(fm.clip_end_seconds),
      cueId: fm.cue_id || null,
    }, options);
  }

  if (fm.html_vault_path || fm.html_path || sourceType === 'html') {
    const path = normalizeVaultPath(fm.html_vault_path || fm.html_path, options);
    return normalizeLocator({
      kind: 'html',
      path: path || null,
      url: fm.source_url || null,
      selector: fm.html_selector || null,
      quote: null,
    }, options);
  }

  return normalizeLocator({
    kind: 'md',
    line: positiveInt(fm.read_point_line),
    quote: null,
  }, options);
}

function formatLocatorBadge(locator, fm = null) {
  const loc = normalizeLocator(locator);
  if (!loc) return '';
  if (loc.kind === 'pdf') {
    const total = positiveInt(fm?.total_pages);
    return total ? `p.${loc.page} / ${total}` : `p.${loc.page}`;
  }
  if (loc.kind === 'epub') {
    return loc.chapter ? `EPUB · ${loc.chapter}` : 'EPUB';
  }
  if (loc.kind === 'media') {
    return formatClock(loc.startSec);
  }
  if (loc.kind === 'html') {
    return 'HTML';
  }
  return loc.line ? `L.${loc.line}` : '';
}

function buildExtractCitationForLocator({ sourceTitle, locator } = {}) {
  const title = String(sourceTitle || '来源');
  const loc = normalizeLocator(locator);
  if (!loc) return `[[${title}|${title}]]`;
  if (loc.kind === 'pdf') {
    const target = loc.path || title;
    const params = loc.selection ? `&selection=${loc.selection}` : '';
    return `[[${target}#page=${loc.page}${params}|${title} · p.${loc.page}]]`;
  }
  if (loc.kind === 'epub') {
    const target = loc.path || title;
    const label = loc.chapter ? `${title} · ${loc.chapter}` : `${title} · EPUB`;
    return `[[${target}|${label}]]`;
  }
  if (loc.kind === 'media') {
    const clock = formatClock(loc.startSec);
    const range = loc.endSec != null ? `${clock}–${formatClock(loc.endSec)}` : clock;
    const target = loc.path || title;
    return `[[${target}|${title} · ${range}]]`;
  }
  if (loc.kind === 'html') {
    const target = loc.path || title;
    return `[[${target}|${title}]]`;
  }
  return `[[${title}|${title}]]`;
}

module.exports = {
  LOCATOR_KINDS,
  fallbackNormalizePath,
  normalizeVaultPath,
  cleanVaultPath,
  createOpenResult,
  formatClock,
  normalizeLocator,
  locatorFromFrontmatter,
  formatLocatorBadge,
  buildExtractCitationForLocator,
};

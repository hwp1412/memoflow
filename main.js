'use strict';

const {
  Plugin, Notice, Modal, FuzzySuggestModal, TFile, parseYaml, FileSystemAdapter,
  PluginSettingTab, Setting, ItemView, normalizePath, requestUrl,
} = require('obsidian');
// User-facing notices must stay short: show the first concise sentence and
// keep the full technical detail in the developer console.
function notifyUser(message, timeout) {
  const full = String(message == null ? '' : message).trim();
  if (full) console.log('[MemoFlow]', full);
  if (!full) return;
  let concise = full;
  if (full.length > 90) {
    const cut = full.split(/[。；;！!\n]/).map(part => part.trim()).filter(Boolean)[0];
    if (cut) concise = cut;
    if (concise.length > 80) concise = `${concise.slice(0, 78).trim()}…`;
  }
  new Notice(concise, timeout);
}

// Obsidian's plugin loader evaluates this file without a resolvable __dirname, so
// `require('./tree-core.js')` fails ("Cannot find module"). The tree logic is therefore
// inlined here verbatim. tree-core.js remains the unit-tested source of truth; the block
// between the markers below MUST stay byte-identical to it (enforced by test/inline-sync.test.js).
const treeCore = (function () {
// >>> tree-core-functions (verbatim-shared with main.js; drift-checked by test/inline-sync.test.js)
// Extract the target basename from a wikilink value. Strips #headings and |aliases.
// Intentional: if value is not a wikilink, it is returned as-is — frontmatter may store a plain basename.
function linkTargetName(value) {
  if (!value) return null;
  const s = String(value);
  const m = s.match(/\[\[([^\]\|#]+)(?:[#\|][^\]]*)?\]\]/);
  const name = (m ? m[1] : s).trim();
  return name || null;
}

// Effective parent NAME: explicit root wins, then `parent`, then `source` (legacy fallback).
function effectiveParent(fm) {
  if (!fm) return null;
  if (fm.tree_root === true) return null;
  return linkTargetName(fm.parent) || linkTargetName(fm.source) || null;
}

// Comparator: tree_order ascending (missing = Infinity), then basename.
function siblingComparator(a, b) {
  const an = Number(a.fm && a.fm.tree_order);
  const bn = Number(b.fm && b.fm.tree_order);
  const ao = Number.isFinite(an) ? an : Infinity;
  const bo = Number.isFinite(bn) ? bn : Infinity;
  if (ao !== bo) return ao - bo;
  return a.basename.localeCompare(b.basename);
}

// Build index: { byName: Map<lowerBasename,page>, childrenOf: Map<lowerParent,page[]>, roots: page[] }.
// A page is a root when it has no effective parent OR its parent target is absent (dangling).
function buildTreeIndex(pages) {
  const byName = new Map();
  const duplicates = new Set();
  for (const p of pages) {
    const key = p.basename.toLowerCase();
    if (byName.has(key)) duplicates.add(key);
    else byName.set(key, p);
  }
  const childrenOf = new Map();
  const roots = [];
  for (const p of pages) {
    const parentName = effectiveParent(p.fm);
    const key = parentName ? parentName.toLowerCase() : null;
    if (key && byName.has(key) && !duplicates.has(key)) {
      if (!childrenOf.has(key)) childrenOf.set(key, []);
      childrenOf.get(key).push(p);
    } else {
      roots.push(p);
    }
  }
  const cmp = siblingComparator;
  roots.sort(cmp);
  for (const arr of childrenOf.values()) arr.sort(cmp);
  return { pages: pages.slice(), byName, childrenOf, roots, duplicates };
}

function pageByPath(index, path) {
  return index.pages.find(page => page.path === path) || null;
}

// Return a page's visible children, promoting descendants past hidden nodes.
// This keeps active descendants in the tree without rendering completed parents.
function flattenedVisibleChildren(index, page, keep = null, hidden = null, seen = new Set()) {
  if (!page || seen.has(page.path)) return [];
  const nextSeen = new Set(seen);
  nextSeen.add(page.path);
  const children = index.childrenOf.get(page.basename.toLowerCase()) || [];
  const visible = [];
  for (const child of children) {
    if (keep && !keep.has(child.path)) continue;
    if (hidden?.has(child.path)) {
      visible.push(...flattenedVisibleChildren(index, child, keep, hidden, nextSeen));
    } else {
      visible.push(child);
    }
  }
  return visible;
}

// True if moving `childName` under `newParentName` would create a cycle.
// Walks UP from newParentName via effective parents; cycle if childName is reached.
function wouldCreateCycle(index, childName, newParentName) {
  if (!newParentName) return false;
  const child = childName.toLowerCase();
  let cur = newParentName.toLowerCase();
  const seen = new Set();
  while (cur) {
    if (cur === child) return true;
    if (seen.has(cur)) return true;
    seen.add(cur);
    const page = index.byName.get(cur);
    if (!page) break;
    const up = effectiveParent(page.fm);
    cur = up ? up.toLowerCase() : null;
  }
  return false;
}

// Given current sibling display order [{path, tree_order?}], move `movedPath` to
// targetIndex and renumber all with gap-10 spacing. Returns only changed entries.
function computeReorder(siblings, movedPath, targetIndex) {
  const moved = siblings.find(s => s.path === movedPath);
  if (!moved) return [];
  const rest = siblings.filter(s => s.path !== movedPath);
  const idx = Math.max(0, Math.min(targetIndex, rest.length));
  rest.splice(idx, 0, moved);
  const writes = [];
  rest.forEach((s, i) => {
    const want = (i + 1) * 10;
    if (Number(s.tree_order) !== want) writes.push({ path: s.path, tree_order: want });
  });
  return writes;
}
// <<< tree-core-functions
  return { linkTargetName, effectiveParent, siblingComparator, buildTreeIndex, pageByPath, flattenedVisibleChildren, wouldCreateCycle, computeReorder };
})();

const statusCore = (function () {
// >>> status-core-functions
const RESET_SCHEDULING_FIELDS = [
  'next_review', 'interval', 'review_count', 'last_reviewed', 'a_factor',
  'last_grade', 'last_retrievability', 'stability', 'difficulty', 'ease',
];

function normalizedTagList(tags) {
  if (Array.isArray(tags)) return tags.map(String).filter(Boolean);
  if (typeof tags === 'string') return tags.split(/[\s,]+/).filter(Boolean);
  return [];
}

function sameTag(left, right) {
  return String(left || '').replace(/^#/, '').replace(/\/+$/, '')
    === String(right || '').replace(/^#/, '').replace(/\/+$/, '');
}

function managedCardDeckTag(fm, configuredDeckTag) {
  const normalize = value => String(value || '').replace(/^#/, '').replace(/\/+$/, '');
  const stored = normalize(fm.ir_spaced_repetition_deck_tag);
  const tags = normalizedTagList(fm.tags);
  if (stored && tags.some(tag => sameTag(tag, stored))) return stored;
  const configured = normalize(configuredDeckTag);
  if (configured && tags.some(tag => sameTag(tag, configured))) return configured;
  const likelyDeckTags = tags
    .map(normalize)
    .filter(tag => tag === 'flashcards' || tag.startsWith('flashcards/'));
  return likelyDeckTags.length === 1 ? likelyDeckTags[0] : (stored || configured);
}

function completeItemFrontmatter(fm, today, deckTag) {
  fm.status = 'done';
  fm.date_done = today;
  fm.last_reviewed = today;
  delete fm.next_review;
  delete fm.interval;
  if (fm.type === 'card' && fm.ir_spaced_repetition === true) {
    const managedDeckTag = managedCardDeckTag(fm, deckTag);
    if (managedDeckTag) {
      fm.tags = normalizedTagList(fm.tags).filter(tag => !sameTag(tag, managedDeckTag));
      fm.ir_completed_deck_tag = managedDeckTag;
      fm.ir_spaced_repetition_deck_tag = managedDeckTag;
    }
  }
  return fm;
}

function resetItemFrontmatter(fm, deckTag) {
  fm.status = 'active';
  delete fm.date_done;
  delete fm.date_dismissed;
  for (const field of RESET_SCHEDULING_FIELDS) delete fm[field];
  if (fm.type === 'card' && fm.ir_spaced_repetition === true) {
    const restoreTag = fm.ir_completed_deck_tag || managedCardDeckTag(fm, deckTag);
    const tags = normalizedTagList(fm.tags);
    if (restoreTag && !tags.some(tag => sameTag(tag, restoreTag))) tags.push(String(restoreTag).replace(/^#/, ''));
    fm.tags = tags;
    if (restoreTag) fm.ir_spaced_repetition_deck_tag = String(restoreTag).replace(/^#/, '').replace(/\/+$/, '');
    delete fm.ir_completed_deck_tag;
  }
  return fm;
}

function clearSpacedRepetitionSchedule(content) {
  return String(content || '')
    .replace(/[ \t]*<!--SR:!?[^>]*-->/g, '')
    .replace(/[ \t]+\n/g, '\n');
}
// <<< status-core-functions
  return { RESET_SCHEDULING_FIELDS, normalizedTagList, managedCardDeckTag, completeItemFrontmatter, resetItemFrontmatter, clearSpacedRepetitionSchedule };
})();

const spacedRepetitionCore = (function () {
// >>> spaced-repetition-core-functions
function nativeCardText(value) {
  return String(value ?? '').trim().replace(/\r/g, '').replace(/\n[ \t]*\n+/g, '\n<br>\n');
}

function spacedRepetitionBody(format, question, answer, settings = {}) {
  const q = nativeCardText(question);
  const a = nativeCardText(answer);
  if (format === 'cloze') return q + '\n';
  const separator = format === 'reverse'
    ? (settings.multilineReversedCardSeparator || '??')
    : (settings.multilineCardSeparator || '?');
  return `${q}\n${separator}\n${a}\n`;
}
// <<< spaced-repetition-core-functions
  return { nativeCardText, spacedRepetitionBody };
})();

const dateCore = (function () {
// >>> date-core-functions
const SUPPORTED_DATE_FORMATS = ['DD-MM-YYYY', 'MM-DD-YYYY', 'YYYY-MM-DD'];

function normalizeDateFormat(format) {
  return SUPPORTED_DATE_FORMATS.includes(format) ? format : 'DD-MM-YYYY';
}

function parseDateExact(value, format = 'DD-MM-YYYY') {
  if (!value) return null;
  const normalized = normalizeDateFormat(format);
  const match = String(value).trim().match(/^(\d{2}|\d{4})-(\d{2})-(\d{2}|\d{4})$/);
  if (!match) return null;
  const parts = String(value).trim().split('-').map(Number);
  let day, month, year;
  if (normalized === 'DD-MM-YYYY') [day, month, year] = parts;
  else if (normalized === 'MM-DD-YYYY') [month, day, year] = parts;
  else [year, month, day] = parts;
  if (year < 1000 || day < 1 || month < 1 || month > 12) return null;
  const date = new Date(year, month - 1, day);
  date.setHours(0, 0, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date;
}

function parseDate(value, preferredFormat = 'DD-MM-YYYY') {
  const preferred = normalizeDateFormat(preferredFormat);
  for (const format of [preferred, ...SUPPORTED_DATE_FORMATS.filter(f => f !== preferred)]) {
    const parsed = parseDateExact(value, format);
    if (parsed) return parsed;
  }
  return null;
}

function formatDate(date, format = 'DD-MM-YYYY') {
  const normalized = normalizeDateFormat(format);
  const day = String(date.getDate()).padStart(2, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const year = String(date.getFullYear()).padStart(4, '0');
  if (normalized === 'MM-DD-YYYY') return `${month}-${day}-${year}`;
  if (normalized === 'YYYY-MM-DD') return `${year}-${month}-${day}`;
  return `${day}-${month}-${year}`;
}

function reformatDate(value, fromFormat, toFormat) {
  const parsed = parseDateExact(value, fromFormat);
  return parsed ? formatDate(parsed, toFormat) : value;
}
// <<< date-core-functions
  return { SUPPORTED_DATE_FORMATS, normalizeDateFormat, parseDateExact, parseDate, formatDate, reformatDate };
})();

const topicCore = (function () {
// >>> topic-core-functions
function progressAwareAFactor(fm, settings, overrides = {}) {
  const s = settings.scheduling;
  let remaining = null;
  const pageTarget = Number(fm.page_end) > 0 ? Number(fm.page_end) : Number(fm.total_pages);
  const readPoint = overrides.readPoint ?? fm.read_point;
  const readSeconds = overrides.readPointSeconds ?? fm.read_point_seconds;
  if (pageTarget > 0) {
    const read = Math.max(0, Math.min(Number(readPoint) || 0, pageTarget));
    remaining = Math.max(1, pageTarget - read);
  } else if (Number(fm.total_seconds) > 0) {
    const read = Math.max(0, Math.min(Number(readSeconds) || 0, Number(fm.total_seconds)));
    remaining = Math.max(1, (Number(fm.total_seconds) - read) / 60);
  }
  if (remaining == null) return null;
  const af = s.initial_af_base - s.initial_af_slope * Math.log2(remaining / s.initial_af_units_divisor);
  return Math.max(s.a_factor_min, Math.min(s.a_factor_max, af));
}

function hasProgressAdvanced({
  previousPage = 0,
  nextPage = 0,
  previousSeconds = 0,
  nextSeconds = 0,
  previousLine = 0,
  nextLine = 0,
} = {}) {
  return Number(nextPage) > Number(previousPage)
    || Number(nextSeconds) > Number(previousSeconds)
    || Number(nextLine) > Number(previousLine);
}

// Merge independently ranked topics and cards without allowing one type to
// monopolise the session. This mirrors SuperMemo's mixed topic/item stream
// while leaving each scheduler responsible for ranking its own material.
function interleaveLearningItems(items, score = () => 0) {
  const ranked = items.slice().sort((a, b) => score(b) - score(a));
  const topics = ranked.filter(item => item.fm?.type !== 'card');
  const cards = ranked.filter(item => item.fm?.type === 'card');
  if (!topics.length || !cards.length) return ranked;
  const out = [];
  let next = score(cards[0]) > score(topics[0]) ? 'card' : 'topic';
  while (topics.length || cards.length) {
    const primary = next === 'card' ? cards : topics;
    const fallback = next === 'card' ? topics : cards;
    out.push((primary.length ? primary : fallback).shift());
    next = next === 'card' ? 'topic' : 'card';
  }
  return out;
}
// <<< topic-core-functions
  return { progressAwareAFactor, hasProgressAdvanced, interleaveLearningItems };
})();

// ============================================================================
//  Constants
// ============================================================================

const ROOT = 'Sources/Incremental Reading';
const SOURCES_FOLDER = `${ROOT}/Sources`;
const EXTRACTS_FOLDER = `${ROOT}/Extracts`;
const CARDS_FOLDER = `${ROOT}/Cards`;
const ATTACHMENTS_FOLDER = `${ROOT}/Attachments`;
const CATEGORIES_FOLDER = `${ROOT}/Categories`;
const KNOWLEDGE_TREE_VIEW_TYPE = 'ir-tree-view';
const KNOWLEDGE_TREE_SIDEBAR_TYPE = 'ir-tree-sidebar';
const MAIN_DASHBOARD_VIEW_TYPE = 'ir-main-dashboard';
const PDF_VIEW_TYPE = 'ir-pdf-viewer';
const REVIEW_LOG_PATH = `${ROOT}/Review Log.md`;
const DASHBOARD_PATH = `${ROOT}/Incremental-Reading-Dashboard.md`;
const SPACED_REPETITION_PLUGIN_ID = 'obsidian-spaced-repetition';
const SPACED_REPETITION_REVIEW_COMMAND = `${SPACED_REPETITION_PLUGIN_ID}:srs-review-flashcards`;
const SPACED_REPETITION_NOTE_COMMAND = `${SPACED_REPETITION_PLUGIN_ID}:srs-review-flashcards-in-note`;
const SPACED_REPETITION_TAB_VIEW = 'spaced-repetition-tab-view';

const READ_POINT_MARKER = '📍<!--ir-readpoint-->';
const READ_POINT_RE = /(?:📍\s*)?<!--ir-readpoint-->/g;
const BODY_MARKER = '<!--ir-card-body-->';
const DEFAULT_EXTRACT_HIGHLIGHT_COLOR = '#ffd166';
// ==highlight== cloze marker. Inner allows single '=' (LaTeX like ==E = mc^2==)
// but not '==', so the closing delimiter is never swallowed. Build per-use with
// `new RegExp(HL_CLOZE_SRC, 'g')` — shared lastIndex across call sites would corrupt matchAll/replace.
const HL_CLOZE_SRC = '==((?:[^=]|=(?!=))+)==';


// ============================================================================
//  Default settings — single source of truth for tunables.
// ============================================================================

const DEFAULT_SETTINGS = {
  // Legacy is the only mode users get without an explicit activation.
  mf_us1_mode: 'unified',
  scheduling: {
    a_factor_min: 1.05,
    a_factor_max: 5.0,
    progress_aware: true,
    stall_guard: true,
    quality_hold: 1.0,
    quality_speed_up: 0.95,
    quality_slow_down: 1.05,
    initial_af_base: 2.5,
    initial_af_slope: 0.25,
    initial_af_units_divisor: 10,
    extract_bump: 1.05,
  },
  queue: {
    sidebar_enabled: true,
    default_tag_filter: '',
    sort_key: 'urgency',
    mix_cards: true,
  },
  inline_cards: {
    enabled: true,
    qa_regex: '^Q::\\s*(.+?)\\s*::A::\\s*(.+)$',
    cloze_regex: '\\{\\{c(\\d+)::([^}]+?)(?:::([^}]+?))?\\}\\}',
  },
  spaced_repetition: {
    flashcardTag: 'flashcards/incremental-reading',
    multilineCardSeparator: '?',
    multilineReversedCardSeparator: '??',
  },
  paths: {
    sources: 'Sources/Incremental Reading/Sources',
    extracts: 'Sources/Incremental Reading/Extracts',
    cards: 'Sources/Incremental Reading/Cards',
    attachments: 'Sources/Incremental Reading/Attachments',
    categories: 'Sources/Incremental Reading/Categories',
    dashboard: 'Sources/Incremental Reading/Incremental-Reading-Dashboard.md',
    review_log: 'Sources/Incremental Reading/Review Log.md',
  },
  misc: {
    debug: false,
    date_format: 'DD-MM-YYYY',
    extract_highlight_color: DEFAULT_EXTRACT_HIGHLIGHT_COLOR,
  },
  tree: {
    expanded: [],
    child_warn_threshold: 100,
    show_completed: false,
  },
  session: {
    date: null,
    paths: [],
    types: {},
    readPoints: {},
  },
};

function normalizedExtractHighlightColor(value) {
  const color = String(value || '').trim().toLowerCase();
  return /^#[0-9a-f]{6}$/.test(color) ? color : DEFAULT_EXTRACT_HIGHLIGHT_COLOR;
}

function extractHighlightBackground(value) {
  const color = normalizedExtractHighlightColor(value);
  const number = Number.parseInt(color.slice(1), 16);
  return `rgba(${number >> 16}, ${(number >> 8) & 255}, ${number & 255}, 0.18)`;
}

function excerptHighlightMarkup(value) {
  const text = String(value || '');
  if (!text || /^<mark class="ir-excerpt-text">[\s\S]*<\/mark>$/.test(text)) return text;
  return `<mark class="ir-excerpt-text">${text}</mark>`;
}

//  Date helpers
// ============================================================================

function configuredDateFormat(settings) {
  return dateCore.normalizeDateFormat(settings?.misc?.date_format);
}

function parseDateValue(value, settings) {
  return dateCore.parseDate(value, configuredDateFormat(settings));
}

function formatDateValue(date, settings) {
  return dateCore.formatDate(date, configuredDateFormat(settings));
}

function todayDateString(settings) { return formatDateValue(todayDate(), settings); }

function todayDate() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

function futureDateString(days, settings) {
  const d = todayDate();
  d.setDate(d.getDate() + days);
  return formatDateValue(d, settings);
}

function daysBetween(a, b) {
  return Math.round((a - b) / 86400000);
}

// ============================================================================
//  Scoring helpers
// ============================================================================

function priorityToInterval(priority) {
  const p = Math.min(Math.max(Number(priority) || 50, 1), 100);
  return Math.max(1, Math.ceil(p * 0.15));
}

function urgency(fm, today, settings) {
  const pri = fm.priority ? (101 - fm.priority) * 10 : 0;
  const nr = parseDateValue(fm.next_review, settings);
  if (!nr) return pri;
  const diff = daysBetween(today, nr);
  let u = pri + diff * 2;
  if (diff >= 0) u += 5000;
  return u;
}

function isDue(fm, today, settings) {
  if (!fm.next_review) return true;
  const nr = parseDateValue(fm.next_review, settings);
  if (!nr) return true;
  return nr <= today;
}

function isPastDue(fm, today, settings) {
  if (!fm.next_review) return false;
  const nr = parseDateValue(fm.next_review, settings);
  if (!nr) return false;
  return nr < today;
}

function isActiveIR(fm) {
  if (!fm) return false;
  if (fm.type !== 'source' && fm.type !== 'extract' && fm.type !== 'card') return false;
  if (fm.status === 'done' || fm.status === 'container' ||
      fm.status === 'dismissed' || fm.status === 'inbox') return false;
  return true;
}

function isQueueVisibleIR(fm) {
  if (!fm) return false;
  if (fm.type !== 'source' && fm.type !== 'extract' && fm.type !== 'card') return false;
  return !['done', 'container', 'dismissed'].includes(fm.status);
}

function spacedRepetitionCardIsDue(content, today) {
  const dueDates = [...String(content || '').matchAll(/<!--SR:!?(\d{4}-\d{2}-\d{2})(?:,[^>]*)?-->/g)]
    .map(match => match[1]);
  if (!dueDates.length) return true; // New, unscheduled card.
  const todayString = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  return dueDates.some(date => date <= todayString);
}

function spacedRepetitionScheduleSignature(content) {
  return [...String(content || '').matchAll(/<!--SR:!?[^>]*-->/g)]
    .map(match => match[0])
    .join('\n');
}

function savedQueueCandidates(paths, activePath, fromStart = false) {
  const queue = Array.isArray(paths) ? paths : [];
  const currentIndex = activePath ? queue.indexOf(activePath) : -1;
  return !fromStart && currentIndex >= 0 ? queue.slice(currentIndex + 1) : queue.slice();
}

// ============================================================================
//  A-Factor (topic scheduling) — progress-aware
// ============================================================================
//  Per-rep recompute from the *remaining* material so long unfinished sources
//  stay in active rotation (small a_factor) and short almost-done sources
//  exit quickly (large a_factor). Falls back to a static a_factor when the
//  file has no page/seconds metadata.

function clampAFactor(settings, x) {
  const s = settings.scheduling;
  const n = Number(x);
  if (!Number.isFinite(n) || n <= 1) return s.a_factor_min;
  return Math.max(s.a_factor_min, Math.min(s.a_factor_max, n));
}

function readAFactor(settings, fm) {
  return clampAFactor(settings, fm?.a_factor);
}

function initialAFactor(settings, { total_pages, total_seconds } = {}) {
  const s = settings.scheduling;
  let units = null;
  if (Number(total_pages) > 0) units = Number(total_pages);
  else if (Number(total_seconds) > 0) units = Number(total_seconds) / 60;
  if (!units || units < 1) return 2.0;
  const af = s.initial_af_base - s.initial_af_slope * Math.log2(units / s.initial_af_units_divisor);
  return Math.max(s.a_factor_min, Math.min(2.5, af));
}

// ============================================================================
const round4 = (x) => Math.round(x * 10000) / 10000;

//  Link parsing
// ============================================================================

function linkTarget(value) {
  if (!value) return null;
  const s = String(value);
  const m = s.match(/\[\[([^\]\|]+)(?:\|[^\]]*)?\]\]/);
  return m ? m[1].trim() : s.trim();
}

function linkPointsTo(value, target) {
  const t = linkTarget(value);
  return t === target;
}

// ============================================================================
//  Inline cards — parse Q::A / cloze / {{c1::...}} forms out of a note body.
//  Each match yields a stable id so repeated exports can avoid duplicates.
// ============================================================================

function inlineCardId(filePath, literal) {
  let h = 0x811c9dc5;
  const s = `${filePath}\n${literal}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (h * 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function parseInlineCards(filePath, body, settings) {
  const s = settings.inline_cards;
  if (!s.enabled) return [];
  const lines = body.split('\n');
  const out = [];

  let qa, cloze;
  try {
    qa = new RegExp(s.qa_regex);
    cloze = new RegExp(s.cloze_regex, 'g');
  } catch (error) {
    throw new Error(`Invalid inline-card regular expression: ${error.message}`);
  }
  if (qa.global) throw new Error('The Q::A regular expression must not use the global flag.');

  // The same literal (e.g. `==voltage angle==`) on two lines hashes to the same
  // id, colliding so only one card is gradable and the other sticks in the queue.
  // Salt repeats with `#2`, `#3`… The first occurrence keeps the plain hash, so
  // ids for unique literals stay backward-compatible with existing review state.
  const seen = new Set();
  const uniqId = (literal) => {
    let id = inlineCardId(filePath, literal);
    let n = 1;
    while (seen.has(id)) id = inlineCardId(filePath, `${literal}#${++n}`);
    seen.add(id);
    return id;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(qa);
    if (m) {
      out.push({
        id: uniqId(m[0]),
        line: i,
        type: 'qa',
        question: m[1],
        answer: m[2],
      });
      continue;
    }
    for (const cm of line.matchAll(cloze)) {
      out.push({
        id: uniqId(cm[0]),
        line: i,
        type: 'cloze',
        cloze_index: Number(cm[1]),
        text: cm[2],
        hint: cm[3] || null,
        full_line: line,
      });
    }
    for (const hm of line.matchAll(new RegExp(HL_CLOZE_SRC, 'g'))) {
      out.push({
        id: uniqId(hm[0]),
        line: i,
        type: 'cloze',
        cloze_index: 1,
        text: hm[1],
        hint: null,
        full_line: line,
      });
    }
  }
  return out;
}

//  Modal helpers
// ============================================================================

class TextPromptModal extends Modal {
  constructor(app, title, defaultValue, resolve) {
    super(app);
    this.title = title;
    this.defaultValue = defaultValue ?? '';
    this.resolve = resolve;
    this._resolved = false;
  }
  onOpen() {
    this.titleEl.setText(this.title);
    const { contentEl } = this;
    contentEl.empty();
    const input = contentEl.createEl('input', { cls: 'ir-modal-input' });
    input.type = 'text';
    input.value = this.defaultValue;
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); this._submit(input.value); }
      else if (e.key === 'Escape') { e.preventDefault(); this._cancel(); }
    });
    const row = contentEl.createDiv({ cls: 'modal-button-container' });
    const submit = row.createEl('button', { text: 'OK', cls: 'mod-cta' });
    submit.addEventListener('click', () => this._submit(input.value));
    const cancel = row.createEl('button', { text: 'Cancel' });
    cancel.addEventListener('click', () => this._cancel());
    // Defer focus a tick so any closing modal above us releases focus first.
    window.setTimeout(() => { input.focus(); input.select(); }, 20);
  }
  _submit(v) {
    if (this._resolved) return;
    this._resolved = true;
    this.close();
    this.resolve(v);
  }
  _cancel() {
    if (this._resolved) return;
    this._resolved = true;
    this.close();
    this.resolve(null);
  }
  onClose() {
    this.contentEl.empty();
    if (!this._resolved) {
      this._resolved = true;
      this.resolve(null);
    }
  }
}

class GenericSuggestModal extends FuzzySuggestModal {
  constructor(app, items, displayFn, resolve, placeholder) {
    super(app);
    this.items = items;
    this.displayFn = displayFn;
    this.resolve = resolve;
    this._chose = false;
    this._chosen = null;
    this._resolved = false;
    if (placeholder) this.setPlaceholder(placeholder);
  }
  getItems() { return this.items; }
  getItemText(i) { return this.displayFn(i); }
  // Resolve immediately on selection. Earlier "defer to onClose" was a
  // workaround for chained-modal focus loss, but evidence shows Obsidian
  // calls `close()` synchronously after `onChooseItem`, so by the time the
  // promise consumer runs, the modal is already gone.
  onChooseItem(i, evt) {
    if (this._resolved) return;
    this._resolved = true;
    this.resolve(i);
  }
  onClose() {
    super.onClose?.();
    // Obsidian fires `close()` BEFORE `onChooseItem` in current builds, so
    // we can't resolve null here directly — onChooseItem fires immediately
    // after and would arrive too late. Defer the cancel-resolve so a real
    // selection has time to land first.
    setTimeout(() => {
      if (this._resolved) return;
      this._resolved = true;
      this.resolve(null);
    }, 50);
  }
}

class ConfirmModal extends Modal {
  constructor(app, title, message, resolve) {
    super(app);
    this.title = title;
    this.message = message;
    this.resolve = resolve;
    this._resolved = false;
  }
  onOpen() {
    this.titleEl.setText(this.title);
    const { contentEl } = this;
    contentEl.empty();
    if (this.message) contentEl.createEl('p', { text: this.message });
    const row = contentEl.createDiv({ cls: 'modal-button-container' });
    const yes = row.createEl('button', { text: 'OK', cls: 'mod-cta' });
    yes.addEventListener('click', () => this._answer(true));
    const no = row.createEl('button', { text: 'Cancel' });
    no.addEventListener('click', () => this._answer(false));
    const onKey = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); this._answer(true); }
      else if (e.key === 'Escape') { e.preventDefault(); this._answer(false); }
    };
    contentEl.addEventListener('keydown', onKey);
    window.setTimeout(() => yes.focus(), 20);
  }
  _answer(v) {
    if (this._resolved) return;
    this._resolved = true;
    this.close();
    this.resolve(v);
  }
  onClose() {
    this.contentEl.empty();
    if (!this._resolved) {
      this._resolved = true;
      this.resolve(false);
    }
  }
}

class LongTextModal extends Modal {
  constructor(app, title, defaultValue, resolve) {
    super(app);
    this.title = title;
    this.defaultValue = defaultValue ?? '';
    this.resolve = resolve;
    this._resolved = false;
  }
  onOpen() {
    this.titleEl.setText(this.title);
    const { contentEl } = this;
    contentEl.empty();
    const ta = contentEl.createEl('textarea', { cls: 'ir-modal-textarea' });
    ta.value = this.defaultValue;
    const row = contentEl.createDiv({ cls: 'modal-button-container' });
    const submit = row.createEl('button', { text: 'OK', cls: 'mod-cta' });
    submit.addEventListener('click', () => this._submit(ta.value));
    const cancel = row.createEl('button', { text: 'Cancel' });
    cancel.addEventListener('click', () => this._cancel());
    window.setTimeout(() => ta.focus(), 20);
  }
  _submit(v) {
    if (this._resolved) return;
    this._resolved = true;
    this.close();
    this.resolve(v);
  }
  _cancel() {
    if (this._resolved) return;
    this._resolved = true;
    this.close();
    this.resolve(null);
  }
  onClose() {
    this.contentEl.empty();
    if (!this._resolved) {
      this._resolved = true;
      this.resolve(null);
    }
  }
}

// ------------------------------------------------------------------
//  OcclusionModal — drag-select rectangles over an image, commit
//  produces { rects: [{x,y,w,h}], mode: 'hide-one'|'show-one' } where
//  coords are fractions of the natural image dimensions (0..1).
//  Two commit buttons mirror SuperMemo: Hide-one / Show-one.
// ------------------------------------------------------------------
class OcclusionModal extends Modal {
  constructor(app, imageSrc, resolve) {
    super(app);
    this.imageSrc = imageSrc;
    this.resolve = resolve;
    this._resolved = false;
    this.rects = [];        // committed rects (in fractional 0..1 coords)
    this.dragStart = null;  // {x, y} in fractional coords, null if not dragging
    this.dragNow = null;
  }
  onOpen() {
    this.titleEl.setText('Occlusion: drag to draw rectangles');
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('ir-occ-modal');

    contentEl.createEl('p', {
      cls: 'ir-occ-help',
      text: 'Click-drag to add a rectangle. Right-click to remove. Shift+click a rect to set/clear its label. Choose mode at bottom to generate cards.'
    });

    const wrap = contentEl.createDiv({ cls: 'ir-occ-wrap' });

    const img = wrap.createEl('img', { cls: 'ir-occ-img' });
    img.src = this.imageSrc;
    img.draggable = false;

    const overlay = wrap.createDiv({ cls: 'ir-occ-overlay' });

    this.wrap = wrap;
    this.overlay = overlay;
    this.img = img;

    img.addEventListener('load', () => this._renderRects());

    const localFrac = (e) => {
      const r = overlay.getBoundingClientRect();
      return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
    };
    overlay.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      this.dragStart = localFrac(e);
      this.dragNow = this.dragStart;
      this._renderRects();
    });
    window.addEventListener('mousemove', this._mouseMove = (e) => {
      if (!this.dragStart) return;
      this.dragNow = localFrac(e);
      this._renderRects();
    });
    window.addEventListener('mouseup', this._mouseUp = (e) => {
      if (!this.dragStart) return;
      const a = this.dragStart, b = this.dragNow || this.dragStart;
      const x = Math.max(0, Math.min(a.x, b.x));
      const y = Math.max(0, Math.min(a.y, b.y));
      const w = Math.min(1 - x, Math.abs(a.x - b.x));
      const h = Math.min(1 - y, Math.abs(a.y - b.y));
      this.dragStart = null; this.dragNow = null;
      // Reject tiny rects (treat as misclick)
      if (w > 0.005 && h > 0.005) this.rects.push({ x, y, w, h });
      this._renderRects();
    });

    const buttonRow = contentEl.createDiv({ cls: 'modal-button-container ir-occ-btnrow' });

    const hideOneBtn = buttonRow.createEl('button', { text: 'Generate: hide-one (N cards)', cls: 'mod-cta' });
    hideOneBtn.title = 'One card per rect; each card hides exactly that rect, reveals others.';
    hideOneBtn.addEventListener('click', () => this._commit('hide-one'));

    const showOneBtn = buttonRow.createEl('button', { text: 'Generate: show-one (N cards)' });
    showOneBtn.title = 'One card per rect; each card shows only that rect, hides others.';
    showOneBtn.addEventListener('click', () => this._commit('show-one'));

    const clearBtn = buttonRow.createEl('button', { text: 'Clear' });
    clearBtn.addEventListener('click', () => { this.rects = []; this._renderRects(); });

    const cancelBtn = buttonRow.createEl('button', { text: 'Cancel' });
    cancelBtn.addEventListener('click', () => this._cancel());

    this.statusEl = contentEl.createDiv({ cls: 'ir-occ-status' });
    this._updateStatus();
  }
  _updateStatus() {
    if (this.statusEl) this.statusEl.setText(`${this.rects.length} rectangle(s) drawn`);
  }
  _renderRects() {
    if (!this.overlay) return;
    this.overlay.empty();
    const drawCover = (r, color, idx) => {
      const div = this.overlay.createDiv({ cls: 'ir-occ-cover' });
      // Position is data-driven (fractional rect), so it stays inline via CSS vars.
      div.style.setProperty('--ir-x', (r.x * 100) + '%');
      div.style.setProperty('--ir-y', (r.y * 100) + '%');
      div.style.setProperty('--ir-w', (r.w * 100) + '%');
      div.style.setProperty('--ir-h', (r.h * 100) + '%');
      div.style.setProperty('--ir-cover-bg', color);
      if (idx != null) {
        const labelSuffix = r.label ? ` — "${r.label}"` : '';
        div.title = `Rect ${idx + 1}${labelSuffix} · shift+click=label · right-click=remove`;
        div.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          this.rects.splice(idx, 1);
          this._renderRects();
        });
        div.addEventListener('click', async (e) => {
          if (!e.shiftKey) return;
          e.preventDefault();
          e.stopPropagation();
          const cur = this.rects[idx]?.label || '';
          const next = await askText(this.app, `Label for rect ${idx + 1} (empty = clear)`, cur);
          if (next === null) return;
          if (next.trim() === '') delete this.rects[idx].label;
          else this.rects[idx].label = next.trim();
          this._renderRects();
        });
        if (r.label) {
          div.createDiv({ cls: 'ir-occ-label', text: r.label });
        }
      }
      return div;
    };
    this.rects.forEach((r, i) => drawCover(r, 'rgba(255, 215, 0, 0.55)', i));
    if (this.dragStart && this.dragNow) {
      const a = this.dragStart, b = this.dragNow;
      const r = {
        x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
        w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y),
      };
      drawCover(r, 'rgba(255, 100, 100, 0.40)');
    }
    this._updateStatus();
  }
  _commit(mode) {
    if (this._resolved) return;
    if (this.rects.length === 0) { notifyUser('Draw at least one rectangle first.'); return; }
    this._resolved = true;
    this.close();
    this.resolve({ rects: this.rects.slice(), mode });
  }
  _cancel() {
    if (this._resolved) return;
    this._resolved = true;
    this.close();
    this.resolve(null);
  }
  onClose() {
    if (this._mouseMove) window.removeEventListener('mousemove', this._mouseMove);
    if (this._mouseUp) window.removeEventListener('mouseup', this._mouseUp);
    this.contentEl.empty();
    if (!this._resolved) {
      this._resolved = true;
      this.resolve(null);
    }
  }
}

function askOcclusion(app, imageSrc) {
  return new Promise((res) => new OcclusionModal(app, imageSrc, res).open());
}

// ------------------------------------------------------------------
function askText(app, title, defaultValue = '') {
  return new Promise((res) => new TextPromptModal(app, title, defaultValue, res).open());
}

function pickFuzzy(app, items, displayFn, placeholder = '') {
  return new Promise((res) => new GenericSuggestModal(app, items, displayFn, res, placeholder).open());
}

function confirmDialog(app, title, message = '') {
  return new Promise((res) => new ConfirmModal(app, title, message, res).open());
}

function askLong(app, title, defaultValue = '') {
  return new Promise((res) => new LongTextModal(app, title, defaultValue, res).open());
}

async function pickFromList(app, displays, values, placeholder = '') {
  if (!values || values.length === 0) return null;
  const items = displays.map((d, i) => ({ d, v: values[i] }));
  const picked = await pickFuzzy(app, items, (i) => i.d, placeholder);
  return picked ? picked.v : null;
}

// ============================================================================
//  Vault helpers
// ============================================================================

function vaultAbsPath(app, relPath) {
  const adapter = app.vault.adapter;
  if (!(adapter instanceof FileSystemAdapter)) return null;
  if (relPath) return adapter.getFullPath(normalizePath(relPath));
  const base = adapter.getBasePath();
  return base.endsWith('/') ? base : base + '/';
}

function getFm(app, file) {
  return file ? app.metadataCache.getFileCache(file)?.frontmatter : null;
}

// View refreshes used to run after every edit in the vault. Keep a compact
// signature of only the metadata the dashboard, queue, and tree actually use,
// so changing a note's body does not rebuild all three views while typing.
const IR_VIEW_FRONTMATTER_FIELDS = [
  'type', 'status', 'priority', 'next_review', 'last_reviewed', 'parent',
  'source', 'tree_root', 'tree_order', 'tags', 'checkpoints',
];

function irViewSignature(app, file) {
  if (!file || file.extension !== 'md') return null;
  const cache = app.metadataCache.getFileCache(file);
  const fm = cache?.frontmatter;
  if (!fm || !['category', 'source', 'extract', 'card'].includes(fm.type)) return null;
  const selected = {};
  for (const key of IR_VIEW_FRONTMATTER_FIELDS) selected[key] = fm[key];
  const inlineTags = (cache.tags || []).map(tag => tag.tag);
  return JSON.stringify([selected, inlineTags]);
}

function isViewVisible(view) {
  const el = view?.containerEl;
  if (!el?.isConnected) return false;
  return el.offsetParent !== null || (typeof el.getClientRects === 'function' && el.getClientRects().length > 0);
}

// Obsidian's cachedRead still returns a promise. Checking hundreds of card
// notes serially makes opening a session scale with the sum of every read.
// A small worker pool overlaps the independent reads without flooding a vault.
async function filterAsyncConcurrent(items, predicate, concurrency = 16) {
  const keep = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor++;
      keep[index] = await predicate(items[index], index);
    }
  };
  const count = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: count }, worker));
  return items.filter((_item, index) => keep[index]);
}

function configuredPath(settings, key, fallback) {
  const value = String(settings?.paths?.[key] || fallback).trim();
  return normalizePath(value);
}

function isPathInIRCollection(settings, path) {
  const normalized = normalizePath(String(path || ''));
  return [
    configuredPath(settings, 'sources', SOURCES_FOLDER),
    configuredPath(settings, 'extracts', EXTRACTS_FOLDER),
    configuredPath(settings, 'cards', CARDS_FOLDER),
    configuredPath(settings, 'categories', CATEGORIES_FOLDER),
  ].some(folder => normalized === folder || normalized.startsWith(folder + '/'));
}

function getAllIRFiles(app, settings) {
  const folders = [
    configuredPath(settings, 'sources', SOURCES_FOLDER),
    configuredPath(settings, 'extracts', EXTRACTS_FOLDER),
    configuredPath(settings, 'cards', CARDS_FOLDER),
    configuredPath(settings, 'categories', CATEGORIES_FOLDER),
  ];
  const files = new Map();
  for (const folder of folders) {
    for (const file of filesInFolder(app, folder)) {
      if (file.extension === 'md') files.set(file.path, file);
    }
  }
  return Array.from(files.values());
}

function filesInFolder(app, folderPath) {
  const root = app.vault.getAbstractFileByPath(normalizePath(folderPath));
  if (!root) return [];
  const out = [];
  const visit = (node) => {
    if (node instanceof TFile) { out.push(node); return; }
    if (Array.isArray(node.children)) for (const child of node.children) visit(child);
  };
  visit(root);
  return out;
}

function getEditorForFile(app, file) {
  for (const leaf of app.workspace.getLeavesOfType('markdown')) {
    if (leaf.view?.file?.path === file.path) return leaf.view.editor;
  }
  return null;
}

function frontmatterEndOffset(content) {
  if (!content.startsWith('---\n')) return 0;
  const second = content.indexOf('\n---\n', 4);
  return second === -1 ? 0 : second + 5;
}

function markerLineNumber(content) {
  const match = String(content).match(/(?:📍\s*)?<!--ir-readpoint-->/);
  if (!match) return 0;
  return (content.slice(0, match.index).match(/\n/g) || []).length + 1;
}

// Sanitize basename → safe folder name (strip path-illegal chars, collapse ws).
function slugifyForFolder(s) {
  return String(s).replace(/[\\/:*?"<>|#^[\]]/g, '').replace(/\s+/g, ' ').trim();
}

// SHA-1 → 12 hex chars. Stable, collision-safe enough for clipboard de-dupe.
async function shortHashOfBytes(arrayBuffer) {
  const digest = await crypto.subtle.digest('SHA-1', arrayBuffer);
  return Array.from(new Uint8Array(digest)).slice(0, 6)
    .map(b => b.toString(16).padStart(2, '0')).join('');
}

// Read PNG from clipboard. Returns { bytes: ArrayBuffer, mime: 'image/png' } or null.
async function readImageFromClipboard() {
  if (!navigator.clipboard?.read) return null;
  try {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const imgType = item.types.find(t => t.startsWith('image/'));
      if (!imgType) continue;
      const blob = await item.getType(imgType);
      const bytes = await blob.arrayBuffer();
      return { bytes, mime: imgType };
    }
  } catch (e) { /* permission or no image */ }
  return null;
}

// Ensure folder exists. Recursive (Obsidian's createFolder is shallow).
async function ensureFolder(app, path) {
  if (app.vault.getAbstractFileByPath(path)) return;
  const parts = path.split('/');
  let cur = '';
  for (const p of parts) {
    cur = cur ? `${cur}/${p}` : p;
    if (!app.vault.getAbstractFileByPath(cur)) {
      try { await app.vault.createFolder(cur); }
      catch (e) { if (!String(e?.message || '').includes('exists')) throw e; }
    }
  }
}

// Resolve source TFile + fm from active. Returns { tfile, fm } or null.
async function resolveSourceFromActive(app, settings) {
  const active = app.workspace.getActiveFile();
  if (!active) { notifyUser('No active file.'); return null; }

  if (active.extension === 'md') {
    const fm = getFm(app, active);
    if (fm?.type === 'source') return { tfile: active, fm };
    notifyUser('Active note is not an incremental reading source.');
    return null;
  }

  if (active.extension !== 'pdf') {
    notifyUser('Active file must be a source note or PDF.');
    return null;
  }

  const absPath = vaultAbsPath(app, active.path);
  if (!absPath) { notifyUser('Cannot resolve filesystem path.'); return null; }

  // Match by:
  //   1. exact filesystem path equality for an external PDF
  //   2. suffix match for vault PDFs (PDF++ case — active.path is vault-relative,
  //      pdf_path may store the same vault-absolute path or vault-relative)
  //   3. explicit pdf_vault_path field (preferred for PDF++-only sources)
  const vaultRel = active.path;
  const candidates = [];
  for (const f of filesInFolder(app, configuredPath(settings, 'sources', SOURCES_FOLDER))) {
    if (f.extension !== 'md') continue;
    const fm = getFm(app, f);
    if (fm?.type !== 'source') continue;
    const pdfPath = fm.pdf_path || fm.sioyek_path;
    const pdfVault = fm.pdf_vault_path;
    if (
      (pdfPath && (pdfPath === absPath || pdfPath === vaultRel || (typeof pdfPath === 'string' && pdfPath.endsWith('/' + vaultRel)))) ||
      (pdfVault && pdfVault === vaultRel)
    ) {
      candidates.push({ tfile: f, fm });
    }
  }
  if (candidates.length === 0) {
    notifyUser('No source note links to this PDF via pdf_path or pdf_vault_path.');
    return null;
  }
  if (candidates.length === 1) return candidates[0];

  let page = null;
  try {
    const eph = app.workspace.getMostRecentLeaf()?.getEphemeralState?.();
    const m = (eph?.subpath || '').match(/page=(\d+)/);
    if (m) page = parseInt(m[1], 10);
  } catch (e) { /* ignore */ }

  if (page != null) {
    const inRange = candidates.find(c => {
      const s = Number(c.fm.page_start) || null;
      const e = Number(c.fm.page_end) || null;
      return s && e && page >= s && page <= e;
    });
    if (inRange) return inRange;
  }

  return await pickFuzzy(
    app,
    candidates,
    c => `${c.tfile.basename}${(c.fm.page_start != null && c.fm.page_end != null) ? `  p.${c.fm.page_start}–${c.fm.page_end}` : ''}`,
    'Pick the source for this PDF',
  );
}

// Resolve a source/extract parent from active. If active is a card, follow
// its `source` frontmatter link up to the parent source/extract. Used by
// element-creation commands (extract / flashcard / image-extract) so they
// work when invoked from inside a card during review.
async function resolveSourceOrExtractFromActive(app, settings) {
  const active = app.workspace.getActiveFile();
  if (!active) { notifyUser('No active file.'); return null; }

  if (active.extension === 'md') {
    const fm = getFm(app, active);
    if (fm?.type === 'source' || fm?.type === 'extract') {
      return { tfile: active, fm };
    }
    if (fm?.type === 'card') {
      const m = String(fm.source || '').match(/\[\[([^\]|#]+)/);
      if (!m) { notifyUser('Card has no source link.'); return null; }
      const parentName = m[1].trim();
      const parentTf = app.metadataCache.getFirstLinkpathDest(parentName, active.path)
        || getAllIRFiles(app, settings).find(f => f.basename === parentName);
      if (!parentTf) { notifyUser(`Parent not found: ${parentName}`); return null; }
      const parentFm = getFm(app, parentTf);
      if (!parentFm || (parentFm.type !== 'source' && parentFm.type !== 'extract')) {
        notifyUser('Card parent is not a source/extract.'); return null;
      }
      return { tfile: parentTf, fm: parentFm };
    }
    notifyUser('Active note is not an incremental reading source, extract, or card.');
    return null;
  }

  if (active.extension === 'pdf') return await resolveSourceFromActive(app, settings);
  notifyUser('Active file must be an incremental reading element or PDF.');
  return null;
}

// Resolve any IR element from active (source / extract / card). Falls back
// to source-resolution when active is a PDF.
async function resolveIRFromActive(app, settings, { allowCard = true, allowPdfFallback = true } = {}) {
  const active = app.workspace.getActiveFile();
  if (!active) { notifyUser('No active file.'); return null; }
  if (active.extension === 'md') {
    const fm = getFm(app, active);
    if (!fm) { notifyUser('No frontmatter on active note.'); return null; }
    if (fm.type !== 'source' && fm.type !== 'extract' && (!allowCard || fm.type !== 'card')) {
      notifyUser(`Active note is not an IR ${allowCard ? 'source/extract/card' : 'source/extract'}.`);
      return null;
    }
    return { tfile: active, fm };
  }
  if (active.extension === 'pdf' && allowPdfFallback) {
    return await resolveSourceFromActive(app, settings);
  }
  notifyUser('Active file must be an incremental reading element or linked PDF.');
  return null;
}

// Subtree walk using the same parent precedence as treeCore.effectiveParent:
// tree_root -> none, explicit parent -> parent, no parent -> legacy source.
// Path-aware links, aliases and case are resolved against the actual IR files.
// strict=true is used by write operations; it refuses when an invalid relation
// could affect the requested subtree, before any Frontmatter is written.
function walkSubtree(app, settings, rootBasename, rootPath, {
  includeCards = true,
  rows = null,
  strict = false,
  onIssue = null,
} = {}) {
  const allPages = (rows || getAllIRFiles(app, settings).map(f => ({ tfile: f, fm: getFm(app, f) })))
    .filter(p => p.fm && (p.fm.type === 'source' || p.fm.type === 'extract' || (includeCards && p.fm.type === 'card')));
  const pageByPath = new Map();
  const byBasename = new Map();
  for (const page of allPages) {
    pageByPath.set(page.tfile.path.toLowerCase(), page);
    const key = page.tfile.basename.toLowerCase();
    if (!byBasename.has(key)) byBasename.set(key, []);
    byBasename.get(key).push(page);
  }

  const issues = [];
  const addIssue = (page, code, link, role, extra = {}) => {
    issues.push({ page, code, link: link || null, role, ...extra });
  };

  const normalizeLinkPath = (value) => {
    let name = String(value || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '').toLowerCase();
    if (name.endsWith('.md')) name = name.slice(0, -3);
    return name;
  };
  const resolveLink = (link) => {
    const raw = treeCore.linkTargetName(link);
    if (!raw) return { page: null, code: 'MISSING' };
    const key = String(raw).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '').toLowerCase();
    const noExt = key.endsWith('.md') ? key.slice(0, -3) : key;
    if (noExt.includes('/')) {
      const matches = allPages.filter(p => normalizeLinkPath(p.tfile.path) === noExt);
      if (matches.length === 1) return { page: matches[0], code: null };
      return { page: null, code: matches.length ? 'AMBIGUOUS' : 'MISSING' };
    }
    const matches = byBasename.get(noExt) || [];
    if (matches.length === 1) return { page: matches[0], code: null };
    return { page: null, code: matches.length ? 'AMBIGUOUS' : 'MISSING' };
  };
  const linkMatchesPage = (link, page) => {
    const raw = treeCore.linkTargetName(link);
    if (!raw) return false;
    const key = String(raw).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '').toLowerCase();
    const noExt = key.endsWith('.md') ? key.slice(0, -3) : key;
    if (noExt.includes('/')) return normalizeLinkPath(page.tfile.path) === noExt;
    return page.tfile.basename.toLowerCase() === noExt;
  };

  const rootKey = String(rootBasename || '').toLowerCase();
  let rootPage = pageByPath.get(String(rootPath || '').toLowerCase());
  if (!rootPage) {
    const matches = byBasename.get(rootKey) || [];
    if (matches.length === 1) rootPage = matches[0];
  }
  if (!rootPage) {
    addIssue(null, 'ROOT_NOT_FOUND', rootBasename, 'root');
    if (strict) {
      const error = new Error(`Subtree root not found: ${rootBasename}`);
      error.code = 'SUBTREE_ROOT';
      error.issues = issues;
      throw error;
    }
    return [];
  }
  if ((byBasename.get(rootPage.tfile.basename.toLowerCase()) || []).length > 1) {
    addIssue(rootPage, 'AMBIGUOUS_ROOT', rootPage.tfile.basename, 'root');
  }

  const childrenByParentPath = new Map();
  for (const page of allPages) {
    if (page === rootPage) continue;
    const fm = page.fm;
    if (fm.tree_root === true) continue;
    const hasParentField = Object.prototype.hasOwnProperty.call(fm, 'parent');
    const parentLink = hasParentField ? treeCore.linkTargetName(fm.parent) : null;
    const sourceLink = treeCore.linkTargetName(fm.source);
    let target = null;
    let invalid = null;
    if (hasParentField) {
      if (!parentLink) {
        invalid = { code: 'INVALID_PARENT', link: fm.parent == null ? '' : String(fm.parent), role: 'parent' };
      } else {
        const resolved = resolveLink(parentLink);
        if (resolved.page) target = resolved.page;
        else invalid = { code: resolved.code, link: parentLink, role: 'parent' };
      }
    } else if (sourceLink) {
      const resolved = resolveLink(sourceLink);
      if (resolved.page) target = resolved.page;
      else invalid = { code: resolved.code, link: sourceLink, role: 'source' };
    }
    if (invalid) {
      addIssue(page, invalid.code, invalid.link, invalid.role, { sourceLink });
      continue;
    }
    if (target) {
      const key = target.tfile.path.toLowerCase();
      if (!childrenByParentPath.has(key)) childrenByParentPath.set(key, []);
      childrenByParentPath.get(key).push(page);
    }
  }

  const visited = new Map([[rootPage.tfile.path, rootPage]]);
  const queue = [{ page: rootPage, depth: 0 }];
  while (queue.length) {
    const current = queue.shift();
    const children = childrenByParentPath.get(current.page.tfile.path.toLowerCase()) || [];
    // Cards are traversal leaves: their children must never be pulled into a
    // write scope, even if a malformed Extract was attached below a Card.
    if (current.page.fm.type === 'card') continue;
    for (const child of children) {
      if (visited.has(child.tfile.path)) {
        addIssue(child, 'CYCLE', treeCore.linkTargetName(child.fm.parent) || treeCore.linkTargetName(child.fm.source), 'cycle');
        continue;
      }
      if (current.depth >= 64) {
        addIssue(child, 'TOO_DEEP', treeCore.linkTargetName(child.fm.parent) || treeCore.linkTargetName(child.fm.source), 'depth');
        continue;
      }
      visited.set(child.tfile.path, child);
      queue.push({ page: child, depth: current.depth + 1 });
    }
  }

  // The seed's own parent normally lies outside the subtree, but if it points
  // back into the visited set the parent graph is cyclic.
  if (rootPage.fm && rootPage.fm.tree_root !== true) {
    const rootParentLink = treeCore.linkTargetName(rootPage.fm.parent)
      || treeCore.linkTargetName(rootPage.fm.source);
    if (rootParentLink) {
      const rootParent = resolveLink(rootParentLink).page;
      if (rootParent && visited.has(rootParent.tfile.path)) {
        addIssue(rootPage, 'CYCLE', rootParentLink, 'cycle');
      }
    }
  }

  const visitedPages = Array.from(visited.values());
  const relatedIssues = issues.filter(issue => {
    if (!issue.page) return true;
    if (issue.role === 'root') return true;
    if (issue.role === 'cycle' || issue.role === 'depth') return true;
    const links = [issue.link];
    // An invalid explicit parent must not fall back to source, but a source
    // pointing into this subtree still makes membership ambiguous.
    if (issue.role === 'parent' && issue.sourceLink) links.push(issue.sourceLink);
    return links.some(link => visitedPages.some(page => linkMatchesPage(link, page)));
  });

  if (relatedIssues.length && onIssue) {
    for (const issue of relatedIssues) onIssue(issue);
  }
  if (strict && relatedIssues.length) {
    const first = relatedIssues[0];
    const pageName = first.page ? first.page.tfile.basename : rootBasename;
    const error = new Error(`Unsafe subtree relation near "${pageName}" (${first.code})`);
    error.code = 'SUBTREE_RELATION';
    error.issues = relatedIssues;
    throw error;
  }
  return visitedPages.map(page => ({ tfile: page.tfile, fm: page.fm }));
}

// ============================================================================
//  Visual learning — card generation policy
// ============================================================================
//
// Decides how many cards to spawn from a set of drawn rectangles, and
// which rect is the "question" for each. Two SuperMemo-canon modes:
//
//   hide-one : N cards. Each card hides ITS rect, reveals others.
//              Use for "what is this thing?" — anatomy labels, map regions,
//              labelled diagrams.
//
//   show-one : N cards. Each card shows ONLY its rect, hides others.
//              Use for "given this fragment alone, what surrounds it?" —
//              forces recall of context from a single landmark.
//
// Returns: Array<{ questionIndex: number }>. One element per generated card.
//
// LEARNING-MODE STUB — the default behavior generates one card per rect,
// each card pointing to its own rect as the question. Customise to:
//   - Skip generating cards for "label" rects (e.g. rects you only want as
//     visible context but never as questions). Filter before mapping.
//   - Collapse to ONE multi-blank card: return [{ questionIndex: -1 }] and
//     teach the renderer to treat -1 as "all rects are questions".
//   - Mix modes: pass a different `mode` for some rects (would also need
//     storage shape change so renderer knows).
function generateCardsFromRects(rects, mode) {
  // TODO(you): refine this policy. Default: 1 card per rect, in draw order.
  return rects.map((_r, i) => ({ questionIndex: i }));
}

// ============================================================================
//  Sidebar Queue View
// ============================================================================

const IR_QUEUE_VIEW_TYPE = 'ir-queue-view';

class IRQueueView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.filter = plugin.settings.queue.default_tag_filter || '';
    this.refreshTimer = null;
    this.contentLeaf = null;
    this.modifyTimer = null;
    this.timelineTimer = null;
    this.rowsGeneration = 0;
    this.queueRevision = 0;
    this.queueModel = null;
    this.queueModelPromise = null;
    this.timelineEl = null;
    this.activeTimelinePath = null;
    this.collectionRevision = 0;
    this.sectionLimits = new Map();
    this.needsRowsRender = false;
  }

  getViewType() { return IR_QUEUE_VIEW_TYPE; }
  getDisplayText() { return 'Reading queue'; }
  getIcon() { return 'list-checks'; }

  async onOpen() {
    this.collectionRevision = this.plugin.irCollectionRevision;
    this._render();
    this.registerEvent(this.plugin.app.metadataCache.on('changed', (file) => {
      if (this.collectionRevision === this.plugin.irCollectionRevision) return;
      this.collectionRevision = this.plugin.irCollectionRevision;
      this._invalidateQueueModel();
      this._scheduleRowsRender('metadata');
      if (!this.plugin.directQueueNavigation
          && file.path === this.plugin.app.workspace.getActiveFile()?.path) this._refreshTimeline(true);
    }));
    // Spaced Repetition stores scheduling in an HTML comment in the card body,
    // so card-body writes are the one non-frontmatter edit that affects queues.
    this.registerEvent(this.plugin.app.vault.on('modify', (file) => {
      if (!isPathInIRCollection(this.plugin.settings, file?.path)) return;
      if (getFm(this.plugin.app, file)?.type !== 'card') return;
      this._invalidateQueueModel();
      // Spaced Repetition can write several times while accepting an answer.
      // Keep the model invalid but leave rendering to an explicit refresh.
      this.needsRowsRender = true;
    }));
    for (const event of ['create', 'delete', 'rename']) {
      this.registerEvent(this.plugin.app.vault.on(event, (file, oldPath) => {
        const relevant = event === 'rename'
          ? isPathInIRCollection(this.plugin.settings, file?.path)
            || isPathInIRCollection(this.plugin.settings, oldPath)
          : isPathInIRCollection(this.plugin.settings, file?.path);
        if (!relevant) return;
        this._invalidateQueueModel();
        this._scheduleRowsRender(`vault-${event}`);
      }));
    }
    // Navigation changes only the active note's timeline. Queue rows are
    // independent of the active file and must not be rebuilt on every click.
    this.registerEvent(this.plugin.app.workspace.on('file-open', file => {
      if (!this.plugin.directQueueNavigation) this._scheduleTimelineRefresh(file);
    }));
    this.registerEvent(this.plugin.app.workspace.on('active-leaf-change', () => {
      if (this.plugin.directQueueNavigation) return;
      if (this.needsRowsRender && this.plugin.app.workspace.activeLeaf === this.leaf) {
        this._scheduleRowsRender('visible');
      }
    }));
    this._scheduleDateRefresh();
  }

  async onClose() {
    if (this.refreshTimer) window.clearTimeout(this.refreshTimer);
    if (this.modifyTimer) window.clearTimeout(this.modifyTimer);
    if (this.timelineTimer) window.clearTimeout(this.timelineTimer);
  }

  _invalidateQueueModel() {
    this.queueRevision++;
    this.queueModel = null;
    this.queueModelPromise = null;
  }

  _scheduleRowsRender(reason) {
    if (this.plugin.directQueueNavigation) return;
    if (this.plugin.collectionRenderDeferrals > 0) {
      this.needsRowsRender = true;
      return;
    }
    if (!isViewVisible(this)) {
      this.needsRowsRender = true;
      return;
    }
    this.needsRowsRender = false;
    if (this.modifyTimer) window.clearTimeout(this.modifyTimer);
    this.modifyTimer = window.setTimeout(() => {
      this.modifyTimer = null;
      this._renderRows(this.containerEl.children[1], reason);
    }, 150);
  }

  _scheduleDateRefresh() {
    if (this.refreshTimer) window.clearTimeout(this.refreshTimer);
    const nextDay = new Date();
    nextDay.setHours(24, 0, 0, 100);
    this.refreshTimer = window.setTimeout(() => {
      this._invalidateQueueModel();
      this._renderRows(this.containerEl.children[1], 'date-change');
      this._scheduleDateRefresh();
    }, Math.max(1000, nextDay.getTime() - Date.now()));
  }

  _render() {
    const root = this.containerEl.children[1];
    root.empty();
    root.addClass('ir-queue-root');

    root.createDiv({ cls: 'ir-queue-header', text: 'Reading queue' });

    const filterInput = root.createEl('input', {
      cls: 'ir-queue-filter',
      type: 'text',
      placeholder: 'Filter by tag or title…',
    });
    filterInput.value = this.filter;
    filterInput.addEventListener('input', e => {
      this.filter = e.target.value;
      this._renderRows(root, 'filter');
    });

    this.sectionsEl = root.createDiv({ cls: 'ir-queue-sections' });
    this.timelineEl = root.createDiv({ cls: 'ir-queue-timeline-host' });
    this._renderRows(root, 'open');
    this._refreshTimeline(true);
  }

  async _buildQueueModel() {
    const today = todayDate();
    let session = await this.plugin.readSessionSnapshot();
    if (!session) {
      const pool = await this.plugin.buildDuePool({ skipCurrent: false });
      session = this.plugin.buildInterleavedQueue(pool, today);
    }

    const sessionPaths = new Set(session.filter(row => !row.fm?.inline_parent).map(row => row.tfile.path));
    const groups = { overdue: [], newItems: [], active: [] };
    for (const { tfile: file, fm } of this.plugin.getIRRows()) {
      if (sessionPaths.has(file.path)) continue;
      if (!isQueueVisibleIR(fm) || fm.type === 'card') continue;
      const row = { tfile: file, file, fm };
      if (fm.status === 'pending' || fm.status === 'inbox') groups.newItems.push(row);
      else if (!fm.next_review) groups.active.push(row);
      else if (isPastDue(fm, today, this.plugin.settings)) groups.overdue.push(row);
    }

    const sortKey = this.plugin.settings.queue.sort_key;
    const sortFn = (a, b) => {
      if (sortKey === 'priority') return (a.fm.priority ?? 50) - (b.fm.priority ?? 50);
      if (sortKey === 'due_date') {
        const ad = parseDateValue(a.fm.next_review, this.plugin.settings);
        const bd = parseDateValue(b.fm.next_review, this.plugin.settings);
        return (ad?.getTime() ?? Infinity) - (bd?.getTime() ?? Infinity);
      }
      return urgency(b.fm, today, this.plugin.settings) - urgency(a.fm, today, this.plugin.settings);
    };
    groups.overdue.sort(sortFn);
    groups.newItems.sort(sortFn);
    groups.active.sort(sortFn);
    return { date: todayDateString(this.plugin.settings), session, groups };
  }

  async _getQueueModel() {
    const date = todayDateString(this.plugin.settings);
    if (this.queueModel?.date === date) return this.queueModel;
    if (this.queueModel && this.queueModel.date !== date) this._invalidateQueueModel();
    if (this.queueModelPromise) return this.queueModelPromise;

    const revision = this.queueRevision;
    const promise = this._buildQueueModel();
    this.queueModelPromise = promise;
    try {
      const model = await promise;
      if (revision === this.queueRevision) this.queueModel = model;
      return model;
    } finally {
      if (this.queueModelPromise === promise) this.queueModelPromise = null;
    }
  }

  async _renderRows(root, reason = 'unknown') {
    const started = window.performance?.now?.() ?? Date.now();
    const generation = ++this.rowsGeneration;
    const model = await this._getQueueModel();
    const sectionsEl = this.sectionsEl || root.querySelector('.ir-queue-sections');
    if (generation !== this.rowsGeneration || !sectionsEl.isConnected) return;
    sectionsEl.empty();

    const matchesFilter = (row) => {
      const file = row.tfile || row.file;
      return !this._filterMiss(this.plugin.app.metadataCache.getFileCache(file), file);
    };
    const sessionFiltered = model.session.filter(r => {
      const cache = this.plugin.app.metadataCache.getFileCache(r.tfile);
      return !this._filterMiss(cache, r.tfile);
    }).map(r => ({ ...r, file: r.tfile }));
    this._renderSection(sectionsEl, "Today's Session", sessionFiltered);
    this._renderSection(sectionsEl, 'Overdue (not in session)', model.groups.overdue.filter(matchesFilter));
    this._renderSection(sectionsEl, 'New', model.groups.newItems.filter(matchesFilter));
    this._renderSection(sectionsEl, 'Active (no due)', model.groups.active.filter(matchesFilter));
    const elapsed = (window.performance?.now?.() ?? Date.now()) - started;
    this.plugin._dbg('queue render', { reason, elapsed_ms: Math.round(elapsed * 10) / 10 });
  }

  _filterMiss(cache, file) {
    if (!this.filter) return false;
    const f = this.filter.toLowerCase();
    const tagHit = (cache?.tags || []).some(t => t.tag.toLowerCase().includes(f));
    const titleHit = file.basename.toLowerCase().includes(f);
    return !tagHit && !titleHit;
  }

  _renderSection(root, title, rows) {
    if (!rows.length) return;
    const sec = root.createDiv({ cls: 'ir-queue-section' });
    sec.createEl('div', { cls: 'ir-queue-section-title', text: `${title} (${rows.length})` });
    const limit = this.sectionLimits.get(title) || 100;
    for (const r of rows.slice(0, limit)) {
      const el = sec.createDiv({ cls: 'ir-queue-row' });
      el.createSpan({ text: ({ source: '📖', extract: '✂️', card: '🃏' })[r.fm.type] || '•' });
      el.createSpan({ cls: 'ir-queue-row-title', text: r.file.basename });
      el.createSpan({ cls: 'ir-queue-row-pri', text: `p${r.fm.priority ?? '?'}` });
      el.addEventListener('click', () => this._open(r));
    }
    if (rows.length > limit) {
      const more = sec.createEl('button', {
        cls: 'ir-queue-show-more',
        text: `Show ${Math.min(100, rows.length - limit)} more`,
      });
      more.addEventListener('click', () => {
        this.sectionLimits.set(title, limit + 100);
        this._renderRows(this.containerEl.children[1], 'show-more');
      });
    }
  }

  async _open(r) {
    if (r.fm.inline_parent) {
      await this.plugin._reviewInlineCard(r.fm.inline_parent, r.fm.id);
      this._invalidateQueueModel();
      this._renderRows(this.containerEl.children[1], 'inline-review');
      return;
    }
    await this.plugin.openLearningItem({ ...r, tfile: r.file });
  }

  _refreshTimeline(force = false, file = this.plugin.app.workspace.getActiveFile()) {
    const path = file?.path || null;
    if (!force && path === this.activeTimelinePath) return;
    this.activeTimelinePath = path;
    if (this.timelineEl) this._renderTimeline(this.timelineEl, file);
  }

  _scheduleTimelineRefresh(file) {
    if (this.timelineTimer) window.clearTimeout(this.timelineTimer);
    this.timelineTimer = window.setTimeout(() => {
      this.timelineTimer = null;
      if (!this.plugin.directQueueNavigation) this._refreshTimeline(false, file);
    }, 120);
  }

  _renderTimeline(root, active = this.plugin.app.workspace.getActiveFile()) {
    root.empty();
    if (!active) return;
    const fm = this.plugin.app.metadataCache.getFileCache(active)?.frontmatter;
    if (!isActiveIR(fm)) return;

    const panel = root.createDiv({ cls: 'ir-timeline-panel' });
    panel.createEl('div', { cls: 'ir-queue-section-title', text: `Timeline: ${active.basename}` });

    for (const c of (fm.checkpoints || [])) {
      const row = panel.createDiv({ cls: 'ir-timeline-row' });
      row.setText(`${c.date} L${c.line} — ${c.note}`);
      row.addEventListener('click', async () => {
        const leaf = this.plugin.app.workspace.getLeaf(false);
        await leaf.openFile(active);
        const ed = this.plugin.app.workspace.activeEditor?.editor;
        if (ed) ed.setCursor({ line: c.line, ch: 0 });
      });
    }

    const input = panel.createEl('input', { type: 'text', cls: 'ir-queue-filter', placeholder: 'New checkpoint (Nd:: optional)' });
    input.addEventListener('keydown', async (e) => {
      if (e.key === 'Enter' && input.value.trim()) {
        await this.plugin.addCheckpoint(input.value.trim());
        input.value = '';
        this._refreshTimeline(true);
      }
    });
  }
}

// ============================================================================
//  Settings Tab
// ============================================================================

class UserGuideModal extends Modal {
  onOpen() {
    this.setTitle('Incremental Reading Toolkit guide');
    const root = this.contentEl;
    root.addClass('ir-guide-modal');

    root.createEl('h3', { text: 'Quickstart' });
    const quick = root.createEl('ol');
    for (const text of [
      'Open an article note and run Import clipping, or create a source with New source.',
      'Run Build today\'s session queue once, then use Next element to move through it.',
      'Select important text and run Extract selection.',
      'Leave the cursor where you stopped, then run Grade current reading topic.',
      'Create recall material with Flashcard from clipboard.',
      'Next element opens card review automatically; the answer finishes that queue item.',
    ]) quick.createEl('li', { text });

    root.createEl('h3', { text: 'Recommended hotkeys' });
    root.createEl('p', { text: 'Open Settings -> Hotkeys and search for Incremental Reading Toolkit. These are suggestions, not defaults.' });
    const table = root.createEl('table');
    const head = table.createEl('thead').createEl('tr');
    head.createEl('th', { text: 'Command' });
    head.createEl('th', { text: 'Suggested hotkey' });
    const body = table.createEl('tbody');
    for (const [command, hotkey] of [
      ['Next element', 'Cmd/Ctrl+Shift+J'],
      ['Grade current reading topic', 'Cmd/Ctrl+Shift+Enter'],
      ['Extract selection', 'Cmd/Ctrl+Shift+E'],
      ['Flashcard from clipboard', 'Cmd/Ctrl+Shift+F'],
      ['Current element actions…', 'Cmd/Ctrl+Shift+A'],
    ]) {
      const row = body.createEl('tr');
      row.createEl('td', { text: command });
      row.createEl('td').createEl('code', { text: hotkey });
    }

    root.createEl('h3', { text: 'Daily reading loop' });
    const daily = root.createEl('ul');
    for (const text of [
      'Build today\'s session queue performs scheduling work; Next element opens the saved path and starts card review when needed.',
      'Extracts remain reading topics; cards are reviewed in Spaced Repetition.',
      'Moving the Markdown read-point or advancing a page/timestamp counts as progress.',
      'Use Mercy to spread overdue work and Postpone subtree to move related material together.',
    ]) daily.createEl('li', { text });

    root.createEl('h3', { text: 'PDFs, cards, and dates' });
    root.createEl('p', { text: 'Use the Toolkit PDF viewer for vault or external PDFs. Card algorithms and grades remain in Spaced Repetition, while the mixed session alternates their card notes with reading topics.' });
    root.createEl('p', { text: 'Choose DD-MM-YYYY, MM-DD-YYYY, or YYYY-MM-DD in General settings. Relative schedules such as +3d work with every format.' });

    root.createEl('h3', { text: 'Troubleshooting' });
    const trouble = root.createEl('ul');
    for (const text of [
      'No cards in review: enable Spaced Repetition and keep #flashcards in its flashcard tags.',
      'PDF will not open: confirm pdf_path points to an existing PDF, or use pdf_vault_path for a vault file.',
      'Ambiguous tree parent: rename files that share the same basename.',
      'For the full guide, open docs/USER-GUIDE.md in the GitHub repository from the Help link.',
    ]) trouble.createEl('li', { text });
  }

  onClose() { this.contentEl.empty(); }
}

class IncrementalReadingSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    this._about(containerEl);
    this._scheduling(containerEl);
    this._queue(containerEl);
    this._inlineCards(containerEl);
    this._spacedRepetition(containerEl);
    this._knowledgeTree(containerEl);
    this._paths(containerEl);
    this._misc(containerEl);
  }

  _about(root) {
    const sec = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(sec).setName(`Incremental Reading Toolkit ${this.plugin.manifest.version}`).setHeading();
    new Setting(sec)
      .setName('User guide')
      .setDesc('Open the quickstart, suggested hotkeys, daily workflow, and troubleshooting inside Obsidian.')
      .addButton(button => button.setButtonText('Open user guide').setCta().onClick(() => this.plugin.openUserGuide()));
    const ready = this.plugin.isSpacedRepetitionReady();
    new Setting(sec)
      .setName('Setup status')
      .setDesc(ready ? 'Spaced Repetition is ready for card review.' : 'Spaced Repetition is not ready; enable it before reviewing cards.')
      .addButton(button => button.setButtonText('Run setup check').onClick(() => this.plugin.runSetupCheck()));
  }

  _numberSetting(section, name, description, target, key, { min, max, step = 'any' } = {}) {
    const save = () => this.plugin.saveSettings();
    new Setting(section).setName(name).setDesc(description).addText(text => {
      text.inputEl.type = 'number';
      text.inputEl.step = String(step);
      if (min != null) text.inputEl.min = String(min);
      if (max != null) text.inputEl.max = String(max);
      text.setValue(String(target[key])).onChange(value => {
        const number = Number(value);
        const valid = Number.isFinite(number)
          && (min == null || number >= min)
          && (max == null || number <= max);
        text.inputEl.toggleClass('is-invalid', !valid);
        if (!valid) return;
        target[key] = number;
        save();
      });
    });
  }

  _scheduling(root) {
    const sec = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(sec).setName('Reading schedule').setHeading();
    const s = this.plugin.settings.scheduling;
    const save = () => this.plugin.saveSettings();

    new Setting(sec)
      .setName('Progress-aware A-Factor')
      .setDesc('Adjust intervals from the pages or media time still remaining. Recommended for books, PDFs, and videos.')
      .addToggle(t => t.setValue(s.progress_aware).onChange(v => { s.progress_aware = v; save(); }));

    new Setting(sec)
      .setName('Stall guard')
      .setDesc('Prevent intervals from growing when the page, timestamp, or Markdown read-point does not move.')
      .addToggle(t => t.setValue(s.stall_guard).onChange(v => { s.stall_guard = v; save(); }));

    this._numberSetting(sec, 'Minimum A-Factor', 'Smallest interval-growth multiplier. Values just above 1 keep material in frequent rotation.', s, 'a_factor_min', { min: 1.01, max: 10, step: 0.01 });
    this._numberSetting(sec, 'Maximum A-Factor', 'Largest interval-growth multiplier allowed for nearly finished material.', s, 'a_factor_max', { min: 1.01, max: 10, step: 0.01 });

    new Setting(sec).setName('Review pace adjustments').setHeading();
    this._numberSetting(sec, 'Hold multiplier', 'Applied when choosing Hold. Use 1 to keep the current A-Factor.', s, 'quality_hold', { min: 0.1, max: 3, step: 0.01 });
    this._numberSetting(sec, 'See sooner multiplier', 'Applied when choosing Speed up. Values below 1 shorten future growth.', s, 'quality_speed_up', { min: 0.1, max: 3, step: 0.01 });
    this._numberSetting(sec, 'Push out multiplier', 'Applied when choosing Slow down. Values above 1 lengthen future growth.', s, 'quality_slow_down', { min: 0.1, max: 3, step: 0.01 });

    new Setting(sec).setName('Initial interval model').setHeading();
    this._numberSetting(sec, 'Base A-Factor', 'Starting multiplier before source length is considered.', s, 'initial_af_base', { min: 1.01, max: 10, step: 0.01 });
    this._numberSetting(sec, 'Length sensitivity', 'How strongly longer sources receive smaller A-Factors.', s, 'initial_af_slope', { min: 0, max: 3, step: 0.01 });
    this._numberSetting(sec, 'Length scale', 'Pages, or minutes for media, treated as the neutral source size.', s, 'initial_af_units_divisor', { min: 1, max: 10000, step: 1 });
    this._numberSetting(sec, 'Extract bump', 'Multiplier applied to the parent A-Factor after creating an extract.', s, 'extract_bump', { min: 0.1, max: 3, step: 0.01 });
  }

  _queue(root) {
    const sec = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(sec).setName('Queue').setHeading();
    const s = this.plugin.settings.queue;
    const save = () => this.plugin.saveSettings();
    new Setting(sec).setName('Sidebar enabled')
      .setDesc('Allow the reading queue to open in the sidebar and refresh as notes change.')
      .addToggle(t => t.setValue(s.sidebar_enabled).onChange(v => { s.sidebar_enabled = v; save(); }));
    new Setting(sec).setName('Default tag filter')
      .setDesc('Initial sidebar filter. Leave empty to show every scheduled topic.')
      .addText(t => t.setValue(s.default_tag_filter).onChange(v => { s.default_tag_filter = v; save(); }));
    new Setting(sec).setName('Supplementary list order')
      .setDesc('Controls overdue, new, and unscheduled sections. Today\'s session keeps its scheduled order.')
      .addDropdown(d => {
      d.addOption('urgency', 'Urgency').addOption('priority', 'Priority').addOption('due_date', 'Due date')
       .setValue(s.sort_key).onChange(v => { s.sort_key = v; save(); });
    });
    new Setting(sec).setName('Mix cards with topics')
      .setDesc('Alternate card notes with reading topics in the daily learning stream. Spaced Repetition still grades and schedules the cards.')
      .addToggle(t => t.setValue(s.mix_cards !== false).onChange(v => { s.mix_cards = v; save(); }));
  }

  _inlineCards(root) {
    const sec = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(sec).setName('Inline card export').setHeading();
    const s = this.plugin.settings.inline_cards;
    const save = () => this.plugin.saveSettings();
    new Setting(sec).setName('Enabled')
      .setDesc('Allow Export inline cards to recognize question/answer, cloze, and highlighted-text forms.')
      .addToggle(t => t.setValue(s.enabled).onChange(v => { s.enabled = v; save(); }));
    new Setting(sec).setName('Q::A regex')
      .setDesc('Advanced pattern for one-line Q::question::A::answer cards.')
      .addText(t => t.setValue(s.qa_regex).onChange(v => { s.qa_regex = v; save(); }));
    new Setting(sec).setName('Cloze regex')
      .setDesc('Advanced pattern for {{c1::answer::hint}} cards.')
      .addText(t => t.setValue(s.cloze_regex).onChange(v => { s.cloze_regex = v; save(); }));
  }

  _spacedRepetition(root) {
    const sec = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(sec).setName('Spaced Repetition').setHeading();
    const s = this.plugin.settings.spaced_repetition;
    const save = () => this.plugin.saveSettings();
    new Setting(sec)
      .setName('Dependency')
      .setDesc(this.plugin.isSpacedRepetitionReady()
        ? 'Ready. Card review commands will open Spaced Repetition.'
        : 'Not ready. Install and enable the Spaced Repetition community plugin.');
    new Setting(sec)
      .setName('Flashcard deck tag')
      .setDesc('Match a flashcard tag configured in Spaced Repetition. Do not include the leading #.')
      .addText(t => t.setValue(s.flashcardTag).onChange(v => {
        s.flashcardTag = v.replace(/^#/, '').trim() || 'flashcards/incremental-reading';
        save();
      }));
    new Setting(sec)
      .setName('Multiline card separator')
      .setDesc('Match the multiline separator configured in Spaced Repetition.')
      .addText(t => t.setValue(s.multilineCardSeparator).onChange(v => {
        s.multilineCardSeparator = v.trim() || '?';
        save();
      }));
    new Setting(sec)
      .setName('Bidirectional card separator')
      .setDesc('Match the multiline reversed separator configured in Spaced Repetition.')
      .addText(t => t.setValue(s.multilineReversedCardSeparator).onChange(v => {
        s.multilineReversedCardSeparator = v.trim() || '??';
        save();
      }));
  }

  _knowledgeTree(root) {
    const sec = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(sec).setName('Knowledge tree').setHeading();
    this._numberSetting(
      sec,
      'Large branch warning',
      'Highlight a category child count after it exceeds this number.',
      this.plugin.settings.tree,
      'child_warn_threshold',
      { min: 1, max: 100000, step: 1 },
    );
    new Setting(sec).setName('Show completed material')
      .setDesc('Include done and dismissed topics in the knowledge tree.')
      .addToggle(t => t.setValue(this.plugin.settings.tree.show_completed).onChange(v => {
        this.plugin.settings.tree.show_completed = v; this.plugin.saveSettings(); this.plugin._refreshTreeViews();
      }));
  }

  _paths(root) {
    const sec = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(sec).setName('Paths').setHeading();
    const s = this.plugin.settings.paths;
    const save = () => {
      this.plugin._invalidateIRCollection(true);
      return this.plugin.saveSettings();
    };
    const paths = [
      ['sources', 'Sources folder', 'Source notes and local video files.'],
      ['extracts', 'Extracts folder', 'Passages scheduled as separate reading topics.'],
      ['cards', 'Cards folder', 'Markdown cards consumed by Spaced Repetition.'],
      ['attachments', 'Attachments folder', 'Clipboard images and visual-learning assets.'],
      ['categories', 'Categories folder', 'Knowledge-tree category notes.'],
      ['dashboard', 'Dashboard note', 'Optional session snapshot and dashboard note path.'],
      ['review_log', 'Review log', 'Markdown table containing completed topic reviews.'],
    ];
    for (const [key, name, description] of paths) {
      new Setting(sec).setName(name).setDesc(description)
        .addText(t => t
          .setPlaceholder(DEFAULT_SETTINGS.paths[key])
          .setValue(s[key] || DEFAULT_SETTINGS.paths[key])
          .onChange(v => { s[key] = v.trim() || DEFAULT_SETTINGS.paths[key]; save(); }))
        .addExtraButton(button => button
          .setIcon('rotate-ccw')
          .setTooltip(`Reset ${name.toLowerCase()}`)
          .onClick(async () => {
            s[key] = DEFAULT_SETTINGS.paths[key];
            await save();
            this.display();
          }));
    }
  }

  _misc(root) {
    const sec = root.createDiv({ cls: 'ir-settings-section' });
    new Setting(sec).setName('General').setHeading();
    const s = this.plugin.settings.misc;
    const save = () => this.plugin.saveSettings();
    new Setting(sec).setName('Date format')
      .setDesc('Used for scheduling fields, prompts, checkpoints, and the review log.')
      .addDropdown(d => {
        for (const format of dateCore.SUPPORTED_DATE_FORMATS) d.addOption(format, format);
        d.setValue(configuredDateFormat(this.plugin.settings)).onChange(async (value) => {
          const previous = configuredDateFormat(this.plugin.settings);
          if (previous === value) return;
          try {
            const changed = await this.plugin.migrateDateFormat(previous, value);
            s.date_format = value;
            await save();
            notifyUser(`Date format changed to ${value}; migrated ${changed} stored date${changed === 1 ? '' : 's'}.`);
          } catch (error) {
            notifyUser(`Date migration failed: ${error.message}`);
          }
        });
      });
    new Setting(sec).setName('Extract highlight colour')
      .setDesc('Accent used for extracted source passages and extract notes in editing and reading views.')
      .addColorPicker(picker => picker
        .setValue(normalizedExtractHighlightColor(s.extract_highlight_color))
        .onChange(async value => {
          s.extract_highlight_color = normalizedExtractHighlightColor(value);
          await save();
          this.plugin._refreshExcerptViews();
        }))
      .addExtraButton(button => button
        .setIcon('rotate-ccw')
        .setTooltip('Reset extract highlight colour')
        .onClick(async () => {
          s.extract_highlight_color = DEFAULT_EXTRACT_HIGHLIGHT_COLOR;
          await save();
          this.plugin._refreshExcerptViews();
          this.display();
        }));
    new Setting(sec).setName('Diagnostics').setHeading();
    new Setting(sec).setName('Debug logging')
      .setDesc('Write additional details to the developer console. Keep disabled during normal use.')
      .addToggle(t => t.setValue(s.debug).onChange(v => { s.debug = v; save(); }));
  }
}

// ============================================================================
//  Plugin
// ============================================================================

const TREE_ICONS = { category: '📁', source: '📖', extract: '✂️', card: '🃏' };

class MainDashboardView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.timer = null;
    this.collectionRevision = 0;
    this.renderGeneration = 0;
    this.scrollToStatsOnRender = false;
    this.needsRender = false;
  }
  getViewType() { return MAIN_DASHBOARD_VIEW_TYPE; }
  getDisplayText() { return 'Learning dashboard'; }
  getIcon() { return 'layout-dashboard'; }
  async onOpen() {
    this.collectionRevision = this.plugin.irCollectionRevision;
    this.render();
    this.registerEvent(this.plugin.app.metadataCache.on('changed', (file) => {
      if (this.collectionRevision === this.plugin.irCollectionRevision) return;
      this.collectionRevision = this.plugin.irCollectionRevision;
      this._requestRender();
    }));
    this.registerEvent(this.plugin.app.vault.on('modify', (file) => {
      if (!isPathInIRCollection(this.plugin.settings, file?.path)) return;
      if (getFm(this.plugin.app, file)?.type !== 'card') return;
      // Card answers change due state, but rebuilding analytics while the
      // review UI is grading makes the dependency feel frozen.
      this.needsRender = true;
    }));
    for (const event of ['create', 'delete', 'rename']) {
      this.registerEvent(this.plugin.app.vault.on(event, (file, oldPath) => {
        const relevant = event === 'rename'
          ? isPathInIRCollection(this.plugin.settings, file?.path)
            || isPathInIRCollection(this.plugin.settings, oldPath)
          : isPathInIRCollection(this.plugin.settings, file?.path);
        if (!relevant) return;
        this.collectionRevision = this.plugin.irCollectionRevision;
        this._requestRender();
      }));
    }
    this.registerEvent(this.plugin.app.workspace.on('active-leaf-change', () => {
      if (this.plugin.directQueueNavigation) return;
      if (this.needsRender && this.plugin.app.workspace.activeLeaf === this.leaf) this._requestRender();
    }));
  }
  async onClose() { if (this.timer) window.clearTimeout(this.timer); }
  _requestRender() {
    if (this.plugin.directQueueNavigation) return;
    if (this.plugin.collectionRenderDeferrals > 0) { this.needsRender = true; return; }
    if (!isViewVisible(this)) { this.needsRender = true; return; }
    this.needsRender = false;
    if (this.timer) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.render();
    }, 250);
  }
  _metric(parent, value, label, tone = '') {
    const card = parent.createDiv({ cls: `ir-dashboard-metric ${tone}`.trim() });
    card.createDiv({ cls: 'ir-dashboard-metric-value', text: String(value) });
    card.createDiv({ cls: 'ir-dashboard-metric-label', text: label });
  }
  _activityChart(parent, days) {
    const max = Math.max(1, ...days.map(day => day.count));
    const chart = parent.createDiv({ cls: 'ir-dashboard-activity-chart' });
    chart.setAttribute('role', 'img');
    chart.setAttribute('aria-label', `Topic reviews over the last ${days.length} days`);
    for (const [index, day] of days.entries()) {
      const column = chart.createDiv({ cls: 'ir-dashboard-activity-column' });
      const value = column.createDiv({ cls: 'ir-dashboard-activity-value', text: String(day.count) });
      value.toggleClass('is-zero', day.count === 0);
      const track = column.createDiv({ cls: 'ir-dashboard-activity-track' });
      const bar = track.createDiv({ cls: 'ir-dashboard-activity-bar' });
      bar.style.height = `${day.count ? Math.max(8, day.count / max * 100) : 2}%`;
      bar.title = `${day.label}: ${day.count} review${day.count === 1 ? '' : 's'}`;
      const label = column.createDiv({
        cls: 'ir-dashboard-activity-label',
        text: index === days.length - 1 ? 'Today' : (index % 2 === 0 ? day.shortLabel : ''),
      });
      label.title = day.label;
    }
  }
  _distributionChart(parent, rows) {
    const max = Math.max(1, ...rows.map(row => row.value));
    const chart = parent.createDiv({ cls: 'ir-dashboard-distribution' });
    for (const row of rows) {
      const item = chart.createDiv({ cls: 'ir-dashboard-distribution-row' });
      const heading = item.createDiv({ cls: 'ir-dashboard-distribution-heading' });
      heading.createSpan({ text: row.label });
      heading.createSpan({ text: String(row.value) });
      const track = item.createDiv({ cls: 'ir-dashboard-distribution-track' });
      const bar = track.createDiv({ cls: `ir-dashboard-distribution-bar ${row.tone || ''}`.trim() });
      bar.style.width = `${row.value ? Math.max(3, row.value / max * 100) : 0}%`;
    }
  }
  async render() {
    this.needsRender = false;
    const generation = ++this.renderGeneration;
    const root = this.containerEl.children[1];
    root.empty(); root.addClass('ir-dashboard-root');
    const today = todayDate();
    const rows = this.plugin.getIRRows();
    const topics = rows.filter(row => ['source', 'extract'].includes(row.fm.type));
    const active = topics.filter(row => isActiveIR(row.fm));
    const cards = rows.filter(row => row.fm.type === 'card');
    const due = active.filter(row => isDue(row.fm, today, this.plugin.settings));
    const overdue = active.filter(row => isPastDue(row.fm, today, this.plugin.settings));
    const reviewed = topics.filter(row => row.fm.last_reviewed === todayDateString(this.plugin.settings));

    const activity = [];
    const activityByDate = new Map();
    for (let offset = 13; offset >= 0; offset--) {
      const date = new Date(today.getTime());
      date.setDate(date.getDate() - offset);
      const key = formatDateValue(date, this.plugin.settings);
      const item = {
        key,
        label: date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }),
        shortLabel: date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }),
        count: 0,
      };
      activity.push(item);
      activityByDate.set(key, item);
    }
    let lifetimeReviews = 0;
    const logFile = this.plugin.app.vault.getAbstractFileByPath(this.plugin.reviewLogPath());
    if (logFile instanceof TFile) {
      try {
        const log = await this.plugin.app.vault.cachedRead(logFile);
        if (generation !== this.renderGeneration) return;
        for (const line of log.split('\n')) {
          const firstCell = line.match(/^\|\s*([^|]+?)\s*\|/)?.[1];
          const date = parseDateValue(firstCell, this.plugin.settings);
          if (!date) continue;
          lifetimeReviews++;
          const bucket = activityByDate.get(formatDateValue(date, this.plugin.settings));
          if (bucket) bucket.count++;
        }
      } catch (error) {
        this.plugin._dbg('Could not read review log for dashboard', error);
      }
    }
    if (lifetimeReviews === 0) {
      // Vaults without a review log still get useful, conservative activity
      // from each topic's latest review and lifetime frontmatter counters.
      for (const row of topics) {
        const date = parseDateValue(row.fm.last_reviewed, this.plugin.settings);
        const bucket = date && activityByDate.get(formatDateValue(date, this.plugin.settings));
        if (bucket) bucket.count++;
        lifetimeReviews += Math.max(0, Number(row.fm.review_count) || 0);
      }
    }
    const reviewsToday = activity[activity.length - 1].count || reviewed.length;
    const reviewsThisWeek = activity.slice(-7).reduce((sum, day) => sum + day.count, 0);
    const unscheduled = active.filter(row => !row.fm.next_review).length;
    const dueToday = active.filter(row => {
      const date = parseDateValue(row.fm.next_review, this.plugin.settings);
      return date && date.getTime() === today.getTime();
    }).length;
    const upcoming = active.filter(row => {
      const date = parseDateValue(row.fm.next_review, this.plugin.settings);
      return date && date > today;
    }).length;

    const head = root.createDiv({ cls: 'ir-dashboard-head' });
    const title = head.createDiv();
    title.createEl('h1', { text: 'Incremental learning' });
    title.createEl('p', { text: `${today.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })} · mixed topics and cards` });
    const actions = head.createDiv({ cls: 'ir-dashboard-actions' });
    for (const [label, action, cta] of [
      ['Start mixed session', () => this.plugin.buildSessionQueue({ openFirst: true }), true],
      ['Review cards', () => this.plugin.reviewCards(), false],
      ['Knowledge tree', () => this.plugin._activateKnowledgeTree(), false],
    ]) {
      const button = actions.createEl('button', { text: label });
      if (cta) button.addClass('mod-cta');
      button.onclick = action;
    }
    const metrics = root.createDiv({ cls: 'ir-dashboard-metrics' });
    this._metric(metrics, due.length, 'Due topics', due.length ? 'is-warning' : '');
    this._metric(metrics, overdue.length, 'Overdue', overdue.length ? 'is-danger' : '');
    this._metric(metrics, reviewsToday, 'Reviewed today', 'is-success');
    this._metric(metrics, reviewsThisWeek, 'Reviews · 7 days');
    this._metric(metrics, cards.length, 'Card notes');
    this._metric(metrics, active.length, 'Active topics');

    const grid = root.createDiv({ cls: 'ir-dashboard-grid' });
    const sessionPanel = grid.createDiv({ cls: 'ir-dashboard-panel' });
    sessionPanel.createEl('h2', { text: 'Next mixed session' });
    const savedSession = await this.plugin.readSessionSnapshot();
    const session = savedSession
      || this.plugin.buildInterleavedQueue(await this.plugin.buildDuePool({ skipCurrent: false }), today);
    if (generation !== this.renderGeneration) return;
    if (!session.length) sessionPanel.createEl('p', { text: 'Nothing due — you are caught up.' });
    for (const row of session.slice(0, 12)) {
      const item = sessionPanel.createDiv({ cls: 'ir-dashboard-session-row' });
      item.createSpan({ text: TREE_ICONS[row.fm.type] || '•' });
      item.createSpan({ cls: 'ir-dashboard-session-title', text: row.tfile.basename });
      item.createSpan({ cls: 'ir-dashboard-session-kind', text: row.fm.type });
      item.onclick = () => this.plugin.openLearningItem(row);
    }
    const health = grid.createDiv({ cls: 'ir-dashboard-panel' });
    health.createEl('h2', { text: 'Collection health' });
    const statusCounts = new Map();
    for (const row of topics) statusCounts.set(row.fm.status || 'active', (statusCounts.get(row.fm.status || 'active') || 0) + 1);
    for (const [status, count] of [...statusCounts.entries()].sort((a, b) => b[1] - a[1])) {
      const line = health.createDiv({ cls: 'ir-dashboard-health-row' });
      line.createSpan({ text: status }); line.createSpan({ text: String(count) });
    }
    health.createEl('p', { cls: 'ir-dashboard-note', text: 'Topic intervals use progress-aware A-Factors. Card due dates and grades remain owned by Spaced Repetition.' });

    const analytics = root.createDiv({ cls: 'ir-dashboard-analytics' });
    analytics.createEl('h2', { text: 'Learning analytics' });
    const analyticsGrid = analytics.createDiv({ cls: 'ir-dashboard-analytics-grid' });
    const activityPanel = analyticsGrid.createDiv({ cls: 'ir-dashboard-panel ir-dashboard-panel-wide' });
    const activityHead = activityPanel.createDiv({ cls: 'ir-dashboard-chart-head' });
    activityHead.createEl('h3', { text: 'Review activity' });
    activityHead.createSpan({ text: `${reviewsThisWeek} this week · ${lifetimeReviews} lifetime` });
    this._activityChart(activityPanel, activity);

    const workloadPanel = analyticsGrid.createDiv({ cls: 'ir-dashboard-panel' });
    workloadPanel.createEl('h3', { text: 'Queue workload' });
    this._distributionChart(workloadPanel, [
      { label: 'Overdue', value: overdue.length, tone: 'is-danger' },
      { label: 'Due today', value: dueToday, tone: 'is-warning' },
      { label: 'Unscheduled', value: unscheduled, tone: 'is-accent' },
      { label: 'Upcoming', value: upcoming, tone: 'is-success' },
    ]);

    const mixPanel = analyticsGrid.createDiv({ cls: 'ir-dashboard-panel' });
    mixPanel.createEl('h3', { text: 'Collection mix' });
    this._distributionChart(mixPanel, [
      { label: 'Sources', value: topics.filter(row => row.fm.type === 'source').length, tone: 'is-accent' },
      { label: 'Extracts', value: topics.filter(row => row.fm.type === 'extract').length, tone: 'is-warning' },
      { label: 'Card notes', value: cards.length, tone: 'is-success' },
    ]);
    mixPanel.createEl('p', { cls: 'ir-dashboard-note', text: 'Card review history remains available in the Spaced Repetition plugin.' });

    if (this.scrollToStatsOnRender) {
      this.scrollToStatsOnRender = false;
      window.setTimeout(() => analytics.scrollIntoView({ behavior: 'smooth', block: 'start' }), 0);
    }
  }
}

class PdfViewerView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; this.state = {}; }
  getViewType() { return PDF_VIEW_TYPE; }
  getDisplayText() { return this.state.title ? `PDF: ${this.state.title}` : 'PDF reader'; }
  getIcon() { return 'file-text'; }
  async setState(state) { this.state = { ...state }; this.render(); }
  getState() { return this.state; }
  async onOpen() { this.render(); }
  render() {
    const root = this.containerEl.children[1]; root.empty(); root.addClass('ir-pdf-root');
    if (!this.state.url) { root.createEl('p', { text: 'Open a PDF source to begin.' }); return; }
    const bar = root.createDiv({ cls: 'ir-pdf-toolbar' });
    bar.createSpan({ cls: 'ir-pdf-title', text: this.state.title || 'PDF' });
    bar.createSpan({ text: 'Page' });
    const page = bar.createEl('input', { type: 'number', cls: 'ir-pdf-page' });
    page.min = '1'; page.value = String(this.state.page || 1);
    const frame = root.createEl('iframe', { cls: 'ir-pdf-frame', attr: { title: this.state.title || 'PDF viewer' } });
    const load = () => { this.state.page = Math.max(1, Number(page.value) || 1); frame.src = `${this.state.url}#page=${this.state.page}&view=FitH`; };
    page.onchange = load;
    const save = bar.createEl('button', { text: 'Save read point' });
    save.onclick = async () => {
      if (this.state.sourcePath) {
        const source = this.plugin.app.vault.getAbstractFileByPath(this.state.sourcePath);
        if (source) await this.plugin.app.fileManager.processFrontMatter(source, fm => { fm.read_point = Math.max(1, Number(page.value) || 1); });
      }
      notifyUser(`PDF read point saved at page ${Math.max(1, Number(page.value) || 1)}`);
    };
    load();
  }
}

class KnowledgeTreeView extends ItemView {
  constructor(leaf, plugin, mode) {
    super(leaf);
    this.plugin = plugin;
    this.mode = mode || 'main';
    this.filter = '';
    this.typeFilter = 'all';
    this._match = null;
    this.index = null;
    this.refreshTimer = null;
    this.collectionRevision = 0;
    this.needsRender = false;
    this.selectedPaths = new Set();
    this.renderedSelectablePaths = [];
    this.lastSelectedPath = null;
    this.boardMode = 'tree';
  }

  getViewType() { return this.mode === 'sidebar' ? KNOWLEDGE_TREE_SIDEBAR_TYPE : KNOWLEDGE_TREE_VIEW_TYPE; }
  getDisplayText() { return 'Knowledge tree'; }
  getIcon() { return 'folder-tree'; }

  async onOpen() {
    this.collectionRevision = this.plugin.irCollectionRevision;
    this._render();
    this.registerEvent(this.plugin.app.metadataCache.on('changed', (file) => {
      if (this.collectionRevision === this.plugin.irCollectionRevision) return;
      this.collectionRevision = this.plugin.irCollectionRevision;
      this._requestBodyRender();
    }));
    for (const event of ['create', 'delete', 'rename']) {
      this.registerEvent(this.plugin.app.vault.on(event, (file, oldPath) => {
        const relevant = event === 'rename'
          ? isPathInIRCollection(this.plugin.settings, file?.path)
            || isPathInIRCollection(this.plugin.settings, oldPath)
          : isPathInIRCollection(this.plugin.settings, file?.path);
        if (!relevant) return;
        this.collectionRevision = this.plugin.irCollectionRevision;
        this._requestBodyRender();
      }));
    }
    this.registerEvent(this.plugin.app.workspace.on('active-leaf-change', () => {
      if (this.plugin.directQueueNavigation) return;
      if (this.needsRender && this.plugin.app.workspace.activeLeaf === this.leaf) this._requestBodyRender();
    }));
  }
  async onClose() {
    if (this.refreshTimer) window.clearTimeout(this.refreshTimer);
  }

  _requestBodyRender() {
    if (this.plugin.directQueueNavigation) return;
    if (this.plugin.collectionRenderDeferrals > 0) { this.needsRender = true; return; }
    if (!isViewVisible(this)) { this.needsRender = true; return; }
    this.needsRender = false;
    if (this.refreshTimer) window.clearTimeout(this.refreshTimer);
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      this._renderBody();
    }, 300);
  }

  // Full render: rebuilds toolbar + body. Used on open and cross-view refresh.
  // Internal updates (filter typing, expand, drag, edits) call _renderBody only, so
  // the filter <input> is not recreated mid-typing (which would drop focus).
  _render() {
    const root = this.containerEl.children[1];
    root.empty();
    root.addClass('ir-tree-root');
    root.toggleClass('ir-tree-main', this.mode === 'main');
    root.toggleClass('ir-tree-compact', this.mode === 'sidebar');

    const bar = root.createDiv({ cls: 'ir-tree-toolbar' });
    if (this.mode === 'main') {
      const boardToggle = bar.createEl('button', {
        text: this.boardMode === 'constellation' ? '← 树视图' : '✦ 星图看板',
        cls: 'ir-tree-board-toggle',
      });
      boardToggle.onclick = () => {
        this.boardMode = this.boardMode === 'constellation' ? 'tree' : 'constellation';
        this._render();
      };
      const b1 = bar.createEl('button', { text: '+ Category' });
      b1.onclick = async () => { await this.plugin.createCategory(); this._renderBody(); };
      const b2 = bar.createEl('button', { text: 'Expand all' });
      b2.onclick = () => { this._setExpandAll(true); this._renderBody(); };
      const b3 = bar.createEl('button', { text: 'Collapse all' });
      b3.onclick = () => { this._setExpandAll(false); this._renderBody(); };
      const refresh = bar.createEl('button', { text: 'Refresh' });
      refresh.onclick = () => this._renderBody();
    }
    const fi = bar.createEl('input', { cls: 'ir-tree-filter', type: 'text', placeholder: 'Filter by title or tag…' });
    fi.value = this.filter;
    fi.oninput = (e) => { this.filter = e.target.value; this._renderBody(); };
    if (this.mode === 'main') {
      const type = bar.createEl('select', { cls: 'ir-tree-type-filter' });
      for (const [value, label] of [['all', 'All types'], ['category', 'Categories'], ['source', 'Sources'], ['extract', 'Extracts'], ['card', 'Cards']]) type.createEl('option', { value, text: label });
      type.value = this.typeFilter;
      type.onchange = () => { this.typeFilter = type.value; this._renderBody(); };
    }

    if (this.mode === 'main') {
      this._bulkBar = root.createDiv({ cls: 'ir-tree-bulk' });
      this._renderBulkBar();
    }

    this._bodyEl = root.createDiv({ cls: 'ir-tree-body' });
    if (this.mode === 'main') {
      this._bodyEl.addEventListener('dragover', (e) => { e.preventDefault(); });
      this._bodyEl.addEventListener('drop', async (e) => {
        const src = e.dataTransfer.getData('text/ir-path');
        if (src) { await this.plugin.reparent(src, null); this._renderBody(); }
      });
    }
    this._renderBody();
  }

  _renderBody() {
    this.needsRender = false;
    if (!this._bodyEl) { this._render(); return; }
    this._bodyEl.empty();
    this.index = this.plugin.buildTreeIndex();
    if (this.mode === 'main' && this.boardMode === 'constellation') {
      this._renderConstellation();
      return;
    }
    const currentPaths = new Set(this.index.pages.map(page => page.path));
    for (const path of this.selectedPaths) {
      if (!currentPaths.has(path)) this.selectedPaths.delete(path);
    }
    this.renderedSelectablePaths = [];
    if (this.mode === 'main') this._renderSummary();
    this._computeFilter();
    const catRoots = this.index.roots.filter(p => p.fm.type === 'category' && !treeCore.effectiveParent(p.fm));
    const loose = this.index.roots.filter(p => !(p.fm.type === 'category' && !treeCore.effectiveParent(p.fm)));
    for (const p of catRoots) this._renderNode(this._bodyEl, p, 0);
    this._renderUnfiled(this._bodyEl, loose);
    const renderedPaths = new Set(this.renderedSelectablePaths);
    for (const path of this.selectedPaths) {
      if (!renderedPaths.has(path)) this.selectedPaths.delete(path);
    }
    if (this.lastSelectedPath && !this.selectedPaths.has(this.lastSelectedPath)) this.lastSelectedPath = null;
    this._renderBulkBar();
  }

  _renderConstellation() {
    const body = this._bodyEl;
    body.addClass('is-constellation');
    const pages = (this.index?.pages || []).filter(page => page.fm && (page.fm.type === 'source' || page.fm.type === 'extract'));
    const byName = this.index?.byName || new Map();
    const parentOf = page => {
      const name = treeCore.effectiveParent(page.fm);
      return name ? byName.get(String(name).toLowerCase()) || null : null;
    };
    const children = new Map();
    const roots = [];
    for (const page of pages) {
      const parent = parentOf(page);
      if (parent && pages.includes(parent)) {
        if (!children.has(parent.path)) children.set(parent.path, []);
        children.get(parent.path).push(page);
      } else {
        roots.push(page);
      }
    }
    const counts = { sources: 0, extracts: 0, overdue: 0 };
    for (const page of pages) {
      if (page.fm.type === 'source') counts.sources += 1; else counts.extracts += 1;
      if (['done', 'dismissed'].includes(page.fm.status)) continue;
      const due = String(page.fm.mf_ideal_due || page.fm.next_review || '');
      if (due && due < this.plugin._todayKey() && page.fm.status === 'active') counts.overdue += 1;
    }
    const header = body.createDiv({ cls: 'mf-constellation-head' });
    header.createEl('div', { cls: 'mf-constellation-title', text: '✦ 知识星图' });
    header.createEl('div', {
      cls: 'mf-constellation-stats',
      text: `${counts.sources} 个来源 · ${counts.extracts} 个摘录 · ${counts.overdue} 个待复习`,
    });
    header.createEl('div', { cls: 'mf-constellation-hint', text: '点击节点打开笔记 · 拖拽/筛选仍可在树视图使用' });
    const wrap = body.createDiv({ cls: 'mf-constellation' });
    const SVG = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 900 560');
    svg.setAttribute('class', 'mf-constellation-svg');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', '知识星图');
    const defs = document.createElementNS(SVG, 'defs');
    const glow = document.createElementNS(SVG, 'filter');
    glow.setAttribute('id', 'mfGlow');
    glow.setAttribute('x', '-60%'); glow.setAttribute('y', '-60%');
    glow.setAttribute('width', '220%'); glow.setAttribute('height', '220%');
    const blur = document.createElementNS(SVG, 'feGaussianBlur');
    blur.setAttribute('stdDeviation', '6'); blur.setAttribute('result', 'b');
    const merge = document.createElementNS(SVG, 'feMerge');
    const mergeNode = document.createElementNS(SVG, 'feMergeNode');
    mergeNode.setAttribute('in', 'b');
    const mergeSource = document.createElementNS(SVG, 'feMergeNode');
    mergeSource.setAttribute('in', 'SourceGraphic');
    merge.append(mergeNode, mergeSource);
    glow.append(blur, merge);
    const starBg = document.createElementNS(SVG, 'radialGradient');
    starBg.setAttribute('id', 'mfStarBg');
    starBg.setAttribute('cx', '50%'); starBg.setAttribute('cy', '45%'); starBg.setAttribute('r', '70%');
    const stopA = document.createElementNS(SVG, 'stop');
    stopA.setAttribute('offset', '0%'); stopA.setAttribute('stop-color', '#2a2f3a');
    const stopB = document.createElementNS(SVG, 'stop');
    stopB.setAttribute('offset', '100%'); stopB.setAttribute('stop-color', '#10131a');
    starBg.append(stopA, stopB);
    defs.append(glow, starBg);
    svg.appendChild(defs);
    const bg = document.createElementNS(SVG, 'rect');
    bg.setAttribute('width', '900'); bg.setAttribute('height', '560');
    bg.setAttribute('fill', 'url(#mfStarBg)');
    svg.appendChild(bg);
    const rng = (() => { let seed = 20261128; return () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; }; })();
    for (let i = 0; i < 90; i += 1) {
      const star = document.createElementNS(SVG, 'circle');
      star.setAttribute('cx', String(Math.round(rng() * 900)));
      star.setAttribute('cy', String(Math.round(rng() * 560)));
      star.setAttribute('r', String((rng() * 1.2 + 0.3).toFixed(2)));
      star.setAttribute('fill', '#dfe8ff');
      star.setAttribute('opacity', String((rng() * 0.5 + 0.15).toFixed(2)));
      svg.appendChild(star);
    }
    const dueKey = this.plugin._todayKey();
    const positions = new Map();
    const layout = (page, x, y, angleStart, angleEnd, depth) => {
      positions.set(page.path, { x, y, depth });
      const kids = children.get(page.path) || [];
      if (!kids.length) return;
      const spread = Math.max(0.25, (angleEnd - angleStart) / Math.max(1, kids.length));
      kids.forEach((child, index) => {
        const angle = angleStart + spread * (index + 0.5);
        const radius = Math.min(210, 92 + depth * 58);
        layout(child, x + Math.cos(angle) * radius, y + Math.sin(angle) * radius, angle - spread / 2, angle + spread / 2, depth + 1);
      });
    };
    const topRoots = roots.filter(p => p.fm.type === 'source');
    const rootCount = Math.max(1, topRoots.length);
    topRoots.forEach((root, index) => {
      const angle = (Math.PI * 2 * index) / rootCount - Math.PI / 2;
      layout(root, 450 + Math.cos(angle) * 120, 280 + Math.sin(angle) * 100, angle - Math.PI / rootCount, angle + Math.PI / rootCount, 0);
    });
    const linkLayer = document.createElementNS(SVG, 'g');
    const nodeLayer = document.createElementNS(SVG, 'g');
    const isOverdue = page => ['done', 'dismissed'].includes(page.fm.status) ? false
      : Boolean(page.fm.status === 'active' && String(page.fm.mf_ideal_due || page.fm.next_review || '') && String(page.fm.mf_ideal_due || page.fm.next_review || '') < dueKey);
    for (const page of pages) {
      const parent = parentOf(page);
      const self = positions.get(page.path);
      const parentPos = parent && positions.get(parent.path);
      if (!self || !parentPos) continue;
      const path = document.createElementNS(SVG, 'path');
      const mx = (self.x + parentPos.x) / 2 + (self.y - parentPos.y) * 0.12;
      const my = (self.y + parentPos.y) / 2 - (self.x - parentPos.x) * 0.12;
      path.setAttribute('d', `M ${parentPos.x} ${parentPos.y} Q ${mx} ${my} ${self.x} ${self.y}`);
      path.setAttribute('stroke', isOverdue(page) ? '#e8a87c' : '#7d90b0');
      path.setAttribute('stroke-width', String(Math.max(0.6, 2.4 - self.depth * 0.35)));
      path.setAttribute('fill', 'none');
      path.setAttribute('opacity', '0.45');
      linkLayer.appendChild(path);
    }
    for (const page of pages) {
      const pos = positions.get(page.path);
      if (!pos) continue;
      const priority = Number(page.fm.priority) || 50;
      const typeSize = page.fm.type === 'source' ? 18 : Math.max(7, 17 - priority / 8);
      const overdue = isOverdue(page);
      const dormant = ['done', 'dismissed'].includes(page.fm.status);
      const color = dormant ? '#5b6472' : (page.fm.type === 'source' ? '#e9c46a' : (overdue ? '#e07a5f' : '#6fa8dc'));
      const halo = document.createElementNS(SVG, 'circle');
      halo.setAttribute('cx', String(pos.x)); halo.setAttribute('cy', String(pos.y));
      halo.setAttribute('r', String(typeSize + 7));
      halo.setAttribute('fill', color); halo.setAttribute('opacity', dormant ? '0.04' : '0.12');
      nodeLayer.appendChild(halo);
      const node = document.createElementNS(SVG, 'circle');
      node.setAttribute('cx', String(pos.x)); node.setAttribute('cy', String(pos.y));
      node.setAttribute('r', String(typeSize));
      node.setAttribute('fill', color);
      node.setAttribute('stroke', overdue ? '#ffd7b0' : '#0b1018');
      node.setAttribute('stroke-width', '1');
      node.setAttribute('opacity', dormant ? '0.35' : '0.96');
      node.setAttribute('filter', 'url(#mfGlow)');
      node.setAttribute('class', `mf-const-node${overdue ? ' is-overdue' : ''}`);
      const title = document.createElementNS(SVG, 'title');
      title.textContent = `${page.basename} · ${page.fm.type === 'source' ? '来源' : '摘录'} · P${priority}${overdue ? ' · 待复习' : ''}`;
      node.appendChild(title);
      node.addEventListener('click', async () => {
        const file = this.plugin.app.vault.getAbstractFileByPath(page.path);
        if (file) await this.plugin.app.workspace.getLeaf('tab').openFile(file);
      });
      nodeLayer.appendChild(node);
      if (page.fm.type === 'source') {
        const label = document.createElementNS(SVG, 'text');
        label.setAttribute('x', String(pos.x));
        label.setAttribute('y', String(pos.y - typeSize - 8));
        label.setAttribute('text-anchor', 'middle');
        label.setAttribute('class', 'mf-const-label');
        label.textContent = String(page.basename).slice(0, 12);
        nodeLayer.appendChild(label);
      }
    }
    svg.append(linkLayer, nodeLayer);
    wrap.appendChild(svg);
    const legend = body.createDiv({ cls: 'mf-constellation-legend' });
    for (const [color, label] of [['#e9c46a', '来源'], ['#6fa8dc', '摘录'], ['#e07a5f', '待复习']]) {
      const item = legend.createDiv({ cls: 'mf-constellation-legend-item' });
      const dot = item.createSpan({ cls: 'mf-constellation-dot' });
      dot.style.background = color;
      item.createSpan({ text: label });
    }
    if (!pages.length) body.createDiv({ cls: 'mf-constellation-empty', text: '还没有 Source / Extract，创建后会在这里形成你的知识星图。' });
  }

  _computeFilter() {
    const f = this.filter.trim().toLowerCase();
    const constrained = !!f || this.typeFilter !== 'all' || !this.plugin.settings.tree.show_completed;
    if (!constrained) { this._match = null; return; }
    const matches = (p) => {
      if (this.typeFilter !== 'all' && p.fm.type !== this.typeFilter) return false;
      if (!this.plugin.settings.tree.show_completed && ['done', 'dismissed'].includes(p.fm.status)) return false;
      if (!f || p.basename.toLowerCase().includes(f)) return true;
      const tags = p.fm && p.fm.tags;
      const tagStr = Array.isArray(tags) ? tags.join(' ') : String(tags || '');
      return tagStr.toLowerCase().includes(f);
    };
    const keep = new Set();
    const hiddenCompleted = new Set();
    if (!this.plugin.settings.tree.show_completed) {
      for (const page of this.index.pages) {
        if (['done', 'dismissed'].includes(page.fm.status)) hiddenCompleted.add(page.path);
      }
    }
    for (const p of this.index.pages) {
      if (!matches(p)) continue;
      let cur = p;
      const guard = new Set();
      while (cur) {
        keep.add(cur.path);
        const up = treeCore.effectiveParent(cur.fm);
        if (!up) break;
        const next = this.index.byName.get(up.toLowerCase());
        if (!next || guard.has(next.path)) break;
        guard.add(next.path);
        cur = next;
      }
    }
    this._match = { keep, hiddenCompleted, forceExpand: !!f || this.typeFilter !== 'all' };
  }

  _renderSummary() {
    let summary = this._bodyEl.previousElementSibling;
    if (!summary || !summary.hasClass?.('ir-tree-summary')) summary = this._bodyEl.parentElement.createDiv({ cls: 'ir-tree-summary' });
    this._bodyEl.parentElement.insertBefore(summary, this._bodyEl);
    summary.empty();
    const counts = { category: 0, source: 0, extract: 0, card: 0 };
    for (const page of this.index.pages) {
      if (!this.plugin.settings.tree.show_completed && ['done', 'dismissed'].includes(page.fm.status)) continue;
      counts[page.fm.type] = (counts[page.fm.type] || 0) + 1;
    }
    for (const [type, label] of [['category', 'categories'], ['source', 'sources'], ['extract', 'extracts'], ['card', 'cards']]) {
      const chip = summary.createEl('button', { text: `${TREE_ICONS[type]} ${counts[type]} ${label}` });
      chip.title = `Show ${label}`;
      chip.onclick = () => { this.typeFilter = this.typeFilter === type ? 'all' : type; this._render(); };
    }
  }

  _renderBulkBar() {
    if (!this._bulkBar) return;
    const count = this.selectedPaths.size;
    this._bulkBar.empty();
    this._bulkBar.toggleClass('is-active', count > 0);
    this._bulkBar.createSpan({ cls: 'ir-tree-bulk-count', text: `${count} selected` });

    const rendered = this.renderedSelectablePaths;
    const allVisibleSelected = rendered.length > 0 && rendered.every(path => this.selectedPaths.has(path));
    const visible = this._bulkBar.createEl('button', { text: allVisibleSelected ? 'Unselect visible' : 'Select visible' });
    visible.type = 'button';
    visible.disabled = rendered.length === 0;
    visible.onclick = () => {
      for (const path of rendered) {
        if (allVisibleSelected) this.selectedPaths.delete(path);
        else this.selectedPaths.add(path);
      }
      this.lastSelectedPath = null;
      this._renderBody();
    };

    const done = this._bulkBar.createEl('button', { text: 'Done' });
    done.type = 'button'; done.disabled = count === 0;
    done.title = 'Mark selected sources, extracts, and cards done';
    done.onclick = () => this._runBulkAction('done');

    const reset = this._bulkBar.createEl('button', { text: 'Reset' });
    reset.type = 'button'; reset.disabled = count === 0;
    reset.title = 'Make selected items active and clear their scheduling history';
    reset.onclick = () => this._runBulkAction('reset');

    const clear = this._bulkBar.createEl('button', { text: 'Clear' });
    clear.type = 'button'; clear.disabled = count === 0;
    clear.onclick = () => { this.selectedPaths.clear(); this.lastSelectedPath = null; this._renderBody(); };
  }

  async _runBulkAction(action) {
    const paths = [...this.selectedPaths];
    if (!paths.length) return;
    const changed = action === 'done'
      ? await this.plugin.markPathsDone(paths)
      : await this.plugin.resetPaths(paths);
    if (!changed) return;
    this.selectedPaths.clear();
    this.lastSelectedPath = null;
    this._renderBody();
  }

  _toggleSelected(path, { range = false } = {}) {
    if (range && this.lastSelectedPath) {
      const from = this.renderedSelectablePaths.indexOf(this.lastSelectedPath);
      const to = this.renderedSelectablePaths.indexOf(path);
      if (from >= 0 && to >= 0) {
        const shouldSelect = !this.selectedPaths.has(path);
        for (const candidate of this.renderedSelectablePaths.slice(Math.min(from, to), Math.max(from, to) + 1)) {
          if (shouldSelect) this.selectedPaths.add(candidate);
          else this.selectedPaths.delete(candidate);
        }
      }
    } else if (this.selectedPaths.has(path)) this.selectedPaths.delete(path);
    else this.selectedPaths.add(path);
    this.lastSelectedPath = path;
    this._renderBody();
  }

  _renderNode(parentEl, page, depth) {
    if (depth > 50) return;
    if (this._match && !this._match.keep.has(page.path)) return;

    if (this._match?.hiddenCompleted.has(page.path)) {
      const promoted = treeCore.flattenedVisibleChildren(
        this.index, page, this._match.keep, this._match.hiddenCompleted
      );
      for (const child of promoted) this._renderNode(parentEl, child, depth);
      return;
    }

    const key = page.path;
    const children = treeCore.flattenedVisibleChildren(
      this.index, page, this._match?.keep || null, this._match?.hiddenCompleted || null
    );
    const hasChildren = children.length > 0;
    const expanded = !!this._match?.forceExpand || this.plugin.isExpanded(key);

    const row = parentEl.createDiv({ cls: 'ir-tree-row' });
    row.dataset.irPath = page.path;
    // Indent scales with tree depth, so it stays inline via a CSS var.
    row.style.setProperty('--ir-tree-depth', String(depth));

    const tw = row.createSpan({ cls: 'ir-tree-twisty', text: hasChildren ? (expanded ? '▼' : '▶') : '' });
    if (hasChildren) tw.onclick = (e) => { e.stopPropagation(); this.plugin.toggleExpanded(key); this._renderBody(); };

    const selectable = this.mode === 'main' && ['source', 'extract', 'card'].includes(page.fm.type);
    if (selectable) {
      this.renderedSelectablePaths.push(page.path);
      const checkbox = row.createEl('input', { cls: 'ir-tree-select', type: 'checkbox' });
      checkbox.checked = this.selectedPaths.has(page.path);
      checkbox.draggable = false;
      checkbox.setAttribute('aria-label', `Select ${page.basename}`);
      checkbox.onpointerdown = event => event.stopPropagation();
      checkbox.onclick = event => {
        event.preventDefault();
        event.stopPropagation();
        this._toggleSelected(page.path, { range: event.shiftKey });
      };
      row.toggleClass('is-selected', checkbox.checked);
    }

    row.createSpan({ cls: 'ir-tree-icon', text: TREE_ICONS[page.fm.type] || '•' });
    row.createSpan({ cls: 'ir-tree-title', text: page.basename });

    const parentName = treeCore.effectiveParent(page.fm);
    if (parentName && !this.index.byName.has(parentName.toLowerCase())) {
      const w = row.createSpan({ cls: 'ir-tree-warn', text: '⚠' });
      w.title = `Parent not found: ${parentName}`;
    }

    if (this.mode === 'main') {
      if (page.fm.type !== 'category') {
        row.createSpan({ cls: 'ir-tree-pri', text: `p${page.fm.priority ?? '?'}` });
      }
      if (hasChildren) {
        const cc = row.createSpan({ cls: 'ir-tree-count', text: String(children.length) });
        if (children.length > this.plugin.settings.tree.child_warn_threshold) cc.addClass('ir-tree-count-warn');
      }
      const status = row.createSpan({ cls: `ir-tree-status is-${page.fm.status || 'active'}`, text: page.fm.status || 'active' });
      status.title = page.fm.next_review ? `Next review: ${page.fm.next_review}` : 'No review date';
      this._attachDrag(row, page);
      this._attachActions(row, page);
    }

    row.tabIndex = 0;
    row.setAttribute('role', 'treeitem');
    row.setAttribute('aria-expanded', hasChildren ? String(expanded) : 'false');
    row.setAttribute('aria-selected', String(this.selectedPaths.has(page.path)));
    row.onclick = (event) => {
      if (event.target.closest('button, input, .ir-tree-twisty')) return;
      if (selectable && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        this._toggleSelected(page.path, { range: event.shiftKey });
        return;
      }
      this._openPage(page);
    };
    row.onkeydown = (event) => {
      if (event.key === 'Enter') { event.preventDefault(); this._openPage(page); }
      if (hasChildren && event.key === 'ArrowRight' && !expanded) { event.preventDefault(); this.plugin.toggleExpanded(key); this._renderBody(); }
      if (hasChildren && event.key === 'ArrowLeft' && expanded) { event.preventDefault(); this.plugin.toggleExpanded(key); this._renderBody(); }
    };

    if (expanded && hasChildren) {
      for (const c of children) this._renderNode(parentEl, c, depth + 1);
    }
  }

  _renderUnfiled(body, loose) {
    const kept = this._match ? loose.filter(p => this._match.keep.has(p.path)) : loose;
    const visible = [];
    for (const page of kept) {
      if (this._match?.hiddenCompleted.has(page.path)) {
        visible.push(...treeCore.flattenedVisibleChildren(
          this.index, page, this._match.keep, this._match.hiddenCompleted
        ));
      } else visible.push(page);
    }
    if (!visible.length) return;
    const key = '::unfiled::';
    const expanded = !!this._match?.forceExpand || this.plugin.isExpanded(key);
    const row = body.createDiv({ cls: 'ir-tree-row ir-tree-unfiled' });
    const tw = row.createSpan({ cls: 'ir-tree-twisty', text: expanded ? '▼' : '▶' });
    tw.onclick = (e) => { e.stopPropagation(); this.plugin.toggleExpanded(key); this._renderBody(); };
    row.createSpan({ cls: 'ir-tree-icon', text: '📥' });
    row.createSpan({ cls: 'ir-tree-title', text: `Unfiled (${visible.length})` });
    if (expanded) for (const p of visible) this._renderNode(body, p, 1);
  }

  _setExpandAll(on) {
    if (!on) { this.plugin.settings.tree.expanded = []; this.plugin.saveSettings(); return; }
    const keys = ['::unfiled::'];
    for (const p of this.index.pages) {
      if ((this.index.childrenOf.get(p.basename.toLowerCase()) || []).length) keys.push(p.path);
    }
    this.plugin.settings.tree.expanded = keys;
    this.plugin.saveSettings();
  }

  async _openPage(page) {
    let leaf = this.contentLeaf;
    if (!leaf || !leaf.view) {
      leaf = this.plugin.app.workspace.getLeaf('tab');
      this.contentLeaf = leaf;
    }
    await leaf.openFile(page.tfile, { active: true });
    this.plugin.app.workspace.revealLeaf(leaf);
    if (page.fm.type === 'source') {
      this.plugin.app.commands.executeCommandById(`${this.plugin.manifest.id}:jump-to-read-point`);
    }
  }

  _attachDrag(row, page) {
    row.draggable = true;
    row.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/ir-path', page.path);
      e.dataTransfer.effectAllowed = 'move';
    });
    if (page.fm.type === 'card') return;   // cards are leaves, never drop targets
    row.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); row.addClass('ir-tree-drop'); });
    row.addEventListener('dragleave', () => row.removeClass('ir-tree-drop'));
    row.addEventListener('drop', async (e) => {
      e.preventDefault(); e.stopPropagation();
      row.removeClass('ir-tree-drop');
      const src = e.dataTransfer.getData('text/ir-path');
      if (!src || src === page.path) return;
      await this.plugin.reparent(src, page.basename);
      this._renderBody();
    });
  }

  _attachActions(row, page) {
    const actions = row.createDiv({ cls: 'ir-tree-actions' });
    actions.addEventListener('pointerdown', event => event.stopPropagation());
    actions.addEventListener('click', event => event.stopPropagation());
    const move = actions.createEl('button', { text: 'Move' });
    move.type = 'button'; move.draggable = false; move.title = 'Move under another node';
    move.onclick = async (e) => { e.preventDefault(); e.stopPropagation(); await this.plugin.reparentPath(page.path); this._renderBody(); };
    const up = actions.createEl('button', { text: '↑' });
    up.type = 'button'; up.draggable = false; up.title = 'Move up';
    up.onclick = async (e) => { e.preventDefault(); e.stopPropagation(); await this.plugin.reorderSibling(page.path, -1); this._renderBody(); };
    const down = actions.createEl('button', { text: '↓' });
    down.type = 'button'; down.draggable = false; down.title = 'Move down';
    down.onclick = async (e) => { e.preventDefault(); e.stopPropagation(); await this.plugin.reorderSibling(page.path, +1); this._renderBody(); };
    const ren = actions.createEl('button', { text: '✎' });
    ren.type = 'button'; ren.draggable = false; ren.title = 'Rename';
    ren.onclick = async (e) => { e.preventDefault(); e.stopPropagation(); await this.plugin.renameTreeNode(page.path); this._renderBody(); };
    if (['source', 'extract', 'card'].includes(page.fm.type)) {
      if (page.fm.status !== 'done') {
        const done = actions.createEl('button', { text: '✓' });
        done.type = 'button'; done.draggable = false; done.title = 'Mark done';
        done.onclick = async (e) => { e.preventDefault(); e.stopPropagation(); await this.plugin.markPathsDone([page.path]); this._renderBody(); };
      }
      const reset = actions.createEl('button', { text: '↺' });
      reset.type = 'button'; reset.draggable = false; reset.title = 'Reset scheduling and make active';
      reset.onclick = async (e) => { e.preventDefault(); e.stopPropagation(); await this.plugin.resetPaths([page.path]); this._renderBody(); };
    }
    if (page.fm.type !== 'card') {
      const dis = actions.createEl('button', { text: '✕' });
      dis.type = 'button'; dis.draggable = false; dis.title = 'Dismiss';
      dis.onclick = async (e) => { e.preventDefault(); e.stopPropagation(); await this.plugin.dismissTreeNode(page.path); this._renderBody(); };
    }
  }
}

class IncrementalReadingPlugin extends Plugin {
  async onload() {
    const { createPluginDataCoordinator } = require('./src/integration/plugin-data-coordinator.js');
    // One coordinator owns every data.json write. Reserved keys (the Unified
    // ledger) must never become part of this.settings: writing a startup-time
    // ledger snapshot back would roll the ledger backwards.
    const { BATCH_KEY } = require('./src/integration/batch-store.js');
    this.pluginData = createPluginDataCoordinator({
      plugin: this,
      reservedKeys: ['mfUs1Ledger', BATCH_KEY],
      notice: (message, timeout) => notifyUser(message, timeout),
    });
    this.mfUs1BatchStore = null;
    this.mfUs1AdminWriter = null;
    const rawData = await this.loadData();
    this.settings = Object.assign({}, DEFAULT_SETTINGS, this.pluginData.stripReservedKeys(rawData));
    for (const reservedKey of this.pluginData.reservedKeys) delete this.settings[reservedKey];
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      this.settings[key] = Object.assign({}, DEFAULT_SETTINGS[key], this.settings[key] || {});
    }
    // Old legacy/shadow preferences are converted (and saved) to MF-US-1 so no
    // later code path can resurrect an old algorithm.
    this._mfUs1ConvertPersistedMode();
    this.settings.session.types = { ...(this.settings.session.types || {}) };
    this.settings.session.readPoints = { ...(this.settings.session.readPoints || {}) };
    this.cardDueCache = new Map();
    this.cardScheduleSignatures = new Map();
    this.irFilesCache = null;
    this.irRowsCache = null;
    this.irMetadataSignatures = new Map();
    this.irCollectionRevision = 0;
    this.collectionRenderDeferrals = 0;
    this.directQueueNavigation = false;
    this.directQueueNavigationDepth = 0;
    this.pendingSpacedRepetitionReview = null;
    this.spacedRepetitionCloseGeneration = 0;
    this.spacedRepetitionCloseAttempt = 0;
    this.sessionSaveTimer = null;
    this.mfUs1Lifecycle = null;
    this.mfUs1AsyncLifecycle = null;
    this.mfUs1Recovery = null;
    this.mfUs1Suspended = false;
    try {
      const { initializeHostLifecycle } = require('./src/integration/host-lifecycle.js');
      this.mfUs1Lifecycle = await initializeHostLifecycle({
        plugin: this,
        mode: this._mfUs1EffectiveMode(),
        conditions: {},
        // Ledger writes share the coordinator queue with settings/session.
        dataStore: this.pluginData.ledgerStore(),
      });
    } catch (error) {
      // The Unified lifecycle never blocks Legacy startup; it stays locked and
      // reports diagnostics through mfUs1Lifecycle = null.
      console.error('[IR] MF-US-1 lifecycle unavailable', error);
      this.mfUs1Lifecycle = null;
    }
    // Real async lifecycle: only this transport can reconcile a durable ledger
    // against real Markdown bytes. It stays non-writable until the activation
    // coordinator hands in an explicitly issued session token.
    try {
      const storage = this._mfUs1EnsureStorageAndStores();
      await this._mfUs1RebuildAsyncLifecycle({ storage });
    } catch (error) {
      console.error('[IR] MF-US-1 async lifecycle unavailable', error);
      this.mfUs1AsyncLifecycle = null;
    }
    this.treeIndexCache = null;
    this.duePoolCache = null;
    this.registerEvent(this.app.metadataCache.on('changed', file => {
      this._refreshExcerptViews(file);
      if (!isPathInIRCollection(this.settings, file.path)) return;
      const next = irViewSignature(this.app, file);
      const previous = this.irMetadataSignatures.get(file.path) ?? null;
      if (next === previous) return;
      if (next === null) this.irMetadataSignatures.delete(file.path);
      else this.irMetadataSignatures.set(file.path, next);
      this.irRowsCache = null;
      this.treeIndexCache = null;
      this.duePoolCache = null;
      this.irCollectionRevision++;
    }));
    this.registerEvent(this.app.vault.on('modify', file => {
      const pending = this.pendingSpacedRepetitionReview;
      if (pending?.path === file.path && pending.expiresAt > Date.now()) {
        this._confirmSpacedRepetitionReview(file, pending);
      }
      if (!isPathInIRCollection(this.settings, file.path)) return;
      this.cardDueCache.delete(file.path);
      this.cardScheduleSignatures.delete(file.path);
      if (getFm(this.app, file)?.type === 'card') this.duePoolCache = null;
    }));
    this.registerEvent(this.app.vault.on('create', file => {
      if (isPathInIRCollection(this.settings, file?.path)) this._invalidateIRCollection(true);
    }));
    this.registerEvent(this.app.vault.on('delete', file => {
      this.cardDueCache.delete(file.path);
      this.cardScheduleSignatures.delete(file.path);
      if (this.pendingSpacedRepetitionReview?.path === file.path) this.pendingSpacedRepetitionReview = null;
      if (isPathInIRCollection(this.settings, file?.path)) this._invalidateIRCollection(true);
    }));
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
      this.cardDueCache.delete(oldPath);
      this.cardDueCache.delete(file.path);
      this.cardScheduleSignatures.delete(oldPath);
      this.cardScheduleSignatures.delete(file.path);
      if (this.pendingSpacedRepetitionReview?.path === oldPath) this.pendingSpacedRepetitionReview.path = file.path;
      if (isPathInIRCollection(this.settings, oldPath)
          || isPathInIRCollection(this.settings, file?.path)) this._invalidateIRCollection(true);
    }));
    await this.pluginData.update('settings', () => this.settings);
    this.addSettingTab(new IncrementalReadingSettingTab(this.app, this));
    this.registerView(IR_QUEUE_VIEW_TYPE, leaf => new IRQueueView(leaf, this));
    this.registerView(KNOWLEDGE_TREE_VIEW_TYPE, leaf => new KnowledgeTreeView(leaf, this, 'main'));
    this.registerView(KNOWLEDGE_TREE_SIDEBAR_TYPE, leaf => new KnowledgeTreeView(leaf, this, 'sidebar'));
    this.registerView(MAIN_DASHBOARD_VIEW_TYPE, leaf => new MainDashboardView(leaf, this));
    this.registerView(PDF_VIEW_TYPE, leaf => new PdfViewerView(leaf, this));
    this.registerEvent(this.app.workspace.on('file-open', () => this._refreshExcerptViews()));
    this.registerEvent(this.app.workspace.on('layout-change', () => this._refreshExcerptViews()));
    const cmd = (id, name, callback) => this.addCommand({ id, name, callback });

    // ---- Visual learning code-block renderer ----
    this.registerMarkdownCodeBlockProcessor('ir-occlusion', (source, el, ctx) => {
      let data;
      try { data = parseYaml(source) || {}; }
      catch (e) {
        el.createEl('div', { text: `[ir-occlusion] yaml parse error: ${e.message}` });
        return;
      }
      if (!data.image || !Array.isArray(data.rects) || data.rects.length === 0) {
        el.createEl('div', { text: '[ir-occlusion] missing image or rects' });
        return;
      }
      const mode = data.mode || 'hide-one';
      const qIdx = Number.isFinite(data.question_index) ? data.question_index : 0;

      const tf = this.app.vault.getAbstractFileByPath(data.image)
        || this.app.metadataCache.getFirstLinkpathDest(data.image, ctx.sourcePath);
      if (!tf) {
        el.createEl('div', { text: `[ir-occlusion] image not found: ${data.image}` });
        return;
      }
      const src = this.app.vault.adapter.getResourcePath(tf.path);

      const wrap = el.createDiv({ cls: 'ir-occ-wrap' });

      const img = wrap.createEl('img', { cls: 'ir-occ-img-fluid' });
      img.src = src;
      img.draggable = false;

      const overlay = wrap.createDiv({ cls: 'ir-occ-overlay ir-occ-overlay-static' });

      const isHidden = (i) => qIdx === -1
        ? true
        : (mode === 'hide-one' ? i === qIdx : i !== qIdx);

      const covers = data.rects.map((r, i) => {
        const d = overlay.createDiv({ cls: 'ir-occ-cover ir-occ-cover-plain' });
        d.style.setProperty('--ir-x', (r.x * 100) + '%');
        d.style.setProperty('--ir-y', (r.y * 100) + '%');
        d.style.setProperty('--ir-w', (r.w * 100) + '%');
        d.style.setProperty('--ir-h', (r.h * 100) + '%');
        const hidden = isHidden(i);
        if (hidden) d.addClass('ir-occ-cover-hidden');
        if (i === qIdx) d.addClass('ir-occ-cover-current');
        if (r.label) d.title = r.label;
        return { div: d, hidden };
      });

      const btnRow = el.createDiv({ cls: 'ir-occ-btn-row' });
      const btn = btnRow.createEl('button', { text: 'Show answer' });
      let revealed = false;
      btn.addEventListener('click', () => {
        revealed = !revealed;
        overlay.toggleClass('ir-occ-revealed', revealed);
        btn.setText(revealed ? 'Hide Answer' : 'Show Answer');
      });
    });

    // Core review loop
    cmd('build-session-queue','Build today\'s session queue',    () => this.buildSessionQueue());
    cmd('next-element',       'Next element',                    () => this.nextElement());
    cmd('end-session',        'Grade current reading topic',     () => this.gradeCurrent());
    // Keep the two highest-frequency capture actions directly hotkeyable.
    cmd('extract-selection',  'Extract selection',               () => this.extractSelection());
    cmd('flashcard-clipboard','Flashcard from clipboard',        () => this.flashcardClipboard());
    // Less frequent functionality is grouped to keep the command palette small.
    cmd('capture-more',       'Capture or create…',               () => this.captureOrCreate());
    cmd('current-actions',    'Current element actions…',         () => this.currentElementActions());
    cmd('open-toolkit-view',  'Open Toolkit view…',               () => this.openToolkitView());
    cmd('advanced-tools',     'Advanced tools…',                  () => this.advancedTools());
    // E2E-only commands: compiled in ONLY for test builds (build flag
    // `--e2e` defines __MF_E2E_TEST_BUILD__ = true). The production build has
    // this constant false, so the commands do not exist there.
    // <MF_E2E_START>
    // Build strips this marker block in non-e2e builds; `define` also folds it.
    if (__MF_E2E_TEST_BUILD__ === true) {
      cmd('e2e-activate-unified', 'E2E: activate Unified (test build)', () => this.mfUs1E2EActivateUnified());
      cmd('e2e-revoke-unified', 'E2E: revoke Unified authorization (test build)', () => this.mfUs1RevokeUnifiedAuthorization());
      cmd('e2e-status', 'E2E: activation status (test build)', () => notifyUser(this.mfUs1E2EStatusText(), 15000));
    }
    // <MF_E2E_END>
    this.app.workspace.onLayoutReady(() => {
      this._refreshExcerptViews();
      this._mfUs1AutoStartRuntime().catch(error => console.error('[IR] Unified auto-start failed', error));
      const count = this._legacyCardFiles().length;
      if (count) notifyUser(`Incremental Reading Toolkit: ${count} legacy card${count === 1 ? '' : 's'} found. Open Advanced tools and choose "Migrate legacy cards to Spaced Repetition".`, 10000);
    });
  }

  onunload() {
    this._clearExcerptViews();
    if (this.sessionSaveTimer) {
      window.clearTimeout(this.sessionSaveTimer);
      this.sessionSaveTimer = null;
    }
    if (!this.pluginData) {
      this.saveData(this.settings).catch(error => console.error('[IR] final session persistence failed', error));
      return;
    }
    // Obsidian unload is synchronous, so these promises cannot be awaited: this
    // is a best-effort final write, not a durability guarantee. The debounce
    // timer was cancelled above, so the latest session state is submitted here
    // and every already-queued write is then drained.
    this.pluginData.update('settings', () => this.settings)
      .then(result => {
        if (!result.ok) console.error('[IR] final session persistence failed', result.code, result.phase);
      })
      .catch(error => console.error('[IR] final session persistence failed', error));
    this.pluginData.flush()
      .then(result => {
        if (result && result.ok === false) console.error('[IR] final persistence flush incomplete', result.code);
      })
      .catch(error => console.error('[IR] final persistence flush failed', error));
  }

  _refreshExcerptViews(file = null) {
    const color = normalizedExtractHighlightColor(this.settings?.misc?.extract_highlight_color);
    const background = extractHighlightBackground(color);
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view;
      if (!view?.contentEl || (file && view.file?.path !== file.path)) continue;
      const isExtract = getFm(this.app, view.file)?.type === 'extract';
      view.contentEl.toggleClass('ir-extract-view', isExtract);
      view.contentEl.style.setProperty('--ir-extract-highlight-color', color);
      view.contentEl.style.setProperty('--ir-extract-highlight-background', background);
    }
  }

  _clearExcerptViews() {
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const el = leaf.view?.contentEl;
      if (!el) continue;
      el.removeClass('ir-extract-view');
      el.style.removeProperty('--ir-extract-highlight-color');
      el.style.removeProperty('--ir-extract-highlight-background');
    }
  }

  async _runActionMenu(title, entries) {
    const picked = await pickFromList(
      this.app,
      entries.map(entry => entry.label),
      entries,
      title,
    );
    if (picked) return picked.run();
  }

  captureOrCreate() {
    return this._runActionMenu('Capture or create', [
      { label: 'New source', run: () => this.newSource() },
      { label: 'Import clipping (active note)', run: () => this.importClipping() },
      { label: 'Extract from clipboard (PDF-aware)', run: () => this.extractClipboard() },
      { label: 'Flashcard: name this image', run: () => this.flashcardImageName() },
      { label: 'Image extract from clipboard', run: () => this.imageExtractClipboard() },
      { label: 'Occlusion: create cards from image', run: () => this.occlusionCreate() },
    ]);
  }

  currentElementActions() {
    return this._runActionMenu('Current element actions', [
      { label: 'Done', run: () => this.markDone() },
      { label: 'Reset', run: () => this.resetCurrent() },
      { label: 'Dismiss', run: () => this.dismiss() },
      { label: 'Postpone', run: () => this.postpone() },
      { label: 'Schedule (manual date)', run: () => this.schedule() },
      { label: 'Set priority', run: () => this.setPriority() },
      { label: 'Boost priority', run: () => this.boost() },
      { label: 'Open parent', run: () => this.openParent() },
      { label: 'Toggle read-point', run: () => this.toggleReadPoint() },
      { label: 'Jump to read-point', run: () => this.jumpToReadPoint() },
      { label: 'Add timeline checkpoint', run: () => this.addCheckpoint() },
    ]);
  }

  openToolkitView() {
    return this._runActionMenu('Open Toolkit view', [
      { label: 'Dashboard', run: () => this.openDashboard() },
      { label: 'Stats and analytics', run: () => this.openDashboard('stats') },
      { label: 'Reading queue sidebar', run: () => this._activateQueueView() },
      { label: 'Knowledge tree', run: () => this._activateKnowledgeTree() },
      { label: 'Knowledge tree sidebar', run: () => this._activateKnowledgeTreeSidebar() },
      { label: 'User guide', run: () => this.openUserGuide() },
    ]);
  }

  advancedTools() {
    return this._runActionMenu('Advanced tools', [
      { label: 'Subset review', run: () => this.subsetReview() },
      { label: 'Mercy (spread overdue)', run: () => this.mercy() },
      { label: 'Postpone subtree', run: () => this.postponeSubtree() },
      { label: 'Split article on H2 headings', run: () => this.splitArticle() },
      { label: 'Split book into chapters', run: () => this.splitBook() },
      { label: 'New category', run: async () => { await this.createCategory(); this._refreshTreeViews(); } },
      { label: 'Move active element under…', run: async () => { await this.reparentActive(); this._refreshTreeViews(); } },
      { label: 'Export inline cards to Spaced Repetition', run: () => this.seedInlineCards() },
      { label: 'Migrate legacy cards to Spaced Repetition', run: () => this.migrateLegacyCards() },
      { label: 'Performance diagnostics', run: () => this.performanceDiagnostics() },
      { label: 'MF-US-1 diagnostics', run: () => this.mfUs1Diagnostics() },
      { label: 'Reactivate current…', run: () => this.reactivateCurrent() },
      { label: 'Undo last Mercy', run: () => this.mercyUndoLast() },
      { label: 'Resume pending batches…', run: () => this.resumePendingBatches() },
      { label: 'Migration preview (read-only)…', run: () => this.mfUs1MigrationPreview() },
    ]);
  }

  sourcesFolder() { return configuredPath(this.settings, 'sources', SOURCES_FOLDER); }
  extractsFolder() { return configuredPath(this.settings, 'extracts', EXTRACTS_FOLDER); }
  cardsFolder() { return configuredPath(this.settings, 'cards', CARDS_FOLDER); }
  attachmentsFolder() { return configuredPath(this.settings, 'attachments', ATTACHMENTS_FOLDER); }
  categoriesFolder() { return configuredPath(this.settings, 'categories', CATEGORIES_FOLDER); }
  dashboardPath() { return configuredPath(this.settings, 'dashboard', DASHBOARD_PATH); }
  reviewLogPath() { return configuredPath(this.settings, 'review_log', REVIEW_LOG_PATH); }

  _nativeCardText(value) {
    return spacedRepetitionCore.nativeCardText(value);
  }

  _spacedRepetitionSettings() {
    return this.settings.spaced_repetition || DEFAULT_SETTINGS.spaced_repetition;
  }

  _spacedRepetitionDeckTag() {
    const configured = this._spacedRepetitionSettings().flashcardTag;
    return String(configured || 'flashcards/incremental-reading').replace(/^#/, '').replace(/\/+$/, '');
  }

  _spacedRepetitionBody(format, question, answer) {
    return spacedRepetitionCore.spacedRepetitionBody(
      format,
      question,
      answer,
      this._spacedRepetitionSettings()
    );
  }

  async _createSpacedRepetitionCard(parentFile, { format, question, answer = '', extraFrontmatter = [] }) {
    const folder = this.cardsFolder();
    await ensureFolder(this.app, folder);
    const parentTitle = parentFile.basename;
    const safeParent = slugifyForFolder(parentTitle) || 'Untitled';
    const existing = filesInFolder(this.app, folder).filter(f =>
      f.extension === 'md' && f.basename.startsWith(safeParent + ' - Card'));
    let cardNum = existing.length + 1;
    let name = `${safeParent} - Card ${cardNum}`;
    while (this.app.vault.getAbstractFileByPath(`${folder}/${name}.md`)) {
      name = `${safeParent} - Card ${++cardNum}`;
    }
    const fm = [
      '---',
      'type: card',
      `source: ${JSON.stringify(`[[${parentTitle}]]`)}`,
      `date_added: ${todayDateString(this.settings)}`,
      `card_format: ${format}`,
      'ir_spaced_repetition: true',
      `ir_spaced_repetition_deck_tag: ${JSON.stringify(this._spacedRepetitionDeckTag())}`,
      ...extraFrontmatter,
      'tags:',
      '  - incremental-reading',
      '  - ir/card',
      `  - ${this._spacedRepetitionDeckTag()}`,
      '---',
      '',
    ];
    const file = await this.app.vault.create(
      `${folder}/${name}.md`,
      fm.join('\n') + this._spacedRepetitionBody(format, question, answer)
    );
    return { file, name };
  }

  _legacyCardFiles() {
    return filesInFolder(this.app, this.cardsFolder()).filter(file => {
      if (file.extension !== 'md') return false;
      const fm = getFm(this.app, file);
      const tags = Array.isArray(fm?.tags)
        ? fm.tags.map(String)
        : (typeof fm?.tags === 'string' ? fm.tags.split(/[\s,]+/).filter(Boolean) : []);
      const deckTag = this._spacedRepetitionDeckTag();
      return fm?.type === 'card' && fm.ir_spaced_repetition !== true
        && !tags.some(tag => tag.replace(/^#/, '') === deckTag);
    });
  }

  async migrateLegacyCards() {
    const files = this._legacyCardFiles();
    if (!files.length) { notifyUser('No legacy IR cards to migrate.'); return; }
    const ok = await confirmDialog(
      this.app,
      `Migrate ${files.length} legacy card${files.length === 1 ? '' : 's'}?`,
      'Card content will be converted to Spaced Repetition syntax. IR scheduling fields will be removed.'
    );
    if (!ok) return;

    let migrated = 0, skipped = 0;
    for (const file of files) {
      const fm = getFm(this.app, file) || {};
      const content = await this.app.vault.read(file);
      const body = content.slice(frontmatterEndOffset(content))
        .replace(/^\s*<div style="height: 90vh;"><\/div>\s*/, '')
        .replace(BODY_MARKER, '')
        .trim();
      let format = fm.card_format || 'basic';
      let question = body, answer = '';

      if (format === 'occlusion') {
        answer = fm.occlusion_image ? `![[${fm.occlusion_image}]]` : '';
      } else if (format === 'cloze') {
        const selected = Math.max(1, Number(fm.cloze_index) || 1);
        let index = 0;
        question = body.replace(new RegExp(HL_CLOZE_SRC, 'g'), (match, text) => {
          index++;
          return index === selected ? match : text;
        });
      } else {
        const marker = /\n> \[!answer\]- Answer\s*\n/;
        const parts = body.split(marker);
        if (parts.length < 2) { skipped++; continue; }
        question = parts.shift().trim();
        answer = parts.join('\n').split('\n').map(line => line.replace(/^> ?/, '')).join('\n').trim();
        format = 'basic';
      }

      await this.app.fileManager.processFrontMatter(file, (next) => {
        if (typeof next.tags === 'string') next.tags = next.tags.split(/[\s,]+/).filter(Boolean);
        if (!Array.isArray(next.tags)) next.tags = [];
        const wasDone = next.status === 'done';
        const deckTag = this._spacedRepetitionDeckTag();
        for (const tag of ['incremental-reading', 'ir/card', ...(wasDone ? [] : [deckTag])]) {
          if (!next.tags.includes(tag)) next.tags.push(tag);
        }
        next.ir_spaced_repetition = true;
        next.ir_spaced_repetition_deck_tag = deckTag;
        if (wasDone) next.ir_completed_deck_tag = deckTag;
        next.card_format = format;
        for (const key of [
          ...(wasDone ? [] : ['status']), 'priority', 'next_review', 'interval', 'review_count',
          ...(wasDone ? [] : ['last_reviewed']),
          'last_grade', 'last_retrievability', 'stability', 'difficulty', 'cssclasses',
        ]) delete next[key];
      });
      await this.app.vault.process(file, (current) =>
        current.slice(0, frontmatterEndOffset(current)) + this._spacedRepetitionBody(format, question, answer)
      );
      migrated++;
    }
    notifyUser(`Migrated ${migrated} card${migrated === 1 ? '' : 's'} to Spaced Repetition${skipped ? `; skipped ${skipped}` : ''}.`);
  }

  reviewCards() {
    if (!this.app.commands.executeCommandById(SPACED_REPETITION_REVIEW_COMMAND)) {
      notifyUser('Spaced Repetition is still starting. Reload Obsidian and try again.');
    }
  }

  async reviewCardsInNote(file = this.app.workspace.getActiveFile()) {
    const active = file;
    const generation = ++this.spacedRepetitionCloseGeneration;
    let baseline = active ? this.cardScheduleSignatures.get(active.path) : null;
    if (active) {
      if (baseline == null) {
        try {
          baseline = spacedRepetitionScheduleSignature(await this.app.vault.cachedRead(active));
        } catch (error) {
          console.error('[IR] could not read Spaced Repetition baseline', error);
          baseline = '';
        }
      }
    }
    this.pendingSpacedRepetitionReview = active
      ? { path: active.path, baseline, reviewed: false, expiresAt: Date.now() + 10 * 60 * 1000, generation, verifying: false }
      : null;
    if (!this.app.commands.executeCommandById(SPACED_REPETITION_NOTE_COMMAND)) {
      this.pendingSpacedRepetitionReview = null;
      notifyUser('Open a card note, then try again after Spaced Repetition has initialized.');
    }
  }

  async _confirmSpacedRepetitionReview(file, pending) {
    if (pending.verifying) return;
    pending.verifying = true;
    try {
      const content = await this.app.vault.cachedRead(file);
      if (this.pendingSpacedRepetitionReview?.generation !== pending.generation) return;
      const signature = spacedRepetitionScheduleSignature(content);
      if (signature === pending.baseline) return;
      pending.baseline = signature;
      pending.reviewed = true;
      this._closeSpacedRepetitionDeckMenuWhenReady(pending.generation);
    } catch (error) {
      console.error('[IR] could not verify Spaced Repetition review', error);
    } finally {
      if (this.pendingSpacedRepetitionReview?.generation === pending.generation) pending.verifying = false;
    }
  }

  _closeSpacedRepetitionDeckMenuWhenReady(generation) {
    const attempt = ++this.spacedRepetitionCloseAttempt;
    const deadline = Date.now() + 5000;
    const check = () => {
      if (generation !== this.spacedRepetitionCloseGeneration
          || attempt !== this.spacedRepetitionCloseAttempt) return;
      const tabLeaves = this.app.workspace.getLeavesOfType(SPACED_REPETITION_TAB_VIEW);
      const modal = activeDocument.querySelector('#sr-modal-view');
      if (!tabLeaves.length && !modal) return;

      const deckMenu = activeDocument.querySelector('.sr-deck-container:not(.sr-is-hidden)');
      if (deckMenu) {
        const pending = this.pendingSpacedRepetitionReview?.generation === generation
          ? this.pendingSpacedRepetitionReview
          : null;
        for (const leaf of tabLeaves) leaf.detach();
        const closeButton = (modal?.closest('.modal-container') || modal)
          ?.querySelector('.modal-close-button');
        closeButton?.click();
        if (pending?.reviewed) this.consumeSessionItem(pending.path, { background: true });
        if (pending) this.pendingSpacedRepetitionReview = null;
        this.spacedRepetitionCloseGeneration++;
        if (pending?.reviewed) notifyUser('Card reviewed. Run Next element when you are ready.');
        return;
      }
      if (Date.now() < deadline) window.setTimeout(check, 50);
    };
    window.setTimeout(check, 50);
  }

  openUserGuide() {
    new UserGuideModal(this.app).open();
  }

  isSpacedRepetitionReady() {
    const commands = this.app.commands.listCommands?.() || [];
    const ids = new Set(commands.map(command => command.id));
    return ids.has(SPACED_REPETITION_REVIEW_COMMAND) && ids.has(SPACED_REPETITION_NOTE_COMMAND);
  }

  runSetupCheck() {
    const issues = [];
    const notes = [];
    if (!this.isSpacedRepetitionReady()) issues.push('Enable Spaced Repetition for card review.');
    const vaultPaths = [
      ['Sources', this.sourcesFolder()],
      ['Extracts', this.extractsFolder()],
      ['Cards', this.cardsFolder()],
      ['Attachments', this.attachmentsFolder()],
      ['Categories', this.categoriesFolder()],
    ];
    const normalized = vaultPaths.map(([, path]) => path.toLowerCase());
    if (new Set(normalized).size !== normalized.length) issues.push('Vault folders must use distinct paths.');
    if (!(Number(this.settings.scheduling.a_factor_min) > 1)) issues.push('A-Factor minimum must be greater than 1.');
    if (!(Number(this.settings.scheduling.a_factor_max) >= Number(this.settings.scheduling.a_factor_min))) {
      issues.push('A-Factor maximum must be at least the minimum.');
    }
    if (this._spacedRepetitionSettings().multilineCardSeparator === this._spacedRepetitionSettings().multilineReversedCardSeparator) {
      issues.push('Basic and bidirectional card separators must differ.');
    }
    try {
      const inline = this.settings.inline_cards;
      const qa = new RegExp(inline.qa_regex);
      new RegExp(inline.cloze_regex, 'g');
      if (qa.global) issues.push('The inline Q::A regular expression must not use the global flag.');
    } catch (error) {
      issues.push(`Inline-card regular expression is invalid: ${error.message}`);
    }
    if (issues.length) {
      notifyUser(`Setup needs attention:\n- ${issues.join('\n- ')}`, 12000);
      return false;
    }
    const detail = notes.length ? `\n${notes.join('\n')}` : '';
    notifyUser(`Setup ready. Date format: ${configuredDateFormat(this.settings)}. Spaced Repetition is available.${detail}`, 8000);
    return true;
  }

  async saveSettings() {
    if (this.pluginData) {
      const result = await this.pluginData.update('settings', () => this.settings);
      if (!result.ok) console.error('[IR] settings persistence failed', result.code, result.phase);
      return result;
    }
    await this.saveData(this.settings);
    return { ok: true, verified: false };
  }

  async migrateDateFormat(fromFormat, toFormat) {
    if (this._mfUs1GuardLegacyWrite('日期格式迁移')) return null;
    const keys = ['next_review', 'last_reviewed', 'date_added', 'date_done', 'date_dismissed', 'today_session_date'];
    const files = new Map(this.getIRFiles().map(file => [file.path, file]));
    const dashboard = this.app.vault.getAbstractFileByPath(this.dashboardPath());
    if (dashboard instanceof TFile) files.set(dashboard.path, dashboard);
    let changed = 0;
    for (const file of files.values()) {
      if (!getFm(this.app, file)) continue;
      await this.app.fileManager.processFrontMatter(file, (fm) => {
        for (const key of keys) {
          if (!fm[key]) continue;
          const next = dateCore.reformatDate(fm[key], fromFormat, toFormat);
          if (next !== fm[key]) { fm[key] = next; changed++; }
        }
        if (Array.isArray(fm.checkpoints)) {
          for (const checkpoint of fm.checkpoints) {
            if (!checkpoint?.date) continue;
            const next = dateCore.reformatDate(checkpoint.date, fromFormat, toFormat);
            if (next !== checkpoint.date) { checkpoint.date = next; changed++; }
          }
        }
      });
    }
    const logFile = this.app.vault.getAbstractFileByPath(this.reviewLogPath());
    if (logFile instanceof TFile) {
      await this.app.vault.process(logFile, (content) => content.split('\n').map(line => {
        const match = line.match(/^(\|\s*)([^|]+?)(\s*\|)/);
        if (!match) return line;
        const value = match[2].trim();
        const next = dateCore.reformatDate(value, fromFormat, toFormat);
        if (next === value) return line;
        changed++;
        return match[1] + next + match[3] + line.slice(match[0].length);
      }).join('\n'));
    }
    return changed;
  }

  // Debug logging — silent unless the user enables it in settings. Keeps the
  // default console clean (Obsidian guideline: only errors by default).
  _dbg(...args) {
    if (this.settings?.misc?.debug) console.log('[Incremental Reading Toolkit]', ...args);
  }

  _invalidateIRCollection(filesChanged = false) {
    if (filesChanged) {
      this.irFilesCache = null;
      this.irMetadataSignatures.clear();
    }
    this.irRowsCache = null;
    this.treeIndexCache = null;
    this.duePoolCache = null;
    this.irCollectionRevision++;
  }

  getIRFiles() {
    if (!this.irFilesCache) this.irFilesCache = getAllIRFiles(this.app, this.settings);
    return this.irFilesCache;
  }

  getIRRows() {
    if (!this.irRowsCache) {
      this.irRowsCache = this.getIRFiles().map(tfile => ({
        tfile,
        file: tfile,
        fm: getFm(this.app, tfile),
      })).filter(row => row.fm);
      for (const row of this.irRowsCache) {
        this.irMetadataSignatures.set(row.tfile.path, irViewSignature(this.app, row.tfile));
      }
    }
    return this.irRowsCache;
  }

  async _cardIsDue(file, today) {
    const dateKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const key = `${dateKey}:${file.stat?.mtime || 0}:${file.stat?.size || 0}`;
    const cached = this.cardDueCache.get(file.path);
    if (cached?.key === key) return cached.promise;

    const promise = this.app.vault.cachedRead(file).then(content => {
      this.cardScheduleSignatures.set(file.path, spacedRepetitionScheduleSignature(content));
      return spacedRepetitionCardIsDue(content, today);
    });
    this.cardDueCache.set(file.path, { key, promise });
    try {
      return await promise;
    } catch (error) {
      if (this.cardDueCache.get(file.path)?.promise === promise) this.cardDueCache.delete(file.path);
      throw error;
    }
  }

  // ---- Next / Random -----------------------------------------------------

  async buildDuePool({ skipCurrent = true } = {}) {
    const today = todayDate();
    const active = this.app.workspace.getActiveFile();
    const dateKey = todayDateString(this.settings);
    const mode = this._mfUs1EffectiveMode();
    if (mode === 'unified') {
      // Unified pool: canonical mf_* projection only; cards keep their SR path.
      // The projector expects an ISO date; the display format (e.g. DD-MM-YYYY)
      // must never be passed here or every queue build fails with
      // "MF-US-1 队列投影失败" (real-device finding).
      const { buildUnifiedQueue } = require('./src/integration/unified-queue-source.js');
      const rows = this.getIRRows();
      const isoToday = this._mfUs1IsoToday();
      let source;
      try {
        source = buildUnifiedQueue({ rows, mode, today: isoToday, dateFormat: 'YYYY-MM-DD', config: this.settings.queueConfig || undefined });
      } catch (error) {
        console.error('[IR] unified queue source failed', error);
        const code = error && error.code ? `（${error.code}）` : '';
        notifyUser(`MF-US-1 队列投影失败${code}，本次不建立队列。请在诊断中查看日期/字段问题。`, 10000);
        return [];
      }
      if (source.diagnostics.length) this.mfUs1QueueDiagnostics = source.diagnostics;
      const byPath = new Map(rows.map(row => [row.tfile.path, row]));
      const topics = (source.queue.selected || []).map(item => byPath.get(item.path)).filter(Boolean);
      const cards = [];
      if (this.settings.queue.mix_cards !== false && this.isSpacedRepetitionReady()) {
        const cardRows = rows.filter(row => row.fm && row.fm.type === 'card');
        const dueCards = await filterAsyncConcurrent(cardRows, async item => this._cardIsDue(item.tfile, today));
        cards.push(...dueCards);
      }
      const pool = topics.concat(cards);
      return skipCurrent && active ? pool.filter(item => item.tfile.path !== active.path) : pool;
    }
    const mixCards = this.settings.queue.mix_cards !== false;
    const srReady = mixCards && this.isSpacedRepetitionReady();
    const key = `${dateKey}:${this.irCollectionRevision}:${mixCards}:${srReady}`;
    if (this.duePoolCache?.key !== key) {
      const promise = (async () => {
        const candidates = [];
        for (const { tfile: f, fm } of this.getIRRows()) {
          if (!isActiveIR(fm)) continue;
          if (fm.type === 'card') {
            if (!srReady) continue;
          } else if (!isDue(fm, today, this.settings)) continue;
          candidates.push({ tfile: f, fm });
        }
        return filterAsyncConcurrent(candidates, async item => {
          if (item.fm.type !== 'card') return true;
          return this._cardIsDue(item.tfile, today);
        });
      })();
      this.duePoolCache = { key, promise };
      promise.catch(() => {
        if (this.duePoolCache?.promise === promise) this.duePoolCache = null;
      });
    }
    const pool = await this.duePoolCache.promise;
    return skipCurrent && active ? pool.filter(item => item.tfile.path !== active.path) : pool.slice();
  }

  // Read the dashboard's session snapshot (path list persisted as
  // `today_session_paths`). Returns active, not-reviewed-today items in
  // snapshot order. Null if no fresh snapshot exists.
  async readSessionSnapshot() {
    const todayStr = todayDateString(this.settings);
    let paths = null;
    if (this.settings.session?.date === todayStr && Array.isArray(this.settings.session.paths)) {
      paths = this.settings.session.paths;
    } else {
      // One-way compatibility with session snapshots written by versions <=1.1.0.
      const dash = this.app.vault.getAbstractFileByPath(this.dashboardPath());
      const fm = dash ? getFm(this.app, dash) : null;
      if (fm?.today_session_date === todayStr && Array.isArray(fm.today_session_paths)) paths = fm.today_session_paths;
    }
    if (paths === null) return null;
    const today = todayDate();
    const candidates = [];
    const seen = new Set();
    for (const p of paths) {
      if (seen.has(p)) continue;   // drop duplicate snapshot keys
      seen.add(p);
      const tf = this.app.vault.getAbstractFileByPath(p);
      if (!tf) continue;
      const f = getFm(this.app, tf);
      if (!isActiveIR(f)) continue;
      if (f.last_reviewed === todayStr) continue;
      if (f.type === 'card') {
        if (this.settings.queue.mix_cards === false || !this.isSpacedRepetitionReady()) continue;
      } else if (this._mfUs1EffectiveMode() === 'unified') {
        // Authoritative filter: the snapshot entry must still be a migrated,
        // writable topic. Do not re-filter with the legacy next_review date.
        const { projectTopic } = require('./src/integration/topic-projection.js');
        const projected = projectTopic({ tfile: tf, fm: f }, { mode: this._mfUs1EffectiveMode() });
        if (!projected.writable) continue;
      } else if (!isDue(f, today, this.settings)) continue;
      candidates.push({ tfile: tf, fm: f });
    }
    return filterAsyncConcurrent(candidates, async item => {
      if (item.fm.type !== 'card') return true;
      return this._cardIsDue(item.tfile, today);
    });
  }

  async persistSessionSnapshot(queue) {
    const paths = queue.map(q => q.tfile?.path).filter(Boolean);
    const types = Object.fromEntries(queue
      .filter(item => item.tfile?.path && item.fm?.type)
      .map(item => [item.tfile.path, item.fm.type]));
    const readPoints = Object.fromEntries(queue
      .filter(item => item.tfile?.path && Number(item.fm?.read_point_line) > 0)
      .map(item => [item.tfile.path, Number(item.fm.read_point_line)]));
    this.settings.session = { date: todayDateString(this.settings), paths, types, readPoints };
    await this.saveSettings();
    const dash = this.app.vault.getAbstractFileByPath(this.dashboardPath());
    if (!dash) return;
    try {
      await this.app.fileManager.processFrontMatter(dash, (fm) => {
        fm.today_session_paths = paths;
        fm.today_session_date = todayDateString(this.settings);
      });
    } catch (e) {
      console.error('[IR] persistSessionSnapshot failed', e);
    }
  }

  buildInterleavedQueue(pool, today) {
    if (this.settings.queue.mix_cards === false) {
      return pool.filter(item => item.fm.type !== 'card').sort((a, b) => urgency(b.fm, today, this.settings) - urgency(a.fm, today, this.settings));
    }
    return topicCore.interleaveLearningItems(pool, item => urgency(item.fm, today, this.settings));
  }

  async consumeSessionItem(path, { background = false } = {}) {
    if (this.settings.session?.date !== todayDateString(this.settings)) return;
    this.settings.session.paths = (this.settings.session.paths || []).filter(value => value !== path);
    if (this.settings.session.types) delete this.settings.session.types[path];
    if (this.settings.session.readPoints) delete this.settings.session.readPoints[path];
    // Settings are the authoritative live session. The dashboard snapshot is
    // rebuilt only by Build today's session queue, avoiding a second vault
    // write on the grading path.
    if (!background) return this.saveSettings();
    this._scheduleSessionSave();
  }

  _scheduleSessionSave() {
    if (this.sessionSaveTimer) window.clearTimeout(this.sessionSaveTimer);
    this.sessionSaveTimer = window.setTimeout(() => {
      this.sessionSaveTimer = null;
      const persist = this.pluginData
        ? this.pluginData.update('settings', () => this.settings)
        : this.saveData(this.settings);
      persist
        .then(result => {
          if (result && result.ok === false) {
            console.error('[IR] background session persistence failed', result.code, result.phase);
          }
        })
        .catch(error => console.error('[IR] background session persistence failed', error));
    }, 1500);
  }

  async _withDeferredCollectionRenders(callback, { flush = true } = {}) {
    this.collectionRenderDeferrals++;
    try {
      return await callback();
    } finally {
      this.collectionRenderDeferrals--;
      if (this.collectionRenderDeferrals === 0 && flush) this._flushDeferredCollectionRenders();
    }
  }

  _flushDeferredCollectionRenders() {
    for (const leaf of this.app.workspace.getLeavesOfType(IR_QUEUE_VIEW_TYPE)) {
      const view = leaf.view;
      if (view?.needsRowsRender) view._scheduleRowsRender('grade-complete');
    }
    for (const leaf of this.app.workspace.getLeavesOfType(MAIN_DASHBOARD_VIEW_TYPE)) {
      if (leaf.view?.needsRender) leaf.view._requestRender();
    }
    for (const type of [KNOWLEDGE_TREE_VIEW_TYPE, KNOWLEDGE_TREE_SIDEBAR_TYPE]) {
      for (const leaf of this.app.workspace.getLeavesOfType(type)) {
        if (leaf.view?.needsRender) leaf.view._requestBodyRender();
      }
    }
  }

  _markCollectionViewsStale({ queue = true, dashboard = true, tree = false } = {}) {
    if (queue) {
      for (const leaf of this.app.workspace.getLeavesOfType(IR_QUEUE_VIEW_TYPE)) {
        leaf.view?._invalidateQueueModel?.();
        if (leaf.view) leaf.view.needsRowsRender = true;
      }
    }
    if (dashboard) {
      for (const leaf of this.app.workspace.getLeavesOfType(MAIN_DASHBOARD_VIEW_TYPE)) {
        if (leaf.view) leaf.view.needsRender = true;
      }
    }
    if (tree) {
      for (const type of [KNOWLEDGE_TREE_VIEW_TYPE, KNOWLEDGE_TREE_SIDEBAR_TYPE]) {
        for (const leaf of this.app.workspace.getLeavesOfType(type)) {
          if (leaf.view) leaf.view.needsRender = true;
        }
      }
    }
  }

  async openLearningItem(item) {
    if (!item?.tfile) return;
    await this._openLearningFile(item.tfile, item.fm.type, item.fm.read_point_line);
  }

  async _openLearningFile(file, type, readPointLine = 0) {
    this.directQueueNavigationDepth++;
    this.directQueueNavigation = true;
    try {
      const fm = getFm(this.app, file);
      // A PDF source is read in Obsidian's native PDF viewer; the Markdown note
      // is only its metadata/reading-notes shell. Opening the .md here made
      // "开始学习" show a markdown document instead of the PDF itself.
      const pdfFile = type === 'source' && typeof this._pdfFileForSource === 'function'
        ? this._pdfFileForSource(fm)
        : null;
      if (pdfFile) {
        const leaf = this.app.workspace.getLeaf(false);
        await leaf.openFile(pdfFile);
        const page = Number(fm?.read_point) || (Number(readPointLine) > 0 ? Number(readPointLine) : null);
        if (page && typeof leaf.setEphemeralState === 'function') {
          try { leaf.setEphemeralState({ page }); } catch (error) { /* native viewer may ignore */ }
        }
        return;
      }
      await this.app.workspace.getLeaf(false).openFile(file);
      window.setTimeout(() => {
        if (this.app.workspace.getActiveFile()?.path !== file.path) return;
        if (type === 'card') this.reviewCardsInNote(file);
        else if (type === 'source' && Number(readPointLine) > 0) {
          const editor = getEditorForFile(this.app, file);
          const line = Math.max(0, Number(readPointLine) - 1);
          editor?.setCursor({ line, ch: 0 });
          editor?.scrollIntoView({ from: { line, ch: 0 }, to: { line, ch: 0 } }, true);
        }
      }, 60);
    } finally {
      window.setTimeout(() => {
        this.directQueueNavigationDepth = Math.max(0, this.directQueueNavigationDepth - 1);
        this.directQueueNavigation = this.directQueueNavigationDepth > 0;
      }, 1000);
    }
  }

  async buildSessionQueue({ openFirst = false } = {}) {
    const pool = await this.buildDuePool({ skipCurrent: false });
    const queue = this.buildInterleavedQueue(pool, todayDate());
    await this.persistSessionSnapshot(queue);
    this._markCollectionViewsStale();
    this._flushDeferredCollectionRenders();
    if (!queue.length) { notifyUser('✨ Nothing due. Caught up.'); return; }
    notifyUser(`Built today's queue with ${queue.length} element${queue.length === 1 ? '' : 's'}.`);
    if (openFirst) await this.nextElement({ fromStart: true });
  }

  async nextElement({ fromStart = false } = {}) {
    const session = this.settings.session;
    if (session?.date !== todayDateString(this.settings) || !Array.isArray(session.paths)) {
      notifyUser("No saved queue for today. Run Build today's session queue first.");
      return;
    }
    const activePath = this.app.workspace.getActiveFile()?.path;
    const candidates = savedQueueCandidates(session.paths, activePath, fromStart);
    const next = candidates
      .map(path => this.app.vault.getAbstractFileByPath(path))
      .find(file => file instanceof TFile);
    if (!next) { notifyUser('✨ Caught up.'); return; }
    const nextType = session.types?.[next.path] || getFm(this.app, next)?.type;
    const readPointLine = session.readPoints?.[next.path] || 0;

    return this._openLearningFile(next, nextType, readPointLine);
  }

  async randomDue() {
    const pool = await this.buildDuePool();
    if (pool.length === 0) { notifyUser('✨ Nothing due. Caught up.'); return; }
    const pick = pool[Math.floor(Math.random() * pool.length)];
    await this.openLearningItem(pick);
    const action = pick.fm.type === 'card' ? '🃏 Review' : (pick.fm.type === 'source' ? '📖 Read' : '📝 Process');
    notifyUser(`🎲 ${action}: ${pick.tfile.basename} · p${pick.fm.priority ?? '—'} (1 of ${pool.length} due)`);
  }

  async gradeCurrent() {
    return this._withDeferredCollectionRenders(async () => {
      const active = this.app.workspace.getActiveFile();
      if (getFm(this.app, active)?.type === 'card') {
        notifyUser('Cards finish automatically when Spaced Repetition accepts the review.');
        return false;
      }
      const graded = await this.endSession();
      if (graded) {
        if (active) this.consumeSessionItem(active.path, { background: true });
        notifyUser('Element graded. Run Next element when you are ready.');
      }
      // Let metadata notifications land while collection rendering is still
      // deferred. Views remain stale until a later explicit refresh.
      await new Promise(resolve => window.setTimeout(resolve, 0));
      return graded;
    }, { flush: false });
  }

  // ---- End Session (A-Factor topics; cards delegate to Spaced Repetition) -

  async endSession() {
    let active = this.app.workspace.getActiveFile();
    // Grading straight from Obsidian's native PDF viewer resolves back to its
    // linked source note.
    if (active && active.extension === 'pdf' && typeof this._findSourceForPdf === 'function') {
      const source = this._findSourceForPdf(active);
      if (source && source.tfile) active = source.tfile;
    }
    if (!active || active.extension !== 'md') {
      notifyUser('Open an incremental reading source or extract first.');
      return;
    }
    const fm = getFm(this.app, active);
    if (!fm || (fm.type !== 'source' && fm.type !== 'extract')) {
      notifyUser('Active note is not a reading topic. Cards are graded automatically in Spaced Repetition.');
      return;
    }
    const today = todayDateString(this.settings);
    return await this._gradeTopic(active, fm, today);
  }

  _mfUs1EventDescriptor(action, file, fm, today, payload = null) {
    const topicId = fm && fm.mf_id ? fm.mf_id : null;
    const expectedRevision = fm && Number.isInteger(fm.mf_revision) ? fm.mf_revision : null;
    let digest = '0000000000000000';
    try {
      const { sha256Hex } = require('./src/scheduling/migration-hash.js');
      digest = sha256Hex(JSON.stringify({ action, topicId, expectedRevision, today, payload }));
    } catch (error) { /* keep deterministic fallback */ }
    return {
      action,
      eventId: `00000000-0000-4000-8000-${digest.slice(0, 12)}`,
      topicId,
      expectedRevision,
      today,
      calendarDate: today,
      payload,
      path: file && typeof file.path === 'string' ? file.path : null,
    };
  }

  _mfUs1ActiveDescriptor(action, payload = null) {
    let file = null;
    let fm = null;
    try {
      file = this.app.workspace.getActiveFile ? this.app.workspace.getActiveFile() : null;
      fm = file && this.app.metadataCache ? (this.app.metadataCache.getFileCache(file) || {}).frontmatter : null;
    } catch (error) { file = null; fm = null; }
    return this._mfUs1EventDescriptor(action, file, fm, this._mfUs1IsoToday ? this._mfUs1IsoToday() : null, payload);
  }

  _mfUs1HostService() {
    if (!this._mfUs1HostInstance) {
      const { createHostSchedulerService } = require('./src/integration/host-scheduler-service.js');
      // The unified transport is injected only by an isolated harness; the
      // service itself still refuses unified when it is absent, and the
      // runtime it points at re-checks its own authorization.
      const transport = this._mfUs1TransportInfo().transport;
      this._mfUs1HostInstance = createHostSchedulerService({
        getMode: () => this._mfUs1EffectiveMode(),
        unified: typeof transport === 'function'
          ? descriptor => {
            if (this.mfUs1Suspended) {
              throw Object.assign(new Error('Unified authorization was revoked'), { code: 'E_UNIFIED_NOT_AUTHORIZED' });
            }
            return transport(this._mfUs1UnifiedRequest(descriptor));
          }
          : null,
      });
    }
    return this._mfUs1HostInstance;
  }

  _mfUs1UnifiedRequest(descriptor) {
    const { ALGORITHM_VERSION } = require('./src/scheduling/constants.js');
    const dateFormat = (this.settings && this.settings.misc && this.settings.misc.date_format) || 'DD-MM-YYYY';
    return {
      eventId: descriptor.eventId,
      topicId: descriptor.topicId,
      type: descriptor.action,
      payload: descriptor.payload ?? null,
      expectedRevision: descriptor.expectedRevision,
      today: descriptor.today,
      calendarDate: descriptor.calendarDate ?? descriptor.today,
      algorithmVersion: ALGORITHM_VERSION,
      dateFormat,
      expectations: descriptor.expectations ?? null,
    };
  }

  async _mfUs1Run(descriptor, legacy) {
    return this._mfUs1HostService().execute(descriptor, legacy);
  }

  async _mfUs1RunLegacy(descriptor, legacy) {
    const outcome = await this._mfUs1Run(descriptor, legacy);
    if (outcome && outcome.error) throw outcome.error;
    return outcome.result;
  }

  // ---- MF-US-1 daily action host entries (POSTPONE / MANUAL_SCHEDULE /
  // SET_PRIORITY). These are the single authoritative places that build an
  // event descriptor. Every UI surface (menu, reading bar, popover, dashboard)
  // calls them, so no surface can write scheduling fields on its own.
  // Unified events always use ISO YYYY-MM-DD, independent of the user's
  // display date format (real-Obsidian E2E found DD-MM-YYYY leaking into the
  // unified descriptor and failing "explicit valid today").
  _mfUs1IsoToday() {
    return dateCore.formatDate(new Date(), 'YYYY-MM-DD');
  }

  _mfUs1NormalizeMode(value) {
    // MemoFlow 1.0 ships exactly one scheduling algorithm (MF-US-1). The mode
    // selector stays generic for future MF-US-2+, but any legacy/shadow value
    // persisted by older builds is coerced to MF-US-1 instead of resurrecting
    // an old algorithm.
    const raw = value instanceof String ? String(value) : value;
    if (raw && typeof raw === 'object') {
      const keys = Object.keys(raw).filter(key => /^\d+$/.test(key)).sort((a, b) => Number(a) - Number(b));
      if (keys.length) return this._mfUs1NormalizeMode(keys.map(key => raw[key]).join(''));
    }
    return 'unified';
  }

  _mfUs1ConvertPersistedMode() {
    const converted = this._mfUs1NormalizeMode(this.settings && this.settings.mf_us1_mode);
    if (this.settings.mf_us1_mode === converted) return converted;
    this.settings.mf_us1_mode = converted;
    if (typeof this.saveSettings === 'function') {
      Promise.resolve().then(() => this.saveSettings()).catch(() => {});
    }
    return converted;
  }

  _mfUs1EffectiveMode() {
    // MemoFlow 1.0 has exactly one scheduler: MF-US-1. There is no raw legacy or
    // shadow value left to return; old preferences are converted on load.
    return 'unified';
  }

  // Guard for residual direct writers that are not yet routed through the host.
  // Returns true when the write must be refused (Unified mode).
  mfUs1Diagnostics() {
    const mode = this._mfUs1EffectiveMode();
    const recovery = this.mfUs1Recovery || {};
    const lines = [
      `MF-US-1 模式：${mode}`,
      `生产写入：${this.mfUs1AsyncLifecycle && this.mfUs1AsyncLifecycle.view ? (this.mfUs1AsyncLifecycle.view.writeEnabled ? '已启用' : '锁定') : '未初始化'}`,
      `账本健康：${recovery.healthy === false ? '异常' : '正常'}`,
      `待恢复事件：${(recovery.recovered || []).length}`,
      `阻断 Topic：${(recovery.blockedTopicIds || []).length}`,
      `Unified 队列源：${this.settings && this.settings.mf_queue_source === 'unified' ? '统一投影' : '旧字段（未切换）'}`,
      `批次恢复：${this.mfUs1BatchRecovery && this.mfUs1BatchRecovery.summary && !this.mfUs1BatchRecovery.summary.error ? `检查 ${this.mfUs1BatchRecovery.summary.checked} · 需人工 ${this.mfUs1BatchRecovery.summary.manual}` : (this.mfUs1BatchRecovery && this.mfUs1BatchRecovery.summary && this.mfUs1BatchRecovery.summary.error) || '未运行'}`,
      `迁移预检：${this.mfUs1MigrationPreviewCache ? `共 ${this.mfUs1MigrationPreviewCache.summary.total} · 可迁移 ${this.mfUs1MigrationPreviewCache.summary.migratable} · 冲突 ${this.mfUs1MigrationPreviewCache.summary.conflict}` : '未运行'}`,
      `迁移需求：${(() => { try { const s = this.mfUs1ActivationStatus(); return s.evaluation.migration && s.evaluation.migration.notRequired ? '全新库，无需迁移' : (this.mfUs1MigrationPreviewCache ? '需迁移（已预览）' : '需迁移（未预览）'); } catch (e) { return '未初始化'; } })()}`,
      `激活状态：${(() => { try { const d = this.mfUs1ActivationDiagnostics(); const auth = d.authorized ? '已授权' : (d.suspended ? '已撤销/暂停' : '未授权'); return `授权=${auth} · transport=${d.transportSource} · runtime=${d.runtime.present ? (d.runtime.writeEnabled ? '可写' : '锁定') : '无'} · blockers=${d.activationBlockers.join(',') || '无'}`; } catch (e) { return '未初始化'; } })()}`,
    ];
    notifyUser(lines.join('\n'), 12000);
    return lines.join('\n');
  }

  // REACTIVATE: the only state transition that had no host entry at all.
  // Legacy writes status/next_review; Unified uses the A4.3 event with an
  // explicit recovery date (never an implicit "review").
  async reactivateCurrent() {
    const { runStateAction } = require('./src/integration/state-actions-host.js');
    const active = this.app.workspace.getActiveFile();
    if (!active || active.extension !== 'md') {
      notifyUser('请先打开一个已完成的来源或摘录。');
      return null;
    }
    const fm = getFm(this.app, active);
    if (!fm || (fm.type !== 'source' && fm.type !== 'extract')) {
      notifyUser('只能恢复来源或摘录（卡片由 Spaced Repetition 管理）。');
      return null;
    }
    if (fm.status !== 'done' && fm.status !== 'dismissed') {
      notifyUser('当前主题不是已完成/已移出状态，无需恢复。');
      return null;
    }
    const format = configuredDateFormat(this.settings);
    const current = fm.next_review || '(unscheduled)';
    const raw = await askText(this.app, `恢复到（${format} 或 +Nd；当前：${current}）`, '');
    if (!raw || !raw.trim()) return null; // cancel: no event, no write
    const idealDue = this._mfUs1ParseManualScheduleInput(raw);
    if (!idealDue) { notifyUser(`无效日期：${raw.trim()}`); return null; }
    const legacy = () => this._reactivateLegacy({ tfile: active, fm }, idealDue);
    const result = await runStateAction({
      run: (descriptor, legacyWriter) => this._mfUs1RunLegacy(descriptor, legacyWriter),
      type: 'REACTIVATE',
      file: active,
      fm,
      today: this._mfUs1IsoToday(),
      payload: { idealDue },
      legacy,
    });
    this._mfUs1ShowActionResult(result);
    return result;
  }

  async _markPathsDoneUnified(paths, confirm) {
    this._mfUs1RefreshRows();
    const { runStateAction } = require('./src/integration/state-actions-host.js');
    const files = [...new Set(paths || [])]
      .map(value => this.app.vault.getAbstractFileByPath(value))
      .filter(file => file instanceof TFile && file.extension === 'md')
      .filter(file => ['source', 'extract'].includes(getFm(this.app, file)?.type))
      .filter(file => getFm(this.app, file)?.status === 'active');
    if (!files.length) { notifyUser('没有可完成的来源或摘录（卡片由 SR 管理）。'); return 0; }
    if (confirm) {
      const ok = await confirmDialog(this.app, `完成 ${files.length} 项？`, 'Unified 模式：每项各提交一次 COMPLETE 事件，不计评阅。');
      if (!ok) return 0;
    }
    let applied = 0;
    const problems = [];
    for (const file of files) {
      const result = await runStateAction({
        run: (descriptor, legacyWriter) => this._mfUs1RunLegacy(descriptor, legacyWriter),
        type: 'COMPLETE',
        file,
        fm: getFm(this.app, file),
        today: this._mfUs1IsoToday(),
      });
      if (['applied', 'duplicate', 'legacy', 'no-op'].includes(result.status)) applied += 1;
      else problems.push(`${file.basename}: ${result.status}${result.reason ? `/${result.reason}` : ''}`);
    }
    if (problems.length) notifyUser(`完成 ${applied} 项；${problems.length} 项未完成：${problems.slice(0, 3).join('；')}`, 14000);
    else notifyUser(`已完成 ${applied} 项。`);
    return applied;
  }

  async _dismissTreeNodeUnified(path) {
    this._mfUs1RefreshRows();
    const { runStateAction } = require('./src/integration/state-actions-host.js');
    const file = this.app.vault.getAbstractFileByPath(path);
    const fm = file ? getFm(this.app, file) : null;
    if (!file || !fm || (fm.type !== 'source' && fm.type !== 'extract')) { notifyUser('只能移出来源或摘录。'); return false; }
    const result = await runStateAction({
      run: (descriptor, legacyWriter) => this._mfUs1RunLegacy(descriptor, legacyWriter),
      type: 'DISMISS',
      file,
      fm,
      today: this._mfUs1IsoToday(),
    });
    this._mfUs1ShowActionResult(result);
    return ['applied', 'duplicate', 'legacy'].includes(result.status);
  }

  async _addCheckpointUnified(noteOverride) {
    const active = this.app.workspace.getActiveFile();
    if (!active) { notifyUser('No active file'); return null; }
    const cache = this.app.metadataCache.getFileCache(active);
    const fmBefore = cache?.frontmatter;
    if (!isActiveIR(fmBefore) || fmBefore.type === 'card') {
      notifyUser('Checkpoints apply to sources and extracts only.');
      return null;
    }
    if (typeof noteOverride === 'string' && /^\d+d::/.test(noteOverride)) {
      // Interval overrides are scheduling writes: no accepted event exists, so
      // Unified refuses instead of silently rewriting the interval.
      notifyUser('Unified 下检查点不能修改学习间隔（请使用排期/延期事件）。', 9000);
      return null;
    }
    let note = noteOverride;
    if (note == null) {
      note = await new Promise(resolve => {
        new TextPromptModal(this.app, 'Checkpoint note', '', resolve).open();
      });
    }
    if (note == null) return null;
    const editor = this.app.workspace.activeEditor?.editor;
    const line = editor ? editor.getCursor().line : 0;
    const revisionBefore = Number(fmBefore.mf_revision);

    await this.app.fileManager.processFrontMatter(active, (fmw) => {
      fmw.checkpoints = Array.isArray(fmw.checkpoints) ? fmw.checkpoints : [];
      fmw.checkpoints.push({ date: todayDateString(this.settings), line, note: String(note) });
    });

    const fmAfter = this.app.metadataCache.getFileCache(active)?.frontmatter || {};
    if (Number(fmAfter.mf_revision) !== revisionBefore) {
      notifyUser('检查点已保存，但检测到并发的调度修改，请核对最新状态。', 10000);
    } else {
      notifyUser('检查点已保存（仅阅读元数据，调度字段未变）。');
    }
    return { ok: true, note: String(note), line, revisionBefore };
  }

  async boostUnified() {
    const boostActive = this.app.workspace.getActiveFile ? this.app.workspace.getActiveFile() : null;
    const boostIndex = await this._mfUs1WaitForIRIndex(boostActive);
    if (!boostIndex.found) {
      notifyUser('Boost 未执行：增量阅读索引尚未就绪（未读到当前 Topic），请稍后重试。', 10000);
      return { status: 'blocked', reason: 'E_INDEX_NOT_READY', writesPerformed: false };
    }
    const { planBoostBatch, applyBoostBatch, describeBoostOutcome } = require('./src/integration/boost-batch-host.js');
    if (!this.mfUs1BatchStore) { notifyUser('MF-US-1 Boost 尚未初始化（缺少批次存储）。', 9000); return null; }
    const r = await resolveIRFromActive(this.app, this.settings, { allowCard: false, allowPdfFallback: true });
    if (!r) return null;
    if (!r.fm || typeof r.fm.mf_id !== 'string' || !r.fm.mf_id) {
      notifyUser('Boost 未执行：该主题缺少持久 mf_id（需先迁移）。', 9000);
      return null;
    }
    const delta = await pickFromList(this.app, ['Small (-5)', 'Medium (-15)', 'Strong (-30)'], [5, 15, 30], 'Boost amount');
    if (!delta) return null;
    let batch;
    try {
      const { projectTopic } = require('./src/integration/topic-projection.js');
      const subtree = walkSubtree(this.app, this.settings, r.tfile.basename, r.tfile.path, {
        rows: this.getIRRows(),
        strict: true,
      });
      const items = subtree.map(page => {
        const projected = projectTopic({ tfile: page.tfile, fm: page.fm }, { mode: this._mfUs1EffectiveMode() });
        return {
          path: projected.path,
          basename: projected.basename,
          topicId: projected.topicId,
          type: projected.type,
          status: projected.status,
          priority: projected.priority,
          revision: projected.revision,
        };
      });
      batch = planBoostBatch({ rows: items, rootTopicId: r.fm.mf_id, delta, today: this._mfUs1IsoToday() });
    } catch (error) {
      notifyUser(`Boost 未执行：${error.message || error.code || '计划失败'}`, 9000);
      return null;
    }
    if (!batch.targets.length) { notifyUser('Boost 没有可提升的节点。'); return null; }
    const ok = await confirmDialog(this.app, 'Boost 优先级', `将对 ${batch.targets.length} 个主题各提交一次 SET_PRIORITY（绝对目标值），确认执行？`);
    if (!ok) return null;
    const rowsByPath = new Map(this.getIRRows().map(row => [row.tfile.path, row]));
    const eventById = new Map((batch.events || []).map(event => [event.topicId, event]));
    const today = this._mfUs1IsoTodayFrom(this._todayKey());
    const outcome = await applyBoostBatch({
      batch,
      getPriority: async node => Number((rowsByPath.get(node.path) || {}).fm?.priority) || 50,
      applyItem: async (node, change) => {
        const file = this.app.vault.getAbstractFileByPath(node.path);
        if (!file) return { status: 'failed', reason: 'E_FILE_MISSING' };
        const plannedEvent = eventById.get(node.topicId);
        if (!plannedEvent || !plannedEvent.eventId) {
          // Without a durable event identity the batch can never prove what it
          // wrote after a crash: refuse instead of emitting an anonymous event.
          return { status: 'blocked', reason: 'E_BOOST_EVENT_ID_REQUIRED' };
        }
        try {
          const outcome = await this._mfUs1RunLegacy({
            action: 'SET_PRIORITY',
            eventId: plannedEvent.eventId,
            topicId: node.topicId,
            expectedRevision: plannedEvent.expectedRevision,
            today,
            calendarDate: today,
            payload: { priority: change.priority },
            path: node.path,
          });
          return outcome || { status: 'failed', reason: 'E_BOOST_WRITE_FAILED' };
        } catch (error) {
          return { status: 'failed', reason: (error && error.code) || 'E_BOOST_WRITE_FAILED' };
        }
      },
      store: {
        getBatch: batchId => this.mfUs1BatchStore.getBatch(batchId),
        save: (batchId, record) => this.mfUs1BatchStore.saveBatch({ batchId, kind: 'BOOST', ...record }),
      },
    });
    const report = describeBoostOutcome(outcome);
    notifyUser(report.message, report.nonAtomic ? 14000 : 7000);
    return outcome;
  }

  _mfUs1RefreshRows() {
    // MetadataCache objects are replaced after each write; a cached projection
    // row would otherwise report the pre-write mf_not_before / priority.
    this.irFilesCache = null;
    this.irRowsCache = null;
    this.treeIndexCache = null;
    this.duePoolCache = null;
  }

  // Real Obsidian indexes new files asynchronously; getIRRows() can stay empty
  // for a moment after vault.create(), so batch planning waits for the IR
  // collection to actually contain the root instead of silently planning zero.
  async _mfUs1WaitForIRIndex(file, { attempts = 30, interval = 150 } = {}) {
    const targetPath = file && typeof file.path === 'string' ? file.path : null;
    if (!targetPath) {
      this._mfUs1RefreshRows();
      return { found: false, rows: this.getIRRows() };
    }
    let rows = [];
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      this._mfUs1RefreshRows();
      rows = this.getIRRows();
      if (rows.some(row => row.tfile && row.tfile.path === targetPath)) {
        await new Promise(resolve => setTimeout(resolve, 150));
        this._mfUs1RefreshRows();
        rows = this.getIRRows();
        if (rows.some(row => row.tfile && row.tfile.path === targetPath)) return { found: true, rows };
      }
      await new Promise(resolve => setTimeout(resolve, interval));
    }
    return { found: false, rows };
  }

  async _mfUs1EnsureTopicIndexed(file) {
    await this._mfUs1WaitForIRIndex(file);
  }

  // Read-only Shadow comparison: Legacy remains the only writer. This computes
  // what Unified would have produced for a migrated topic and records the diff
  // for diagnostics. It never writes a file or a ledger record, and any failure
  // is contained so Legacy keeps working.


  _mfUs1RowByTopicId(topicId) {
    if (!topicId) return null;
    const wanted = String(topicId).toLowerCase();
    return this.getIRRows().find(row => row.fm && typeof row.fm.mf_id === 'string' && row.fm.mf_id.toLowerCase() === wanted) || null;
  }

  _mfUs1NotBeforeOf(row) {
    const value = row && row.fm ? row.fm.mf_not_before : null;
    return value == null || value === 'null' || value === '' ? null : String(value);
  }

  async mercyUnified({ windowDays = null } = {}) {
    if (this.mfUs1Suspended) { notifyUser('Unified 授权已撤销；Mercy 写入被拒绝。', 12000); return { status: 'blocked', reason: 'E_UNIFIED_NOT_AUTHORIZED' }; }
    this._mfUs1RefreshRows();
    const { buildMercyPreview, confirmMercyPreview, applyMercyHost, describeMercyOutcome } = require('./src/integration/mercy-host.js');
    const { projectTopic, toQueueTopic } = require('./src/integration/topic-projection.js');
    if (!this.mfUs1AdminWriter || !this.mfUs1BatchStore) {
      notifyUser('MF-US-1 Mercy 尚未初始化（缺少受保护写入或批次存储）。', 9000);
      return null;
    }
    const chosenWindow = windowDays || await pickFromList(this.app, ['3 days', '7 days', '14 days', '30 days'], [3, 7, 14, 30], 'Mercy window');
    if (!chosenWindow) return null;
    const today = this._mfUs1IsoTodayFrom(this._todayKey());
    const rows = this.getIRRows();
    const projections = rows.map(row => projectTopic(row, { mode: this._mfUs1EffectiveMode() }));
    const topics = projections
      .filter(item => item.writable && item.status === 'active' && item.effectiveDue && item.effectiveDue <= today)
      .map(toQueueTopic);
    if (!topics.length) { notifyUser('没有可摊平的逾期主题。'); return null; }

    let preview;
    try {
      const budgetMinutes = (this.settings.queueConfig && this.settings.queueConfig.dailyBudgetMinutes)
        || this.settings.queueBudgetMinutes
        || 30;
      preview = buildMercyPreview({ topics, today, windowDays: chosenWindow, budgetPerDay: budgetMinutes, config: this.settings.queueConfig || undefined });
    } catch (error) {
      notifyUser(`Mercy 预览失败：${error.message || error.code || '未知错误'}`, 9000);
      return null;
    }
    if (!preview.items || !preview.items.length) { notifyUser('Mercy 预览没有需要调整的主题。'); return null; }
    const overloadDays = preview.summary && Number.isFinite(preview.summary.overloadedSlotCount) ? preview.summary.overloadedSlotCount : 0;
    const totalMins = preview.summary && Number.isFinite(preview.summary.totalPlannedMinutes) ? preview.summary.totalPlannedMinutes : 0;
    const highest = preview.summary && preview.summary.highestPriorityDelayed;
    const highestText = highest ? `；最高优先级被延期：P${highest.priority}（${highest.from} → ${highest.to}）` : '';
    const ok = await confirmDialog(this.app, 'Mercy 预览',
      `${preview.items.length} 个逾期主题将在未来 ${chosenWindow} 天内摊平（预计共 ${totalMins} 分钟，超载 ${overloadDays} 天${highestText}；仅修改最早可见日，不改真实间隔）。确认执行？`);
    if (!ok) return null;
    const confirmation = confirmMercyPreview(preview);

    const appliedRevisions = new Map();
    const outcome = await applyMercyHost({
      preview,
      confirmation,
      today,
      applyItem: async item => {
        const row = this._mfUs1RowByTopicId(item.topicId);
        if (!row) return { status: 'conflict', reason: 'E_TOPIC_NOT_FOUND' };
        const current = this._mfUs1NotBeforeOf(row);
        if (current !== (item.currentNotBefore ?? null)) return { status: 'conflict', reason: 'E_INPUT_CHANGED' };
        const written = await this.mfUs1AdminWriter.write({
          topicId: item.topicId,
          updates: { mf_not_before: item.notBefore },
          expectedNotBefore: item.currentNotBefore ?? null,
        });
        if (written.status === 'applied' && Number.isInteger(written.revision)) {
          appliedRevisions.set(String(item.topicId).toLowerCase(), written.revision);
        }
        return written;
      },
      store: { save: record => this.mfUs1BatchStore.saveBatch({ kind: 'MERCY', ...record }) },
    });
    if (appliedRevisions.size) {
      // Persist the revisions this batch actually produced: Undo must CAS on
      // them so an external scheduler write is a conflict, not a silent undo.
      const record = await this.mfUs1BatchStore.getBatch(outcome.batchId);
      if (record) {
        const saved = await this.mfUs1BatchStore.saveBatch({
          ...record,
          revisions: [...appliedRevisions.entries()].map(([topicId, revision]) => ({ topicId, revision })),
        });
        outcome.revisionEvidencePersisted = Boolean(saved && saved.ok);
        if (!saved || !saved.ok) {
          notifyUser('Mercy 已应用，但撤销凭证保存失败；Undo 不可用，请核对批次记录后再操作。', 14000);
        }
      }
    }
    const report = describeMercyOutcome(outcome);
    notifyUser(report.message, report.nonAtomic ? 14000 : 7000);
    return outcome;
  }

  // Read-only migration precheck (R5). Never writes a topic; the resulting plan
  // is kept only for the diagnostics menu.
  async mfUs1MigrationPreview() {
    const { previewMigration } = require('./src/scheduling/migration-plan.js');
    const rows = this.getIRRows().filter(row => row.fm && (row.fm.type === 'source' || row.fm.type === 'extract'));
    const snapshots = rows.map(row => ({
      ...row.fm,
      path: row.tfile.path,
      basename: row.tfile.basename,
      content: null,
    }));
    let plan;
    try {
      plan = previewMigration(snapshots, { dateFormat: configuredDateFormat(this.settings) });
    } catch (error) {
      notifyUser(`迁移预检失败：${error.code || error.message || '未知错误'}`, 9000);
      return null;
    }
    this.mfUs1MigrationPreviewCache = plan;
    const summary = plan.summary;
    const examples = plan.entries
      .filter(entry => entry.status !== 'already-migrated')
      .slice(0, 4)
      .map(entry => `${entry.basename || entry.path}:${entry.status}`)
      .join('；');
    notifyUser(
      `迁移预检（只读，未写入）：共 ${summary.total} · 可迁移 ${summary.migratable} · 需人工 ${summary.manualReview} · 冲突 ${summary.conflict} · 已迁移 ${summary.alreadyMigrated}` +
        (examples ? `
例：${examples}` : ''),
      14000,
    );
    return plan;
  }

  // ---------------------------------------------------------------------
  // P3-02A activation wiring (G1/G2/G4)
  // ---------------------------------------------------------------------

  _mfUs1EnsureStorageAndStores() {
    if (this.mfUs1HostStorage) return this.mfUs1HostStorage;
    const { createObsidianAsyncTopicStorage, createVaultTopicResolver } = require('./src/integration/host-async-storage.js');
    const { createBatchStore } = require('./src/integration/batch-store.js');
    const { createProtectedAdminWriter } = require('./src/integration/protected-topic-writer.js');
    const storage = createObsidianAsyncTopicStorage({
      app: this.app,
      resolveFile: createVaultTopicResolver({ app: this.app }),
      dateFormat: configuredDateFormat(this.settings),
    });
    this.mfUs1HostStorage = storage;
    this.mfUs1BatchStore = createBatchStore({ coordinator: this.pluginData });
    this.mfUs1AdminWriter = createProtectedAdminWriter({
      storage,
      authorization: this.__mfUs1AdminAuthorization || null,
    });
    return storage;
  }

  async _mfUs1RebuildAsyncLifecycle({ storage = null, mode = null, conditions = {}, authorization = null, capability = null } = {}) {
    const { initializeAsyncHostLifecycle } = require('./src/integration/host-lifecycle.js');
    const effectiveMode = mode || this._mfUs1EffectiveMode();
    const activeStorage = storage || this.mfUs1HostStorage;
    this.mfUs1AsyncLifecycle = await initializeAsyncHostLifecycle({
      plugin: this,
      mode: effectiveMode,
      conditions,
      authorization,
      capability,
      storage: activeStorage,
      dataStore: this.pluginData.ledgerStore(),
    });
    const recovery = this.mfUs1AsyncLifecycle.recovery || {};
    this.mfUs1Recovery = {
      healthy: this.mfUs1AsyncLifecycle.healthy !== false,
      blockedTopicIds: this.mfUs1AsyncLifecycle.blockedTopicIds || [],
      recovered: recovery.recovered || [],
      persisted: recovery.persisted !== false,
    };
    this._mfUs1HostInstance = null;
    if (this.mfUs1BatchStore && activeStorage) {
      try {
        const { reconcileBatches } = require('./src/integration/batch-recovery.js');
        this.mfUs1BatchRecovery = await reconcileBatches({
          store: this.mfUs1BatchStore,
          storage: activeStorage,
          ledger: this.mfUs1AsyncLifecycle.ledger || null,
        });
        const blocked = new Set(this.mfUs1Recovery.blockedTopicIds || []);
        for (const topicId of this.mfUs1BatchRecovery.blockedTopicIds || []) blocked.add(topicId);
        this.mfUs1Recovery.blockedTopicIds = [...blocked];
      } catch (error) {
        this.mfUs1BatchRecovery = { batches: [], blockedTopicIds: [], summary: { error: (error && error.code) || 'E_BATCH_RECONCILE_FAILED' } };
        console.error('[IR] MF-US-1 batch reconcile failed', error);
      }
    }
    return this.mfUs1AsyncLifecycle;
  }

  _mfUs1TransportInfo() {
    if (typeof this.__mfUs1UnifiedTransport === 'function') {
      return { available: true, source: 'test-injected', transport: this.__mfUs1UnifiedTransport };
    }
    const runtime = this.mfUs1AsyncLifecycle && this.mfUs1AsyncLifecycle.runtime;
    if (runtime && typeof runtime.execute === 'function') {
      return { available: true, source: 'lifecycle-runtime', runtime, transport: request => runtime.execute(request) };
    }
    return { available: false, source: 'none', transport: null };
  }

  _mfUs1RuntimeView() {
    const runtime = this.mfUs1AsyncLifecycle && this.mfUs1AsyncLifecycle.runtime;
    if (!runtime || typeof runtime.view !== 'function') return null;
    try {
      return runtime.view();
    } catch (error) {
      return null;
    }
  }

  _mfUs1ActivationCoordinator() {
    if (!this.mfUs1Activation) {
      const { createActivationCoordinator } = require('./src/integration/activation-coordinator.js');
      this.mfUs1Activation = createActivationCoordinator({
        // Production passes no approval provider: activation is always denied.
        approvalProvider: evaluation => {
          // Formal UI path: set by mfUs1ProductionActivate() only AFTER an
          // explicit user confirmation dialog. Never persisted, never settable
          // from settings or a private field by the user.
          if (this.mfUs1ProductionApproval === true) return true;
          if (typeof this.__mfUs1ActivationApproval === 'function' && this.__mfUs1ActivationApproval(evaluation) === true) {
            return true;
          }
          // Test build only: the E2E activation command arms this flag for a
          // single activation attempt. Production builds cannot reach it.
          const e2eBuild = typeof __MF_E2E_TEST_BUILD__ !== 'undefined' && __MF_E2E_TEST_BUILD__ === true;
          return e2eBuild && this.__mfUs1E2EApprovalArmed === true;
        },
      });
    }
    return this.mfUs1Activation;
  }

  _mfUs1ActivationEvidence() {
    const recovery = this.mfUs1Recovery || {};
    // A stale/empty IR cache must never be read as "no legacy topics". Scan the
    // configured IR folders directly (never the whole vault) via metadataCache;
    // files whose metadata is not ready make the scan incomplete and the
    // activation fails closed.
    const folders = [this.sourcesFolder(), this.extractsFolder(), this.cardsFolder()]
      .filter(folder => typeof folder === 'string' && folder);
    const irFiles = [];
    let scanComplete = Boolean(this.app && this.app.metadataCache && typeof this.app.metadataCache.getFileCache === 'function');
    const collect = node => {
      if (!node) return;
      if (node.children) {
        for (const child of node.children) collect(child);
        return;
      }
      if (node.extension === 'md') irFiles.push(node);
    };
    for (const folder of folders) {
      try {
        collect(this.app.vault.getAbstractFileByPath(folder));
      } catch (error) {
        scanComplete = false;
      }
    }
    const counts = new Map();
    let topicCount = 0;
    let legacyTopicCount = 0;
    let unindexedFiles = 0;
    for (const file of irFiles) {
      const cache = scanComplete ? this.app.metadataCache.getFileCache(file) : null;
      const fm = cache && cache.frontmatter;
      if (!fm) {
        unindexedFiles += 1;
        continue;
      }
      if (fm.type !== 'source' && fm.type !== 'extract') continue;
      topicCount += 1;
      const id = fm.mf_id;
      if (typeof id !== 'string' || !id) {
        legacyTopicCount += 1;
        continue;
      }
      const key = id.toLowerCase();
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    const duplicateIds = [...counts.entries()].filter(([, count]) => count > 1).map(([id]) => id);
    return {
      migrationPlan: this.mfUs1MigrationPreviewCache || null,
      pendingEvents: recovery.recovered || [],
      recoveryHealthy: recovery.healthy !== false,
      blockedTopicIds: recovery.blockedTopicIds || [],
      batchRecoveryError: this.mfUs1BatchRecovery && this.mfUs1BatchRecovery.summary && this.mfUs1BatchRecovery.summary.error
        ? this.mfUs1BatchRecovery.summary.error
        : null,
      duplicateIds,
      topicCount,
      legacyTopicCount,
      indexComplete: scanComplete && unindexedFiles === 0,
      unindexedFiles,
      backupVerified: this.__mfUs1BackupVerified === true,
      userConfirmed: this.__mfUs1ActivationConfirmed === true || this.mfUs1ProductionApproval === true,
      singleWriterReady: true,
    };
  }

  mfUs1ActivationStatus() {
    const evidence = this._mfUs1ActivationEvidence();
    const coordinator = this._mfUs1ActivationCoordinator();
    const evaluation = coordinator.evaluate(evidence, { storageSupportsCas: true });
    const transport = this._mfUs1TransportInfo();
    const runtimeView = this._mfUs1RuntimeView();
    return {
      evaluation,
      evidence,
      transport: { available: transport.available, source: transport.source },
      runtime: runtimeView
        ? {
          present: true,
          mode: runtimeView.mode,
          allowed: runtimeView.allowed === true,
          writeEnabled: runtimeView.writeEnabled === true,
          blockers: (runtimeView.blockers || []).map(blocker => blocker.code || blocker),
        }
        : { present: false },
      authorized: coordinator.isAuthorized(),
      suspended: this.mfUs1Suspended === true,
      unresolved: this._mfUs1UnresolvedState ? this._mfUs1UnresolvedState() : null,
      session: coordinator.currentSession(),
    };
  }

  mfUs1ActivationBlockers() {
    return this.mfUs1ActivationStatus().evaluation.blockers;
  }

  // G4: diagnostics must distinguish transport/runtime/migration/ledger states.
  mfUs1ActivationDiagnostics() {
    const status = this.mfUs1ActivationStatus();
    return {
      activationBlockers: status.evaluation.blockers,
      conditions: status.evaluation.conditions,
      transportSource: status.transport.source,
      transportAvailable: status.transport.available,
      runtime: status.runtime,
      authorized: status.authorized,
      suspended: status.suspended === true,
      unresolved: status.unresolved || null,
      migrationPreviewed: Boolean(this.mfUs1MigrationPreviewCache),
      recoveryHealthy: status.evidence.recoveryHealthy,
      batchRecoveryError: status.evidence.batchRecoveryError,
      duplicateIds: status.evidence.duplicateIds,
      blockedTopicIds: status.evidence.blockedTopicIds,
      topicCount: status.evidence.topicCount,
      legacyTopicCount: status.evidence.legacyTopicCount,
      migrationNotRequired: Boolean(status.evaluation.migration && status.evaluation.migration.notRequired),
    };
  }

  // ---------------------------------------------------------------------
  // E2E test-build activation entry (never present in production builds)
  // ---------------------------------------------------------------------
  mfUs1E2EStatusText() {
    try {
      const status = this.mfUs1ActivationStatus();
      return [
        `E2E 构建：${typeof __MF_E2E_TEST_BUILD__ !== 'undefined' && __MF_E2E_TEST_BUILD__ === true ? '是' : '否'}`,
        `模式：${this._mfUs1EffectiveMode()} · 已授权：${status.authorized ? '是' : '否'} · 暂停：${status.suspended ? '是' : '否'}`,
        `Topic 数：${status.evidence.topicCount} · 旧格式：${status.evidence.legacyTopicCount} · 迁移：${status.evaluation.migration && status.evaluation.migration.notRequired ? '不需要' : '需要'}`,
        `阻断项：${status.evaluation.blockers.join('、') || '无'}`,
      ].join('\n');
    } catch (error) {
      return `诊断失败：${(error && error.message) || error}`;
    }
  }

  async mfUs1E2EActivateUnified() {
    if (!(typeof __MF_E2E_TEST_BUILD__ !== 'undefined' && __MF_E2E_TEST_BUILD__ === true)) {
      notifyUser('E2E 激活命令仅存在于测试构建中。', 12000);
      return { ok: false, reason: 'E_E2E_NOT_TEST_BUILD' };
    }
    const evidence = this._mfUs1ActivationEvidence();
    const needsMigration = (evidence.legacyTopicCount || 0) > 0;
    if (needsMigration) {
      const backedUp = await confirmDialog(this.app, 'E2E：Vault 备份已确认？', '存在旧格式 Topic，需要迁移计划与已验证备份。仅在已备份的一次性测试 Vault 中继续。');
      if (!backedUp) { notifyUser('已取消：未确认备份。'); return { ok: false, reason: 'E_BACKUP_NOT_CONFIRMED' }; }
      this.__mfUs1BackupVerified = true;
    }
    const ok = await confirmDialog(this.app, 'E2E：激活 Unified（测试构建）', '将执行全部真实激活门禁（恢复/批次/身份/CAS/用户确认）并签发会话级测试授权。仅在一次性测试 Vault 中使用。继续？');
    if (!ok) { notifyUser('已取消激活。'); return { ok: false, reason: 'E_CANCELLED' }; }
    this.__mfUs1ActivationConfirmed = true;
    this.__mfUs1E2EApprovalArmed = true;
    try {
      const result = await this.mfUs1ActivateUnified();
      this.mfUs1E2ELastResult = result;
      return result;
    } finally {
      this.__mfUs1E2EApprovalArmed = false;
    }
  }

  async mfUs1ActivateUnified() {
    const coordinator = this._mfUs1ActivationCoordinator();
    const evidence = this._mfUs1ActivationEvidence();
    const result = coordinator.authorize(evidence, { storageSupportsCas: true });
    if (!result.ok) {
      notifyUser(`Unified 不可激活：${result.blockers.join('、')}`, 14000);
      return result;
    }
    const storage = this.mfUs1HostStorage || this._mfUs1EnsureStorageAndStores();
    let creationAuthorization = null;
    let resumeAuthorization = null;
    let activationCapability = null;
    const hadUnifiedAuthority = (Number(evidence.topicCount) - Number(evidence.legacyTopicCount || 0)) > 0;
    try {
      const { issueSyntheticUnifiedCapability } = require('./src/scheduling/index.js');
      const { issueSyntheticCreationAuthorization } = require('./src/integration/topic-creation-host.js');
      const { issueSyntheticBatchResumeAuthorization } = require('./src/integration/batch-resume.js');
      const capability = issueSyntheticUnifiedCapability();
      activationCapability = capability;
      creationAuthorization = issueSyntheticCreationAuthorization();
      resumeAuthorization = issueSyntheticBatchResumeAuthorization();
      if (!capability || !creationAuthorization || !resumeAuthorization) {
        throw Object.assign(new Error('activation capabilities were not all issued'), { code: 'E_ACTIVATION_CAPABILITY_INCOMPLETE' });
      }
      await this._mfUs1RebuildAsyncLifecycle({
        storage,
        mode: 'unified',
        conditions: result.session.conditions,
        authorization: result.authorization,
        capability,
      });
      if (this.mfUs1HostStorage) {
        const { createProtectedAdminWriter } = require('./src/integration/protected-topic-writer.js');
        this.mfUs1AdminWriter = createProtectedAdminWriter({
          storage: this.mfUs1HostStorage,
          authorization: result.authorization,
        });
      }
    } catch (error) {
      // Never keep a partially authorized activation: revoke the session and
      // drop every capability. If the vault already has Unified authority, do
      // NOT fall back to legacy scheduling writes; stay paused and keep the
      // scene instead.
      coordinator.revoke();
      this._mfUs1RevokeSessionCapabilities();
      this.__mfUs1E2EApprovalArmed = false;
      this._mfUs1HostInstance = null;
      if (hadUnifiedAuthority) {
        this.mfUs1Suspended = true;
        this.settings.mf_us1_mode = 'unified';
        this.__mfUs1SuspendedNotified = null;
        try {
          await this._mfUs1RebuildAsyncLifecycle({ storage, mode: 'unified', conditions: {}, authorization: null });
        } catch (rebuildError) {
          console.error('[IR] MF-US-1 could not rebuild a locked unified lifecycle', rebuildError);
        }
        if (typeof this.saveSettings === 'function') await this.saveSettings();
        notifyUser('Unified 激活失败：授权能力未全部就绪；已保持暂停并保留现场，Legacy 调度写入保持阻断。', 16000);
        return {
          ok: false,
          reason: 'E_ACTIVATION_CAPABILITY_INCOMPLETE',
          blockers: ['E_ACTIVATION_CAPABILITY_INCOMPLETE'],
          suspended: true,
          detail: String((error && (error.message || error)) || 'unknown'),
        };
      }
      this.mfUs1Suspended = true;
      this.settings.mf_us1_mode = 'unified';
      try {
      } catch (rebuildError) {
        console.error('[IR] MF-US-1 could not roll back to a legacy lifecycle', rebuildError);
      }
      if (typeof this.saveSettings === 'function') await this.saveSettings();
      notifyUser(`Unified 激活失败：所需授权能力未全部就绪（${(error && (error.code || error.message)) || 'unknown'}），本次激活已撤销。`, 15000);
      return {
        ok: false,
        reason: 'E_ACTIVATION_CAPABILITY_INCOMPLETE',
        blockers: ['E_ACTIVATION_CAPABILITY_INCOMPLETE'],
        detail: String((error && (error.message || error)) || 'unknown'),
      };
    }
    this.__mfUs1CreationAuthorization = creationAuthorization;
    this.__mfUs1ResumeAuthorization = resumeAuthorization;
    this.mfUs1SessionCapabilities = {
      host: result.authorization,
      creation: creationAuthorization,
      resume: resumeAuthorization,
      capability: activationCapability,
    };
    this.settings.mf_us1_mode = 'unified';
    this.mfUs1Suspended = false;
    this.__mfUs1SuspendedNotified = null;
    if (typeof this.saveSettings === 'function') await this.saveSettings();
    this._refreshExcerptViews();
    if (typeof this._refreshTreeViews === 'function') this._refreshTreeViews();
    if (!this.mfUs1AutoStartBusy) notifyUser('Unified 已激活（本次会话）；可在设置中切换算法。', 12000);
    return { ok: true, session: coordinator.currentSession() };
  }

  _mfUs1UnresolvedState() {
    const evidence = this._mfUs1ActivationEvidence();
    const summary = (this.mfUs1BatchRecovery && this.mfUs1BatchRecovery.summary) || {};
    const pendingBatch = Number(summary.manual || 0) + Number(summary.pending || 0) + Number(summary.uncertain || 0);
    const pendingEvents = (evidence.pendingEvents || []).length;
    const blockedTopics = (evidence.blockedTopicIds || []).length;
    return {
      pendingEvents,
      pendingBatch,
      blockedTopics,
      unsafe: pendingEvents > 0 || pendingBatch > 0 || blockedTopics > 0,
    };
  }

  _versionParts(version) {
    return String(version || '').replace(/^v/i, '').split('.').map(part => Number.parseInt(part, 10) || 0);
  }

  _compareVersions(left, right) {
    const a = this._versionParts(left);
    const b = this._versionParts(right);
    const length = Math.max(a.length, b.length);
    for (let i = 0; i < length; i += 1) {
      const diff = (a[i] || 0) - (b[i] || 0);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    }
    return 0;
  }

  async checkForUpdates(request = requestUrl) {
    const current = (this.manifest && this.manifest.version) || '0.0.0';
    try {
      const response = await request({
        url: 'https://api.github.com/repos/hwp1412/memoflow/releases/latest',
        headers: { Accept: 'application/vnd.github+json' },
      });
      const status = response && typeof response.status === 'number' ? response.status : 200;
      if (status === 404) return { state: 'no-release', current };
      if (status !== 200) return { state: 'error', current, message: `HTTP ${status}` };
      const body = response.json || (response.text ? JSON.parse(response.text) : null);
      if (!body || typeof body.tag_name !== 'string') return { state: 'error', current, message: 'invalid release payload' };
      const latest = body.tag_name;
      const notes = typeof body.body === 'string' ? body.body : '';
      const url = typeof body.html_url === 'string' ? body.html_url : '';
      const compare = this._compareVersions(latest, current);
      return { state: compare > 0 ? 'update' : 'latest', current, latest, notes, url };
    } catch (error) {
      return { state: 'error', current, message: String((error && error.message) || error) };
    }
  }

  async _mfUs1AutoStartRuntime() {
    if (this._mfUs1EffectiveMode() !== 'unified') return { ok: false, reason: 'E_MODE_LEGACY' };
    if (this.mfUs1AutoStartBusy) return { ok: false, reason: 'E_ALREADY_RUNNING' };
    this.mfUs1AutoStartBusy = true;
    try {
      const diagnostics = this.mfUs1ActivationDiagnostics();
      if (diagnostics.authorized) return { ok: true, alreadyAuthorized: true };
      const previousConfirmed = this.__mfUs1ActivationConfirmed;
      const previousApproval = this.__mfUs1ActivationApproval;
      this.__mfUs1ActivationConfirmed = true;
      this.__mfUs1ActivationApproval = () => true; // internal auto-start, no user dialog
      let result;
      try {
        result = await this.mfUs1ActivateUnified();
      } finally {
        this.__mfUs1ActivationConfirmed = previousConfirmed;
        this.__mfUs1ActivationApproval = previousApproval;
      }
      if (!result.ok) {
        const blockers = (result.blockers || [result.reason || 'BLOCKED']).join('、');
        notifyUser(`当前无法启用 Unified 写入：${blockers}。为避免数据风险，未切换算法；请在设置页查看状态。`, 15000);
      }
      return result;
    } finally {
      this.mfUs1AutoStartBusy = false;
    }
  }

  async setSchedulerMode(mode) {
    if (mode !== 'unified') {
      notifyUser('MemoFlow 1.0 仅提供 MF-US-1 调度算法。');
      return { ok: false, reason: 'E_ALGORITHM_RETIRED' };
    }
    // Only MF-US-1 exists today; the selector/method stay generic so a future
    // MF-US-2 can be added without another mode framework.
    this.settings.mf_us1_mode = 'unified';
    if (typeof this.saveSettings === 'function') await this.saveSettings();
    const coordinator = this._mfUs1ActivationCoordinator();
    if (coordinator.isAuthorized()) coordinator.revoke();
    this.mfUs1Suspended = false;
    if (this.mfUs1HostStorage) {
      await this._mfUs1RebuildAsyncLifecycle({ storage: this.mfUs1HostStorage, mode: 'unified', conditions: {}, authorization: null });
    }
    const result = await this._mfUs1AutoStartRuntime();
    this._refreshExcerptViews();
    if (typeof this._refreshTreeViews === 'function') this._refreshTreeViews();
    if (!result.ok && result.reason !== 'E_ALREADY_RUNNING') notifyUser(`MF-US-1 写入当前被阻断：${(result.blockers || [result.reason]).join('、')}`, 12000);
    return result;
  }

  async mfUs1ProductionActivate() {
    const status = this.mfUs1ActivationStatus();
    // USER_CONFIRMATION_REQUIRED is satisfied by this very dialog, so it is not
    // a pre-condition failure for the formal entry.
    const blockers = status.evaluation.blockers.filter(code => code !== 'USER_CONFIRMATION_REQUIRED');
    const topicInfo = `Topic：${status.evidence.topicCount}（旧格式 ${status.evidence.legacyTopicCount}；索引完整=${status.evidence.indexComplete ? '是' : '未知'}）`;
    const lines = [
      `当前模式：${this._mfUs1EffectiveMode()}`,
      topicInfo,
      `恢复：${status.evidence.recoveryHealthy ? '健康' : '异常'} · 批次恢复：${status.evidence.batchRecoveryError ? '异常' : '正常'}`,
      `阻断项：${blockers.length ? blockers.join('、') : '无'}`,
    ];
    const proceed = await confirmDialog(this.app, 'MF-US-1 激活检查', lines.join('\n') + '\n\n确认后将执行完整安全检查，并为本次会话签发 Unified 写入授权。');
    if (!proceed) return { ok: false, reason: 'E_CANCELLED' };
    if (blockers.length) {
      notifyUser(`Unified 不可激活：${blockers.join('、')}`, 15000);
      return { ok: false, blockers, reason: blockers[0] };
    }
    this.mfUs1ProductionApproval = true;
    try {
      const result = await this.mfUs1ActivateUnified();
      if (result && result.ok) {
        notifyUser('Unified 已激活（本次会话授权）。可在「暂停/撤销 Unified 授权」中立即撤销。', 12000);
      }
      return result;
    } finally {
      this.mfUs1ProductionApproval = false;
    }
  }

  async mfUs1ProductionRevoke() {
    const confirmed = await confirmDialog(this.app, '暂停 Unified 写入授权', '将立即撤销本次会话的 Unified 写入授权，并保留现场（不会启动任何旧调度写入）。继续？');
    if (!confirmed) return { ok: false, reason: 'E_CANCELLED' };
    return this.mfUs1RevokeUnifiedAuthorization();
  }

  _mfUs1RevokeSessionCapabilities() {
    const session = this.mfUs1SessionCapabilities || null;
    this.mfUs1SessionCapabilities = null;
    this.__mfUs1CreationAuthorization = null;
    this.__mfUs1ResumeAuthorization = null;
    if (this.mfUs1HostStorage) {
      const { createProtectedAdminWriter } = require('./src/integration/protected-topic-writer.js');
      this.mfUs1AdminWriter = createProtectedAdminWriter({ storage: this.mfUs1HostStorage, authorization: null });
    } else {
      this.mfUs1AdminWriter = null;
    }
    if (!session) return { revoked: false };
    try {
      const { revokeSyntheticHostAuthorization } = require('./src/integration/host-runtime.js');
      const { revokeSyntheticCreationAuthorization } = require('./src/integration/topic-creation-host.js');
      const { revokeSyntheticBatchResumeAuthorization } = require('./src/integration/batch-resume.js');
      const { revokeSyntheticUnifiedCapability } = require('./src/scheduling/index.js');
      revokeSyntheticHostAuthorization(session.host);
      revokeSyntheticCreationAuthorization(session.creation);
      revokeSyntheticBatchResumeAuthorization(session.resume);
      revokeSyntheticUnifiedCapability(session.capability);
    } catch (error) {
      console.error('[IR] MF-US-1 could not revoke a session capability', error);
    }
    return { revoked: true };
  }

  // Emergency action #1: revoke the capability immediately. This only touches
  // in-memory authorization state: it never writes a Topic, the Ledger or a
  // Batch record.
  async mfUs1RevokeUnifiedAuthorization() {
    const coordinator = this._mfUs1ActivationCoordinator();
    const revoked = coordinator.revoke();
    this._mfUs1RevokeSessionCapabilities();
    this.mfUs1Suspended = true;
    this._mfUs1HostInstance = null;
    this._refreshExcerptViews();
    if (typeof this._refreshTreeViews === 'function') this._refreshTreeViews();
    notifyUser('Unified 授权已立即撤销：后续 Unified 写入将被拒绝，现场保持不变。', 14000);
    return { ok: true, tokenRevoked: true, hadSession: revoked.revoked, suspended: true };
  }

  // Emergency action #2: switch back to Legacy. Only allowed when no unresolved
  // events/batches/blocks remain; otherwise Legacy scheduling writes stay blocked.
  async mfUs1SwitchToLegacy() {
    notifyUser('MemoFlow 1.0 仅提供 MF-US-1 调度算法，已无 Legacy 模式可切换。');
    return { ok: false, reason: 'E_ALGORITHM_RETIRED' };
  }

  // Backwards-compatible name used by earlier tests: switch semantics.
  async mfUs1RevokeActivation() {
    return this.mfUs1SwitchToLegacy();
  }

  async mfUs1ModeMenu() {
    notifyUser('MemoFlow 1.0 仅提供 MF-US-1 调度算法；在设置页可查看当前算法。');
    return { ok: false, reason: 'E_ALGORITHM_RETIRED' };
  }

  // G3: synthetic migration drill. Production has no authorization, and the
  // snapshots must be supplied explicitly (never read from a real vault here).
  async mfUs1SyntheticMigrationDrill({ snapshots = null, batchId = 'synthetic-batch' } = {}) {
    if (!this.__mfUs1MigrationAuthorization) {
      notifyUser('迁移执行未开放：生产迁移尚未授权（合成环境需显式注入测试能力）。', 14000);
      return { ok: false, reason: 'E_MIGRATION_NOT_OPEN' };
    }
    if (!Array.isArray(snapshots) || !snapshots.length) {
      notifyUser('迁移演练需要显式合成快照（不读取真实 Vault）。', 12000);
      return { ok: false, reason: 'E_SNAPSHOTS_REQUIRED' };
    }
    const { runSyntheticMigration } = require('./src/integration/migration-host.js');
    const result = await runSyntheticMigration({ snapshots, batchId });
    this.mfUs1MigrationDrillResult = result;
    notifyUser(`迁移演练：plan ${String(result.plan.planId).slice(0, 8)} · batch ${result.batch.status} · rollback ${result.rollback.result.status}`, 14000);
    return result;
  }

  async resumePendingBatches() {
    const { resumeBatch } = require('./src/integration/batch-resume.js');
    if (this._mfUs1EffectiveMode() !== 'unified') {
      notifyUser('批次恢复只在 Unified 模式可用。');
      return null;
    }
    if (this.mfUs1Suspended) {
      notifyUser('Unified 授权已撤销；批次恢复被拒绝。', 12000);
      return null;
    }
    if (!this.mfUs1BatchStore || !this.mfUs1AdminWriter) {
      notifyUser('批次存储尚未初始化。');
      return null;
    }
    const pending = await this.mfUs1BatchStore.listBatches({ unfinishedOnly: true });
    if (!pending.length) { notifyUser('没有未决批次。'); return null; }
    const label = pending.slice(0, 3).map(batch => `${batch.kind}/${String(batch.batchId).slice(0, 8)}(${batch.status})`).join('、');
    const ok = await confirmDialog(this.app, '恢复未决批次',
      `${pending.length} 个未决批次：${label}。将按持久绝对目标继续未完成项（不会重算增量），确认？`);
    if (!ok) return null;
    const { projectTopic } = require('./src/integration/topic-projection.js');
    const results = [];
    for (const batch of pending) {
      const outcome = await resumeBatch({
        store: this.mfUs1BatchStore,
        batchId: batch.batchId,
        ledger: this.mfUs1AsyncLifecycle ? this.mfUs1AsyncLifecycle.ledger : null,
        authorization: this.__mfUs1ResumeAuthorization || null,
        readTopic: async topicId => {
          const row = this._mfUs1RowByTopicId(topicId);
          if (!row) return { entry: null };
          const projected = projectTopic(row, { mode: this._mfUs1EffectiveMode() });
          return {
            entry: {
              frontmatter: { mf_not_before: projected.notBefore, priority: projected.priority },
              revision: projected.revision,
            },
          };
        },
        runItem: async item => {
          const row = this._mfUs1RowByTopicId(item.topicId);
          if (!row) return { status: 'conflict', reason: 'E_TOPIC_NOT_FOUND' };
          if (batch.kind === 'MERCY') {
            return this.mfUs1AdminWriter.write({
              topicId: item.topicId,
              updates: { mf_not_before: item.notBefore },
              expectedNotBefore: item.currentNotBefore,
              expectedRevision: Number.isInteger(item.revision) ? item.revision : undefined,
            });
          }
          if (!item.eventId) return { status: 'blocked', reason: 'E_BOOST_EVENT_ID_REQUIRED' };
          try {
            // Resume reuses the batch's persisted event identity: a fresh id
            // would break the ledger evidence chain after a crash.
            const outcome = await this._mfUs1RunLegacy({
              action: 'SET_PRIORITY',
              eventId: item.eventId,
              topicId: item.topicId,
              expectedRevision: Number.isInteger(item.expectedRevision) ? item.expectedRevision : null,
              today: this._mfUs1IsoToday(),
              calendarDate: this._mfUs1IsoToday(),
              payload: { priority: item.priority },
              path: row.tfile.path,
            });
            return outcome || { status: 'failed', reason: 'E_BOOST_WRITE_FAILED' };
          } catch (error) {
            return { status: 'failed', reason: (error && error.code) || 'E_BOOST_WRITE_FAILED' };
          }
        },
      });
      results.push({ batchId: batch.batchId, kind: batch.kind, status: outcome.status, reason: outcome.reason });
    }
    notifyUser(`批次恢复：${results.map(item => `${item.kind}=${item.status}`).join('、')}`, 12000);
    return results;
  }

  async mercyUndoLast() {
    this._mfUs1RefreshRows();
    const { confirmMercyPreview, undoMercyHost, describeMercyOutcome } = require('./src/integration/mercy-host.js');
    if (!this.mfUs1AdminWriter || !this.mfUs1BatchStore) { notifyUser('MF-US-1 Mercy 尚未初始化。', 9000); return null; }
    const batch = await this.mfUs1BatchStore.latestBatch('MERCY');
    if (!batch || !Array.isArray(batch.results)) { notifyUser('没有可撤销的 Mercy 批次记录。'); return null; }
    const revisionByTopic = new Map((Array.isArray(batch.revisions) ? batch.revisions : [])
      .filter(entry => entry && entry.topicId && Number.isInteger(entry.revision))
      .map(entry => [String(entry.topicId).toLowerCase(), entry.revision]));
    if (!revisionByTopic.size) {
      notifyUser('该批次缺少写入 Revision 证据，无法安全撤销。', 10000);
      return { status: 'blocked', reason: 'E_UNDO_EVIDENCE_MISSING' };
    }
    const ok = await confirmDialog(this.app, '撤销上次 Mercy', `恢复 ${batch.results.filter(r => r.status === 'applied').length} 个主题的原最早可见日？`);
    if (!ok) return null;
    let confirmation;
    try {
      confirmation = confirmMercyPreview({
        batchId: batch.batchId,
        previewDigest: batch.previewDigest,
        today: batch.today,
        windowDays: batch.windowDays,
        items: batch.items,
      });
    } catch (error) {
      notifyUser(`批次凭证无效，无法撤销：${error.message || error.code}`, 9000);
      return null;
    }
    const outcome = await undoMercyHost({
      batch,
      confirmation,
      undoItem: async item => {
        const row = this._mfUs1RowByTopicId(item.topicId);
        if (!row) return { status: 'conflict', reason: 'E_TOPIC_NOT_FOUND' };
        const current = this._mfUs1NotBeforeOf(row);
        const expectedRevision = revisionByTopic.get(String(item.topicId).toLowerCase());
        if (expectedRevision == null) return { status: 'conflict', reason: 'E_UNDO_EVIDENCE_MISSING' };
        if (current !== item.notBefore) return { status: 'conflict', reason: 'E_TOPIC_CHANGED_SINCE_APPLY' };
        return this.mfUs1AdminWriter.write({
          topicId: item.topicId,
          updates: { mf_not_before: item.currentNotBefore ?? null },
          expectedNotBefore: item.notBefore,
          expectedRevision,
        });
      },
    });
    const report = describeMercyOutcome(outcome);
    notifyUser(report.message, report.nonAtomic ? 14000 : 7000);
    return outcome;
  }

  async _reactivateLegacy(r, idealDue) {
    const vaultDate = formatDateValue(dateCore.parseDateExact(idealDue, 'YYYY-MM-DD'), this.settings);
    await this.app.fileManager.processFrontMatter(r.tfile, (fmw) => {
      fmw.status = 'active';
      if (fmw.date_done !== undefined) delete fmw.date_done;
      if (fmw.date_dismissed !== undefined) delete fmw.date_dismissed;
      fmw.next_review = vaultDate;
    });
    notifyUser(`已恢复：${r.tfile.basename} · ${vaultDate}`);
  }

  _mfUs1GuardLegacyWrite(feature) {
    if (this.mfUs1Suspended) {
      // Emergency revoke: Legacy scheduling writes stay blocked until the owner
      // explicitly switches back after recovery checks.
      if (!this.__mfUs1SuspendedNotified) this.__mfUs1SuspendedNotified = new Set();
      if (!this.__mfUs1SuspendedNotified.has(feature)) {
        this.__mfUs1SuspendedNotified.add(feature);
        notifyUser(`写入已暂停：Unified 授权已撤销且存在未决状态，「${feature}」未执行。`, 12000);
      }
      return true;
    }
    const { guardLegacySchedulingWrite } = require('./src/integration/host-write-guard.js');
    const verdict = guardLegacySchedulingWrite(this, feature);
    if (verdict.blocked && verdict.first) notifyUser(verdict.message, 9000);
    return verdict.blocked;
  }

  _mfUs1HostActionTarget(file) {
    if (!file || file.extension !== 'md') {
      return { ok: false, message: '请先打开来源或摘录笔记。' };
    }
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    if (!fm || (fm.type !== 'source' && fm.type !== 'extract')) {
      return { ok: false, message: '只能对来源或摘录执行该操作（卡片由 Spaced Repetition 管理）。' };
    }
    return { ok: true, fm };
  }

  _mfUs1ShowActionResult(result) {
    if (!result || result.status === 'legacy' || !result.message) return;
    const timeout = result.status === 'applied' || result.status === 'duplicate' ? 5000 : 9000;
    notifyUser(result.message, timeout);
  }

  async _mfUs1RunHostAction(kind, descriptor, legacyWrite) {
    const { describeOutcome } = require('./src/integration/reading-actions-host.js');
    const outcome = await this._mfUs1RunLegacy(descriptor, legacyWrite);
    return describeOutcome(kind, outcome);
  }

  _mfUs1IsoDate(date) {
    const year = String(date.getFullYear()).padStart(4, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  _mfUs1ParseManualScheduleInput(input) {
    const text = String(input || '').trim();
    if (!text) return null;
    const offset = text.match(/^([+-]?)(\d+)\s*d?$/i);
    if (offset) {
      const sign = offset[1] === '-' ? -1 : 1;
      const date = todayDate();
      date.setDate(date.getDate() + sign * parseInt(offset[2], 10));
      return this._mfUs1IsoDate(date);
    }
    const parsed = dateCore.parseDateExact(text, configuredDateFormat(this.settings));
    return parsed ? this._mfUs1IsoDate(parsed) : null;
  }

  async postponeFile(file, days, { legacy = null, quiet = false, today = null, expectations = null } = {}) {
    const { buildEventPayload } = require('./src/integration/reading-actions-host.js');
    const target = this._mfUs1HostActionTarget(file);
    if (!target.ok) {
      notifyUser(target.message);
      return { status: 'failed', message: target.message, reason: 'E_TOPIC_NOT_SCHEDULABLE' };
    }
    const built = buildEventPayload('postpone', { days });
    if (!built.ok) {
      notifyUser(built.message);
      return { status: 'failed', message: built.message, reason: built.code };
    }
    const descriptor = this._mfUs1EventDescriptor(
      built.type, file, target.fm, today || this._mfUs1IsoToday(), built.payload
    );
    // Optional write-time preconditions (e.g. subtree membership) are carried
    // next to the event, not inside its validated payload.
    if (expectations) descriptor.expectations = expectations;
    const legacyWrite = typeof legacy === 'function'
      ? legacy
      : () => this._postponeLegacyWrite({ tfile: file, fm: target.fm }, built.value.days);
    const result = await this._mfUs1RunHostAction('postpone', descriptor, legacyWrite);
    if (!quiet) this._mfUs1ShowActionResult(result);
    return result;
  }

  async scheduleFile(file, idealDue, { reason = 'manual-schedule', legacy = null, quiet = false } = {}) {
    const { buildEventPayload } = require('./src/integration/reading-actions-host.js');
    const target = this._mfUs1HostActionTarget(file);
    if (!target.ok) {
      notifyUser(target.message);
      return { status: 'failed', message: target.message, reason: 'E_TOPIC_NOT_SCHEDULABLE' };
    }
    const built = buildEventPayload('schedule', { idealDue, reason });
    if (!built.ok) {
      notifyUser(built.message);
      return { status: 'failed', message: built.message, reason: built.code };
    }
    const descriptor = this._mfUs1EventDescriptor(
      built.type, file, target.fm, this._mfUs1IsoToday(), built.payload
    );
    const legacyWrite = typeof legacy === 'function'
      ? legacy
      : () => {
        const parsed = dateCore.parseDateExact(built.value.idealDue, 'YYYY-MM-DD');
        const vaultDate = formatDateValue(parsed, this.settings);
        const current = target.fm.next_review || '(unscheduled)';
        return this._scheduleLegacyWrite({ tfile: file, fm: target.fm }, current, vaultDate);
      };
    const result = await this._mfUs1RunHostAction('schedule', descriptor, legacyWrite);
    if (!quiet) this._mfUs1ShowActionResult(result);
    return result;
  }

  async setPriorityFile(file, priority, { legacy = null, quiet = false } = {}) {
    const { buildEventPayload } = require('./src/integration/reading-actions-host.js');
    const target = this._mfUs1HostActionTarget(file);
    if (!target.ok) {
      notifyUser(target.message);
      return { status: 'failed', message: target.message, reason: 'E_TOPIC_NOT_SCHEDULABLE' };
    }
    const built = buildEventPayload('priority', { priority });
    if (!built.ok) {
      notifyUser(built.message);
      return { status: 'failed', message: built.message, reason: built.code };
    }
    const descriptor = this._mfUs1EventDescriptor(
      built.type, file, target.fm, this._mfUs1IsoToday(), built.payload
    );
    const legacyWrite = typeof legacy === 'function'
      ? legacy
      : () => this._setPriorityLegacyWrite({ tfile: file, fm: target.fm }, built.value.priority);
    const result = await this._mfUs1RunHostAction('priority', descriptor, legacyWrite);
    if (!quiet) this._mfUs1ShowActionResult(result);
    return result;
  }

  async _promptManualSchedule(file) {
    const target = this._mfUs1HostActionTarget(file);
    if (!target.ok) {
      notifyUser(target.message);
      return null;
    }
    const current = target.fm.next_review || '(unscheduled)';
    const format = configuredDateFormat(this.settings);
    const raw = await askText(this.app, `排期到（${format} 或 +Nd/-Nd；当前：${current}）`, '');
    if (!raw || !raw.trim()) return null; // cancel: no event, no write
    const iso = this._mfUs1ParseManualScheduleInput(raw);
    if (!iso) {
      notifyUser(`无效日期：${raw.trim()}`);
      return null;
    }
    const result = await this.scheduleFile(file, iso);
    return result;
  }

  // ---- MF-US-1 topic creation host wiring -------------------------------
  // Creation is an initialization (SPEC A3.3/A3.4), not an event, so it does
  // not pass through the event WAL. The write path below is reachable only with
  // a synthetic creation authorization injected by an isolated test harness:
  // the setting has no key for it and the production runtime never issues one.
  // Without it, every entry keeps its 0.1 legacy write byte-for-byte.
  _mfUs1CreationAuthorization() {
    return this.__mfUs1CreationAuthorization || null;
  }

  _mfUs1CreationDateFormatter() {
    const format = (this.settings && this.settings.misc && this.settings.misc.date_format) || 'DD-MM-YYYY';
    return (isoDate) => {
      const [year, month, day] = String(isoDate).split('-').map(Number);
      return dateCore.formatDate(new Date(year, month - 1, day), format);
    };
  }

  _mfUs1ReportCreationOutcome(outcome, { kind, path }) {
    const label = kind === 'source' ? 'Source' : 'Extract';
    if (outcome.status === 'applied') {
      notifyUser(`MF-US-1 ${label} created: ${path}`, 5000);
      return;
    }
    if (outcome.status === 'duplicate') {
      notifyUser(`MF-US-1 ${label} already created for this request: ${path}`, 5000);
      return;
    }
    const codes = (outcome.diagnostics || []).map(item => item.code).join(', ') || outcome.reason || outcome.status;
    console.error('[MemoFlow] MF-US-1 creation did not complete', outcome.status, codes, outcome);
    notifyUser(`MF-US-1 创建未完成（${outcome.status}）：${codes}。请核对 ${path} 后手动恢复。`, 9000);
  }

  async _mfUs1CreateTopicFromHost({ requestId, kind, priority, parentFile = null, path, content }) {
    if (this.mfUs1Suspended) {
      notifyUser('Unified 授权已撤销；创建被拒绝（未写入）。', 12000);
      return { handled: true, outcome: { status: 'blocked', reason: 'E_UNIFIED_NOT_AUTHORIZED' } };
    }
    const authorization = this._mfUs1CreationAuthorization();
    if (!authorization) {
      if (this._mfUs1EffectiveMode() === 'unified') {
        notifyUser('Unified 创建需要授权；本次未创建（已 fail-closed）。', 9000);
        return { handled: true, outcome: { status: 'blocked', reason: 'E_CREATION_NOT_AUTHORIZED' } };
      }
      return { handled: false };
    }
    const { planTopicCreation, composeCreationContent, executeTopicCreation } = require('./src/integration/topic-creation-host.js');
    const today = typeof this._mfUs1IsoToday === 'function' ? this._mfUs1IsoToday() : todayDateString(this.settings);

    let parentId = null;
    let rootId = null;
    if (kind === 'extract') {
      const parentFm = parentFile ? getFm(this.app, parentFile) : null;
      parentId = parentFm && typeof parentFm.mf_id === 'string' ? parentFm.mf_id : null;
      rootId = parentFm && typeof parentFm.mf_root_id === 'string' ? parentFm.mf_root_id : parentId;
      if (!parentId) {
        // No persistent parent identity => no trustworthy mf_parent_id. Refuse
        // instead of silently writing an extract that Unified cannot schedule.
        notifyUser('MF-US-1：父级缺少持久 mf_id，已阻止 Unified 创建（没有启用旧调度）。', 9000);
        return { handled: true, outcome: { status: 'blocked', reason: 'E_PARENT_REQUIRED_FOR_UNIFIED' } };
      }
    }

    let outcome;
    try {
      const plan = planTopicCreation({ requestId, kind, priority, parentId, rootId, today });
      if (kind === 'source' && plan.topic && !plan.topic.mf_root_id) {
        // A standalone source is its own root.
        plan.topic.mf_root_id = plan.topic.mf_id;
      }
      const composed = composeCreationContent({
        content,
        topic: plan.topic,
        nextReview: this._mfUs1CreationDateFormatter(),
      });
      outcome = await executeTopicCreation({
        plan,
        vault: this.app.vault,
        path,
        content: composed,
        authorization,
      });
    } catch (error) {
      outcome = {
        status: 'failed',
        route: 'unified',
        path,
        writesPerformed: false,
        requiresManualRecovery: false,
        diagnostics: [{ code: (error && error.code) || 'E_CREATION_FAILED', message: error && error.message }],
      };
    }
    this._mfUs1ReportCreationOutcome(outcome, { kind, path });
    return { handled: true, outcome };
  }

  schedulerDashboardModel({ topics, today, dateFormat }) {
    const { buildDashboardModel } = require('./src/ui/scheduler-dashboard-model.js');
    return buildDashboardModel({
      topics,
      today,
      queueConfig: this.settings && this.settings.queueConfig ? this.settings.queueConfig : undefined,
      mode: { mode: this._mfUs1EffectiveMode() },
      dateFormat,
    });
  }

  async _mfUs1CreateSplitNote({ path, content, kind, priority, parentFile, requestId }) {
    if (this._mfUs1EffectiveMode() !== 'unified') {
      await this.app.vault.create(path, content);
      return { status: 'created', path };
    }
    const creation = await this._mfUs1CreateTopicFromHost({ requestId, kind, priority, parentFile, path, content });
    if (!creation || creation.handled === false) return { status: 'failed', reason: 'E_CREATION_NOT_ROUTED' };
    const outcome = creation.outcome || {};
    if (outcome.status === 'applied' || outcome.status === 'duplicate') return { status: outcome.status, path };
    return { status: outcome.status || 'failed', reason: outcome.reason || outcome.status };
  }

  _mfUs1IsoTodayFrom(value) {
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
    const parsed = value ? dateCore.parseDateExact(value, configuredDateFormat(this.settings)) : null;
    return parsed ? dateCore.formatDate(parsed, 'YYYY-MM-DD') : this._mfUs1IsoToday();
  }

  async _gradeTopic(file, fm, today) {
    // Unified events require ISO `today` (MF-US-1 spec); the legacy path still
    // needs the user-configured display date. `today` may arrive in display
    // format from endSession (real-Obsidian E2E caught this for DD-MM-YYYY).
    const unifiedToday = this._mfUs1IsoTodayFrom(today);
    const result = await this._mfUs1RunLegacy(
      this._mfUs1EventDescriptor('ADVANCED', file, fm, unifiedToday),
      () => this._gradeTopicLegacy(file, fm, today)
    );
    // Reading progress is metadata, not scheduling: in Unified mode the
    // ADVANCED event does not touch read_point, so capture the current native
    // PDF page here after a successful grade.
    if (result && fm && fm.type === 'source' && (fm.pdf_path || fm.pdf_vault_path || fm.sioyek_path)) {
      try {
        const page = typeof this._activePdfPageNumber === 'function' ? this._activePdfPageNumber(file) : null;
        if (Number(page) > 0 && Number(page) !== Number(fm.read_point)) {
          await this.app.fileManager.processFrontMatter(file, fmw => { fmw.read_point = Number(page); });
        }
      } catch (error) { console.error('[MemoFlow] could not persist PDF read_point', error); }
    }
    return result;
  }

  async _gradeTopicLegacy(file, fm, today) {
    let newReadPoint = fm.read_point;
    let newReadPointSeconds = fm.read_point_seconds;
    let previousReadPointLine = Number(fm.read_point_line) || 0;
    let newReadPointLine = previousReadPointLine;
    const isVideo = fm.type === 'source'
      && (fm.source_type === 'youtube' || fm.source_type === 'video' || fm.read_point_seconds != null);
    if (fm.type === 'source' && fm.read_point != null && !isVideo) {
      // Default to the page currently visible in Obsidian's native PDF viewer so
      // grading a PDF writes the real reading point back.
      let defaultPage = String(fm.read_point);
      try {
        const pdfPage = typeof this._activePdfPageNumber === 'function' ? this._activePdfPageNumber(file) : null;
        if (Number(pdfPage) > 0) defaultPage = String(Number(pdfPage));
      } catch (error) { /* no native PDF view open */ }
      const rp = await askText(this.app, 'Page you stopped at', defaultPage);
      if (rp === null) return;
      if (!/^[1-9]\d*$/.test(rp.trim())) { notifyUser('Enter a positive whole page number.'); return; }
      newReadPoint = Number(rp);
    } else if (isVideo) {
      const cur = formatSeconds(Number(fm.read_point_seconds) || 0);
      const raw = await askText(this.app, 'Timestamp you stopped at (mm:ss or hh:mm:ss)', cur);
      if (raw === null) return;
      const parsed = parseTimeInput(raw);
      if (parsed == null) { notifyUser('Invalid timestamp — use mm:ss or hh:mm:ss.'); return; }
      newReadPointSeconds = parsed;
    }

    const isMarkdownSource = fm.type === 'source' && !fm.total_pages && !fm.pdf_path && !fm.pdf_vault_path && !fm.sioyek_path;
    if (isMarkdownSource) {
      const currentContent = await this.app.vault.cachedRead(file);
      if (!previousReadPointLine) previousReadPointLine = markerLineNumber(currentContent);
      if (!newReadPointLine) newReadPointLine = previousReadPointLine;
      const editor = getEditorForFile(this.app, file);
      const cursor = editor?.getCursor?.();
      if (editor && cursor) {
        const updateMarker = await confirmDialog(this.app, `Update 📍 to line ${cursor.line + 1}?`);
        if (updateMarker) {
          newReadPointLine = cursor.line + 1;
          await this.app.vault.process(file, (content) => {
            const fmEnd = frontmatterEndOffset(content);
            const lines = content.split('\n');
            let insertAt = 0;
            for (let i = 0; i < cursor.line; i++) insertAt += lines[i].length + 1;
            if (insertAt < fmEnd) insertAt = fmEnd;
            let stripped = content;
            const existing = [...content.matchAll(READ_POINT_RE)];
            if (existing.length) {
              for (const m of existing.reverse()) {
                stripped = stripped.slice(0, m.index) + stripped.slice(m.index + m[0].length);
                if (m.index < insertAt) insertAt -= m[0].length;
              }
            }
            return stripped.slice(0, insertAt) + READ_POINT_MARKER + stripped.slice(insertAt);
          });
          notifyUser(`📍 moved to line ${cursor.line + 1}`);
        }
      }
    }

    const priority = fm.priority ?? 50;
    const s = this.settings.scheduling;

    // Capture pre-rep read position to drive stall guard.
    const prevReadPoint = Number(fm.read_point) || 0;
    const prevReadSeconds = Number(fm.read_point_seconds) || 0;

    const priorAFactor = readAFactor(this.settings, fm);
    const progressAF = s.progress_aware ? topicCore.progressAwareAFactor(fm, this.settings, {
      readPoint: newReadPoint,
      readPointSeconds: newReadPointSeconds,
    }) : null;
    const baseAF = progressAF != null ? progressAF : priorAFactor;

    const qualityFactor = await pickFromList(
      this.app,
      ['Hold (no change)',
       `Speed up (×${s.quality_speed_up} — see sooner)`,
       `Slow down (×${s.quality_slow_down} — push out)`],
      [s.quality_hold, s.quality_speed_up, s.quality_slow_down],
      'Topic quality?'
    );
    if (qualityFactor == null) return;
    const aFactor = clampAFactor(this.settings, baseAF * qualityFactor);

    const priorReps = fm.review_count ?? 0;
    const reviewCount = priorReps + 1;
    const isFirstRep = priorReps === 0 || !(Number(fm.interval) > 0);

    let interval = isFirstRep
      ? priorityToInterval(priority)
      : Math.max(1, Math.round(Number(fm.interval) * aFactor));

    // Stall guard: no growth if read_point did not advance.
    if (s.stall_guard && !isFirstRep) {
      const advanced = topicCore.hasProgressAdvanced({
        previousPage: prevReadPoint,
        nextPage: newReadPoint ?? prevReadPoint,
        previousSeconds: prevReadSeconds,
        nextSeconds: newReadPointSeconds ?? prevReadSeconds,
        previousLine: previousReadPointLine,
        nextLine: newReadPointLine,
      });
      if (!advanced) interval = Math.min(interval, Number(fm.interval) || interval);
    }

    const nextReview = futureDateString(interval, this.settings);

    let markedDone = false;
    const chapterEnd = Number(fm.page_end) || null;
    const bookEnd = Number(fm.total_pages) || null;
    const target = chapterEnd || bookEnd;
    const vidTarget = Number(fm.total_seconds) || null;
    const reachedPages = fm.type === 'source' && target && newReadPoint != null && newReadPoint >= target;
    const reachedVideo = isVideo && vidTarget && newReadPointSeconds != null && newReadPointSeconds >= vidTarget;
    if (reachedPages || reachedVideo) {
      const unit = reachedVideo ? 'video' : (chapterEnd ? 'chapter' : 'source');
      markedDone = await confirmDialog(this.app, `Mark ${unit} as done?`);
    }

    await this.app.fileManager.processFrontMatter(file, (fmw) => {
      fmw.interval = interval;
      fmw.review_count = reviewCount;
      fmw.next_review = nextReview;
      fmw.last_reviewed = today;
      fmw.a_factor = round4(aFactor);
      if (newReadPoint !== undefined && newReadPoint !== null) fmw.read_point = newReadPoint;
      if (newReadPointSeconds !== undefined && newReadPointSeconds !== null) fmw.read_point_seconds = newReadPointSeconds;
      if (newReadPointLine > 0) fmw.read_point_line = newReadPointLine;
      if (markedDone) statusCore.completeItemFrontmatter(fmw, today, this._spacedRepetitionDeckTag());
      else if (fmw.status === 'inbox' || fmw.status === 'pending') fmw.status = 'active';
      for (const k of ['stability', 'difficulty', 'last_grade', 'last_retrievability', 'ease']) {
        if (fmw[k] !== undefined) delete fmw[k];
      }
    });

    // Keep the historical review-log columns stable. A-Factor before/after are
    // captured in the final columns for dashboard and script compatibility.
    const logFile = this.app.vault.getAbstractFileByPath(this.reviewLogPath());
    if (logFile) {
      const elapsedDays = (() => {
        const lr = parseDateValue(fm.last_reviewed, this.settings);
        const tdy = parseDateValue(today, this.settings);
        return (lr && tdy) ? Math.max(0, Math.round((tdy - lr) / 86400000)) : 0;
      })();
      const row = `| ${today} | [[${file.basename}]] | ${fm.type} | — | ${elapsedDays} |  |  |  | ${round4(priorAFactor)} | ${round4(aFactor)} |\n`;
      this.app.vault.append(logFile, row)
        .catch(error => console.error('[IR] background review-log append failed', error));
    }

    const typeLabel = fm.type === 'source' ? 'Source' : 'Extract';
    if (markedDone) {
      this.consumeSessionItem(file.path, { background: true });
      notifyUser(`${typeLabel} marked done. Future reviews cleared.`);
    } else {
      notifyUser(`${typeLabel}: priority ${priority} a=${round4(aFactor)} → next in ${interval}d (${nextReview})`);
    }
    return true;
  }

  // Adaptive A-Factor tuning per SM canon. Multiplies a_factor by `factor`,
  // clamped to [settings.a_factor_min, settings.a_factor_max], persists to
  // frontmatter, and returns { from, to } when the value actually moved.
  async _bumpAFactor(file, fm, factor) {
    // R2: Unified creation never performs the legacy implicit parent reward.
    if (this._mfUs1EffectiveMode() === 'unified') return null;
    if (!fm || (fm.type !== 'source' && fm.type !== 'extract')) return null;
    const cur = readAFactor(this.settings, fm);
    const next = clampAFactor(this.settings, cur * factor);
    if (Math.abs(next - cur) < 0.005) return null;
    await this.app.fileManager.processFrontMatter(file, (fmw) => { fmw.a_factor = round4(next); });
    return { from: round4(cur), to: round4(next) };
  }

  // ---- Sidebar queue + checkpoints ---------------------------------------

  async _activateQueueView() {
    if (!this.settings.queue.sidebar_enabled) {
      notifyUser('Sidebar disabled in Incremental Reading Toolkit settings');
      return;
    }
    const leaves = this.app.workspace.getLeavesOfType(IR_QUEUE_VIEW_TYPE);
    if (leaves.length) {
      this.app.workspace.revealLeaf(leaves[0]);
      return;
    }
    const leaf = this.app.workspace.getRightLeaf(false);
    await leaf.setViewState({ type: IR_QUEUE_VIEW_TYPE });
    this.app.workspace.revealLeaf(leaf);
  }

  async _activateKnowledgeTree() {
    const existing = this.app.workspace.getLeavesOfType(KNOWLEDGE_TREE_VIEW_TYPE);
    if (existing.length) { this.app.workspace.revealLeaf(existing[0]); return; }
    const leaf = this.app.workspace.getLeaf('tab');
    await leaf.setViewState({ type: KNOWLEDGE_TREE_VIEW_TYPE, active: true });
    this.app.workspace.revealLeaf(leaf);
  }

  async _activateKnowledgeTreeSidebar() {
    const existing = this.app.workspace.getLeavesOfType(KNOWLEDGE_TREE_SIDEBAR_TYPE);
    if (existing.length) { this.app.workspace.revealLeaf(existing[0]); return; }
    const leaf = this.app.workspace.getLeftLeaf(false);
    await leaf.setViewState({ type: KNOWLEDGE_TREE_SIDEBAR_TYPE, active: true });
    this.app.workspace.revealLeaf(leaf);
  }

  _refreshTreeViews() {
    for (const t of [KNOWLEDGE_TREE_VIEW_TYPE, KNOWLEDGE_TREE_SIDEBAR_TYPE]) {
      for (const leaf of this.app.workspace.getLeavesOfType(t)) {
        const v = leaf.view;
        if (v && typeof v._renderBody === 'function') v._renderBody();
        else if (v && typeof v._render === 'function') v._render();
      }
    }
  }

  isExpanded(key) { return (this.settings.tree.expanded || []).includes(key); }

  toggleExpanded(key) {
    const arr = this.settings.tree.expanded || (this.settings.tree.expanded = []);
    const i = arr.indexOf(key);
    if (i >= 0) arr.splice(i, 1); else arr.push(key);
    this.saveSettings();
  }

  // Build the tree index from every IR element. Duplicate basenames stay visible
  // as roots and cannot be used as parents until the user gives them unique names.
  buildTreeIndex() {
    if (this.treeIndexCache?.revision === this.irCollectionRevision) return this.treeIndexCache.index;
    const pages = [];
    for (const { tfile: f, fm } of this.getIRRows()) {
      const t = fm.type;
      if (t !== 'category' && t !== 'source' && t !== 'extract' && t !== 'card') continue;
      pages.push({ path: f.path, basename: f.basename, fm, tfile: f });
    }
    const index = treeCore.buildTreeIndex(pages);
    this.treeIndexCache = { revision: this.irCollectionRevision, index };
    return index;
  }

  async createCategory(parentName = null) {
    const name = await askText(this.app, 'Category name', '');
    if (!name) return null;
    const safe = slugifyForFolder(name);
    if (!safe) { notifyUser('Invalid category name'); return null; }
    await ensureFolder(this.app, this.categoriesFolder());
    const path = `${this.categoriesFolder()}/${safe}.md`;
    if (this.app.vault.getAbstractFileByPath(path)) { notifyUser('Category already exists'); return null; }
    const fm = ['---', 'type: category'];
    if (parentName) fm.push(`parent: ${JSON.stringify(`[[${parentName}]]`)}`);
    fm.push('tree_order: 0', 'tags:', '  - incremental-reading', '  - ir/category', '---', '', `# ${name}`, '');
    const file = await this.app.vault.create(path, fm.join('\n'));
    notifyUser(`Category created: ${name}`);
    return file;
  }

  async reparent(childPath, newParentName) {
    const child = this.app.vault.getAbstractFileByPath(childPath);
    if (!child) { notifyUser('Node not found'); return; }
    const idx = this.buildTreeIndex();
    if (newParentName && idx.duplicates.has(newParentName.toLowerCase())) {
      notifyUser(`Refused: more than one node is named "${newParentName}"`); return;
    }
    if (newParentName && treeCore.wouldCreateCycle(idx, child.basename, newParentName)) {
      notifyUser('Refused: would create a cycle'); return;
    }
    await this.app.fileManager.processFrontMatter(child, (fm) => {
      if (newParentName) {
        fm.parent = `[[${newParentName}]]`;
        delete fm.tree_root;
      } else {
        delete fm.parent;
        fm.tree_root = true;
      }
    });
    notifyUser(newParentName ? `Moved under ${newParentName}` : 'Moved to top level');
    this._refreshTreeViews();
  }

  async reparentActive() {
    const active = this.app.workspace.getActiveFile();
    if (!active || active.extension !== 'md') { notifyUser('No active markdown element'); return; }
    return await this.reparentPath(active.path);
  }

  async reparentPath(path) {
    const active = this.app.vault.getAbstractFileByPath(path);
    if (!active || active.extension !== 'md') { notifyUser('Tree node not found'); return false; }
    const fm = getFm(this.app, active);
    if (!fm || !['category', 'source', 'extract', 'card'].includes(fm.type)) {
      notifyUser('Node is not an incremental reading element'); return false;
    }
    const idx = this.buildTreeIndex();
    const candidates = idx.pages.filter(p =>
      p.fm.type !== 'card' && p.path !== active.path && !idx.duplicates.has(p.basename.toLowerCase()));
    const displays = candidates.map(p => `${TREE_ICONS[p.fm.type] || '•'} ${p.basename}`);
    const values = candidates.map(p => p.basename);
    displays.unshift('⤴ (top level / Unfiled)');
    values.unshift('::root::');
    const picked = await pickFromList(this.app, displays, values, 'Move under…');
    if (picked == null) return false;
    await this.reparent(active.path, picked === '::root::' ? null : picked);
    return true;
  }

  async reorderSibling(path, dir) {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (!f) return;
    const idx = this.buildTreeIndex();
    const page = treeCore.pageByPath(idx, path);
    if (!page) { notifyUser('Tree node not found'); return false; }
    const parentName = treeCore.effectiveParent(page.fm);
    let siblings;
    if (parentName) {
      siblings = idx.childrenOf.get(parentName.toLowerCase()) || [];
    } else {
      // Root level renders in two visual groups: top-level categories, and the
      // Unfiled bucket (everything else). Reorder within the moved node's own group
      // so ↑/↓ matches what the user sees.
      const isCatRoot = (p) => p.fm.type === 'category' && !treeCore.effectiveParent(p.fm);
      const movedIsCatRoot = isCatRoot(page);
      siblings = idx.roots.filter(p => isCatRoot(p) === movedIsCatRoot);
    }
    const order = siblings.map(s => ({ path: s.path, tree_order: s.fm && s.fm.tree_order }));
    const curIdx = order.findIndex(s => s.path === path);
    if (curIdx < 0) { notifyUser('Could not locate this node among its siblings'); return false; }
    const targetIndex = curIdx + dir;
    if (targetIndex < 0 || targetIndex >= order.length) {
      notifyUser(dir < 0 ? 'Already the first sibling' : 'Already the last sibling');
      return false;
    }
    const writes = treeCore.computeReorder(order, path, targetIndex);
    for (const w of writes) {
      const tf = this.app.vault.getAbstractFileByPath(w.path);
      if (tf) await this.app.fileManager.processFrontMatter(tf, (fm) => { fm.tree_order = w.tree_order; });
    }
    this._refreshTreeViews();
    return true;
  }

  async renameTreeNode(path) {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (!f) return;
    const next = await askText(this.app, 'New name', f.basename);
    if (!next || next === f.basename) return;
    const safe = slugifyForFolder(next);
    if (!safe) { notifyUser('Invalid name'); return; }
    const dir = f.parent ? f.parent.path : '';
    const newPath = (dir ? dir + '/' : '') + safe + '.md';
    if (this.app.vault.getAbstractFileByPath(newPath)) { notifyUser('A file with that name exists'); return; }
    await this.app.fileManager.renameFile(f, newPath);
    notifyUser(`Renamed to ${safe}`);
    this._refreshTreeViews();
  }

  async dismissTreeNode(path) {
    if (this._mfUs1EffectiveMode() === 'unified') return this._dismissTreeNodeUnified(path);
    if (this._mfUs1GuardLegacyWrite('移出队列（树）')) return false;
    const f = this.app.vault.getAbstractFileByPath(path);
    if (!f) return;
    if (getFm(this.app, f)?.type === 'card') {
      notifyUser('Card review state is managed by Spaced Repetition.');
      return;
    }
    const ok = await confirmDialog(this.app, `Dismiss "${f.basename}"?`,
      'Sets status: dismissed (kept in the tree, removed from the review queue).');
    if (!ok) return;
    await this.app.fileManager.processFrontMatter(f, (fm) => { fm.status = 'dismissed'; });
    notifyUser('Dismissed');
    this._refreshTreeViews();
  }

  async markPathsDone(paths, { confirm = true } = {}) {
    if (this._mfUs1EffectiveMode() === 'unified') return this._markPathsDoneUnified(paths, confirm);
    if (this._mfUs1GuardLegacyWrite('完成（直接写入）')) return 0;
    const files = [...new Set(paths || [])]
      .map(path => this.app.vault.getAbstractFileByPath(path))
      .filter(file => file instanceof TFile && ['source', 'extract', 'card'].includes(getFm(this.app, file)?.type));
    const pending = files.filter(file => getFm(this.app, file)?.status !== 'done');
    if (!pending.length) { notifyUser('The selected items are already done.'); return 0; }
    if (confirm) {
      const label = pending.length === 1 ? `"${pending[0].basename}"` : `${pending.length} selected items`;
      const ok = await confirmDialog(
        this.app,
        `Mark ${label} as done?`,
        'Future review dates will be cleared. Cards will also leave the Spaced Repetition deck.'
      );
      if (!ok) return 0;
    }
    const today = todayDateString(this.settings);
    const deckTag = this._spacedRepetitionDeckTag();
    for (const file of pending) {
      await this.app.fileManager.processFrontMatter(file, fm => {
        statusCore.completeItemFrontmatter(fm, today, deckTag);
      });
      this.cardDueCache.delete(file.path);
      this.cardScheduleSignatures.delete(file.path);
      if (this.pendingSpacedRepetitionReview?.path === file.path) this.pendingSpacedRepetitionReview = null;
      this.consumeSessionItem(file.path, { background: true });
    }
    this._invalidateIRCollection();
    this._refreshTreeViews();
    notifyUser(`${pending.length} item${pending.length === 1 ? '' : 's'} marked done. Future reviews cleared.`);
    return pending.length;
  }

  async resetPaths(paths, { confirm = true } = {}) {
    if (this._mfUs1GuardLegacyWrite('重置排期（直接写入）')) return 0;
    const files = [...new Set(paths || [])]
      .map(path => this.app.vault.getAbstractFileByPath(path))
      .filter(file => file instanceof TFile && ['source', 'extract', 'card'].includes(getFm(this.app, file)?.type));
    if (!files.length) { notifyUser('No resettable items selected.'); return 0; }
    if (confirm) {
      const label = files.length === 1 ? `"${files[0].basename}"` : `${files.length} selected items`;
      const ok = await confirmDialog(
        this.app,
        `Reset ${label}?`,
        'Sets status to active and clears scheduling history. Cards return to the Spaced Repetition deck as new cards.'
      );
      if (!ok) return 0;
    }
    const deckTag = this._spacedRepetitionDeckTag();
    for (const file of files) {
      const isCard = getFm(this.app, file)?.type === 'card';
      await this.app.fileManager.processFrontMatter(file, fm => {
        statusCore.resetItemFrontmatter(fm, deckTag);
      });
      if (isCard) {
        await this.app.vault.process(file, content => statusCore.clearSpacedRepetitionSchedule(content));
        this.cardDueCache.delete(file.path);
        this.cardScheduleSignatures.delete(file.path);
      }
    }
    this._invalidateIRCollection();
    this._refreshTreeViews();
    notifyUser(`${files.length} item${files.length === 1 ? '' : 's'} reset.`);
    return files.length;
  }

  async seedInlineCards() {
    const active = this.app.workspace.getActiveFile();
    if (!active) { notifyUser('No active file'); return; }
    const cache = this.app.metadataCache.getFileCache(active);
    const fm = cache?.frontmatter;
    if (!fm || (fm.type !== 'source' && fm.type !== 'extract')) {
      notifyUser('Active file is not a source/extract');
      return;
    }
    const body = await this.app.vault.cachedRead(active);
    let parsed;
    try {
      parsed = parseInlineCards(active.path, body, this.settings);
    } catch (error) {
      notifyUser(error.message, 8000);
      return;
    }
    if (!parsed.length) { notifyUser('No inline cards found'); return; }

    const grouped = new Map();
    for (const card of parsed) {
      const key = card.type === 'qa' ? card.id : inlineCardId(active.path, `line:${card.line}:${card.full_line}`);
      if (!grouped.has(key)) grouped.set(key, card);
    }
    const existingIds = new Set();
    for (const file of filesInFolder(this.app, this.cardsFolder())) {
      if (file.extension !== 'md') continue;
      const id = getFm(this.app, file)?.ir_inline_id;
      if (id) existingIds.add(String(id));
    }

    let created = 0;
    const clozeRegex = new RegExp(this.settings.inline_cards.cloze_regex, 'g');
    for (const [id, card] of grouped) {
      if (existingIds.has(id)) continue;
      let format = card.type === 'qa' ? 'basic' : 'cloze';
      let question = card.question;
      let answer = card.answer || '';
      if (format === 'cloze') {
        question = card.full_line.replace(clozeRegex, (_match, _index, text, hint) =>
          `==${text}==${hint ? `^[${hint}]` : ''}`
        );
      }
      await this._createSpacedRepetitionCard(active, {
        format,
        question,
        answer,
        extraFrontmatter: [`ir_inline_id: ${JSON.stringify(id)}`],
      });
      existingIds.add(id);
      created++;
    }
    notifyUser(created
      ? `Exported ${created} inline card${created === 1 ? '' : 's'} to Spaced Repetition`
      : 'All inline cards are already exported');
  }

  async addCheckpoint(noteOverride) {
    if (this._mfUs1EffectiveMode() === 'unified') return this._addCheckpointUnified(noteOverride);
    const active = this.app.workspace.getActiveFile();
    if (!active) { notifyUser('No active file'); return; }
    const cache = this.app.metadataCache.getFileCache(active);
    if (!isActiveIR(cache?.frontmatter) || cache.frontmatter.type === 'card') {
      notifyUser('Checkpoints apply to sources and extracts only.'); return;
    }

    let note = noteOverride;
    if (note == null) {
      note = await new Promise(resolve => {
        new TextPromptModal(this.app, 'Checkpoint note (prefix with Nd:: to override interval)', '', resolve).open();
      });
    }
    if (note == null) return;

    const editor = this.app.workspace.activeEditor?.editor;
    const line = editor ? editor.getCursor().line : 0;

    let interval = null;
    let cleanNote = note;
    const m = note.match(/^(\d+)d::\s*(.*)$/);
    if (m) { interval = Number(m[1]); cleanNote = m[2]; }

    await this.app.fileManager.processFrontMatter(active, (fm) => {
      fm.checkpoints = fm.checkpoints || [];
      fm.checkpoints.push({
        date: todayDateString(this.settings),
        line,
        note: cleanNote,
        ...(fm.type === 'source' && fm.read_point_seconds != null ? { read_point_seconds: fm.read_point_seconds } : {}),
      });
      if (interval != null) {
        fm.interval = interval;
        fm.next_review = futureDateString(interval, this.settings);
      }
    });

    notifyUser(interval != null ? `Checkpoint saved, next in ${interval}d` : 'Checkpoint saved');
  }

  // ---- Done / Dismiss / Postpone / Schedule ------------------------------

  async markDone() {
    return this._mfUs1RunLegacy(this._mfUs1ActiveDescriptor('COMPLETE'), () => this._markDoneLegacy());
  }

  async _markDoneLegacy() {
    const r = await resolveIRFromActive(this.app, this.settings, { allowCard: true, allowPdfFallback: true });
    if (!r) return;
    const { tfile, fm } = r;
    if (fm.status === 'done') { notifyUser('Already done.'); return; }
    await this.markPathsDone([tfile.path]);
  }

  async resetCurrent() {
    return this._mfUs1RunLegacy({ action: 'RESET_CURRENT' }, () => this._resetCurrentLegacy());
  }

  async _resetCurrentLegacy() {
    const r = await resolveIRFromActive(this.app, this.settings, { allowCard: true, allowPdfFallback: true });
    if (!r) return;
    await this.resetPaths([r.tfile.path]);
  }

  async dismiss() {
    return this._mfUs1RunLegacy(this._mfUs1ActiveDescriptor('DISMISS'), () => this._dismissLegacy());
  }

  async _dismissLegacy() {
    const r = await resolveIRFromActive(this.app, this.settings, { allowCard: false, allowPdfFallback: true });
    if (!r) return;
    const { tfile, fm } = r;
    if (fm.status === 'dismissed') { notifyUser('Already dismissed.'); return; }
    await this.app.fileManager.processFrontMatter(tfile, (fmw) => {
      fmw.status = 'dismissed';
      fmw.date_dismissed = todayDateString(this.settings);
    });
    notifyUser('Dismissed. Set status: active to restore.');
  }

  async postpone() {
    const r = await resolveIRFromActive(this.app, this.settings, { allowCard: false, allowPdfFallback: true });
    if (!r) return;
    const choice = await pickFromList(
      this.app,
      ['Tomorrow (+1d)', '+3 days', '+1 week', '+2 weeks'],
      [1, 3, 7, 14],
      'Postpone how long?'
    );
    if (!choice) return; // cancel: no event, no write
    return this.postponeFile(r.tfile, choice, { legacy: () => this._postponeLegacyWrite(r, choice) });
  }

  async _postponeLegacyWrite(r, choice) {
    const newDate = futureDateString(choice, this.settings);
    await this.app.fileManager.processFrontMatter(r.tfile, (fmw) => {
      fmw.next_review = newDate;
      fmw.interval = choice;
    });
    notifyUser(`Postponed +${choice}d · Next review: ${newDate}`);
  }

  async schedule() {
    const r = await resolveIRFromActive(this.app, this.settings, { allowCard: false, allowPdfFallback: true });
    if (!r) return;
    const cur = r.fm.next_review || '(unscheduled)';
    const dateFormat = configuredDateFormat(this.settings);
    const raw = await askText(this.app, `Schedule (${dateFormat} or +Nd/-Nd; current: ${cur})`, '');
    if (!raw || raw.trim() === '') return; // cancel: no event, no write
    const input = raw.trim();

    const isoDate = this._mfUs1ParseManualScheduleInput(input);
    if (!isoDate) { notifyUser(`Invalid ${dateFormat} date: ${input}`); return; }
    // Legacy keeps writing the Vault-formatted date and recalculating interval;
    // Unified writes mf_ideal_due and clears mf_not_before via applyEvent.
    const legacyDate = formatDateValue(dateCore.parseDateExact(isoDate, 'YYYY-MM-DD'), this.settings);
    return this.scheduleFile(r.tfile, isoDate, {
      legacy: () => this._scheduleLegacyWrite(r, cur, legacyDate),
    });
  }

  async _scheduleLegacyWrite(r, cur, newDate) {
    const newParsed = parseDateValue(newDate, this.settings);
    const newInterval = newParsed ? Math.max(1, Math.round((newParsed - todayDate()) / 86400000)) : null;
    await this.app.fileManager.processFrontMatter(r.tfile, (fmw) => {
      fmw.next_review = newDate;
      if (newInterval != null) fmw.interval = newInterval;
    });
    notifyUser(`Scheduled: ${cur} → ${newDate}`);
  }

  // ---- Set Priority / Boost ---------------------------------------------

  async setPriority() {
    const r = await resolveIRFromActive(this.app, this.settings, { allowCard: false, allowPdfFallback: true });
    if (!r) return;
    const cur = r.fm.priority ?? 50;
    const raw = await askText(this.app, 'New priority (1-100, 1=highest)', String(cur));
    if (raw === null) return; // cancel: no event, no write
    if (!/^\d+$/.test(raw.trim())) { notifyUser('Invalid priority — integer 1-100.'); return; }
    const p = Number(raw);
    if (!Number.isInteger(p) || p < 1 || p > 100) { notifyUser('Invalid priority — integer 1-100.'); return; }
    return this.setPriorityFile(r.tfile, p, { legacy: () => this._setPriorityLegacyWrite(r, p) });
  }

  async _setPriorityLegacyWrite(r, p) {
    await this.app.fileManager.processFrontMatter(r.tfile, (fmw) => { fmw.priority = p; });
    notifyUser(`Priority → ${p} (next_review unchanged — A-Factor-driven)`);
  }

  async boost() {
    if (this._mfUs1EffectiveMode() === 'unified') return this.boostUnified();
    const r = await resolveIRFromActive(this.app, this.settings, { allowCard: false, allowPdfFallback: true });
    if (!r) return;
    const amount = await pickFromList(
      this.app,
      ['Small (-5)', 'Medium (-15)', 'Strong (-30)', 'Custom'],
      [5, 15, 30, 'custom'],
      'Boost amount'
    );
    if (!amount) return;
    let delta;
    if (amount === 'custom') {
      const raw = await askText(this.app, 'Boost amount (1-99)', '10');
      if (!raw) return;
      if (!/^\d+$/.test(raw.trim())) { notifyUser('Invalid amount.'); return; }
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > 99) { notifyUser('Invalid amount.'); return; }
      delta = n;
    } else { delta = amount; }

    const cascade = await confirmDialog(this.app, 'Cascade boost to all descendants in subtree?');
    const orig = r.fm.priority ?? 50;
    const newPri = Math.max(1, orig - delta);

    // Preflight first: a cascade must never write the root and then discover
    // that the descendant set is unsafe. Non-cascade stays single-node.
    let subtree = null;
    if (cascade) {
      try {
        subtree = walkSubtree(this.app, this.settings, r.tfile.basename, r.tfile.path, {
          rows: this.getIRRows(),
          strict: true,
        });
      } catch (error) {
        notifyUser(`Cascade boost refused before any write: ${error.message || 'unsafe subtree'}`, 10000);
        return;
      }
    }

    let cascaded = 0;
    let rootUpdated = false;
    let failedPath = r.tfile.path;
    try {
      await this.app.fileManager.processFrontMatter(r.tfile, (fmw) => {
        if (fmw.boost_from == null) fmw.boost_from = orig;
        fmw.priority = newPri;
      });
      rootUpdated = true;
      if (cascade) {
        for (const p of subtree) {
          if (p.tfile.path === r.tfile.path) continue;
          if (p.fm.type === 'card') continue;
          const childOrig = p.fm.priority ?? 50;
          const childNew = Math.max(1, childOrig - delta);
          if (childNew !== childOrig) {
            failedPath = p.tfile.path;
            await this.app.fileManager.processFrontMatter(p.tfile, (fmw) => {
              if (fmw.boost_from == null) fmw.boost_from = childOrig;
              fmw.priority = childNew;
            });
            cascaded++;
          }
        }
      }
    } catch (error) {
      const state = rootUpdated
        ? `root updated; ${cascaded} descendant${cascaded === 1 ? '' : 's'} updated`
        : 'no changes applied';
      notifyUser(`Boost stopped at ${failedPath}: ${error.message || 'write failed'}. ${state}; no atomic rollback.`, 12000);
      return;
    }
    const cmsg = cascade ? ` + ${cascaded} descendant${cascaded === 1 ? '' : 's'}` : '';
    notifyUser(`Boosted: ${orig} → ${newPri}${cmsg}. boost_from preserved.`);
  }

  // ---- Subset Review / Mercy / Postpone Subtree --------------------------

  async subsetReview() {
    const r = await resolveSourceFromActive(this.app, this.settings);
    if (!r) return;
    const filter = await pickFromList(
      this.app,
      ['All topics', 'Due / overdue only'],
      ['all', 'due'],
      'Filter subtree by'
    );
    if (!filter) return;

    const today = todayDate();
    let issueCount = 0;
    let subset = walkSubtree(this.app, this.settings, r.tfile.basename, r.tfile.path, {
      includeCards: false,
      rows: this.getIRRows(),
      onIssue: () => { issueCount++; },
    })
      .filter(p => p.tfile.path !== r.tfile.path);
    if (issueCount > 0) notifyUser(`Subset review excluded ${issueCount} ambiguous or invalid relation${issueCount === 1 ? '' : 's'}.`, 8000);
    if (filter === 'due') subset = subset.filter(p => isDue(p.fm, today, this.settings));
    subset = subset.filter(p => p.fm.status !== 'done' && p.fm.status !== 'container' && p.fm.status !== 'dismissed');
    if (subset.length === 0) { notifyUser(`No descendants match.`); return; }

    subset.sort((a, b) => urgency(b.fm, today, this.settings) - urgency(a.fm, today, this.settings));
    const statusIcon = (fm) => {
      const nr = parseDateValue(fm.next_review, this.settings);
      if (!nr) return '⚪';
      const off = daysBetween(today, nr);
      return off > 0 ? '🔴' : (off === 0 ? '🟡' : '🟢');
    };
    const picked = await pickFuzzy(
      this.app,
      subset,
      p => {
        const t = p.fm.type === 'source' ? '📖' : '📝';
        return `${t} ${statusIcon(p.fm)} p${p.fm.priority ?? '—'} u${urgency(p.fm, today, this.settings).toFixed(0)}  ${p.tfile.basename}`;
      },
      `Subset (${r.tfile.basename})`
    );
    if (!picked) return;
    await this.app.workspace.getLeaf(false).openFile(picked.tfile);
  }

  async mercy() {
    if (this._mfUs1EffectiveMode() === 'unified') return this.mercyUnified();
    if (this._mfUs1GuardLegacyWrite('Mercy（旧入口）')) return null;
    const choice = await pickFromList(
      this.app, ['3 days', '7 days', '14 days', '30 days'], [3, 7, 14, 30], 'Spread window'
    );
    if (!choice) return;
    const today = todayDate();
    const overdue = [];
    for (const { tfile: f, fm } of this.getIRRows()) {
      if (!isActiveIR(fm) || fm.type === 'card') continue;
      if (!isPastDue(fm, today, this.settings)) continue;
      overdue.push({ tfile: f, fm });
    }
    if (overdue.length === 0) { notifyUser('Nothing overdue.'); return; }
    overdue.sort((a, b) => urgency(b.fm, today, this.settings) - urgency(a.fm, today, this.settings));
    let updated = 0;
    for (let rank = 0; rank < overdue.length; rank++) {
      const off = Math.floor(rank * choice / overdue.length);
      const d = new Date(today.getTime()); d.setDate(d.getDate() + off);
      const newDate = formatDateValue(d, this.settings);
      await this.app.fileManager.processFrontMatter(overdue[rank].tfile, (fmw) => { fmw.next_review = newDate; fmw.interval = Math.max(1, off); });
      updated++;
    }
    notifyUser(`Mercy: ${updated} overdue spread across ${choice}d.`);
  }

  async postponeSubtree() {
    const unified = this._mfUs1EffectiveMode() === 'unified';
    let root = null;
    if (unified) {
      // Unified may start from a Source OR an Extract; a card is not a subtree
      // root (do not silently walk up to its parent).
      const active = this.app.workspace.getActiveFile();
      if (!active || active.extension !== 'md') { notifyUser('请先打开来源或摘录笔记。'); return; }
      const rootFm = getFm(this.app, active);
      if (!rootFm || (rootFm.type !== 'source' && rootFm.type !== 'extract')) {
        notifyUser('子树延期只能以来源或摘录为根（卡片请先打开其父节点）。');
        return;
      }
      root = { tfile: active, fm: rootFm };
    } else {
      root = await resolveSourceFromActive(this.app, this.settings);
      if (!root) return;
    }
    const choice = await pickFromList(
      this.app,
      ['+1d', '+3d', '+1 week', '+2 weeks', '+1 month'],
      [1, 3, 7, 14, 30],
      'Postpone subtree by'
    );
    if (!choice) return;
    if (!unified) {
      return this._mfUs1RunLegacy({ action: 'POSTPONE_SUBTREE' }, () => this._postponeSubtreeLegacy(root, choice));
    }
    return this.postponeSubtreeHost(root.tfile, choice, root.fm);
  }

  async _postponeSubtreeLegacy(r, choice) {
    let subtree = null;
    try {
      subtree = walkSubtree(this.app, this.settings, r.tfile.basename, r.tfile.path, {
        rows: this.getIRRows(),
        strict: true,
      });
    } catch (error) {
      notifyUser(`Subtree postpone refused before any write: ${error.message || 'unsafe subtree'}`, 10000);
      return;
    }
    let postponed = 0;
    let failedPath = r.tfile.path;
    try {
      for (const p of subtree) {
        const fm = p.fm;
        if (fm.type === 'card') continue;
        if (fm.status === 'done' || fm.status === 'container' || fm.status === 'dismissed') continue;
        let baseDate = todayDateString(this.settings);
        if (fm.next_review) {
          const candidate = parseDateValue(fm.next_review, this.settings);
          if (candidate && candidate > todayDate()) baseDate = fm.next_review;
        }
        const baseObj = parseDateValue(baseDate, this.settings) || todayDate();
        baseObj.setDate(baseObj.getDate() + choice);
        const newDate = formatDateValue(baseObj, this.settings);
        failedPath = p.tfile.path;
        await this.app.fileManager.processFrontMatter(p.tfile, (fmw) => { fmw.next_review = newDate; });
        postponed++;
      }
    } catch (error) {
      notifyUser(`Subtree postpone stopped at ${failedPath}: ${error.message || 'write failed'}. ${postponed} element${postponed === 1 ? '' : 's'} updated; no atomic rollback.`, 12000);
      return;
    }
    notifyUser(`Subtree postponed +${choice}d · ${postponed} element${postponed === 1 ? '' : 's'}.`);
  }

  // Unified subtree postpone: one A5.2 POSTPONE event per node, in a fixed
  // order, with `today` pinned for the whole batch. No batch WAL is created —
  // replaying is safe because A5.2 makes an already postponed node a no-op.
  _mfUs1VerifySubtreeNode(node) {
    const file = this.app.vault.getAbstractFileByPath(node.path);
    if (!file) return { ok: false, code: 'E_FILE_MISSING' };
    const fm = getFm(this.app, file);
    if (!fm || !node.topicId) return { ok: false, code: 'E_ID_NOT_PERSISTED' };
    if (typeof fm.mf_id !== 'string' || fm.mf_id !== node.topicId) return { ok: false, code: 'E_TOPIC_IDENTITY_CHANGED' };
    if (`${fm.parent ?? ''}|${fm.source ?? ''}` !== node.relationKey) return { ok: false, code: 'E_SUBTREE_CHANGED' };
    return { ok: true };
  }

  _mfUs1ReportBatch(report) {
    if (!report || !report.message) return;
    const timeout = ['partial', 'uncertain', 'failed'].includes(report.status) ? 14000 : 6000;
    notifyUser(report.message, timeout);
  }

  async postponeSubtreeHost(rootFile, days, rootFm = null) {
    const { planSubtreePostpone, runSubtreePostpone, describeBatchOutcome } = require('./src/integration/subtree-postpone-host.js');
    const fm = rootFm || (rootFile ? getFm(this.app, rootFile) : null);
    if (!fm || typeof fm.mf_id !== 'string' || !fm.mf_id) {
      notifyUser('子树延期未执行：根节点缺少持久 mf_id（不做隐式迁移）。', 10000);
      return { status: 'blocked', reason: 'E_ROOT_ID_REQUIRED' };
    }
    const rootIndex = await this._mfUs1WaitForIRIndex(rootFile);
    if (!rootIndex.found) {
      notifyUser('子树延期未执行：增量阅读索引尚未就绪，请稍后重试。', 10000);
      return { status: 'blocked', reason: 'E_INDEX_NOT_READY', writesPerformed: false };
    }
    // One date for the whole batch, even if the clock crosses midnight.
    const today = this._mfUs1IsoTodayFrom(this._todayKey());
    let subtree = null;
    try {
      subtree = walkSubtree(this.app, this.settings, rootFile.basename, rootFile.path, {
        rows: this.getIRRows(),
        strict: true,
      });
    } catch (error) {
      notifyUser(`Subtree postpone refused before any write: ${error.message || 'unsafe subtree'}`, 10000);
      return { status: 'refused', reason: error.code || 'SUBTREE_RELATION' };
    }
    // Children must be written before their parents: a child's CAS verifies the
    // parent/source hash, and postponing the parent first invalidates that hash
    // (real-Obsidian E2E: root applied, children E_SUBTREE_CHANGED). Compute the
    // depth from mf_parent_id and write the deepest nodes first.
    const decorated = (subtree || []).map(page => ({ page, nodeFm: page.fm || {} }));
    const byTopicId = new Map();
    const byBasename = new Map();
    for (const item of decorated) {
      const id = item.nodeFm.mf_id;
      if (typeof id === 'string' && id) byTopicId.set(id.toLowerCase(), item);
      if (item.page && item.page.tfile) byBasename.set(item.page.tfile.basename.toLowerCase(), item);
    }
    const parentOf = item => {
      const mfParent = typeof item.nodeFm.mf_parent_id === 'string' ? item.nodeFm.mf_parent_id.toLowerCase() : null;
      if (mfParent && byTopicId.has(mfParent)) return byTopicId.get(mfParent);
      const raw = String(item.nodeFm.parent || item.nodeFm.source || '');
      const name = raw.replace(/^\[\[/, '').replace(/\]\]$/, '').split('|')[0].trim().toLowerCase();
      return name ? (byBasename.get(name) || null) : null;
    };
    const rootKey = String(fm.mf_id).toLowerCase();
    const depthOf = (item, seen = new Set()) => {
      const id = typeof item.nodeFm.mf_id === 'string' ? item.nodeFm.mf_id.toLowerCase() : null;
      if (!id || id === rootKey) return 0;
      if (seen.has(id)) return 0;
      seen.add(id);
      const parent = parentOf(item);
      return parent && parent !== item ? 1 + depthOf(parent, seen) : 0;
    };
    let maxDepth = 0;
    for (const item of decorated) item.depth = depthOf(item);
    for (const item of decorated) maxDepth = Math.max(maxDepth, item.depth);
    const nodes = decorated.map(item => {
      const page = item.page;
      const nodeFm = item.nodeFm;
      const topicId = typeof nodeFm.mf_id === 'string' && nodeFm.mf_id ? nodeFm.mf_id : null;
      return {
        path: page.tfile.path,
        basename: page.tfile.basename,
        topicId,
        stableId: topicId,
        type: nodeFm.type,
        status: nodeFm.status,
        relationKey: `${nodeFm.parent ?? ''}|${nodeFm.source ?? ''}`,
        order: maxDepth - item.depth,
      };
    });
    let plan;
    try {
      plan = planSubtreePostpone({ nodes, rootTopicId: fm.mf_id, days, today });
    } catch (error) {
      notifyUser(`Subtree postpone refused before any write: ${error.message || 'unsafe subtree'}`, 10000);
      return { status: 'refused', reason: error.code || 'E_SUBTREE_PLAN' };
    }
    if (typeof __MF_E2E_TEST_BUILD__ !== 'undefined' && __MF_E2E_TEST_BUILD__ === true) {
      // E2E-only diagnostic: expose the planned write order so a real-device run
      // can prove whether the deepest-first ordering reached the runner.
      this.mfUs1LastSubtreePlan = {
        nodes: (plan.nodes || []).map(node => ({ basename: node.basename, topicId: node.topicId, order: node.order })),
        skipped: (plan.skipped || []).map(node => node.basename),
      };
    }
    const outcome = await runSubtreePostpone({
      plan,
      verifyNode: node => this._mfUs1VerifySubtreeNode(node),
      runNode: async node => {
        const file = this.app.vault.getAbstractFileByPath(node.path);
        if (!file) return { status: 'failed', reason: 'E_FILE_MISSING' };
        return this.postponeFile(file, days, {
          quiet: true,
          today,
          // Enforced inside the CAS on the bytes being written, so a stale
          // MetadataCache cannot sneak a moved node past the plan check.
          expectations: { relationKey: node.relationKey },
        });
      },
    });
    this._mfUs1ReportBatch(describeBatchOutcome(outcome));
    return outcome;
  }

  // ---- Extract / Flashcard ------------------------------------------------

  async extractClipboard() {
    await this._createExtract(true);
  }

  async extractSelection() {
    const active = this.app.workspace.getActiveFile();
    if (!active || active.extension !== 'md') {
      notifyUser('Extract Selection requires an open markdown source.');
      return;
    }
    const fm = getFm(this.app, active);
    if (fm?.type !== 'source') { notifyUser('Run from a source note.'); return; }
    const editor = getEditorForFile(this.app, active);
    const selection = editor?.getSelection?.() || '';
    if (!selection.trim()) { notifyUser('No text selected.'); return; }
    const from = editor.getCursor('from');
    const to = editor.getCursor('to');
    const selectedText = selection.trim();
    const created = await this._writeExtract(active, fm, selectedText);
    if (!created) return;
    if (editor.getRange(from, to).trim() !== selectedText) {
      notifyUser('Extract created, but the source changed before its passage could be highlighted.');
      return;
    }
    editor.replaceRange(excerptHighlightMarkup(editor.getRange(from, to)), from, to);
  }

  async _createExtract(fromClipboard) {
    // Same as newSource(): the extract writer handles Unified creation itself;
    // the scheduling host has no CREATE_EXTRACT route.
    return this._createExtractLegacy(fromClipboard);
  }

  async _createExtractLegacy(fromClipboard) {
    const r = await resolveSourceOrExtractFromActive(this.app, this.settings);
    if (!r) return;
    let clip = '';
    try { clip = (await navigator.clipboard.readText()).trim(); }
    catch (e) { notifyUser('Could not read clipboard.'); return; }
    if (!clip) { notifyUser('Clipboard empty.'); return; }
    await this._writeExtract(r.tfile, r.fm, clip);
  }

  async _writeExtract(sourceFile, fm, body) {
    const sourceTitle = sourceFile.basename;
    const safeSourceTitle = slugifyForFolder(sourceTitle) || 'Untitled';
    const extractsFolder = this.extractsFolder();
    await ensureFolder(this.app, extractsFolder);
    const priority = fm.priority ?? 50;
    const today = todayDateString(this.settings);
    const existing = filesInFolder(this.app, extractsFolder).filter(f =>
      f.extension === 'md' && f.basename.startsWith(safeSourceTitle + ' - Extract'));
    let n = existing.length + 1;
    let name = `${safeSourceTitle} - Extract ${n}`;
    while (this.app.vault.getAbstractFileByPath(`${extractsFolder}/${name}.md`)) {
      name = `${safeSourceTitle} - Extract ${++n}`;
    }
    const autoInterval = priorityToInterval(priority);

    const customStr = await askText(this.app, `First interval in days (blank for auto: ${autoInterval}d)`, '');
    if (customStr === null) return false;
    if (customStr.trim() && !/^[1-9]\d*$/.test(customStr.trim())) {
      notifyUser('Invalid interval — enter a positive whole number of days.'); return false;
    }
    const interval = customStr.trim() ? Number(customStr) : autoInterval;
    const nextReview = futureDateString(interval, this.settings);

    const content = `---
type: extract
source: ${JSON.stringify(`[[${sourceTitle}]]`)}
status: pending
priority: ${priority}
next_review: ${nextReview}
interval: ${interval}
a_factor: 2.0
review_count: 0
last_reviewed:
date_added: ${today}
tags:
  - incremental-reading
  - ir/extract
---

${body}
`;
    const path = `${extractsFolder}/${name}.md`;
    if (this.app.vault.getAbstractFileByPath(path)) {
      notifyUser(`Extract already exists at ${path}`); return false;
    }
    const mfCreation = await this._mfUs1CreateTopicFromHost({
      requestId: `extract:${path}`,
      kind: 'extract',
      priority,
      parentFile: sourceFile,
      path,
      content,
    });
    if (mfCreation.handled) {
      return mfCreation.outcome.status === 'applied' || mfCreation.outcome.status === 'duplicate';
    }
    await this.app.vault.create(path, content);
    const decayCap = Math.min(100, priority + 30);
    const newPri = Math.min(decayCap, priority + 1);
    if (newPri !== priority) {
      await this.app.fileManager.processFrontMatter(sourceFile, (fmw) => { fmw.priority = newPri; });
    }
    const bump = await this._bumpAFactor(sourceFile, fm, this.settings.scheduling.extract_bump);
    const bumpMsg = bump ? ` · a ${bump.from}→${bump.to}` : '';
    notifyUser(`Extract: ${name} · p${priority}→${newPri} · review +${interval}d (${nextReview})${bumpMsg}`);
    return true;
  }

  async flashcardClipboard() {
    this._dbg('flashcardClipboard start');
    const r = await resolveSourceOrExtractFromActive(this.app, this.settings);
    if (!r) return;
    const parentFile = r.tfile;
    const fm = r.fm;

    // Image clipboard branch: build image-based card with prompted answer.
    const imgClip = await readImageFromClipboard();
    if (imgClip) {
      return await this._flashcardFromImage(parentFile, fm, { imgClip });
    }

    let clip = '';
    try { clip = (await navigator.clipboard.readText()).trim(); }
    catch (e) { notifyUser('Could not read clipboard.'); return; }
    if (!clip) { notifyUser('Clipboard empty (no text or image).'); return; }
    this._dbg('flashcard: clip length', clip.length, 'inline-match', /^[^\n]+::[^\n]+$/.test(clip));

    const parentTitle = parentFile.basename;
    let cardFormat = null, questionText = null, answerText = null;

    const COLON = ':';
    const inlineRe = new RegExp(`^[^\\n]+${COLON}${COLON}[^\\n]+$`);
    if (inlineRe.test(clip) && !clip.includes('\n')) {
      const parts = clip.split(COLON + COLON);
      questionText = parts[0].trim();
      answerText = parts.slice(1).join(COLON + COLON).trim();
      cardFormat = 'basic';
    } else if (/\n\?\n/.test(clip)) {
      const parts = clip.split(/\n\?\n/);
      questionText = parts[0].trim();
      answerText = parts.slice(1).join('\n?\n').trim();
      cardFormat = 'basic';
    } else {
      cardFormat = await pickFromList(
        this.app,
        ['Cloze deletion (Wozniak rule 5 — recommended)',
         'Basic Q&A (question + hidden answer)',
         'Basic reversed (vocab pair)'],
        ['cloze', 'basic', 'reverse'],
        'Card format'
      );
      this._dbg('flashcard: cardFormat =', JSON.stringify(cardFormat));
      if (!cardFormat) return;
      if (cardFormat === 'cloze') {
        this._dbg('flashcard: about to open cloze keyword prompt');
        const kw = await askText(this.app, 'Word(s) to cloze (comma-separated; empty = manual edit)', '');
        this._dbg('flashcard: kw returned =', JSON.stringify(kw));
        if (kw === null) return;
        let text = clip;
        const keywords = kw.split(',').map(w => w.trim()).filter(Boolean);
        const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (keywords.length) {
          const missing = [];
          for (const w of keywords) {
            const re = new RegExp(`\\b${escape(w)}\\b`);
            if (!re.test(text)) { missing.push(w); continue; }
            text = text.replace(re, `==${w}==`);
          }
          if (missing.length === keywords.length) {
            const edited = await askText(this.app, 'Edit text — wrap word(s) with ==marks==', clip);
            if (!edited) return;
            text = edited;
          }
        } else {
          const edited = await askText(this.app, 'Edit text — wrap word(s) with ==marks==', clip);
          if (!edited) return;
          text = edited;
        }
        if (!new RegExp(HL_CLOZE_SRC).test(text)) { notifyUser('No ==marks== — aborted.'); return; }
        questionText = text;
      } else {
        answerText = await askText(this.app, 'Answer (rule 4: keep it short)', '');
        if (!answerText || !answerText.trim()) return;
        questionText = clip.replace(/\n+/g, ' ');
        answerText = answerText.trim();
      }
    }

    if (cardFormat !== 'cloze') {
      const prefix = await askText(this.app, "Context label (optional, e.g. 'bioch:' — rule 16)", '');
      if (prefix === null) return;
      if (prefix.trim()) {
        const pfx = prefix.trim().replace(/:?\s*$/, ':');
        questionText = `${pfx} ${questionText}`;
      }
    }

    const created = await this._createSpacedRepetitionCard(parentFile, {
      format: cardFormat,
      question: questionText,
      answer: answerText,
    });
    const kind = cardFormat === 'reverse' ? 'Bidirectional card' : (cardFormat === 'cloze' ? 'Cloze card' : 'Card');
    notifyUser(`${kind} created for Spaced Repetition: ${created.name}`);
  }

  // Build a basic image-based flashcard (image is the question, user supplies
  // text answer). Image saved into the parent's attachment folder, embedded
  // via vault-relative wikilink. Pass either { imgClip } (binary from clipboard)
  // or { vaultPath } (existing image already in vault). skipCaption=true omits
  // the caption prompt — used for the pure "name this image" flashcard type.
  async _flashcardFromImage(parentFile, fm, { imgClip, vaultPath, skipCaption } = {}) {
    const parentTitle = parentFile.basename;

    let imgPath;
    if (imgClip) {
      const ext = imgClip.mime === 'image/jpeg' ? 'jpg'
        : (imgClip.mime === 'image/webp' ? 'webp' : 'png');
      const attachDir = `${this.attachmentsFolder()}/${slugifyForFolder(parentTitle)}`;
      await ensureFolder(this.app, attachDir);
      const hash = await shortHashOfBytes(imgClip.bytes);
      imgPath = `${attachDir}/img-${hash}.${ext}`;
      if (!this.app.vault.getAbstractFileByPath(imgPath)) {
        await this.app.vault.createBinary(imgPath, imgClip.bytes);
      }
    } else if (vaultPath) {
      imgPath = vaultPath;
    } else {
      notifyUser('No image provided.');
      return;
    }

    let caption = '';
    if (!skipCaption) {
      caption = await askText(this.app, 'Question caption (optional, shown above image)', '');
      if (caption === null) return;
    }
    const answer = await askText(this.app, 'Answer — name what this is', '');
    if (answer === null || !answer.trim()) { notifyUser('Answer required.'); return; }

    const questionText = caption && caption.trim()
      ? `${caption.trim()}\n![[${imgPath}]]`
      : `![[${imgPath}]]`;
    const answerText = answer.trim();
    const created = await this._createSpacedRepetitionCard(parentFile, {
      format: 'basic',
      question: questionText,
      answer: answerText,
    });
    notifyUser(`Image card created for Spaced Repetition: ${created.name}`);
  }

  // "Name this image" flashcard: image is the only thing on the front,
  // user types the name on the back. Pulls image from clipboard if present,
  // otherwise picks from the parent's embedded images or attachment folder.
  async flashcardImageName() {
    const r = await resolveSourceOrExtractFromActive(this.app, this.settings);
    if (!r) return;

    const imgClip = await readImageFromClipboard();
    if (imgClip) {
      return await this._flashcardFromImage(r.tfile, r.fm, { imgClip, skipCaption: true });
    }

    const fileContent = await this.app.vault.read(r.tfile);
    const linkRe = /!\[\[([^\]|#]+\.(?:png|jpe?g|webp|gif))(?:[#|][^\]]*)?\]\]/gi;
    const linked = Array.from(fileContent.matchAll(linkRe)).map(m => m[1].trim());

    const parentBase = (r.fm.type === 'source')
      ? r.tfile.basename
      : (() => {
          const link = String(r.fm.source || '').match(/\[\[([^\]|#]+)/);
          return link ? link[1] : r.tfile.basename;
        })();
    const attachDir = `${this.attachmentsFolder()}/${slugifyForFolder(parentBase)}`;
    const folderFiles = filesInFolder(this.app, attachDir).filter(f =>
      f.path.startsWith(attachDir + '/') && /\.(png|jpe?g|webp|gif)$/i.test(f.name));

    const candidates = new Map();
    for (const path of linked) {
      const tf = this.app.vault.getAbstractFileByPath(path)
        || this.app.metadataCache.getFirstLinkpathDest(path, r.tfile.path);
      if (tf) candidates.set(tf.path, tf);
    }
    for (const f of folderFiles) candidates.set(f.path, f);

    const list = Array.from(candidates.values());
    if (list.length === 0) {
      notifyUser('No image on clipboard and no images linked to this note.');
      return;
    }

    const picked = list.length === 1
      ? list[0]
      : await pickFuzzy(this.app, list, f => f.path, 'Pick image to name');
    if (!picked) return;

    return await this._flashcardFromImage(r.tfile, r.fm, { vaultPath: picked.path, skipCaption: true });
  }

  // ---- Image extract / Occlusion (visual learning) -----------------------

  async imageExtractClipboard() {
    const r = await resolveSourceOrExtractFromActive(this.app, this.settings);
    if (!r) return;

    const sourceFolder = slugifyForFolder(r.tfile.basename);
    const attachDir = `${this.attachmentsFolder()}/${sourceFolder}`;

    // Two clipboard formats supported:
    //   1. binary image (e.g. screen-capture, Preview.app copy)
    //   2. text containing ![[<image-in-vault>]] (PDF++ auto-copy after
    //      rectangular selection on a PDF). PDF++ writes the image to its
    //      configured attachment folder and copies the embed link.
    let bytes = null, ext = null;

    const img = await readImageFromClipboard();
    if (img) {
      bytes = img.bytes;
      ext = img.mime === 'image/jpeg' ? 'jpg' : (img.mime === 'image/webp' ? 'webp' : 'png');
    } else {
      let clipText = '';
      try { clipText = (await navigator.clipboard.readText()).trim(); } catch (e) { /* no perm */ }
      const wikilinkMatch = clipText.match(/!\[\[([^\]|#]+\.(?:png|jpe?g|webp|gif))(?:[#|][^\]]*)?\]\]/i);
      const mdLinkMatch = clipText.match(/!\[[^\]]*\]\(([^)]+\.(?:png|jpe?g|webp|gif))\)/i);
      const linkPath = wikilinkMatch?.[1] || mdLinkMatch?.[1] || null;
      if (!linkPath) {
        notifyUser('No image on clipboard. With PDF++: enable "Rectangular selection" + "Auto-copy", drag rect, then run this command.');
        return;
      }
      const sourceTf = this.app.vault.getAbstractFileByPath(linkPath)
        || this.app.metadataCache.getFirstLinkpathDest(linkPath, r.tfile.path);
      if (!sourceTf) { notifyUser(`Image not found in vault: ${linkPath}`); return; }
      bytes = await this.app.vault.readBinary(sourceTf);
      ext = (sourceTf.extension || 'png').toLowerCase();
      if (ext === 'jpeg') ext = 'jpg';
    }

    await ensureFolder(this.app, attachDir);
    const hash = await shortHashOfBytes(bytes);
    const imgPath = `${attachDir}/img-${hash}.${ext}`;

    if (!this.app.vault.getAbstractFileByPath(imgPath)) {
      await this.app.vault.createBinary(imgPath, bytes);
    }

    const caption = await askText(this.app, 'Caption (optional, used as extract body)', '');
    if (caption === null) return;
    const body = caption.trim()
      ? `![[${imgPath}]]\n\n${caption.trim()}`
      : `![[${imgPath}]]`;

    await this._writeExtract(r.tfile, r.fm, body);
  }

  async occlusionCreate() {
    const r = await resolveSourceOrExtractFromActive(this.app, this.settings);
    if (!r) return;

    const fileContent = await this.app.vault.read(r.tfile);
    const linkRe = /!\[\[([^\]|#]+\.(?:png|jpg|jpeg|webp|gif))(?:[#|][^\]]*)?\]\]/gi;
    const linked = [];
    let m;
    while ((m = linkRe.exec(fileContent))) linked.push(m[1].trim());

    let imgVaultPath = null;
    if (linked.length === 1) {
      imgVaultPath = linked[0];
    } else if (linked.length > 1) {
      imgVaultPath = await pickFromList(this.app, linked, linked, 'Pick image to occlude');
      if (!imgVaultPath) return;
    } else {
      const parentBase = (r.fm.type === 'source')
        ? r.tfile.basename
        : (() => {
            const link = String(r.fm.source || '').match(/\[\[([^\]|#]+)/);
            return link ? link[1] : r.tfile.basename;
          })();
      const dir = `${this.attachmentsFolder()}/${slugifyForFolder(parentBase)}`;
      const folder = this.app.vault.getAbstractFileByPath(dir);
      if (!folder) {
        notifyUser('No images for this source. Use Image-extract (Mod+Shift+K) first or embed an image.');
        return;
      }
      const files = filesInFolder(this.app, dir).filter(f =>
        f.path.startsWith(dir + '/') && /\.(png|jpe?g|webp|gif)$/i.test(f.name));
      if (files.length === 0) { notifyUser('No images in attachment folder.'); return; }
      const picked = await pickFuzzy(this.app, files, f => f.name, 'Pick image');
      if (!picked) return;
      imgVaultPath = picked.path;
    }

    const tf = this.app.vault.getAbstractFileByPath(imgVaultPath)
      || this.app.metadataCache.getFirstLinkpathDest(imgVaultPath, r.tfile.path);
    if (!tf) { notifyUser(`Image not found: ${imgVaultPath}`); return; }
    const resolvedPath = tf.path;
    const src = this.app.vault.adapter.getResourcePath(resolvedPath);

    const result = await askOcclusion(this.app, src);
    if (!result) return;

    const cardSpecs = generateCardsFromRects(result.rects, result.mode);
    if (!cardSpecs || cardSpecs.length === 0) { notifyUser('No cards generated.'); return; }

    let written = 0;

    const yamlRects = result.rects
      .map(rect => {
        const base = `x: ${round4(rect.x)}, y: ${round4(rect.y)}, w: ${round4(rect.w)}, h: ${round4(rect.h)}`;
        const label = rect.label ? `, label: "${String(rect.label).replace(/"/g, '\\"')}"` : '';
        return `  - {${base}${label}}`;
      })
      .join('\n');

    for (const spec of cardSpecs) {
      const question = '```ir-occlusion\n' +
        `image: ${JSON.stringify(resolvedPath)}\n` +
        `mode: ${result.mode}\n` +
        `question_index: ${spec.questionIndex}\n` +
        'rects:\n' + yamlRects + '\n' +
        '```\n';
      await this._createSpacedRepetitionCard(r.tfile, {
        format: 'occlusion',
        question,
        answer: `![[${resolvedPath}]]`,
        extraFrontmatter: [
          `occlusion_image: ${JSON.stringify(resolvedPath)}`,
          `occlusion_mode: ${result.mode}`,
          `occlusion_question_index: ${spec.questionIndex}`,
        ],
      });
      written++;
    }

    notifyUser(`Occlusion: ${written} Spaced Repetition card(s) from ${result.rects.length} rect(s)`);
  }

  // ---- New source / Import clipping --------------------------------------

  async newSource() {
    // Creation prompts for its own input and the writer below already routes the
    // write through the MF-US-1 creation gateway. Going through the scheduling
    // host gate first made "New source" a silent no-op in Unified mode.
    return this._newSourceLegacy();
  }

  async _newSourceLegacy() {
    const title = await askText(this.app, 'Source title', '');
    if (!title) return;
    const sourceType = await pickFromList(
      this.app,
      ['Book', 'Article', 'PDF', 'YouTube video', 'Local video file'],
      ['book', 'article', 'pdf', 'youtube', 'video'],
      'Source type'
    );
    if (!sourceType) return;
    const priStr = await askText(this.app, 'Priority (1-100, 1=highest)', '50');
    if (priStr === null) return;
    if (!/^\d+$/.test(priStr.trim())) {
      notifyUser('Invalid priority — enter an integer from 1 to 100.'); return;
    }
    const pNum = Number(priStr);
    if (!Number.isInteger(pNum) || pNum < 1 || pNum > 100) {
      notifyUser('Invalid priority — enter an integer from 1 to 100.'); return;
    }

    const today = todayDateString(this.settings);
    const interval = priorityToInterval(pNum);
    const nextReview = futureDateString(interval, this.settings);

    let pdf_path = null, total_pages = null, read_point = null, source_url = null;
    let video_id = null, video_url = null, video_path = null, author = null;
    let read_point_seconds = null, total_seconds = null;

    if (sourceType === 'book' || sourceType === 'pdf') {
      // Prefer choosing a PDF from the vault; fall back to a manual path when the
      // vault has none (or the picker is cancelled).
      // Only the configured attachments folder is scanned (the release policy
      // forbids enumerating the whole vault); other PDFs can be typed manually.
      const vaultPdfs = filesInFolder(this.app, this.attachmentsFolder())
        .filter(f => f.extension === 'pdf')
        .sort((a, b) => a.path.localeCompare(b.path));
      let chosenPath = null;
      if (vaultPdfs.length) {
        const picked = await pickFuzzy(this.app, vaultPdfs, f => f.path, '选择附件文件夹中的 PDF（取消可手动输入其他路径）');
        if (picked) chosenPath = picked.path;
      }
      if (!chosenPath) {
        const manual = await askText(this.app, 'PDF 路径（Vault 相对或绝对路径，可留空）', '');
        if (manual === null) return;
        chosenPath = manual.trim() ? manual.replace(/^['"]|['"]$/g, '') : null;
      }
      pdf_path = chosenPath;
      const pages = await askText(this.app, 'Total pages', '');
      if (pages === null) return;
      if (pages.trim() && !/^[1-9]\d*$/.test(pages.trim())) {
        notifyUser('Invalid total pages — enter a positive integer.'); return;
      }
      total_pages = pages.trim() ? Number(pages) : null;
      read_point = 1;
    } else if (sourceType === 'article') {
      source_url = (await askText(this.app, 'Source URL (optional)', '')) || null;
    } else if (sourceType === 'youtube') {
      video_url = await askText(this.app, 'YouTube URL', '');
      if (!video_url) { notifyUser('YouTube URL required.'); return; }
      const m = video_url.match(/(?:youtu\.be\/|v=|embed\/)([\w-]{11})/);
      if (!m) { notifyUser('Bad YouTube URL.'); return; }
      video_id = m[1];
      author = (await askText(this.app, 'Author / channel (optional)', '')) || null;
      const dur = await askText(this.app, 'Total duration mm:ss or hh:mm:ss (optional)', '');
      if (dur === null) return;
      total_seconds = parseTimeInput(dur);
      if (dur.trim() && total_seconds == null) { notifyUser('Invalid duration — use mm:ss or hh:mm:ss.'); return; }
      read_point_seconds = 0;
    } else if (sourceType === 'video') {
      const videosFolder = `${this.sourcesFolder()}/Videos`;
      const videos = filesInFolder(this.app, videosFolder)
        .filter(f => f.path.startsWith(videosFolder + '/') && /\.(mp4|webm|mov|mkv)$/i.test(f.name))
        .sort((a, b) => a.name.localeCompare(b.name));
      if (videos.length === 0) {
        notifyUser(`Drop a video into ${videosFolder}/ first.`); return;
      }
      const picked = await pickFuzzy(this.app, videos, v => v.name, 'Pick a video file');
      if (!picked) return;
      video_path = picked.path;
      author = (await askText(this.app, 'Author (optional)', '')) || null;
      const dur = await askText(this.app, 'Total duration mm:ss or hh:mm:ss (optional)', '');
      if (dur === null) return;
      total_seconds = parseTimeInput(dur);
      if (dur.trim() && total_seconds == null) { notifyUser('Invalid duration — use mm:ss or hh:mm:ss.'); return; }
      read_point_seconds = 0;
    }

    const holdInInbox = await confirmDialog(this.app, 'Hold in inbox? (Otherwise enters queue on schedule.)');
    const status = holdInInbox ? 'inbox' : 'active';

    const aFactorInit = round4(initialAFactor(this.settings, { total_pages, total_seconds }));
    const fmLines = [
      '---',
      'type: source',
      `source_type: ${sourceType}`,
      `status: ${status}`,
      `priority: ${pNum}`,
      `next_review: ${nextReview}`,
      `interval: ${interval}`,
      `a_factor: ${aFactorInit}`,
      'review_count: 0',
      'last_reviewed:',
    ];
    if (read_point !== null)         fmLines.push(`read_point: ${read_point}`);
    if (total_pages !== null)        fmLines.push(`total_pages: ${total_pages}`);
    if (pdf_path)                    fmLines.push(`pdf_path: ${JSON.stringify(pdf_path)}`);
    if (source_url)                  fmLines.push(`source_url: ${JSON.stringify(source_url)}`);
    if (video_url)                   fmLines.push(`video_url: ${JSON.stringify(video_url)}`);
    if (video_id)                    fmLines.push(`video_id: ${JSON.stringify(video_id)}`);
    if (video_path)                  fmLines.push(`video_path: ${JSON.stringify(video_path)}`);
    if (read_point_seconds !== null) fmLines.push(`read_point_seconds: ${read_point_seconds}`);
    if (total_seconds !== null)      fmLines.push(`total_seconds: ${total_seconds}`);
    if (author)                      fmLines.push(`author: ${JSON.stringify(author)}`);
    fmLines.push(`date_added: ${today}`);
    fmLines.push('tags:');
    fmLines.push('  - incremental-reading');
    fmLines.push('  - ir/source');
    fmLines.push('---');

    let body = `\n# ${title}\n\n`;
    if (sourceType === 'book' || sourceType === 'pdf') {
      body += `> [!tip] 打开 PDF\n> 用 Obsidian 原生 PDF 阅读器打开此文件；MemoFlow 操作条会自动出现，可直接剪贴摘录。\n\n`;
    } else if (sourceType === 'youtube') {
      body += `<iframe width="640" height="360" src="https://www.youtube.com/embed/${video_id}?start=${read_point_seconds}" frameborder="0" allowfullscreen></iframe>\n\n`;
    } else if (sourceType === 'video') {
      body += `![[${video_path}]]\n\n`;
    }
    body += `## Reading Notes\n\n\n## Extracts\n\n`;

    const safeTitle = slugifyForFolder(title);
    if (!safeTitle) { notifyUser('Source title does not contain a valid filename.'); return; }
    const sourcesFolder = this.sourcesFolder();
    await ensureFolder(this.app, sourcesFolder);
    const path = `${sourcesFolder}/${safeTitle}.md`;
    if (this.app.vault.getAbstractFileByPath(path)) {
      notifyUser(`Already exists: ${path}`); return;
    }
    const sourceContent = fmLines.join('\n') + body;
    const mfCreation = await this._mfUs1CreateTopicFromHost({
      requestId: `source:${path}`,
      kind: 'source',
      priority: pNum,
      path,
      content: sourceContent,
    });
    if (mfCreation.handled) {
      const status = mfCreation.outcome && mfCreation.outcome.status;
      if (status === 'applied' || status === 'duplicate') {
        const created = this.app.vault.getAbstractFileByPath(path);
        if (created) await this.app.workspace.getLeaf(false).openFile(created);
      } else {
        console.error('[MemoFlow] source creation failed', mfCreation.outcome);
        notifyUser(`创建来源失败：${(mfCreation.outcome && mfCreation.outcome.reason) || status || '未知错误'}。详情见控制台。`);
      }
      return;
    }
    const f = await this.app.vault.create(path, sourceContent);
    await this.app.workspace.getLeaf(false).openFile(f);
    notifyUser(`Created ${title} (${status}) a=${aFactorInit}`);
  }

  async importClipping() {
    if (this._mfUs1EffectiveMode() === 'unified') {
      notifyUser('Unified 下不隐式接管已有笔记。请先使用「Migration preview / 迁移」。', 10000);
      return { status: 'blocked', reason: 'E_IMPORT_IS_IDENTITY_MIGRATION' };
    }
    if (this._mfUs1GuardLegacyWrite('导入剪藏')) return null;
    const active = this.app.workspace.getActiveFile();
    if (!active || active.extension !== 'md') {
      notifyUser('Open a clipper note first.'); return;
    }
    const existing = getFm(this.app, active);
    if (existing?.type === 'source') { notifyUser('Already an incremental reading source.'); return; }

    const priStr = await askText(this.app, 'Priority (1-100, 1=highest)', '50');
    if (priStr === null) return;
    if (!/^\d+$/.test(priStr.trim())) { notifyUser('Invalid priority.'); return; }
    const p = Number(priStr);
    if (!Number.isInteger(p) || p < 1 || p > 100) { notifyUser('Invalid priority.'); return; }

    const today = todayDateString(this.settings);
    const interval = priorityToInterval(p);
    const nextReview = futureDateString(interval, this.settings);
    const hold = await confirmDialog(this.app, 'Hold in inbox? (Otherwise active.)');
    const initialStatus = hold ? 'inbox' : 'active';

    const aFactorInit = round4(initialAFactor(this.settings, {
      total_pages: Number(existing?.total_pages) || null,
      total_seconds: Number(existing?.total_seconds) || null,
    }));

    const sourcesFolder = this.sourcesFolder();
    await ensureFolder(this.app, sourcesFolder);
    const baseName = slugifyForFolder(active.basename) || 'Untitled';
    let newPath = `${sourcesFolder}/${baseName}.md`;
    let suffix = 2;
    while (active.path !== newPath && this.app.vault.getAbstractFileByPath(newPath)) {
      newPath = `${sourcesFolder}/${baseName} ${suffix++}.md`;
    }
    if (active.path !== newPath) await this.app.fileManager.renameFile(active, newPath);

    await this.app.fileManager.processFrontMatter(active, (fm) => {
      fm.type = 'source';
      fm.source_type = 'article';
      fm.status = initialStatus;
      fm.priority = p;
      fm.next_review = nextReview;
      fm.interval = interval;
      fm.a_factor = aFactorInit;
      fm.review_count = 0;
      fm.last_reviewed = null;
      fm.read_point = null;
      fm.total_pages = null;
      fm.sioyek_path = null;
      fm.pdf_path = null;
      for (const k of ['ease', 'stability', 'difficulty', 'last_grade', 'last_retrievability']) {
        if (fm[k] !== undefined) delete fm[k];
      }
      if (!fm.source_url && fm.source) fm.source_url = fm.source;
      fm.date_added = today;
      if (typeof fm.tags === 'string') fm.tags = fm.tags.split(/[\s,]+/).filter(Boolean);
      if (!Array.isArray(fm.tags)) fm.tags = [];
      if (!fm.tags.includes('incremental-reading')) fm.tags.push('incremental-reading');
      if (!fm.tags.includes('ir/source')) fm.tags.push('ir/source');
    });

    notifyUser(`Imported (${initialStatus}) · p${p} · review +${interval}d`);
  }

  // ---- Navigation --------------------------------------------------------

  async openDashboard(section = null) {
    let leaf = this.app.workspace.getLeavesOfType(MAIN_DASHBOARD_VIEW_TYPE)[0];
    if (!leaf) {
      leaf = this.app.workspace.getLeaf('tab');
      await leaf.setViewState({ type: MAIN_DASHBOARD_VIEW_TYPE, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
    if (section === 'stats' && leaf.view instanceof MainDashboardView) {
      leaf.view.scrollToStatsOnRender = true;
      await leaf.view.render();
    }
  }

  // Resolve an Extract parent/source link without allowing ambiguity to
  // silently pick a file. Path links are matched by path; bare links require
  // a unique basename. This helper is read-only.
  _resolveExtractNavigationTarget(active, link) {
    const raw = treeCore.linkTargetName(link);
    if (!raw) return { error: 'INVALID' };
    const pages = this.getIRRows().map(row => ({ tfile: row.tfile, fm: row.fm }));
    if (!pages.some(page => page.tfile.path === active.path)) {
      pages.push({ tfile: active, fm: getFm(this.app, active) });
    }
    const normalize = value => {
      let name = String(value || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '').toLowerCase();
      if (name.endsWith('.md')) name = name.slice(0, -3);
      return name;
    };
    const normalized = normalize(raw);
    const matches = normalized.includes('/')
      ? pages.filter(page => normalize(page.tfile.path) === normalized)
      : pages.filter(page => page.tfile.basename.toLowerCase() === normalized);
    if (matches.length === 0) return { error: 'MISSING' };
    if (matches.length > 1) return { error: 'AMBIGUOUS' };
    if (matches[0].tfile.path === active.path) return { error: 'SELF' };
    return { target: matches[0].tfile };
  }

  async openParent() {
    const active = this.app.workspace.getActiveFile();
    if (!active) { notifyUser('No active file.'); return; }
    const fm = getFm(this.app, active);
    if (!fm) { notifyUser('No frontmatter.'); return; }
    if (fm.type !== 'source' && fm.type !== 'extract' && fm.type !== 'card') {
      notifyUser('Not an incremental reading element.'); return;
    }

    let parent = null;
    if (fm.type === 'extract') {
      if (fm.tree_root === true) {
        notifyUser('Tree root: no parent navigation.');
        return;
      }
      const hasParent = Object.prototype.hasOwnProperty.call(fm, 'parent');
      const link = hasParent ? fm.parent : fm.source;
      if (!hasParent && !link) { notifyUser('No parent link.'); return; }
      const resolved = this._resolveExtractNavigationTarget(active, link);
      if (resolved.error) {
        const label = hasParent ? 'Parent' : 'Source';
        const message = resolved.error === 'AMBIGUOUS'
          ? `${label} link is ambiguous; refusing to guess.`
          : resolved.error === 'SELF'
            ? `${label} points to the current note; refusing to navigate.`
            : hasParent
              ? 'Parent field is invalid, empty, or missing its target; not falling back to source.'
              : 'Source link is invalid or missing its target.';
        notifyUser(message);
        return;
      }
      parent = resolved.target;
    } else {
      const parentName = fm.type === 'card' ? linkTarget(fm.source) : linkTarget(fm.parent);
      if (!parentName) { notifyUser('No parent link.'); return; }
      parent = this.app.metadataCache.getFirstLinkpathDest(parentName, active.path);
      if (!parent) { notifyUser(`Parent "${parentName}" not found.`); return; }
      if (parent.path === active.path) { notifyUser('Parent points to the current note; refusing to navigate.'); return; }
    }

    await this.app.workspace.getLeaf(false).openFile(parent);
    notifyUser(`↑ ${parent.basename}`);
  }

  async openPdf() {
    const r = await resolveSourceFromActive(this.app, this.settings);
    if (!r) return;
    const fm = r.fm;
    const configured = fm.pdf_vault_path || fm.pdf_path || fm.sioyek_path;
    if (!configured) { notifyUser('No pdf_path or pdf_vault_path is set.'); return; }
    const rawPath = String(configured);
    const ext = (rawPath.split('.').pop() || '').toLowerCase();
    if (ext === 'epub') { notifyUser('Epub not supported by Obsidian viewer.'); return; }
    if (ext !== 'pdf') { notifyUser(`Unsupported extension .${ext}`); return; }
    const vaultBase = vaultAbsPath(this.app, '');
    const rel = rawPath.startsWith(vaultBase) ? rawPath.slice(vaultBase.length) : rawPath.replace(/^\/+/, '');
    const vaultFile = this.app.vault.getAbstractFileByPath(rel);
    let url;
    if (vaultFile instanceof TFile) url = this.app.vault.getResourcePath(vaultFile);
    else {
      const absolute = rawPath.startsWith('/') ? rawPath : vaultAbsPath(this.app, rawPath);
      const fs = require('fs');
      if (!fs.existsSync(absolute)) { notifyUser(`PDF not found at ${rawPath}`); return; }
      url = require('url').pathToFileURL(absolute).href;
    }
    const ps = Number(fm.page_start) || null, pe = Number(fm.page_end) || null, rp = Number(fm.read_point) || null;
    let page = (rp && ps && pe) ? Math.max(ps, Math.min(rp, pe)) : (rp || ps || 1);
    const leaf = this.app.workspace.getLeaf('tab');
    await leaf.setViewState({ type: PDF_VIEW_TYPE, active: true, state: { url, page, title: r.tfile.basename, sourcePath: r.tfile.path } });
    this.app.workspace.revealLeaf(leaf);
  }

  async toggleReadPoint() {
    const active = this.app.workspace.getActiveFile();
    if (!active || active.extension !== 'md') { notifyUser('Open a markdown source.'); return; }
    const fm = getFm(this.app, active);
    if (!fm || fm.type !== 'source') { notifyUser('Not an incremental reading source.'); return; }
    if (fm.total_pages || fm.pdf_path || fm.pdf_vault_path || fm.sioyek_path) {
      notifyUser('PDF 来源——请用 Obsidian 原生 PDF 阅读器打开。'); return;
    }
    const editor = getEditorForFile(this.app, active);
    const cursor = editor?.getCursor?.();
    if (!editor || !cursor) { notifyUser('No editor cursor.'); return; }
    const content = editor.getValue();
    READ_POINT_RE.lastIndex = 0;
    const hasMarker = READ_POINT_RE.test(content);

    let action;
    if (hasMarker) {
      action = await pickFromList(
        this.app,
        [`Move 📍 to line ${cursor.line + 1}`, 'Clear 📍 marker'],
        ['move', 'clear'],
        '📍 already set'
      );
    } else {
      action = await pickFromList(
        this.app, [`Set 📍 at line ${cursor.line + 1}`], ['set'], '📍 marker'
      );
    }
    if (!action) return;
    await this.app.vault.process(active, (text) => {
      let stripped = text;
      const ms = [...text.matchAll(READ_POINT_RE)];
      for (const m of ms.reverse()) {
        stripped = stripped.slice(0, m.index) + stripped.slice(m.index + m[0].length);
      }
      if (action === 'clear') return stripped;
      const fmEnd = frontmatterEndOffset(stripped);
      const lines = stripped.split('\n');
      let insertAt = 0;
      for (let i = 0; i < cursor.line; i++) insertAt += lines[i].length + 1;
      if (insertAt < fmEnd) insertAt = fmEnd;
      return stripped.slice(0, insertAt) + READ_POINT_MARKER + stripped.slice(insertAt);
    });
    await this.app.fileManager.processFrontMatter(active, (next) => {
      if (action === 'clear') delete next.read_point_line;
      else next.read_point_line = cursor.line + 1;
    });
    notifyUser(action === 'clear' ? '📍 cleared.' : `📍 ${action} at line ${cursor.line + 1}`);
  }

  async jumpToReadPoint({ silent = false } = {}) {
    const active = this.app.workspace.getActiveFile();
    if (!active || active.extension !== 'md') { if (!silent) notifyUser('Not a markdown source.'); return; }
    const fm = getFm(this.app, active);
    if (!fm || fm.type !== 'source') { if (!silent) notifyUser('Not an incremental reading source.'); return; }
    if (fm.total_pages || fm.pdf_path || fm.pdf_vault_path || fm.sioyek_path) {
      if (!silent) notifyUser('PDF——请用 Obsidian 原生 PDF 阅读器打开。'); return;
    }
    const openEditor = getEditorForFile(this.app, active);
    let line = Math.max(0, (Number(fm.read_point_line) || 0) - 1);
    let ch = 0;
    if (!fm.read_point_line) {
      const content = openEditor?.getValue?.() ?? await this.app.vault.cachedRead(active);
      const m = content.match(/(?:📍\s*)?<!--ir-readpoint-->/);
      if (!m) { if (!silent) notifyUser('No 📍 read-point.'); return; }
      const before = content.slice(0, m.index);
      line = (before.match(/\n/g) || []).length;
      ch = m.index - (before.lastIndexOf('\n') + 1);
    }
    let leaf = this.app.workspace.getLeavesOfType('markdown').find(l => l.view?.file?.path === active.path);
    if (!leaf) {
      leaf = this.app.workspace.getLeaf(false);
      await leaf.openFile(active);
    }
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    const editor = leaf.view?.editor;
    if (editor) {
      editor.setCursor({ line, ch });
      editor.scrollIntoView({ from: { line, ch }, to: { line, ch } }, true);
      if (!silent) notifyUser(`Jumped to 📍 (line ${line + 1})`);
    } else if (!silent) notifyUser('Editor not available.');
  }

  // ---- Stats -------------------------------------------------------------

  async stats() {
    await this.openDashboard('stats');
  }

  async performanceDiagnostics() {
    const now = () => window.performance?.now?.() ?? Date.now();
    let started = now();
    const files = getAllIRFiles(this.app, this.settings);
    const scanMs = now() - started;

    started = now();
    const rows = files.map(tfile => ({ tfile, fm: getFm(this.app, tfile) })).filter(row => row.fm);
    for (const row of rows) irViewSignature(this.app, row.tfile);
    const metadataMs = now() - started;

    started = now();
    treeCore.buildTreeIndex(rows
      .filter(row => ['category', 'source', 'extract', 'card'].includes(row.fm.type))
      .map(row => ({ path: row.tfile.path, basename: row.tfile.basename, fm: row.fm, tfile: row.tfile })));
    const treeMs = now() - started;

    this.duePoolCache = null;
    this.cardDueCache.clear();
    started = now();
    const due = await this.buildDuePool({ skipCurrent: false });
    const dueMs = now() - started;
    const cards = rows.filter(row => row.fm.type === 'card').length;
    const result = {
      files: files.length,
      cards,
      due: due.length,
      folder_scan_ms: Math.round(scanMs * 10) / 10,
      metadata_ms: Math.round(metadataMs * 10) / 10,
      tree_index_ms: Math.round(treeMs * 10) / 10,
      due_pool_ms: Math.round(dueMs * 10) / 10,
    };
    console.info('[Incremental Reading Toolkit] performance diagnostics', result);
    notifyUser([
      `IR diagnostics · ${result.files} files (${result.cards} cards)`,
      `Folder scan ${result.folder_scan_ms}ms · metadata ${result.metadata_ms}ms`,
      `Tree index ${result.tree_index_ms}ms · due pool ${result.due_pool_ms}ms`,
      'Full details were written to the developer console.',
    ].join('\n'), 15000);
    return result;
  }

  // ---- Splits ------------------------------------------------------------

  async splitArticle() {
    const unified = this._mfUs1EffectiveMode() === 'unified';
    if (!unified && this._mfUs1GuardLegacyWrite('拆分文章')) return null;
    const active = this.app.workspace.getActiveFile();
    if (!active || active.extension !== 'md') { notifyUser('Open a source note.'); return; }
    const fm = getFm(this.app, active);
    if (!fm || fm.type !== 'source') { notifyUser('Not a source.'); return; }
    if (fm.source_type !== 'article') { notifyUser('Articles only — books use Split Book.'); return; }
    if (fm.status === 'container') { notifyUser('Already split.'); return; }
    if (unified && (typeof fm.mf_id !== 'string' || !fm.mf_id)) {
      notifyUser('Unified：该来源尚未迁移（缺少 mf_id），请先执行迁移。', 9000);
      return null;
    }

    const content = await this.app.vault.read(active);
    const fmEnd = content.indexOf('\n---', 3);
    const body = fmEnd !== -1 ? content.slice(fmEnd + 4) : content;
    const headings = [...body.matchAll(/^## (.+)$/gm)].map(m => ({ title: m[1].trim(), index: m.index }));
    if (headings.length === 0) { notifyUser('No H2 headings found.'); return; }

    const confirmed = await askLong(this.app,
      'Headings to split on (delete lines to skip)',
      headings.map(h => h.title).join('\n'));
    if (!confirmed || confirmed.trim() === '') return;
    const titles = new Set(confirmed.split('\n').map(s => s.trim()).filter(Boolean));
    const selected = headings.filter(h => titles.has(h.title));
    if (selected.length === 0) return;

    const today = todayDateString(this.settings);
    const parentTitle = active.basename;
    const priority = fm.priority ?? 50;
    const baseInterval = priorityToInterval(priority);
    const folder = active.parent.path;
    const links = [];
    const failures = [];

    for (let i = 0; i < selected.length; i++) {
      const h = selected[i];
      const next = headings[headings.indexOf(h) + 1];
      const sectionBody = body.slice(h.index, next ? next.index : body.length).trimEnd();
      const interval = baseInterval + i;
      const nextReview = futureDateString(interval, this.settings);
      const noteTitle = slugifyForFolder(`${parentTitle} - ${h.title}`) || `${parentTitle} - Section ${i + 1}`;
      const noteContent = `---
type: source
source_type: article
status: active
parent: ${JSON.stringify(`[[${parentTitle}]]`)}
priority: ${priority}
next_review: ${nextReview}
interval: ${interval}
a_factor: 2.0
review_count: 0
last_reviewed:
date_added: ${today}
tags:
  - incremental-reading
  - ir/source
  - ir/sub-topic
---

${sectionBody}
`;
      const p = `${folder}/${noteTitle}.md`;
      const requestId = `split-article:${active.path}:${h.title}`;
      if (!this.app.vault.getAbstractFileByPath(p)) {
        const created = await this._mfUs1CreateSplitNote({
          path: p,
          content: `${noteContent}\n<!-- mf-split:${requestId} -->\n`,
          kind: 'source',
          priority,
          parentFile: active,
          requestId,
        });
        if (created.status === 'applied' || created.status === 'duplicate' || created.status === 'created') {
          links.push(`- [[${noteTitle}]]`);
        } else {
          failures.push(`${noteTitle}:${created.status}${created.reason ? `/${created.reason}` : ''}`);
        }
      } else {
        const existing = this.app.vault.getAbstractFileByPath(p);
        const existingFm = existing ? getFm(this.app, existing) : null;
        let looksLikeCreatedChild = false;
        if (existingFm && typeof existingFm.mf_id === 'string' && existingFm.mf_id && existingFm.type === 'source') {
          // Exact Phase 1 parent relation, not a substring match.
          const parentLink = String(existingFm.parent || '').trim();
          if (parentLink === `[[${parentTitle}]]` || parentLink === JSON.stringify(`[[${parentTitle}]]`)) {
            const existingText = await this.app.vault.read(existing);
            looksLikeCreatedChild = existingText.includes(`<!-- mf-split:${requestId} -->`);
          }
        }
        if (!unified || looksLikeCreatedChild) {
          links.push(`- [[${noteTitle}]]`);
        } else {
          // A same-named file that this batch cannot prove it created is an
          // identity conflict, not a duplicate.
          failures.push(`${noteTitle}:E_IDENTITY_CONFLICT`);
        }
      }
    }

    if (failures.length) {
      notifyUser(`拆分部分失败 ${links.length}/${selected.length}：${failures.slice(0, 3).join('；')}。未修改父来源状态，可重试。`, 14000);
      return { created: links.length, failed: failures.length, failures };
    }

    const subSection = `\n## Sub-topics\n\n${links.join('\n')}\n`;
    const bodyWithoutOld = content.replace(/\n## Sub-topics[\s\S]*?(?=\n## |$)/, '');
    await this.app.vault.process(active, () => bodyWithoutOld + subSection);
    if (!unified) {
      await this.app.fileManager.processFrontMatter(active, (fmw) => { fmw.status = 'container'; });
    } else {
      notifyUser('Unified：父来源状态未直接改写（container 需迁移/事件处理）。', 9000);
    }
    notifyUser(`Split into ${selected.length} sub-topic${selected.length === 1 ? '' : 's'}.`);
    return { created: links.length, failed: 0 };
  }

  async splitBook() {
    const unified = this._mfUs1EffectiveMode() === 'unified';
    if (!unified && this._mfUs1GuardLegacyWrite('拆分书籍')) return null;
    const active = this.app.workspace.getActiveFile();
    if (!active || active.extension !== 'md') { notifyUser('Open a book source note.'); return; }
    const fm = getFm(this.app, active);
    if (!fm || fm.type !== 'source') { notifyUser('Not a source.'); return; }
    if (fm.status === 'container') { notifyUser('Already a container.'); return; }
    if (unified && (typeof fm.mf_id !== 'string' || !fm.mf_id)) {
      notifyUser('Unified：该书籍尚未迁移（缺少 mf_id），请先执行迁移。', 9000);
      return null;
    }
    if (fm.source_type !== 'book' && fm.source_type !== 'pdf') {
      const cont = await confirmDialog(this.app, "Not a book/PDF — proceed anyway?");
      if (!cont) return;
    }
    const toc = await askLong(this.app,
      "Paste chapter list (one per line): 'START-END: Title' or 'START: Title'",
      '');
    if (!toc) return;
    const lines = toc.split('\n').map(l => l.trim()).filter(Boolean);
    if (!lines.length) { notifyUser('Enter at least one chapter.'); return; }
    const chapters = [];
    for (const line of lines) {
      const m = line.match(/^(\d+)\s*(?:[-–—]\s*(\d+))?\s*[:：]\s*(.+)$/);
      if (!m) { notifyUser(`Can't parse: "${line}"`); return; }
      const title = m[3].trim();
      if (!title) { notifyUser(`Chapter title is missing: "${line}"`); return; }
      chapters.push({ start: Number(m[1]), end: m[2] ? Number(m[2]) : null, title });
    }
    for (let i = 0; i < chapters.length; i++) {
      if (chapters[i].end == null) {
        chapters[i].end = (i + 1 < chapters.length)
          ? chapters[i + 1].start - 1
          : (fm.total_pages ?? chapters[i].start);
      }
    }
    const totalPages = Number(fm.total_pages) > 0 ? Number(fm.total_pages) : null;
    for (let i = 0; i < chapters.length; i++) {
      const chapter = chapters[i];
      const previous = chapters[i - 1];
      if (chapter.start < 1 || chapter.end < chapter.start) {
        notifyUser(`Invalid page range for "${chapter.title}".`); return;
      }
      if (previous && chapter.start <= previous.end) {
        notifyUser(`Chapter ranges overlap or are out of order near "${chapter.title}".`); return;
      }
      if (totalPages && chapter.end > totalPages) {
        notifyUser(`"${chapter.title}" ends after the source's ${totalPages} pages.`); return;
      }
    }

    const parentTitle = active.basename;
    const priority = fm.priority ?? 50;
    const baseInterval = priorityToInterval(priority);
    const sourceType = fm.source_type ?? 'book';
    const pdfPath = fm.pdf_path ?? fm.pdf_vault_path ?? fm.sioyek_path ?? null;
    const dateAdded = fm.date_added ?? todayDateString(this.settings);
    const folder = this.sourcesFolder();
    await ensureFolder(this.app, folder);
    let created = 0;
    const failures = [];
    const skipped = [];

    for (let i = 0; i < chapters.length; i++) {
      const ch = chapters[i];
      const num = String(i + 1).padStart(2, '0');
      const safeTitle = slugifyForFolder(ch.title) || `Chapter ${i + 1}`;
      const name = slugifyForFolder(`${parentTitle} - Ch${num} ${safeTitle}`);
      const path = `${folder}/${name}.md`;
      const requestId = `split-book:${active.path}:${i + 1}:${ch.title}`;
      const existingChapter = this.app.vault.getAbstractFileByPath(path);
      if (existingChapter) {
        const existingFm = getFm(this.app, existingChapter);
        let looksLikeCreatedChapter = false;
        if (existingFm && typeof existingFm.mf_id === 'string' && existingFm.mf_id && existingFm.type === 'source') {
          const parentLink = String(existingFm.parent || '').trim();
          if (parentLink === `[[${parentTitle}]]` || parentLink === JSON.stringify(`[[${parentTitle}]]`)) {
            const existingText = await this.app.vault.read(existingChapter);
            looksLikeCreatedChapter = existingText.includes(`<!-- mf-split:${requestId} -->`);
          }
        }
        if (!unified || looksLikeCreatedChapter) { skipped.push(name); continue; }
        failures.push(`${ch.title}:E_IDENTITY_CONFLICT`);
        continue;
      }

      const chInterval = baseInterval + i;
      const chNext = futureDateString(chInterval, this.settings);
      const chPages = (ch.end != null && ch.start != null) ? Math.max(1, ch.end - ch.start + 1) : null;
      const chAFactor = round4(initialAFactor(this.settings, { total_pages: chPages }));

      const content = `---
type: source
source_type: ${sourceType}
status: active
priority: ${priority}
parent: ${JSON.stringify(`[[${parentTitle}]]`)}
chapter_num: ${i + 1}
next_review: ${chNext}
interval: ${chInterval}
a_factor: ${chAFactor}
review_count: 0
last_reviewed:
read_point: ${ch.start}
page_start: ${ch.start}
page_end: ${ch.end}
total_pages: ${totalPages}
pdf_path: ${pdfPath ? JSON.stringify(pdfPath) : ''}
date_added: ${dateAdded}
tags:
  - incremental-reading
  - ir/source
  - ir/chapter
---

# ${ch.title}

> [!tip] Parent
> [[${parentTitle}]] — pages ${ch.start}–${ch.end} (${ch.end - ch.start + 1}p)

## Notes


## Extracts

`;
      if (unified) {
        const createdNote = await this._mfUs1CreateSplitNote({
          path,
          content: `${content}\n<!-- mf-split:${requestId} -->\n`,
          kind: 'source',
          priority,
          parentFile: active,
          requestId,
        });
        if (createdNote.status === 'applied' || createdNote.status === 'duplicate' || createdNote.status === 'created') {
          created++;
        } else {
          failures.push(`${ch.title}:${createdNote.status}`);
        }
      } else {
        await this.app.vault.create(path, content);
        created++;
      }
    }

    if (failures.length) {
      notifyUser(`拆分部分失败 ${created}/${chapters.length}：${failures.slice(0, 3).join('；')}。未修改父来源状态，可重试。`, 14000);
      return { created, failed: failures.length, failures };
    }
    if (!unified) {
      await this.app.fileManager.processFrontMatter(active, (fmw) => {
        fmw.status = 'container';
        fmw.next_review = null;
      });
    } else {
      notifyUser('Unified：父来源状态未直接改写（container 需迁移/事件处理）。', 9000);
    }
    await this.app.vault.process(active, (cur) => {
      if (cur.includes('## Chapters')) return cur;
      const list = chapters.map((ch, i) => {
        const num = String(i + 1).padStart(2, '0');
        const safeTitle = slugifyForFolder(ch.title) || `Chapter ${i + 1}`;
        const name = slugifyForFolder(`${parentTitle} - Ch${num} ${safeTitle}`);
        return `- [[${name}]] (p.${ch.start}–${ch.end})`;
      }).join('\n');
      return cur.trimEnd() + `\n\n## Chapters\n\n${list}\n`;
    });
    const skipMsg = skipped.length ? ` | Skipped ${skipped.length} (already exist)` : '';
    notifyUser(`Split: ${created} chapter(s).${skipMsg}`);
    return { created, failed: 0, skipped: skipped.length };
  }
}

function formatSeconds(s) {
  const sec = Math.max(0, Math.floor(Number(s) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const ss = sec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(ss)}` : `${m}:${pad(ss)}`;
}

// Helper used outside the class (newSource)
function parseTimeInput(input) {
  if (input == null) return null;
  const s = String(input).trim();
  if (s === '') return null;
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  const parts = s.split(':').map(p => p.trim());
  if (!parts.every(p => /^\d+$/.test(p))) return null;
  if (parts.length === 2) {
    const [minutes, seconds] = parts.map(Number);
    return seconds < 60 ? minutes * 60 + seconds : null;
  }
  if (parts.length === 3) {
    const [hours, minutes, seconds] = parts.map(Number);
    return minutes < 60 && seconds < 60 ? hours * 3600 + minutes * 60 + seconds : null;
  }
  return null;
}

module.exports = IncrementalReadingPlugin;

'use strict';

// Step 3.2: pure helpers for the one-second "加入 MemoFlow 学习队列" command.
// The host method in src/main.js owns I/O; these helpers keep the generated
// source note and the in-place Markdown admission patch easy to unit test.

const DEFAULT_ADMIT_PRIORITY = 50;

function safeSourceFilename(raw) {
  const clean = String(raw == null ? '' : raw)
    .replace(/\.pdf$/i, '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 96);
  return clean || 'Untitled';
}

function normalizeComparePath(value) {
  return String(value == null ? '' : value).replace(/\\/g, '/').replace(/^\/+/, '').trim().toLowerCase();
}

// ---- Auto-admit-inbox path matching (pure) ------------------------------

function normalizeInboxDirectory(value) {
  return String(value == null ? '' : value)
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^\/+|\/+$/g, '');
}

function isPathInDirectory(filePath, directory) {
  const file = String(filePath == null ? '' : filePath).replace(/\\/g, '/').replace(/^\/+/, '').toUpperCase();
  const dir = normalizeInboxDirectory(directory).toUpperCase();
  if (!file || !dir) return false;
  return file === dir || file.startsWith(`${dir}/`);
}

function isHiddenVaultPath(filePath) {
  const clean = normalizeInboxDirectory(filePath);
  if (!clean) return true;
  return clean.split('/').some(segment => segment.startsWith('.'));
}

// True only for a truly new .md/.pdf directly/recursively inside the configured
// inbox directory, excluding hidden files and plugin-owned source/extract/card
// directories. An empty inbox setting disables the feature entirely.
function isAutoAdmitInboxCandidate(filePath, settings = {}) {
  const paths = settings && settings.paths ? settings.paths : {};
  const inbox = normalizeInboxDirectory(paths.auto_admit_inbox);
  if (!inbox) return false;
  const clean = normalizeInboxDirectory(filePath);
  if (!clean || isHiddenVaultPath(clean)) return false;
  if (!/\.(md|pdf)$/i.test(clean)) return false;
  if (!isPathInDirectory(clean, inbox)) return false;
  for (const key of ['sources', 'extracts', 'cards']) {
    if (isPathInDirectory(clean, paths[key])) return false;
  }
  return true;
}

function isAdmittedMarkdownFrontmatter(frontmatter) {
  if (!frontmatter || typeof frontmatter !== 'object') return false;
  if (['source', 'extract', 'card'].includes(String(frontmatter.type || '').trim())) return true;
  if (String(frontmatter.mf_extract_role || '').trim().toLowerCase() === 'ignored') return true;
  return frontmatter.mf_id != null && String(frontmatter.mf_id).trim() !== '';
}

function isPdfSourceForFile(frontmatter, pdfPath) {
  if (!frontmatter || frontmatter.type !== 'source') return false;
  const target = normalizeComparePath(pdfPath);
  if (!target) return false;
  return normalizeComparePath(frontmatter.pdf_path) === target
    || normalizeComparePath(frontmatter.pdf_vault_path) === target;
}

function buildPdfSourceDraft({ title, pdfPath, totalPages, dateAdded }) {
  const pages = Number(totalPages);
  return [
    '---',
    'type: source',
    'source_type: pdf',
    'status: active',
    'read_point: 1',
    ...(Number.isInteger(pages) && pages > 0 ? [`total_pages: ${pages}`] : []),
    `pdf_path: ${JSON.stringify(String(pdfPath))}`,
    `date_added: ${dateAdded}`,
    'tags:',
    '  - incremental-reading',
    '  - ir/source',
    '---',
    '',
    `# ${title}`,
    '',
    '> [!info] 已加入 MemoFlow 学习队列',
    '',
    '## Reading Notes',
    '',
    '## Extracts',
    '',
  ].join('\n');
}

// Fields for an existing Markdown note (e.g. Web Clipper) that is not yet a
// MemoFlow topic. Only the non-identified admission fields come from the topic
// plus the host's date formatter, so the patch never touches unrelated props.
function buildMarkdownAdmissionPatch(topic, { nextReview, dateAdded, sourceType = 'article' } = {}) {
  if (!topic || typeof topic !== 'object') throw new Error('topic is required');
  return {
    type: 'source',
    source_type: sourceType,
    status: topic.status || 'active',
    priority: topic.priority ?? DEFAULT_ADMIT_PRIORITY,
    next_review: nextReview,
    interval: topic.mf_interval_days,
    a_factor: topic.a_factor,
    review_count: topic.review_count ?? 0,
    last_reviewed: null,
    date_added: dateAdded,
    mf_id: topic.mf_id,
    mf_parent_id: null,
    mf_root_id: topic.mf_root_id || topic.mf_id,
    mf_ideal_due: topic.mf_ideal_due,
    mf_not_before: topic.mf_not_before ?? null,
    mf_interval_days: topic.mf_interval_days,
    mf_last_event_id: topic.mf_last_event_id ?? null,
    mf_revision: topic.mf_revision ?? 0,
    mf_scheduler_version: topic.mf_scheduler_version ?? 1,
  };
}

function admissionTags(tags) {
  const list = Array.isArray(tags)
    ? tags.slice()
    : (typeof tags === 'string' ? tags.split(/[\s,]+/).filter(Boolean) : []);
  for (const tag of ['incremental-reading', 'ir/source']) {
    if (!list.includes(tag)) list.push(tag);
  }
  return list;
}

module.exports = {
  DEFAULT_ADMIT_PRIORITY,
  normalizeInboxDirectory,
  isPathInDirectory,
  isHiddenVaultPath,
  isAutoAdmitInboxCandidate,
  isAdmittedMarkdownFrontmatter,
  safeSourceFilename,
  normalizeComparePath,
  isPdfSourceForFile,
  buildPdfSourceDraft,
  buildMarkdownAdmissionPatch,
  admissionTags,
};

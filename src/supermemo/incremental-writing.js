'use strict';

// Incremental Writing draft-block iterative workflow.
//
// Reuses standard MF-US-1 Topic scheduling metadata (`type: 'source'` for
// outline roots, `type: 'extract'` for draft sections) differentiated cleanly
// by `mf_extract_role: 'writing-outline' | 'writing-draft'`, so reading extract
// semantics and MF-US-1 invariants remain completely intact.

const { isValidDateString, addCalendarDays } = require('../scheduling/dates.js');
const { initialIntervalDays, initialAFactor } = require('../scheduling/initial.js');
const { UUID_RE } = require('../scheduling/schema.js');
const { splitFrontmatter } = require('../data/quick-cloze.js');
const { applyFrontmatterPatch } = require('./ignore-action.js');
const { stripHighlightMarkup } = require('./highlight-styles.js');

const WRITING_OUTLINE_ROLE = 'writing-outline';
const WRITING_DRAFT_ROLE = 'writing-draft';
const WRITING_STAGES = Object.freeze(['outline', 'draft', 'revise', 'polish', 'final']);

const SR_COMMENT_RE = /<!--\s*SR[^>]*-->/gi;
const READPOINT_COMMENT_RE = /<!--\s*ir-readpoint\s*-->/gi;
const CID_COMMENT_RE = /<!--\s*mf-cid:[a-f0-9]+\s*-->/gi;
const SOURCE_FOOTER_RE = /\n---\n+\*\*来源\*\*：[^\n]*\s*$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isWritingOutline(fm) {
  return isPlainObject(fm) && fm.mf_extract_role === WRITING_OUTLINE_ROLE;
}

function isWritingDraft(fm) {
  return isPlainObject(fm) && fm.mf_extract_role === WRITING_DRAFT_ROLE;
}

function isWritingNote(fm) {
  return isWritingOutline(fm) || isWritingDraft(fm);
}

function validatePriority(priority, fallback = 40) {
  if (priority === undefined || priority === null) return { ok: true, value: fallback };
  if (typeof priority !== 'number' || !Number.isInteger(priority) || priority < 1 || priority > 100) {
    return { ok: false, code: 'E_PRIORITY_INVALID', message: '写作块优先级必须为 1–100 之间的整数。' };
  }
  return { ok: true, value: priority };
}

function validateStage(stage, fallback = 'draft') {
  if (stage === undefined || stage === null) return { ok: true, value: fallback };
  const clean = String(stage).trim().toLowerCase();
  if (!WRITING_STAGES.includes(clean)) {
    return {
      ok: false,
      code: 'E_STAGE_INVALID',
      message: `写作阶段必须为 ${WRITING_STAGES.join(' / ')} 之一。`,
    };
  }
  return { ok: true, value: clean };
}

function normalizeTags(raw = []) {
  const arr = Array.isArray(raw) ? raw : String(raw || '').split(/[\s,]+/);
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const clean = String(item || '').replace(/^#/, '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function formatFrontmatterYaml(fm) {
  const lines = ['---'];
  for (const [key, value] of Object.entries(fm)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      lines.push(`${key}:`);
      for (const item of value) lines.push(`  - ${item}`);
    } else if (value === null) {
      lines.push(`${key}:`);
    } else if (typeof value === 'string') {
      const needsQuote = /[:#\[\]{}&*!|>'"%@`\n]/.test(value) || value !== value.trim() || value === '';
      lines.push(`${key}: ${needsQuote ? JSON.stringify(value) : value}`);
    } else {
      lines.push(`${key}: ${value}`);
    }
  }
  lines.push('---');
  return lines.join('\n');
}

function planDraftSection({
  projectTitle,
  sectionTitle,
  body = '',
  order = 1,
  stage = 'draft',
  priority = 40,
  today,
  parentTitle = null,
  sourceTitle = null,
  tags = [],
  mfId = null,
  mfParentId = null,
  mfRootId = null,
} = {}) {
  const project = String(projectTitle || '').trim();
  const title = String(sectionTitle || '').trim();
  if (!project) return { ok: false, code: 'E_PROJECT_REQUIRED', message: '必须指定写作项目名称。' };
  if (!title) return { ok: false, code: 'E_SECTION_TITLE_REQUIRED', message: '草稿节标题不能为空。' };
  if (!isValidDateString(today)) {
    return { ok: false, code: 'E_TODAY_INVALID', message: 'today 必须为合法的 YYYY-MM-DD 日期。' };
  }
  const orderNum = Number(order);
  if (!Number.isInteger(orderNum) || orderNum < 1) {
    return { ok: false, code: 'E_ORDER_INVALID', message: '草稿节序号 mf_writing_order 必须为正整数。' };
  }
  const prioCheck = validatePriority(priority, 40);
  if (!prioCheck.ok) return prioCheck;
  const stageCheck = validateStage(stage, 'draft');
  if (!stageCheck.ok) return stageCheck;

  for (const [field, idVal] of [['mf_id', mfId], ['mf_parent_id', mfParentId], ['mf_root_id', mfRootId]]) {
    if (idVal != null && (typeof idVal !== 'string' || !UUID_RE.test(idVal))) {
      return { ok: false, code: 'E_ID_FORMAT', message: `${field} 必须为合法 UUID。` };
    }
  }

  const intervalDays = initialIntervalDays({ type: 'extract', priority: prioCheck.value });
  const idealDue = addCalendarDays(today, intervalDays);
  const aFactor = initialAFactor('extract');

  const frontmatter = {
    type: 'extract',
    mf_extract_role: WRITING_DRAFT_ROLE,
    status: 'active',
    priority: prioCheck.value,
    mf_ideal_due: idealDue,
    mf_not_before: null,
    mf_interval_days: intervalDays,
    next_review: idealDue,
    interval: intervalDays,
    a_factor: aFactor,
    review_count: 0,
    last_reviewed: null,
    date_added: today,
    mf_writing_project: project,
    mf_writing_order: orderNum,
    mf_writing_stage: stageCheck.value,
    mf_writing_iteration: 0,
    mf_writing_last_iterated: null,
  };
  if (sourceTitle || project) frontmatter.source = `[[${sourceTitle || project}]]`;
  if (parentTitle || project) frontmatter.parent = `[[${parentTitle || project}]]`;
  if (mfId) frontmatter.mf_id = mfId.toLowerCase();
  if (mfParentId) frontmatter.mf_parent_id = mfParentId.toLowerCase();
  if (mfRootId) frontmatter.mf_root_id = mfRootId.toLowerCase();
  frontmatter.cssclasses = ['memoflow-extract', 'memoflow-writing-draft'];
  frontmatter.tags = normalizeTags(['incremental-reading', 'ir/extract', 'ir/writing', ...normalizeTags(tags)]);

  const cleanBody = String(body == null ? '' : body).replace(/\r\n/g, '\n').trim();
  const content = `${formatFrontmatterYaml(frontmatter)}\n\n## ${title}\n\n${cleanBody ? `${cleanBody}\n` : ''}`;

  return {
    ok: true,
    sectionTitle: title,
    frontmatter,
    content,
    schedulePreview: {
      intervalDays,
      idealDue,
      aFactor,
      usesStandardTopicSchedule: true,
    },
    explain: `已规划写作草稿节「${title}」（序号 ${orderNum}，阶段 ${stageCheck.value}），复用标准 Extract 首次间隔 ${intervalDays} 天（${idealDue}）。`,
  };
}

function planWritingOutline({
  projectTitle,
  thesis = '',
  sections = [],
  priority = 35,
  today,
  tags = [],
  mfId = null,
} = {}) {
  const project = String(projectTitle || '').trim();
  if (!project) return { ok: false, code: 'E_PROJECT_REQUIRED', message: '写作项目标题不能为空。' };
  if (!isValidDateString(today)) {
    return { ok: false, code: 'E_TODAY_INVALID', message: 'today 必须为合法的 YYYY-MM-DD 日期。' };
  }
  const prioCheck = validatePriority(priority, 35);
  if (!prioCheck.ok) return prioCheck;
  if (mfId != null && (typeof mfId !== 'string' || !UUID_RE.test(mfId))) {
    return { ok: false, code: 'E_ID_FORMAT', message: 'mf_id 必须为合法 UUID。' };
  }

  const normalizedMfId = mfId ? mfId.toLowerCase() : null;
  const intervalDays = initialIntervalDays({ type: 'source', priority: prioCheck.value });
  const idealDue = addCalendarDays(today, intervalDays);
  const aFactor = initialAFactor('source');

  const sectionInputs = Array.isArray(sections) ? sections : [];
  const plannedSections = [];
  for (let idx = 0; idx < sectionInputs.length; idx += 1) {
    const raw = sectionInputs[idx];
    const secTitle = typeof raw === 'string' ? raw : raw?.title;
    const secBody = typeof raw === 'string' ? '' : (raw?.body || '');
    const secPrio = typeof raw === 'object' && raw?.priority != null ? raw.priority : prioCheck.value;
    const secStage = typeof raw === 'object' && raw?.stage ? raw.stage : 'outline';
    const plan = planDraftSection({
      projectTitle: project,
      sectionTitle: secTitle,
      body: secBody,
      order: idx + 1,
      stage: secStage,
      priority: secPrio,
      today,
      parentTitle: project,
      sourceTitle: project,
      tags,
      mfParentId: normalizedMfId,
      mfRootId: normalizedMfId,
    });
    if (!plan.ok) return plan;
    plannedSections.push(plan);
  }

  const outlineFrontmatter = {
    type: 'source',
    mf_extract_role: WRITING_OUTLINE_ROLE,
    status: 'active',
    priority: prioCheck.value,
    mf_ideal_due: idealDue,
    mf_not_before: null,
    mf_interval_days: intervalDays,
    next_review: idealDue,
    interval: intervalDays,
    a_factor: aFactor,
    review_count: 0,
    last_reviewed: null,
    date_added: today,
    mf_writing_project: project,
    mf_writing_stage: 'outline',
    mf_writing_iteration: 0,
  };
  if (normalizedMfId) outlineFrontmatter.mf_id = normalizedMfId;
  outlineFrontmatter.tags = normalizeTags(['incremental-reading', 'ir/source', 'ir/writing', ...normalizeTags(tags)]);

  const outlineLines = [
    formatFrontmatterYaml(outlineFrontmatter),
    '',
    `# ${project}`,
    '',
  ];
  const cleanThesis = String(thesis || '').trim();
  if (cleanThesis) {
    outlineLines.push(`> ${cleanThesis}`, '');
  }
  if (plannedSections.length) {
    outlineLines.push('## 大纲章节', '');
    for (const sec of plannedSections) {
      outlineLines.push(`${sec.frontmatter.mf_writing_order}. [[${project} - ${sec.sectionTitle}|${sec.sectionTitle}]]`);
    }
    outlineLines.push('');
  }

  return {
    ok: true,
    projectTitle: project,
    outline: {
      frontmatter: outlineFrontmatter,
      content: outlineLines.join('\n'),
    },
    sections: plannedSections,
    explain: `已规划增量写作大纲「${project}」（含 ${plannedSections.length} 个草稿节），首次间隔 ${intervalDays} 天（${idealDue}）。`,
  };
}

function planDraftIteration(
  fm,
  {
    today,
    nextStage = null,
    note = '',
    wordCountDelta = 0,
    recommendedTopicEvent = 'ADVANCED',
  } = {},
) {
  if (!isPlainObject(fm) || !isWritingNote(fm)) {
    return { ok: false, code: 'E_NOT_WRITING_NOTE', message: '目标条目不是增量写作大纲或草稿节。' };
  }
  if (!isValidDateString(today)) {
    return { ok: false, code: 'E_TODAY_INVALID', message: 'today 必须为合法的 YYYY-MM-DD 日期。' };
  }

  const currentIteration = Number.isInteger(fm.mf_writing_iteration) && fm.mf_writing_iteration >= 0
    ? fm.mf_writing_iteration
    : 0;
  const currentStage = WRITING_STAGES.includes(fm.mf_writing_stage) ? fm.mf_writing_stage : 'draft';
  const stageCheck = nextStage == null ? { ok: true, value: currentStage } : validateStage(nextStage, currentStage);
  if (!stageCheck.ok) return stageCheck;

  const allowedEvents = ['ADVANCED', 'HOLD', 'SOON', 'NONE'];
  const eventType = allowedEvents.includes(recommendedTopicEvent) ? recommendedTopicEvent : 'ADVANCED';

  const nextIteration = currentIteration + 1;
  const patch = {
    mf_writing_iteration: nextIteration,
    mf_writing_last_iterated: today,
    mf_writing_stage: stageCheck.value,
  };
  const nextFm = applyFrontmatterPatch(fm, { patch });

  const logEntry = {
    iteration: nextIteration,
    date: today,
    fromStage: currentStage,
    toStage: stageCheck.value,
    wordCountDelta: Number.isFinite(Number(wordCountDelta)) ? Math.trunc(Number(wordCountDelta)) : 0,
    note: String(note || '').trim().slice(0, 200),
  };

  return {
    ok: true,
    patch,
    removeKeys: [],
    nextFm,
    logEntry,
    // Iteration recording itself never directly mutates Topic scheduling fields;
    // the caller delegates the recommendedTopicEvent to MF-US-1 / legacy review.
    recommendedTopicEvent: eventType === 'NONE' ? null : eventType,
    mutatesSchedulingFieldsDirectly: false,
    explain: `已记录第 ${nextIteration} 轮草稿迭代（${currentStage} → ${stageCheck.value}），建议通过标准 Topic 调度执行 ${eventType}。`,
  };
}

function cleanDraftBodyForExport(rawContent) {
  const { body } = splitFrontmatter(String(rawContent == null ? '' : rawContent));
  return stripHighlightMarkup(body)
    .replace(SR_COMMENT_RE, '')
    .replace(READPOINT_COMMENT_RE, '')
    .replace(CID_COMMENT_RE, '')
    .replace(SOURCE_FOOTER_RE, '')
    .replace(/\r\n/g, '\n')
    .trim();
}

function countWords(text) {
  const clean = String(text || '').trim();
  if (!clean) return 0;
  const cjk = (clean.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
  const latin = (clean.replace(/[\u4e00-\u9fff\u3400-\u4dbf]/g, ' ').match(/[A-Za-z0-9_'-]+/g) || []).length;
  return cjk + latin;
}

function compileWritingDraft(
  sections = [],
  {
    projectTitle = '',
    includeTitleHeading = true,
    includeStageComments = false,
    includeIgnored = false,
    separator = '\n\n',
  } = {},
) {
  const normalized = [];
  for (const item of Array.isArray(sections) ? sections : []) {
    const fm = item?.fm || {};
    if (!includeIgnored && fm.mf_extract_role === 'ignored') continue;
    const order = Number.isInteger(Number(fm.mf_writing_order)) && Number(fm.mf_writing_order) > 0
      ? Number(fm.mf_writing_order)
      : Number.MAX_SAFE_INTEGER;
    const title = String(item?.title || item?.basename || '').trim();
    const path = String(item?.path || title);
    const stage = WRITING_STAGES.includes(fm.mf_writing_stage) ? fm.mf_writing_stage : 'draft';
    const iteration = Number.isInteger(fm.mf_writing_iteration) ? fm.mf_writing_iteration : 0;
    const body = cleanDraftBodyForExport(item?.content ?? item?.body ?? '');
    normalized.push({ order, title, path, stage, iteration, body });
  }

  normalized.sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order;
    return a.path < b.path ? -1 : (a.path > b.path ? 1 : 0);
  });

  const stageBreakdown = {};
  for (const stage of WRITING_STAGES) stageBreakdown[stage] = 0;

  const blocks = [];
  if (includeTitleHeading && String(projectTitle || '').trim()) {
    blocks.push(`# ${String(projectTitle).trim()}`);
  }

  let totalWords = 0;
  const includedOrders = [];
  for (const sec of normalized) {
    stageBreakdown[sec.stage] = (stageBreakdown[sec.stage] || 0) + 1;
    if (sec.order !== Number.MAX_SAFE_INTEGER) includedOrders.push(sec.order);
    if (!sec.body) continue;
    totalWords += countWords(sec.body);
    const prefix = includeStageComments
      ? `<!-- mf-writing order=${sec.order} stage=${sec.stage} iteration=${sec.iteration} -->\n`
      : '';
    blocks.push(`${prefix}${sec.body}`);
  }

  const missingOrders = [];
  if (includedOrders.length) {
    const maxOrder = Math.max(...includedOrders);
    const present = new Set(includedOrders);
    for (let i = 1; i <= maxOrder; i += 1) {
      if (!present.has(i)) missingOrders.push(i);
    }
  }

  const markdown = blocks.length ? `${blocks.join(separator)}\n` : '';
  return {
    ok: true,
    projectTitle: String(projectTitle || '').trim(),
    markdown,
    sectionCount: normalized.length,
    nonEmptySectionCount: normalized.filter(s => Boolean(s.body)).length,
    totalWords,
    totalChars: markdown.length,
    stageBreakdown,
    missingOrders,
    orderedSections: normalized.map(({ order, title, path, stage, iteration }) => ({
      order: order === Number.MAX_SAFE_INTEGER ? null : order,
      title,
      path,
      stage,
      iteration,
    })),
  };
}

module.exports = {
  WRITING_OUTLINE_ROLE,
  WRITING_DRAFT_ROLE,
  WRITING_STAGES,
  isWritingOutline,
  isWritingDraft,
  isWritingNote,
  planDraftSection,
  planWritingOutline,
  planDraftIteration,
  cleanDraftBodyForExport,
  compileWritingDraft,
};

'use strict';

// Optional Obsidian Bases View adapter (Phase 2).
//
// Zero hard dependency:
//   * Feature-detects Obsidian's BasesView class and plugin.registerBasesView().
//   * When Obsidian Bases is absent or disabled, degrades silently with zero errors.
//   * Strictly read-only display; all mutations are dispatched through MemoFlow's
//     validated commands (SourceOpener, PriorityModal, Postpone, Review).
//   * Pure DOM API only (no raw HTML string injection).

const { calendarDayDifference, isValidDateString } = require('../scheduling/dates.js');
const fsrsEngine = require('../fsrs/fsrs-engine.js');
const { normalizeVaultPath } = require('../sources/locator.js');
const { collectCardStatesForNote } = require('../integration/properties-sync.js');

const BASES_VIEW_ID = 'memoflow-study';
const BASES_VIEW_NAME = 'MemoFlow 学习视图';
const BASES_VIEW_ICON = 'book-open';

const BASES_ALLOWED_COMMANDS = Object.freeze([
  'open-source',
  'open-note-shell',
  'open-parent',
  'start-review',
  'set-priority',
  'postpone',
  'open-dashboard',
]);

const RATING_LABELS = Object.freeze({
  1: 'Again',
  2: 'Hard',
  3: 'Good',
  4: 'Easy',
  again: 'Again',
  hard: 'Hard',
  good: 'Good',
  easy: 'Easy',
});

function resolveObsidianModule(injected) {
  if (injected) return injected;
  try {
    return require('obsidian');
  } catch {
    return null;
  }
}

function detectBasesSupport({ plugin = null, obsidianModule = null } = {}) {
  const obs = resolveObsidianModule(obsidianModule);
  const hasBaseClass = Boolean(obs && typeof obs.BasesView === 'function');
  const hasRegisterApi = Boolean(plugin && typeof plugin.registerBasesView === 'function');
  if (!hasBaseClass && !hasRegisterApi) {
    return { available: false, reason: 'OBSIDIAN_BASES_API_UNAVAILABLE' };
  }
  if (!hasBaseClass) {
    return { available: false, reason: 'BASES_VIEW_CLASS_MISSING' };
  }
  if (!hasRegisterApi) {
    return { available: false, reason: 'REGISTER_BASES_VIEW_MISSING' };
  }
  return { available: true, reason: 'OK' };
}

function stripLink(raw) {
  if (!raw) return null;
  const s = String(raw)
    .replace(/^['"]|['"]$/g, '')
    .trim()
    .replace(/^\[\[|\]\]$/g, '')
    .split('|')[0]
    .split('#')[0]
    .trim();
  return s || null;
}

function todayIsoFallback(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function summarizeFsrsForNote({
  fm,
  path,
  fsrsStore = null,
  todayIso,
  leechThreshold = fsrsEngine.DEFAULT_LEECH_THRESHOLD,
} = {}) {
  const matched = collectCardStatesForNote({
    fsrsStore: fsrsStore || {},
    noteMfId: fm?.mf_id || null,
    notePath: path,
  });

  if (matched.length === 0) {
    return {
      count: Number.isInteger(Number(fm?.mf_card_count)) ? Number(fm.mf_card_count) : 0,
      difficulty: null,
      stability: null,
      retrievability: null,
      lastRating: null,
      lastReview: null,
      lapses: Number.isInteger(Number(fm?.mf_card_lapses)) ? Number(fm.mf_card_lapses) : 0,
      reps: Number.isInteger(Number(fm?.mf_card_reps)) ? Number(fm.mf_card_reps) : 0,
      due: typeof fm?.mf_card_due === 'string' && isValidDateString(fm.mf_card_due) ? fm.mf_card_due : null,
      state: 'new',
      isLeech: Boolean(fm?.mf_is_leech),
    };
  }

  let dSum = 0;
  let dCount = 0;
  let sMin = null;
  let rMin = null;
  let totalLapses = 0;
  let totalReps = 0;
  let isLeech = Boolean(fm?.mf_is_leech);
  let earliestDue = null;
  let latestReview = null;
  let lastRating = null;
  let dominantState = 'review';

  for (const { state } of matched) {
    if (!state || typeof state !== 'object') continue;
    const d = Number(state.difficulty);
    const s = Number(state.stability);
    if (Number.isFinite(d) && d > 0) {
      dSum += d;
      dCount += 1;
    }
    if (Number.isFinite(s) && s > 0) {
      sMin = sMin == null ? s : Math.min(sMin, s);
      const elapsed = state.lastReview && isValidDateString(state.lastReview) && isValidDateString(todayIso)
        ? Math.max(0, calendarDayDifference(todayIso, state.lastReview))
        : 0;
      const r = Math.round(fsrsEngine.forgettingCurve(elapsed, s) * 1000) / 1000;
      rMin = rMin == null ? r : Math.min(rMin, r);
    }
    const lapses = Math.max(0, Math.floor(Number(state.lapses) || 0));
    const reps = Math.max(0, Math.floor(Number(state.reps) || 0));
    totalLapses += lapses;
    totalReps += reps;
    if (lapses >= leechThreshold || state.isLeech === true) isLeech = true;

    const due = typeof state.due === 'string' && isValidDateString(state.due) ? state.due : null;
    if (due && (!earliestDue || due < earliestDue)) earliestDue = due;
    if (!due && (!state.state || state.state === 'new')) {
      earliestDue = earliestDue && earliestDue < todayIso ? earliestDue : todayIso;
      dominantState = 'new';
    } else if (state.state === 'relearning' || state.state === 'learning') {
      dominantState = state.state;
    }

    if (state.lastReview && (!latestReview || state.lastReview >= latestReview)) {
      latestReview = state.lastReview;
      if (state.lastRating != null) {
        lastRating = RATING_LABELS[state.lastRating] || String(state.lastRating);
      }
    }
  }

  return {
    count: matched.length,
    difficulty: dCount > 0 ? Math.round((dSum / dCount) * 100) / 100 : null,
    stability: sMin != null ? Math.round(sMin * 100) / 100 : null,
    retrievability: rMin,
    lastRating,
    lastReview: latestReview,
    lapses: totalLapses,
    reps: totalReps,
    due: earliestDue,
    state: dominantState,
    isLeech,
  };
}

function buildBasesStudyRow({
  file,
  fm = null,
  plugin = null,
  todayIso = todayIsoFallback(),
  fsrsStore = null,
  mode = null,
} = {}) {
  const path = file?.path ? normalizeVaultPath(file.path) : '';
  const title = file?.basename || path.split('/').pop()?.replace(/\.md$/i, '') || '';
  const effectiveFm = fm || (file && plugin?.app?.metadataCache?.getFileCache?.(file)?.frontmatter) || {};
  const type = typeof effectiveFm.type === 'string' ? effectiveFm.type.trim().toLowerCase() : 'unknown';
  const status = typeof effectiveFm.status === 'string' ? effectiveFm.status.trim().toLowerCase() : 'unknown';
  const priority = Number.isInteger(Number(effectiveFm.priority)) ? Number(effectiveFm.priority) : null;

  const effectiveMode = mode
    || (plugin && typeof plugin._mfUs1EffectiveMode === 'function' ? plugin._mfUs1EffectiveMode() : 'unified');
  const activeFsrsStore = fsrsStore || plugin?.settings?.fsrs_store || {};
  const rawThreshold = plugin?.settings?.cards?.leech_threshold ?? plugin?.settings?.cards?.leechThreshold;
  const leechThreshold = Number(rawThreshold) || fsrsEngine.DEFAULT_LEECH_THRESHOLD;

  const hierarchy = {
    mfId: typeof effectiveFm.mf_id === 'string' ? effectiveFm.mf_id : null,
    parentId: typeof effectiveFm.mf_parent_id === 'string' ? effectiveFm.mf_parent_id : null,
    rootId: typeof effectiveFm.mf_root_id === 'string' ? effectiveFm.mf_root_id : null,
    parentLabel: stripLink(effectiveFm.parent),
    sourceLabel: stripLink(effectiveFm.source),
    isRoot: type === 'source' || effectiveFm.tree_root === true,
  };

  if (type === 'card') {
    const schedulerId = typeof effectiveFm.mf_scheduler === 'string'
      ? effectiveFm.mf_scheduler
      : (plugin?.settings?.cards?.engine === 'sr' ? 'spaced-repetition' : 'builtin-fsrs');
    const fsrsSummary = summarizeFsrsForNote({
      fm: effectiveFm,
      path,
      fsrsStore: activeFsrsStore,
      todayIso,
      leechThreshold,
    });
    const effectiveDue = fsrsSummary.due;
    let studyStatus = 'scheduled';
    let dueReason = effectiveDue ? `计划于 ${effectiveDue} 复习` : '新卡片待首次复习';

    if (status === 'done' || status === 'dismissed') {
      studyStatus = status;
      dueReason = status === 'done' ? '已完成' : '已移出队列';
    } else if (fsrsSummary.isLeech) {
      studyStatus = 'leech';
      dueReason = `顽固错题（累计遗忘 ${fsrsSummary.lapses} 次）`;
    } else if (!effectiveDue || fsrsSummary.state === 'new') {
      studyStatus = 'new';
      dueReason = '新卡片待首次复习';
    } else if (effectiveDue < todayIso) {
      const days = calendarDayDifference(todayIso, effectiveDue);
      studyStatus = 'overdue';
      dueReason = `FSRS 卡片逾期 ${days} 天`;
    } else if (effectiveDue === todayIso) {
      studyStatus = 'due';
      dueReason = 'FSRS 卡片今日到期';
    }

    return {
      path,
      title,
      type,
      sourceKind: 'card',
      priority,
      status,
      studyStatus,
      dueReason,
      queueSource: schedulerId,
      idealDue: effectiveDue,
      notBefore: null,
      effectiveDue,
      isLeech: fsrsSummary.isLeech,
      fsrs: fsrsSummary,
      hierarchy,
    };
  }

  // Source / Extract Topic
  const isTopic = type === 'source' || type === 'extract';
  const hasUnified = effectiveMode === 'unified' && typeof effectiveFm.mf_ideal_due === 'string' && isValidDateString(effectiveFm.mf_ideal_due);
  const idealDue = hasUnified
    ? effectiveFm.mf_ideal_due
    : (typeof effectiveFm.next_review === 'string' && isValidDateString(effectiveFm.next_review) ? effectiveFm.next_review : null);
  const notBefore = typeof effectiveFm.mf_not_before === 'string' && isValidDateString(effectiveFm.mf_not_before)
    ? effectiveFm.mf_not_before
    : null;
  const effectiveDue = notBefore && idealDue && notBefore > idealDue ? notBefore : idealDue;
  const queueSource = !isTopic ? 'none' : (hasUnified ? 'mf-us-1-unified' : 'legacy-ir');

  let studyStatus = isTopic ? 'scheduled' : 'untracked';
  let dueReason = isTopic ? '尚未排期' : '非 MemoFlow 学习条目';

  if (isTopic) {
    if (status === 'done' || status === 'dismissed') {
      studyStatus = status;
      dueReason = status === 'done' ? '已完成阅读' : '已移出阅读队列';
    } else if (!effectiveDue) {
      studyStatus = 'new';
      dueReason = '新素材待首次排期';
    } else if (notBefore && notBefore > todayIso) {
      studyStatus = 'postponed';
      dueReason = `行政延期至 ${notBefore}（理想到期 ${idealDue || '-'}）`;
    } else if (effectiveDue < todayIso) {
      const days = calendarDayDifference(todayIso, effectiveDue);
      studyStatus = 'overdue';
      dueReason = `理想到期逾期 ${days} 天`;
    } else if (effectiveDue === todayIso) {
      studyStatus = 'due';
      dueReason = '今日理想到期';
    } else {
      studyStatus = 'scheduled';
      dueReason = `排期至 ${effectiveDue}`;
    }
  }

  const sourceKind = effectiveFm.source_type
    || (effectiveFm.pdf_vault_path || effectiveFm.pdf_path ? 'pdf'
      : effectiveFm.epub_vault_path || effectiveFm.epub_path ? 'epub'
        : effectiveFm.video_path || effectiveFm.audio_path || effectiveFm.video_url ? 'media'
          : effectiveFm.html_vault_path || effectiveFm.html_path ? 'html' : 'md');

  return {
    path,
    title,
    type,
    sourceKind: String(sourceKind).toLowerCase(),
    priority,
    status,
    studyStatus,
    dueReason,
    queueSource,
    idealDue,
    notBefore,
    effectiveDue,
    isLeech: false,
    fsrs: null,
    hierarchy,
  };
}

async function dispatchBasesAction(plugin, action, row, options = {}) {
  if (!BASES_ALLOWED_COMMANDS.includes(action)) {
    return { ok: false, code: 'UNSUPPORTED_BASES_ACTION', action };
  }
  if (!plugin) {
    return { ok: false, code: 'PLUGIN_UNAVAILABLE', action };
  }

  const path = row?.path || null;
  const sourceId = row?.hierarchy?.mfId || null;
  const file = path && plugin.app?.vault?.getAbstractFileByPath
    ? plugin.app.vault.getAbstractFileByPath(normalizeVaultPath(path))
    : null;

  if (action === 'open-source') {
    if (typeof plugin.openSourceEntry === 'function') {
      return plugin.openSourceEntry({ sourceId, notePath: path, preferNoteShell: false, ...options });
    }
    if (file && typeof plugin.openLearningItem === 'function') {
      await plugin.openLearningItem({ tfile: file, fm: plugin.app?.metadataCache?.getFileCache?.(file)?.frontmatter || {} });
      return { ok: true, code: 'OK' };
    }
    return { ok: false, code: 'HANDLER_MISSING' };
  }

  if (action === 'open-note-shell') {
    if (typeof plugin.openSourceEntry === 'function') {
      return plugin.openSourceEntry({ sourceId, notePath: path, preferNoteShell: true, ...options });
    }
    if (file && plugin.app?.workspace?.getLeaf) {
      await plugin.app.workspace.getLeaf(false).openFile(file);
      return { ok: true, code: 'OK' };
    }
    return { ok: false, code: 'HANDLER_MISSING' };
  }

  if (action === 'open-parent') {
    if (typeof plugin.openParentEntry === 'function') {
      return plugin.openParentEntry(sourceId || path, options);
    }
    return { ok: false, code: 'HANDLER_MISSING' };
  }

  if (action === 'set-priority') {
    if (file && typeof plugin.openPriorityDialog === 'function') {
      await plugin.openPriorityDialog(file);
      return { ok: true, code: 'OK' };
    }
    return { ok: false, code: 'HANDLER_MISSING' };
  }

  if (action === 'postpone') {
    const days = Math.max(1, Math.floor(Number(options.days) || 3));
    if (file && typeof plugin.postponeFile === 'function') {
      await plugin.postponeFile(file, days);
      return { ok: true, code: 'OK' };
    }
    return { ok: false, code: 'HANDLER_MISSING' };
  }

  if (action === 'start-review') {
    if (row?.type === 'card' && typeof plugin.openCardReview === 'function') {
      await plugin.openCardReview();
      return { ok: true, code: 'OK' };
    }
    if (typeof plugin.startLearning === 'function') {
      await plugin.startLearning();
      return { ok: true, code: 'OK' };
    }
    return { ok: false, code: 'HANDLER_MISSING' };
  }

  if (action === 'open-dashboard') {
    if (typeof plugin.openMemoFlow === 'function') {
      await plugin.openMemoFlow();
      return { ok: true, code: 'OK' };
    }
    return { ok: false, code: 'HANDLER_MISSING' };
  }

  return { ok: false, code: 'UNSUPPORTED_BASES_ACTION' };
}

function makeEl(parent, tag, { cls = '', text = '' } = {}) {
  let el;
  if (parent && typeof parent.createEl === 'function') {
    el = parent.createEl(tag, { cls: cls || undefined, text: text || undefined });
  } else {
    const doc = parent?.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc) return null;
    el = doc.createElement(tag);
    if (cls) el.className = cls;
    if (text) el.textContent = text;
    if (parent && typeof parent.appendChild === 'function') parent.appendChild(el);
  }
  return el;
}

function clearElement(el) {
  if (!el) return;
  if (typeof el.empty === 'function') {
    el.empty();
    return;
  }
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function formatFsrsMetrics(fsrs) {
  if (!fsrs) return '—';
  const parts = [];
  if (fsrs.difficulty != null) parts.push(`D:${fsrs.difficulty}`);
  if (fsrs.stability != null) parts.push(`S:${fsrs.stability}`);
  if (fsrs.retrievability != null) parts.push(`R:${Math.round(fsrs.retrievability * 100)}%`);
  if (fsrs.lastRating) parts.push(fsrs.lastRating);
  if (fsrs.isLeech) parts.push('Leech');
  return parts.length ? parts.join(' · ') : `新卡(${fsrs.count})`;
}

function formatHierarchy(hierarchy) {
  if (!hierarchy) return '—';
  const parts = [];
  if (hierarchy.sourceLabel) parts.push(hierarchy.sourceLabel);
  if (hierarchy.parentLabel && hierarchy.parentLabel !== hierarchy.sourceLabel) {
    parts.push(`↳ ${hierarchy.parentLabel}`);
  }
  return parts.length ? parts.join(' ') : (hierarchy.isRoot ? '根来源' : '—');
}

function renderBasesStudyTable(containerEl, rows = [], { onAction = null } = {}) {
  if (!containerEl) return null;
  clearElement(containerEl);

  const root = makeEl(containerEl, 'div', { cls: 'mf-bases-study-view' });
  if (!root) return null;

  if (!Array.isArray(rows) || rows.length === 0) {
    makeEl(root, 'div', { cls: 'mf-bases-empty', text: '当前 Bases 视图没有匹配的学习条目。' });
    return root;
  }

  const table = makeEl(root, 'table', { cls: 'mf-bases-table' });
  const thead = makeEl(table, 'thead');
  const headRow = makeEl(thead, 'tr');
  const headers = ['条目', '状态', '到期原因', '队列来源', 'FSRS (D/S/R/评分)', '来源层级', '操作'];
  for (const label of headers) {
    makeEl(headRow, 'th', { text: label });
  }

  const tbody = makeEl(table, 'tbody');
  for (const row of rows) {
    const tr = makeEl(tbody, 'tr', { cls: row.isLeech ? 'is-leech' : '' });
    makeEl(tr, 'td', { cls: 'mf-bases-title', text: row.title || row.path });
    makeEl(tr, 'td', { cls: `mf-bases-status is-${row.studyStatus}`, text: row.studyStatus });
    makeEl(tr, 'td', { cls: 'mf-bases-reason', text: row.dueReason || '—' });
    makeEl(tr, 'td', { cls: 'mf-bases-source', text: row.queueSource || 'none' });
    makeEl(tr, 'td', { cls: 'mf-bases-fsrs', text: formatFsrsMetrics(row.fsrs) });
    makeEl(tr, 'td', { cls: 'mf-bases-hierarchy', text: formatHierarchy(row.hierarchy) });

    const actionsCell = makeEl(tr, 'td', { cls: 'mf-bases-actions' });
    const buttons = [
      { action: 'open-source', label: '打开' },
      { action: 'open-note-shell', label: '笔记壳' },
      { action: 'set-priority', label: '优先级' },
    ];
    for (const spec of buttons) {
      const btn = makeEl(actionsCell, 'button', { cls: 'mf-bases-btn', text: spec.label });
      if (btn) {
        btn.type = 'button';
        if (typeof onAction === 'function') {
          btn.addEventListener('click', () => { void onAction(spec.action, row); });
        }
      }
    }
  }
  return root;
}

function registerMemoFlowBasesView(plugin, { obsidianModule = null, todayProvider = () => todayIsoFallback() } = {}) {
  const support = detectBasesSupport({ plugin, obsidianModule });
  if (!support.available) {
    return {
      registered: false,
      degraded: true,
      viewId: BASES_VIEW_ID,
      reason: support.reason,
    };
  }

  const obs = resolveObsidianModule(obsidianModule);
  const BaseClass = obs.BasesView;

  class MemoFlowBasesStudyView extends BaseClass {
    constructor(controller, containerEl) {
      super(controller);
      this.type = BASES_VIEW_ID;
      this.containerEl = containerEl;
      this.plugin = plugin;
      this._lastRows = [];
    }

    onDataUpdated() {
      const entries = Array.isArray(this.data?.data) ? this.data.data : [];
      const todayIso = todayProvider();
      const rows = entries.map(entry => {
        const file = entry?.file || null;
        const fm = file ? this.plugin?.app?.metadataCache?.getFileCache?.(file)?.frontmatter : null;
        return buildBasesStudyRow({ file, fm, plugin: this.plugin, todayIso });
      });
      this._lastRows = rows;
      renderBasesStudyTable(this.containerEl, rows, {
        onAction: (action, row) => dispatchBasesAction(this.plugin, action, row),
      });
    }
  }

  try {
    plugin.registerBasesView(BASES_VIEW_ID, {
      name: BASES_VIEW_NAME,
      icon: BASES_VIEW_ICON,
      factory: (controller, containerEl) => new MemoFlowBasesStudyView(controller, containerEl),
    });
    return {
      registered: true,
      degraded: false,
      viewId: BASES_VIEW_ID,
      reason: 'OK',
    };
  } catch (error) {
    return {
      registered: false,
      degraded: true,
      viewId: BASES_VIEW_ID,
      reason: error?.message || 'REGISTER_BASES_VIEW_FAILED',
    };
  }
}

module.exports = {
  BASES_VIEW_ID,
  BASES_VIEW_NAME,
  BASES_VIEW_ICON,
  BASES_ALLOWED_COMMANDS,
  detectBasesSupport,
  buildBasesStudyRow,
  dispatchBasesAction,
  renderBasesStudyTable,
  registerMemoFlowBasesView,
};

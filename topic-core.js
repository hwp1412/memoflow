'use strict';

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
// Supports configurable topic/item ratios ('1:1', '1:3', '2:1', 'topics-first',
// 'cards-first', 'T:C', or { topicRatio, itemRatio, startWith }); defaults to 1:1.
function interleaveLearningItems(items, score = () => 0, options = undefined) {
  const list = Array.isArray(items) ? items : [];
  const ranked = list.slice().sort((a, b) => score(b) - score(a));
  const topics = ranked.filter(item => item?.fm?.type !== 'card' && item?.type !== 'card');
  const cards = ranked.filter(item => item?.fm?.type === 'card' || item?.type === 'card');
  if (!topics.length || !cards.length) return ranked;

  let mode = 'ratio';
  let topicRatio = 1;
  let itemRatio = 1;
  let startWith = 'auto';

  const applyPreset = raw => {
    const clean = String(raw || '').trim().toLowerCase();
    if (!clean || clean === '1:1' || clean === 'balanced') {
      mode = 'ratio'; topicRatio = 1; itemRatio = 1; return;
    }
    if (clean === '1:3' || clean === 'card-heavy') {
      mode = 'ratio'; topicRatio = 1; itemRatio = 3; return;
    }
    if (clean === '2:1' || clean === 'topic-heavy') {
      mode = 'ratio'; topicRatio = 2; itemRatio = 1; return;
    }
    if (clean === 'topics-first') {
      mode = 'topics-first'; topicRatio = 1; itemRatio = 0; return;
    }
    if (clean === 'cards-first') {
      mode = 'cards-first'; topicRatio = 0; itemRatio = 1; return;
    }
    const match = /^(\d+)\s*:\s*(\d+)$/.exec(clean);
    if (match) {
      const t = Number(match[1]);
      const c = Number(match[2]);
      if (t === 0 && c > 0) { mode = 'cards-first'; topicRatio = 0; itemRatio = 1; return; }
      if (c === 0 && t > 0) { mode = 'topics-first'; topicRatio = 1; itemRatio = 0; return; }
      if (Number.isInteger(t) && t >= 1 && t <= 20 && Number.isInteger(c) && c >= 1 && c <= 20) {
        mode = 'ratio'; topicRatio = t; itemRatio = c; return;
      }
    }
    throw new RangeError(`Unsupported topic/item ratio preset: ${raw}`);
  };

  if (options !== undefined && options !== null && options !== '') {
    if (typeof options === 'string') {
      applyPreset(options);
    } else if (typeof options === 'object' && !Array.isArray(options)) {
      if (options.startWith === 'topic' || options.startWith === 'card' || options.startWith === 'score') {
        startWith = options.startWith;
      }
      if (typeof options.preset === 'string' && options.preset.trim()) {
        applyPreset(options.preset);
      } else if (typeof options.ratio === 'string' && options.ratio.trim()) {
        applyPreset(options.ratio);
      } else if (options.mode === 'topics-first' || options.mode === 'cards-first') {
        applyPreset(options.mode);
      } else if (options.topicRatio != null || options.itemRatio != null) {
        const t = options.topicRatio != null ? Number(options.topicRatio) : 1;
        const c = options.itemRatio != null ? Number(options.itemRatio) : 1;
        if (t === 0 && c > 0) { mode = 'cards-first'; topicRatio = 0; itemRatio = 1; }
        else if (c === 0 && t > 0) { mode = 'topics-first'; topicRatio = 1; itemRatio = 0; }
        else if (Number.isInteger(t) && t >= 1 && t <= 20 && Number.isInteger(c) && c >= 1 && c <= 20) {
          mode = 'ratio'; topicRatio = t; itemRatio = c;
        } else {
          throw new RangeError('topicRatio and itemRatio must be integers between 1 and 20');
        }
      }
    } else {
      throw new RangeError('topic/item ratio options must be a string preset or plain object');
    }
  }

  if (mode === 'topics-first') return topics.concat(cards);
  if (mode === 'cards-first') return cards.concat(topics);

  const out = [];
  let next;
  if (startWith === 'topic' || startWith === 'card') {
    next = startWith;
  } else if (startWith === 'score' || (topicRatio === 1 && itemRatio === 1)) {
    next = score(cards[0]) > score(topics[0]) ? 'card' : 'topic';
  } else {
    next = 'topic';
  }
  while (topics.length || cards.length) {
    const primary = next === 'card' ? cards : topics;
    const quota = next === 'card' ? itemRatio : topicRatio;
    if (primary.length) {
      const take = Math.min(quota, primary.length);
      for (let i = 0; i < take; i += 1) out.push(primary.shift());
    } else {
      const fallback = next === 'card' ? topics : cards;
      while (fallback.length) out.push(fallback.shift());
      break;
    }
    next = next === 'card' ? 'topic' : 'card';
  }
  return out;
}
// <<< topic-core-functions

const {
  interleaveByRatio,
  interleavePreservingOrder,
  parseTopicItemRatio,
  normalizeTopicItemRatio,
  RATIO_PRESETS,
} = require('./src/supermemo/topic-item-ratio.js');

function interleaveLearningItemsWithRatio(items, score = () => 0, options = undefined) {
  if (options === undefined || options === null) {
    return interleaveLearningItems(items, score);
  }
  return interleaveByRatio(items, score, options);
}

module.exports = {
  progressAwareAFactor,
  hasProgressAdvanced,
  interleaveLearningItems: interleaveLearningItemsWithRatio,
  interleavePreservingOrder,
  parseTopicItemRatio,
  normalizeTopicItemRatio,
  RATIO_PRESETS,
};

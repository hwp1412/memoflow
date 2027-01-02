'use strict';

// Configurable Topic / Item (card) interleaving ratios for mixed learning sessions.
//
// Presets:
//   - '1:1' / 'balanced'    : 1 topic : 1 card (default; 100% compatible with legacy 1:1)
//   - '1:3' / 'card-heavy'  : 1 topic : 3 cards
//   - '2:1' / 'topic-heavy' : 2 topics : 1 card
//   - 'topics-first'        : all ranked topics first, then all ranked cards
//   - 'cards-first'         : all ranked cards first, then all ranked topics
// Also supports arbitrary positive integer ratios `{ topicRatio, itemRatio }` or `'T:C'`.

const MAX_RATIO_PART = 20;

const RATIO_PRESETS = Object.freeze({
  balanced: Object.freeze({ preset: 'balanced', mode: 'ratio', topicRatio: 1, itemRatio: 1, label: '均衡 1:1' }),
  '1:1': Object.freeze({ preset: '1:1', mode: 'ratio', topicRatio: 1, itemRatio: 1, label: '均衡 1:1' }),
  '1:3': Object.freeze({ preset: '1:3', mode: 'ratio', topicRatio: 1, itemRatio: 3, label: '卡片优先 1:3' }),
  'card-heavy': Object.freeze({ preset: 'card-heavy', mode: 'ratio', topicRatio: 1, itemRatio: 3, label: '卡片优先 1:3' }),
  '2:1': Object.freeze({ preset: '2:1', mode: 'ratio', topicRatio: 2, itemRatio: 1, label: '阅读优先 2:1' }),
  'topic-heavy': Object.freeze({ preset: 'topic-heavy', mode: 'ratio', topicRatio: 2, itemRatio: 1, label: '阅读优先 2:1' }),
  'topics-first': Object.freeze({ preset: 'topics-first', mode: 'topics-first', topicRatio: 1, itemRatio: 0, label: '先阅读后卡片' }),
  'cards-first': Object.freeze({ preset: 'cards-first', mode: 'cards-first', topicRatio: 0, itemRatio: 1, label: '先卡片后阅读' }),
});

function parsePositiveRatioInt(value, field) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > MAX_RATIO_PART) {
    throw new RangeError(`${field} must be an integer between 1 and ${MAX_RATIO_PART}`);
  }
  return n;
}

function parseTopicItemRatio(input) {
  if (input == null || input === '') {
    return { ...RATIO_PRESETS['1:1'], startWith: 'auto' };
  }
  if (typeof input === 'string') {
    const clean = input.trim().toLowerCase();
    if (RATIO_PRESETS[clean]) {
      return { ...RATIO_PRESETS[clean], startWith: 'auto' };
    }
    const match = /^(\d+)\s*:\s*(\d+)$/.exec(clean);
    if (match) {
      const topicRatio = Number(match[1]);
      const itemRatio = Number(match[2]);
      if (topicRatio === 0 && itemRatio > 0) {
        return { ...RATIO_PRESETS['cards-first'], startWith: 'card' };
      }
      if (itemRatio === 0 && topicRatio > 0) {
        return { ...RATIO_PRESETS['topics-first'], startWith: 'topic' };
      }
      parsePositiveRatioInt(topicRatio, 'topicRatio');
      parsePositiveRatioInt(itemRatio, 'itemRatio');
      return {
        preset: `${topicRatio}:${itemRatio}`,
        mode: 'ratio',
        topicRatio,
        itemRatio,
        label: `自定义 ${topicRatio}:${itemRatio}`,
        startWith: 'auto',
      };
    }
    throw new RangeError(`Unsupported topic/item ratio preset: ${input}`);
  }

  if (typeof input === 'object' && !Array.isArray(input)) {
    const startWith = input.startWith === 'topic' || input.startWith === 'card' || input.startWith === 'score'
      ? input.startWith
      : 'auto';

    if (typeof input.preset === 'string' && input.preset.trim()) {
      const parsed = parseTopicItemRatio(input.preset);
      return { ...parsed, startWith };
    }
    if (typeof input.ratio === 'string' && input.ratio.trim()) {
      const parsed = parseTopicItemRatio(input.ratio);
      return { ...parsed, startWith };
    }
    if (input.mode === 'topics-first') {
      return { ...RATIO_PRESETS['topics-first'], startWith: 'topic' };
    }
    if (input.mode === 'cards-first') {
      return { ...RATIO_PRESETS['cards-first'], startWith: 'card' };
    }

    const hasTopic = input.topicRatio !== undefined && input.topicRatio !== null;
    const hasItem = input.itemRatio !== undefined && input.itemRatio !== null;
    if (!hasTopic && !hasItem) {
      return { ...RATIO_PRESETS['1:1'], startWith };
    }
    const rawTopic = hasTopic ? Number(input.topicRatio) : 1;
    const rawItem = hasItem ? Number(input.itemRatio) : 1;
    if (rawTopic === 0 && rawItem > 0) {
      return { ...RATIO_PRESETS['cards-first'], startWith: 'card' };
    }
    if (rawItem === 0 && rawTopic > 0) {
      return { ...RATIO_PRESETS['topics-first'], startWith: 'topic' };
    }
    const topicRatio = parsePositiveRatioInt(rawTopic, 'topicRatio');
    const itemRatio = parsePositiveRatioInt(rawItem, 'itemRatio');
    return {
      preset: `${topicRatio}:${itemRatio}`,
      mode: 'ratio',
      topicRatio,
      itemRatio,
      label: topicRatio === 1 && itemRatio === 1 ? '均衡 1:1' : `自定义 ${topicRatio}:${itemRatio}`,
      startWith,
    };
  }

  throw new RangeError('topic/item ratio options must be a string preset or plain object');
}

function normalizeTopicItemRatio(options) {
  try {
    return { ok: true, config: parseTopicItemRatio(options) };
  } catch (error) {
    return { ok: false, code: 'E_RATIO_INVALID', message: error.message };
  }
}

function isCardItem(item) {
  return item?.fm?.type === 'card' || item?.type === 'card';
}

function interleaveByRatio(items, score = () => 0, options = undefined) {
  const list = Array.isArray(items) ? items : [];
  const cfg = parseTopicItemRatio(options);
  const ranked = list.slice().sort((a, b) => score(b) - score(a));
  const topics = ranked.filter(item => !isCardItem(item));
  const cards = ranked.filter(item => isCardItem(item));
  if (!topics.length || !cards.length) return ranked;

  if (cfg.mode === 'topics-first') {
    return topics.concat(cards);
  }
  if (cfg.mode === 'cards-first') {
    return cards.concat(topics);
  }

  const { topicRatio, itemRatio, startWith } = cfg;
  const out = [];

  // 1:1 with auto startWith mirrors the exact legacy topic-core.js behavior.
  let turn;
  if (startWith === 'topic' || startWith === 'card') {
    turn = startWith;
  } else if (startWith === 'score' || (topicRatio === 1 && itemRatio === 1)) {
    turn = score(cards[0]) > score(topics[0]) ? 'card' : 'topic';
  } else {
    turn = 'topic';
  }

  while (topics.length || cards.length) {
    const primary = turn === 'card' ? cards : topics;
    const quota = turn === 'card' ? itemRatio : topicRatio;
    if (primary.length) {
      const take = Math.min(quota, primary.length);
      for (let i = 0; i < take; i += 1) {
        out.push(primary.shift());
      }
    } else {
      const fallback = turn === 'card' ? topics : cards;
      while (fallback.length) {
        out.push(fallback.shift());
      }
      break;
    }
    turn = turn === 'card' ? 'topic' : 'card';
  }

  return out;
}

function interleavePreservingOrder(topicsInput, cardsInput, options = undefined) {
  const topics = Array.isArray(topicsInput) ? topicsInput.slice() : [];
  const cards = Array.isArray(cardsInput) ? cardsInput.slice() : [];
  const cfg = parseTopicItemRatio(options);
  if (!topics.length || !cards.length) return topics.concat(cards);

  if (cfg.mode === 'topics-first') {
    return topics.concat(cards);
  }
  if (cfg.mode === 'cards-first') {
    return cards.concat(topics);
  }

  const { topicRatio, itemRatio, startWith } = cfg;
  const out = [];
  let turn = (startWith === 'topic' || startWith === 'card') ? startWith : 'topic';

  while (topics.length || cards.length) {
    const primary = turn === 'card' ? cards : topics;
    const quota = turn === 'card' ? itemRatio : topicRatio;
    if (primary.length) {
      const take = Math.min(quota, primary.length);
      for (let i = 0; i < take; i += 1) {
        out.push(primary.shift());
      }
    } else {
      const fallback = turn === 'card' ? topics : cards;
      while (fallback.length) {
        out.push(fallback.shift());
      }
      break;
    }
    turn = turn === 'card' ? 'topic' : 'card';
  }
  return out;
}

function describeTopicItemRatio(options) {
  const cfg = parseTopicItemRatio(options);
  if (cfg.mode === 'topics-first') return '先阅读全部 Topic，再复习全部卡片（topics-first）';
  if (cfg.mode === 'cards-first') return '先复习全部卡片，再阅读全部 Topic（cards-first）';
  return `每 ${cfg.topicRatio} 个阅读 Topic 搭配 ${cfg.itemRatio} 张记忆卡（${cfg.topicRatio}:${cfg.itemRatio}）`;
}

module.exports = {
  MAX_RATIO_PART,
  RATIO_PRESETS,
  parseTopicItemRatio,
  normalizeTopicItemRatio,
  interleaveByRatio,
  interleavePreservingOrder,
  describeTopicItemRatio,
};

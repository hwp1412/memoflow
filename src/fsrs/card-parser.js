'use strict';

const FRONTMATTER_RE = /^---\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/;
const SR_COMMENT_RE = /<!--\s*SR:[\s\S]*?-->/gi;
const ANKI_CLOZE_RE = /\{\{c(\d+)::([\s\S]*?)(?:::(.*?))?\}\}/g;
const SR_NUMBERED_CLOZE_RE = /==(\d+);;([^=\n]+?)(?:;;([^=\n]+?))?==/g;
const PLAIN_CLOZE_RE = /==([^=\n]+)==/g;

function stripFrontmatterAndComments(content) {
  let text = String(content == null ? '' : content).replace(/\r\n/g, '\n');
  text = text.replace(FRONTMATTER_RE, '');
  text = text.replace(SR_COMMENT_RE, '');
  return text.trim();
}

function normalizeClozeSyntax(text) {
  return String(text || '').replace(
    ANKI_CLOZE_RE,
    (_m, seq, answer, hint) => `==${seq};;${String(answer).trim()}${hint ? `;;${String(hint).trim()}` : ''}==`,
  );
}

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseClozeSubCards(body) {
  const normalized = normalizeClozeSyntax(body);
  const seqSet = new Set();
  SR_NUMBERED_CLOZE_RE.lastIndex = 0;
  let match;
  while ((match = SR_NUMBERED_CLOZE_RE.exec(normalized))) {
    seqSet.add(Number(match[1]));
  }

  if (seqSet.size > 0) {
    const seqs = Array.from(seqSet).sort((a, b) => a - b);
    return seqs.map(targetSeq => {
      const front = normalized.replace(SR_NUMBERED_CLOZE_RE, (_m, seq, answer, hint) => {
        if (Number(seq) === targetSeq) {
          return hint ? `[${String(hint).trim()}]` : '[...]';
        }
        return String(answer).trim();
      });
      const back = normalized.replace(SR_NUMBERED_CLOZE_RE, (_m, seq, answer) => {
        const clean = String(answer).trim();
        return Number(seq) === targetSeq ? `**${clean}**` : clean;
      });
      return { key: `cloze-${targetSeq}`, format: 'cloze', front, back };
    });
  }

  if (PLAIN_CLOZE_RE.test(normalized)) {
    PLAIN_CLOZE_RE.lastIndex = 0;
    const front = normalized.replace(PLAIN_CLOZE_RE, '[...]');
    const back = normalized.replace(PLAIN_CLOZE_RE, (_m, answer) => `**${String(answer).trim()}**`);
    return [{ key: 'cloze-1', format: 'cloze', front, back }];
  }

  return null;
}

function splitOnStandaloneSeparator(body, separator) {
  const sep = String(separator || '').trim();
  if (!sep) return null;
  const re = new RegExp(`(?:^|\\n)[ \\t]*${escapeRegExp(sep)}[ \\t]*(?:\\n|$)`);
  const match = re.exec(body);
  if (!match) return null;
  const front = body.slice(0, match.index).trim();
  const back = body.slice(match.index + match[0].length).trim();
  if (!front && !back) return null;
  return { front, back };
}

function parseCardNote(content, { multilineCardSeparator = '?', multilineReversedCardSeparator = '??' } = {}) {
  const body = stripFrontmatterAndComments(content);
  if (!body) return [];

  const clozeCards = parseClozeSubCards(body);
  if (clozeCards) return clozeCards;

  const reverse = splitOnStandaloneSeparator(body, multilineReversedCardSeparator || '??');
  if (reverse) {
    return [
      { key: 'rev-fwd', format: 'reverse', front: reverse.front, back: reverse.back },
      { key: 'rev-bwd', format: 'reverse', front: reverse.back, back: reverse.front },
    ];
  }

  const basic = splitOnStandaloneSeparator(body, multilineCardSeparator || '?');
  if (basic) {
    return [{ key: 'basic-0', format: 'basic', front: basic.front, back: basic.back }];
  }

  return [{ key: 'basic-0', format: 'basic', front: body, back: '（无独立背面内容）' }];
}

module.exports = {
  stripFrontmatterAndComments,
  normalizeClozeSyntax,
  parseCardNote,
};

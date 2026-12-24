'use strict';

const TOC_LINE_RE = /^(\d+)\s*(?:[-–—]\s*(\d+))?\s*[:：]\s*(.+)$/;

function parseTocText(rawText, { totalPages = null } = {}) {
  const lines = String(rawText == null ? '' : rawText)
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  if (!lines.length) {
    return { ok: false, message: '请输入至少一条章节记录。' };
  }

  const total = Number.isInteger(Number(totalPages)) && Number(totalPages) > 0
    ? Number(totalPages)
    : null;
  const chapters = [];
  for (const line of lines) {
    const match = TOC_LINE_RE.exec(line);
    if (!match) {
      return { ok: false, message: `无法解析行：「${line}」（格式应为 起始页-结束页: 标题 或 起始页: 标题）` };
    }
    const title = match[3].trim();
    if (!title) {
      return { ok: false, message: `缺少章节标题：「${line}」` };
    }
    chapters.push({
      start: Number(match[1]),
      end: match[2] ? Number(match[2]) : null,
      title,
    });
  }

  for (let i = 0; i < chapters.length; i++) {
    if (chapters[i].end == null) {
      chapters[i].end = i + 1 < chapters.length
        ? chapters[i + 1].start - 1
        : (total || chapters[i].start);
    }
  }

  for (let i = 0; i < chapters.length; i++) {
    const cur = chapters[i];
    const prev = chapters[i - 1];
    if (cur.start < 1 || cur.end < cur.start) {
      return { ok: false, message: `章节「${cur.title}」的页码范围无效（${cur.start}-${cur.end}）。` };
    }
    if (prev && cur.start <= prev.end) {
      return { ok: false, message: `章节「${cur.title}」与上一章页码重叠或顺序错误。` };
    }
    if (total && cur.end > total) {
      return { ok: false, message: `章节「${cur.title}」超出总页数（${total}）。` };
    }
  }

  return { ok: true, chapters };
}

function formatChaptersAsTocText(chapters) {
  if (!Array.isArray(chapters) || !chapters.length) return '';
  return chapters.map(ch => `${ch.start}-${ch.end}: ${ch.title}`).join('\n');
}

async function resolveOutlineChapters({ outline, resolveDestPage, totalPages = null, maxDepth = 1 } = {}) {
  if (!Array.isArray(outline) || !outline.length || typeof resolveDestPage !== 'function') {
    return { chapters: [], tocText: '' };
  }
  const total = Number.isInteger(Number(totalPages)) && Number(totalPages) > 0
    ? Number(totalPages)
    : null;
  const rootItems = (
    outline.length === 1
    && Array.isArray(outline[0]?.items)
    && outline[0].items.length > 0
    && maxDepth === 1
  )
    ? outline[0].items
    : outline;

  const collected = [];
  let order = 0;
  async function walk(items, depth) {
    if (!Array.isArray(items) || depth > maxDepth) return;
    for (const entry of items) {
      const title = String(entry?.title || '').replace(/\s+/g, ' ').trim();
      if (title) {
        let page = null;
        try {
          page = await resolveDestPage(entry.dest);
        } catch {
          page = null;
        }
        const pageNum = Number(page);
        if (Number.isInteger(pageNum) && pageNum >= 1 && (!total || pageNum <= total)) {
          collected.push({ start: pageNum, title, order: order++ });
        }
      }
      if (depth < maxDepth && Array.isArray(entry?.items) && entry.items.length) {
        await walk(entry.items, depth + 1);
      }
    }
  }

  await walk(rootItems, 1);
  if (!collected.length) return { chapters: [], tocText: '' };

  collected.sort((a, b) => a.start - b.start || a.order - b.order);
  const deduped = [];
  const seenStarts = new Set();
  for (const item of collected) {
    if (seenStarts.has(item.start)) continue;
    seenStarts.add(item.start);
    deduped.push(item);
  }

  const chapters = deduped.map((item, idx) => ({
    start: item.start,
    end: idx + 1 < deduped.length
      ? deduped[idx + 1].start - 1
      : (total && total >= item.start ? total : item.start),
    title: item.title,
  }));

  return { chapters, tocText: formatChaptersAsTocText(chapters) };
}

async function extractPdfOutline(pdfDoc, { maxDepth = 1 } = {}) {
  if (!pdfDoc || typeof pdfDoc.getOutline !== 'function') {
    return { chapters: [], tocText: '' };
  }
  let outline = null;
  try {
    outline = await pdfDoc.getOutline();
  } catch {
    return { chapters: [], tocText: '' };
  }
  if (!Array.isArray(outline) || !outline.length) {
    return { chapters: [], tocText: '' };
  }

  const resolveDestPage = async dest => {
    if (!dest) return null;
    let resolved = dest;
    if (typeof resolved === 'string') {
      if (typeof pdfDoc.getDestination !== 'function') return null;
      resolved = await pdfDoc.getDestination(resolved);
    }
    if (!Array.isArray(resolved) || !resolved.length) return null;
    const ref = resolved[0];
    if (ref == null || typeof pdfDoc.getPageIndex !== 'function') return null;
    const pageIndex = await pdfDoc.getPageIndex(ref);
    return Number.isInteger(pageIndex) && pageIndex >= 0 ? pageIndex + 1 : null;
  };

  return resolveOutlineChapters({
    outline,
    resolveDestPage,
    totalPages: Number(pdfDoc.numPages) || null,
    maxDepth,
  });
}

function sanitizeChapterFilename(name) {
  const cleaned = String(name == null ? '' : name)
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 120)
    .trim();
  return cleaned;
}

function buildChapterNoteContent({
  parentTitle,
  chapter,
  index,
  totalPages = null,
  priority = 50,
  interval = 3,
  nextReview,
  dateAdded,
  sourceType = 'pdf',
  pdfPath = null,
  pdfVaultPath = null,
  aFactor = 1.5,
}) {
  const total = Number.isInteger(Number(totalPages)) && Number(totalPages) > 0
    ? Number(totalPages)
    : null;
  const lines = [
    '---',
    'type: source',
    `source_type: ${sourceType || 'pdf'}`,
    'status: active',
    `priority: ${priority}`,
    `parent: ${JSON.stringify(`[[${parentTitle}]]`)}`,
    `chapter_num: ${index + 1}`,
    `next_review: ${nextReview}`,
    `interval: ${interval}`,
    `a_factor: ${aFactor}`,
    'review_count: 0',
    'last_reviewed:',
    `read_point: ${chapter.start}`,
    `page_start: ${chapter.start}`,
    `page_end: ${chapter.end}`,
  ];
  if (total) lines.push(`total_pages: ${total}`);
  if (pdfPath) lines.push(`pdf_path: ${JSON.stringify(String(pdfPath))}`);
  if (pdfVaultPath) lines.push(`pdf_vault_path: ${JSON.stringify(String(pdfVaultPath))}`);
  lines.push(
    `date_added: ${dateAdded}`,
    'tags:',
    '  - incremental-reading',
    '  - ir/source',
    '  - ir/chapter',
    '---',
    '',
    `# ${chapter.title}`,
    '',
    '> [!tip] Parent',
    `> [[${parentTitle}]] — pages ${chapter.start}–${chapter.end} (${chapter.end - chapter.start + 1}p)`,
    '',
    '## Notes',
    '',
    '',
    '## Extracts',
    '',
  );
  return lines.join('\n');
}

module.exports = {
  parseTocText,
  formatChaptersAsTocText,
  resolveOutlineChapters,
  extractPdfOutline,
  sanitizeChapterFilename,
  buildChapterNoteContent,
};

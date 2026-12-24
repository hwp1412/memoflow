'use strict';

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  laquo: '«',
  raquo: '»',
};

function decodeHtmlEntities(text) {
  return String(text == null ? '' : text).replace(
    /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
    (match, entity) => {
      const lower = entity.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower)) {
        return NAMED_ENTITIES[lower];
      }
      if (lower.startsWith('#x')) {
        const cp = Number.parseInt(lower.slice(2), 16);
        if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) return String.fromCodePoint(cp);
      } else if (lower.startsWith('#')) {
        const cp = Number.parseInt(lower.slice(1), 10);
        if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) return String.fromCodePoint(cp);
      }
      return match;
    },
  );
}

function readAttr(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const match = re.exec(String(tag || ''));
  if (!match) return '';
  return decodeHtmlEntities((match[1] ?? match[2] ?? match[3] ?? '').trim());
}

function stripTagsPlain(html) {
  return decodeHtmlEntities(String(html || '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractMetaContent(html, attrName, attrValue) {
  const re = /<meta\b[^>]*>/gi;
  let match;
  while ((match = re.exec(html))) {
    const tag = match[0];
    if (readAttr(tag, attrName).toLowerCase() === attrValue.toLowerCase()) {
      const content = readAttr(tag, 'content');
      if (content) return content;
    }
  }
  return '';
}

function extractLinkHref(html, relValue) {
  const re = /<link\b[^>]*>/gi;
  let match;
  while ((match = re.exec(html))) {
    const tag = match[0];
    if (readAttr(tag, 'rel').toLowerCase().split(/\s+/).includes(relValue.toLowerCase())) {
      const href = readAttr(tag, 'href');
      if (href) return href;
    }
  }
  return '';
}

function extractHtmlMetadata(html, fallbackTitle = '未命名网页') {
  const source = String(html == null ? '' : html);
  const ogTitle = extractMetaContent(source, 'property', 'og:title');
  const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(source);
  const h1Tag = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(source);
  const title = (
    ogTitle
    || (titleTag ? stripTagsPlain(titleTag[1]) : '')
    || (h1Tag ? stripTagsPlain(h1Tag[1]) : '')
    || String(fallbackTitle || '未命名网页')
  ).trim();

  const author = extractMetaContent(source, 'name', 'author') || null;
  const canonical = extractLinkHref(source, 'canonical')
    || extractMetaContent(source, 'property', 'og:url')
    || null;
  const baseMatch = /<base\b[^>]*>/i.exec(source);
  const baseUrl = (baseMatch ? readAttr(baseMatch[0], 'href') : '') || canonical || null;

  return {
    title,
    author,
    sourceUrl: canonical ? resolveRelativeUrl(canonical, baseUrl) || canonical : null,
    baseUrl,
  };
}

function resolveRelativeUrl(href, baseUrl = null) {
  const raw = String(href == null ? '' : href).trim();
  if (!raw || raw.startsWith('#')) return null;
  if (/^(?:javascript|data|vbscript):/i.test(raw)) return null;
  if (/^https?:\/\//i.test(raw)) return raw;
  if (!baseUrl) return null;
  try {
    const resolved = new URL(raw, baseUrl).href;
    return /^https?:\/\//i.test(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

function extractMainFragment(html) {
  for (const tag of ['article', 'main']) {
    const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(html);
    if (match && stripTagsPlain(match[1]).length >= 120) {
      return match[1];
    }
  }
  const body = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  return body ? body[1] : html;
}

function htmlToCleanMarkdown(html, { baseUrl = null, maxLinks = 40 } = {}) {
  let content = String(html == null ? '' : html);
  content = content.replace(/<!--[\s\S]*?-->/g, '');
  content = extractMainFragment(content);

  for (const noisy of ['script', 'style', 'noscript', 'svg', 'template', 'iframe', 'nav', 'footer', 'aside']) {
    content = content.replace(new RegExp(`<${noisy}\\b[^>]*>[\\s\\S]*?<\\/${noisy}>`, 'gi'), '');
  }

  const codeBlocks = [];
  content = content.replace(
    /<pre\b[^>]*>\s*(?:<code\b[^>]*>)?([\s\S]*?)(?:<\/code>)?\s*<\/pre>/gi,
    (_m, inner) => {
      const code = decodeHtmlEntities(String(inner || '').replace(/<[^>]+>/g, '')).replace(/\r\n/g, '\n');
      const token = `__MF_CODE_BLOCK_${codeBlocks.length}__`;
      codeBlocks.push(`\n\n\`\`\`\n${code.replace(/\s+$/, '')}\n\`\`\`\n\n`);
      return token;
    },
  );

  const links = [];
  const seenLinks = new Set();
  const recordLink = (text, href) => {
    if (!href || seenLinks.has(href) || links.length >= maxLinks) return;
    seenLinks.add(href);
    links.push({ text: String(text || href).trim() || href, href });
  };

  content = content.replace(/<img\b[^>]*>/gi, tag => {
    const src = readAttr(tag, 'src');
    if (!src || /^data:/i.test(src)) return '';
    const resolved = resolveRelativeUrl(src, baseUrl) || src;
    if (/^(?:javascript|data|vbscript):/i.test(resolved)) return '';
    const alt = readAttr(tag, 'alt').replace(/[\[\]]/g, '');
    return `![${alt}](${resolved})`;
  });

  content = content.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_m, attrs, inner) => {
    const label = stripTagsPlain(inner);
    const rawHref = readAttr(`<a ${attrs}>`, 'href');
    const resolved = resolveRelativeUrl(rawHref, baseUrl);
    if (!resolved) return label;
    recordLink(label, resolved);
    const safeLabel = label || resolved;
    return `[${safeLabel}](${resolved})`;
  });

  content = content.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level, inner) => {
    const heading = stripTagsPlain(inner);
    return heading ? `\n\n${'#'.repeat(Number(level))} ${heading}\n\n` : '\n\n';
  });
  content = content.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner) => {
    const text = stripTagsPlain(inner);
    return text ? `\n\n> ${text}\n\n` : '\n\n';
  });
  content = content.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner) => {
    const item = decodeHtmlEntities(String(inner || '').replace(/<[^>]+>/g, ''))
      .replace(/[ \t]+/g, ' ')
      .trim();
    return item ? `\n- ${item}` : '';
  });
  content = content.replace(/<\/?(?:ul|ol)\b[^>]*>/gi, '\n\n');
  content = content.replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, '**$1**');
  content = content.replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, '*$1*');
  content = content.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner) => {
    const text = decodeHtmlEntities(String(inner || '').replace(/<[^>]+>/g, ''));
    return text ? `\`${text}\`` : '';
  });
  content = content.replace(/<br\s*\/?>/gi, '\n');
  content = content.replace(/<hr\s*\/?>/gi, '\n\n---\n\n');
  content = content.replace(/<\/?(?:p|div|section|header|tr)\b[^>]*>/gi, '\n\n');
  content = content.replace(/<[^>]+>/g, '');

  let markdown = decodeHtmlEntities(content)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  for (let i = 0; i < codeBlocks.length; i++) {
    markdown = markdown.replace(`__MF_CODE_BLOCK_${i}__`, codeBlocks[i]);
  }
  markdown = markdown.replace(/\n{3,}/g, '\n\n').trim();

  return {
    markdown,
    links,
    charCount: markdown.length,
  };
}

function sanitizeHtmlNoteTitle(title) {
  const cleaned = String(title == null ? '' : title)
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 100)
    .trim();
  return cleaned || '导入网页';
}

function buildHtmlSourceNote({
  title,
  markdown,
  htmlVaultPath = null,
  sourceUrl = null,
  author = null,
  priority = 50,
  interval = 3,
  nextReview,
  dateAdded,
  links = [],
} = {}) {
  const lines = [
    '---',
    'type: source',
    'source_type: html',
    'status: active',
    `priority: ${priority}`,
    `next_review: ${nextReview}`,
    `interval: ${interval}`,
    'a_factor: 1.5',
    'review_count: 0',
    'last_reviewed:',
    `date_added: ${dateAdded}`,
  ];
  if (htmlVaultPath) lines.push(`html_vault_path: ${JSON.stringify(String(htmlVaultPath))}`);
  if (sourceUrl) lines.push(`source_url: ${JSON.stringify(String(sourceUrl))}`);
  if (author) lines.push(`author: ${JSON.stringify(String(author))}`);
  lines.push(
    'tags:',
    '  - incremental-reading',
    '  - ir/source',
    '  - ir/html',
    '---',
    '',
    `# ${String(title || '导入网页').trim()}`,
    '',
  );

  const metaLines = [];
  if (sourceUrl) metaLines.push(`> 原始链接：${sourceUrl}`);
  if (htmlVaultPath) metaLines.push(`> 本地快照：[[${htmlVaultPath}]]`);
  if (author) metaLines.push(`> 作者：${author}`);
  if (metaLines.length) lines.push(...metaLines, '');

  lines.push(String(markdown || '').trim(), '');

  const refLinks = Array.isArray(links) ? links.slice(0, 20) : [];
  if (refLinks.length) {
    lines.push('## 参考链接', '');
    for (const link of refLinks) {
      lines.push(`- [${link.text}](${link.href})`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

module.exports = {
  decodeHtmlEntities,
  extractHtmlMetadata,
  resolveRelativeUrl,
  htmlToCleanMarkdown,
  sanitizeHtmlNoteTitle,
  buildHtmlSourceNote,
};

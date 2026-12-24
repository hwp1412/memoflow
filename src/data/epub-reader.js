'use strict';

const { decodeHtmlEntities } = require('./html-import.js');

const EOCD_SIG = 0x06054b50;
const CDH_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const MAX_EOCD_SCAN = 65557;
const UTF8_DECODER = new TextDecoder('utf-8');

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError('EPUB input must be an ArrayBuffer or Uint8Array');
}

function parseZipEntries(input) {
  const bytes = toUint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 22) throw new Error('Invalid ZIP/EPUB archive: file too short');

  const minOffset = Math.max(0, bytes.length - MAX_EOCD_SCAN);
  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('Invalid ZIP/EPUB archive: missing End of Central Directory');

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const entries = new Map();

  let offset = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (offset + 46 > bytes.length) break;
    if (view.getUint32(offset, true) !== CDH_SIG) break;
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);
    const nameStart = offset + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > bytes.length) break;
    const name = UTF8_DECODER.decode(bytes.subarray(nameStart, nameEnd));
    entries.set(name, {
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    offset = nameEnd + extraLen + commentLen;
  }

  return entries;
}

async function inflateRaw(compressedBytes) {
  if (typeof DecompressionStream !== 'function' || typeof Response !== 'function') {
    throw new Error('Current runtime does not support DecompressionStream("deflate-raw")');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(compressedBytes).then(() => writer.close());
  const bufPromise = new Response(ds.readable).arrayBuffer();
  const [, inflated] = await Promise.all([writePromise, bufPromise]);
  return new Uint8Array(inflated);
}

async function readZipEntryBytes(input, entry) {
  if (!entry) return null;
  const bytes = toUint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const local = entry.localHeaderOffset;
  if (local + 30 > bytes.length || view.getUint32(local, true) !== LFH_SIG) {
    throw new Error(`Invalid local file header for "${entry.name}"`);
  }
  const nameLen = view.getUint16(local + 26, true);
  const extraLen = view.getUint16(local + 28, true);
  const dataStart = local + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.length) {
    throw new Error(`Truncated ZIP entry "${entry.name}"`);
  }
  const payload = bytes.slice(dataStart, dataEnd);
  if (entry.method === 0) return payload;
  if (entry.method === 8) return inflateRaw(payload);
  throw new Error(`Unsupported ZIP compression method ${entry.method} for "${entry.name}"`);
}

async function readZipEntryText(input, entry) {
  const bytes = await readZipEntryBytes(input, entry);
  return bytes ? UTF8_DECODER.decode(bytes) : '';
}

function findZipEntry(entries, targetPath) {
  if (!targetPath) return null;
  if (entries.has(targetPath)) return entries.get(targetPath);
  const normalized = targetPath.replace(/^\/+/, '');
  if (entries.has(normalized)) return entries.get(normalized);
  const lower = normalized.toLowerCase();
  for (const [key, value] of entries.entries()) {
    if (key.toLowerCase() === lower) return value;
  }
  return null;
}

function readXmlAttr(tag, attrName) {
  const re = new RegExp(`(?:^|\\s)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const match = re.exec(String(tag || ''));
  return match ? decodeHtmlEntities((match[1] ?? match[2] ?? '').trim()) : '';
}

function safeDecodeComponent(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function resolveZipRelativePath(baseFilePath, relHref) {
  const raw = String(relHref == null ? '' : relHref).split('#')[0].split('?')[0].trim();
  if (!raw) return '';
  const decoded = safeDecodeComponent(raw).replace(/\\/g, '/');
  if (decoded.startsWith('/')) {
    return normalizeSegments(decoded.slice(1));
  }
  const base = String(baseFilePath || '').replace(/\\/g, '/');
  const lastSlash = base.lastIndexOf('/');
  const baseDir = lastSlash >= 0 ? base.slice(0, lastSlash) : '';
  const combined = baseDir ? `${baseDir}/${decoded}` : decoded;
  return normalizeSegments(combined);
}

function normalizeSegments(p) {
  const out = [];
  for (const part of String(p || '').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

function splitHrefAndFragment(rawHref) {
  const str = String(rawHref == null ? '' : rawHref).trim();
  const hashIdx = str.indexOf('#');
  if (hashIdx < 0) return { href: str, fragment: null };
  return {
    href: str.slice(0, hashIdx),
    fragment: str.slice(hashIdx + 1) || null,
  };
}

function parseContainerXml(xml) {
  const match = /<rootfile\b[^>]*>/i.exec(String(xml || ''));
  if (!match) return null;
  const fullPath = readXmlAttr(match[0], 'full-path');
  return fullPath ? normalizeSegments(fullPath) : null;
}

function stripInlineTagsPlain(str) {
  return decodeHtmlEntities(String(str || '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function parseOpfPackage(xml, opfPath = '') {
  const source = String(xml || '');
  const titleMatch = /<(?:dc:)?title\b[^>]*>([\s\S]*?)<\/(?:dc:)?title>/i.exec(source);
  const creatorMatch = /<(?:dc:)?creator\b[^>]*>([\s\S]*?)<\/(?:dc:)?creator>/i.exec(source);
  const langMatch = /<(?:dc:)?language\b[^>]*>([\s\S]*?)<\/(?:dc:)?language>/i.exec(source);

  const manifest = new Map();
  let ncxHref = null;
  let navHref = null;

  const itemRe = /<item\b[^>]*\/?>/gi;
  let match;
  while ((match = itemRe.exec(source))) {
    const tag = match[0];
    const id = readXmlAttr(tag, 'id');
    const rawHref = readXmlAttr(tag, 'href');
    const mediaType = readXmlAttr(tag, 'media-type');
    const properties = readXmlAttr(tag, 'properties');
    if (!id || !rawHref) continue;
    const href = resolveZipRelativePath(opfPath, rawHref);
    const entry = { id, href, mediaType, properties };
    manifest.set(id, entry);
    if (!ncxHref && /application\/x-dtbncx\+xml/i.test(mediaType)) {
      ncxHref = href;
    }
    if (!navHref && /\bnav\b/i.test(properties)) {
      navHref = href;
    }
  }

  const spineTag = /<spine\b[^>]*>/i.exec(source);
  const spineTocId = spineTag ? readXmlAttr(spineTag[0], 'toc') : '';
  if (!ncxHref && spineTocId && manifest.has(spineTocId)) {
    ncxHref = manifest.get(spineTocId).href;
  }

  const spine = [];
  const itemrefRe = /<itemref\b[^>]*\/?>/gi;
  while ((match = itemrefRe.exec(source))) {
    const idref = readXmlAttr(match[0], 'idref');
    if (!idref || !manifest.has(idref)) continue;
    const linear = readXmlAttr(match[0], 'linear');
    if (linear && linear.toLowerCase() === 'no') continue;
    const manifestItem = manifest.get(idref);
    spine.push({
      index: spine.length,
      idref,
      href: manifestItem.href,
    });
  }

  return {
    title: titleMatch ? stripInlineTagsPlain(titleMatch[1]) : '',
    author: creatorMatch ? stripInlineTagsPlain(creatorMatch[1]) : null,
    language: langMatch ? stripInlineTagsPlain(langMatch[1]) : null,
    manifest,
    spine,
    ncxHref,
    navHref,
  };
}

function parseTocNcx(xml, ncxPath = '') {
  const source = String(xml || '');
  const items = [];
  const navPointRe = /<navPoint\b[^>]*>([\s\S]*?)<\/navPoint>/gi;
  let match;
  while ((match = navPointRe.exec(source))) {
    const block = match[1];
    const labelMatch = /<navLabel\b[^>]*>[\s\S]*?<text\b[^>]*>([\s\S]*?)<\/text>[\s\S]*?<\/navLabel>/i.exec(block);
    const contentMatch = /<content\b[^>]*\/?>/i.exec(block);
    if (!labelMatch || !contentMatch) continue;
    const title = stripInlineTagsPlain(labelMatch[1]);
    const rawSrc = readXmlAttr(contentMatch[0], 'src');
    if (!title || !rawSrc) continue;
    const { href: rawHref, fragment } = splitHrefAndFragment(rawSrc);
    const href = resolveZipRelativePath(ncxPath, rawHref);
    if (href) items.push({ title, href, fragment });
  }
  return items;
}

function parseNavXhtml(xml, navPath = '') {
  const source = String(xml || '');
  const navRe = /<nav\b([^>]*)>([\s\S]*?)<\/nav>/gi;
  let tocInner = '';
  let match;
  while ((match = navRe.exec(source))) {
    const attrs = `<nav ${match[1]}>`;
    const typeAttr = readXmlAttr(attrs, 'epub:type') || readXmlAttr(attrs, 'type');
    if (/\btoc\b/i.test(typeAttr)) {
      tocInner = match[2];
      break;
    }
    if (!tocInner) tocInner = match[2];
  }
  if (!tocInner) return [];

  const items = [];
  const linkRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  while ((match = linkRe.exec(tocInner))) {
    const rawHref = readXmlAttr(`<a ${match[1]}>`, 'href');
    const title = stripInlineTagsPlain(match[2]);
    if (!title || !rawHref) continue;
    const { href: rawPart, fragment } = splitHrefAndFragment(rawHref);
    const href = resolveZipRelativePath(navPath, rawPart);
    if (href) items.push({ title, href, fragment });
  }
  return items;
}

function xhtmlToReadingBlocks(xhtml) {
  let content = String(xhtml == null ? '' : xhtml);
  content = content.replace(/<!--[\s\S]*?-->/g, '');
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(content);
  if (bodyMatch) content = bodyMatch[1];

  for (const noisy of ['script', 'style', 'svg', 'noscript']) {
    content = content.replace(new RegExp(`<${noisy}\\b[^>]*>[\\s\\S]*?<\\/${noisy}>`, 'gi'), '');
  }

  const blocks = [];
  const blockRe = /<(h[1-6]|p|blockquote|li|pre)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let match;
  while ((match = blockRe.exec(content))) {
    const tag = match[1].toLowerCase();
    const rawInner = match[2];
    let text = '';
    if (tag === 'pre') {
      text = decodeHtmlEntities(rawInner.replace(/<[^>]+>/g, ''))
        .replace(/\r\n/g, '\n')
        .replace(/\s+$/, '');
    } else {
      text = stripInlineTagsPlain(rawInner.replace(/<br\s*\/?>/gi, ' '));
    }
    if (!text) continue;
    blocks.push({
      blockIndex: blocks.length,
      tag,
      text,
    });
  }

  if (!blocks.length) {
    const fallback = stripInlineTagsPlain(content);
    if (fallback) blocks.push({ blockIndex: 0, tag: 'p', text: fallback });
  }
  return blocks;
}

function formatEpubCfi(chapterIndex, blockIndex = 0) {
  const ch = Math.max(0, Math.floor(Number(chapterIndex) || 0));
  const blk = Math.max(0, Math.floor(Number(blockIndex) || 0));
  return `ch:${ch}:b:${blk}`;
}

function parseEpubCfi(cfi) {
  const match = /^ch:(\d+):b:(\d+)$/.exec(String(cfi == null ? '' : cfi).trim());
  if (!match) return null;
  return {
    chapterIndex: Number(match[1]),
    blockIndex: Number(match[2]),
  };
}

function stripWikilinkTarget(value) {
  if (value == null) return '';
  return String(value)
    .replace(/^['"]|['"]$/g, '')
    .trim()
    .replace(/^\[\[|\]\]$/g, '')
    .split('|')[0]
    .split('#')[0]
    .replace(/^\/+/, '')
    .trim();
}

function collectEpubHighlightsForBook({ rows = [], epubPath = null, sourceBasename = null } = {}) {
  const byChapter = new Map();
  let total = 0;
  const normEpub = epubPath ? stripWikilinkTarget(epubPath).toLowerCase() : '';
  const normSource = sourceBasename ? String(sourceBasename).trim().toLowerCase() : '';

  for (const row of Array.isArray(rows) ? rows : []) {
    const fm = row?.fm;
    const tfile = row?.tfile;
    if (!fm || !tfile || fm.type !== 'extract' || fm.status === 'dismissed') continue;

    const extractSource = stripWikilinkTarget(fm.source).toLowerCase();
    const extractEpub = stripWikilinkTarget(fm.epub_vault_path || fm.epub_path).toLowerCase();
    const matchesSource = Boolean(normSource && extractSource && extractSource === normSource);
    const matchesEpub = Boolean(normEpub && extractEpub && extractEpub === normEpub);
    if (!matchesSource && !matchesEpub) continue;

    const quote = String(fm.epub_quote || '').trim();
    if (!quote) continue;
    const parsedCfi = parseEpubCfi(fm.epub_cfi);
    const chapterNum = Number(fm.epub_chapter);
    const chapterIndex = parsedCfi
      ? parsedCfi.chapterIndex
      : (Number.isInteger(chapterNum) && chapterNum > 0 ? chapterNum - 1 : -1);
    if (chapterIndex < 0) continue;

    const entry = {
      path: tfile.path,
      title: tfile.basename || tfile.path,
      chapter: chapterIndex + 1,
      cfi: fm.epub_cfi || formatEpubCfi(chapterIndex, 0),
      quote,
    };
    if (!byChapter.has(chapterIndex)) byChapter.set(chapterIndex, []);
    byChapter.get(chapterIndex).push(entry);
    total += 1;
  }

  return { total, byChapter };
}

function splitTextWithHighlights(text, highlights = []) {
  const source = String(text == null ? '' : text);
  if (!source || !Array.isArray(highlights) || !highlights.length) {
    return source ? [{ text: source, highlight: null }] : [];
  }

  const hits = [];
  for (const h of highlights) {
    const quote = String(h?.quote || '').trim();
    if (!quote) continue;
    let start = 0;
    while (start < source.length) {
      const idx = source.indexOf(quote, start);
      if (idx < 0) break;
      hits.push({ start: idx, end: idx + quote.length, highlight: h });
      start = idx + quote.length;
    }
  }
  if (!hits.length) return [{ text: source, highlight: null }];

  hits.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const merged = [];
  let cursor = 0;
  for (const hit of hits) {
    if (hit.start < cursor) continue;
    if (hit.start > cursor) {
      merged.push({ text: source.slice(cursor, hit.start), highlight: null });
    }
    merged.push({ text: source.slice(hit.start, hit.end), highlight: hit.highlight });
    cursor = hit.end;
  }
  if (cursor < source.length) {
    merged.push({ text: source.slice(cursor), highlight: null });
  }
  return merged;
}

async function parseEpubArchive(input) {
  const bytes = toUint8Array(input);
  const entries = parseZipEntries(bytes);
  const containerEntry = findZipEntry(entries, 'META-INF/container.xml');
  if (!containerEntry) throw new Error('Invalid EPUB: missing META-INF/container.xml');
  const containerXml = await readZipEntryText(bytes, containerEntry);
  const opfPath = parseContainerXml(containerXml);
  if (!opfPath) throw new Error('Invalid EPUB: container.xml missing rootfile path');
  const opfEntry = findZipEntry(entries, opfPath);
  if (!opfEntry) throw new Error(`Invalid EPUB: missing OPF file "${opfPath}"`);
  const opfXml = await readZipEntryText(bytes, opfEntry);
  const pkg = parseOpfPackage(opfXml, opfPath);

  let toc = [];
  if (pkg.navHref) {
    const navEntry = findZipEntry(entries, pkg.navHref);
    if (navEntry) toc = parseNavXhtml(await readZipEntryText(bytes, navEntry), pkg.navHref);
  }
  if (!toc.length && pkg.ncxHref) {
    const ncxEntry = findZipEntry(entries, pkg.ncxHref);
    if (ncxEntry) toc = parseTocNcx(await readZipEntryText(bytes, ncxEntry), pkg.ncxHref);
  }

  const titleByHref = new Map();
  for (const item of toc) {
    const key = item.href.toLowerCase();
    if (!titleByHref.has(key)) titleByHref.set(key, item.title);
  }

  const chapters = pkg.spine.map(item => ({
    index: item.index,
    idref: item.idref,
    href: item.href,
    title: titleByHref.get(item.href.toLowerCase()) || `第 ${item.index + 1} 章`,
  }));

  const blockCache = new Map();
  async function readChapterBlocks(chapterIndex) {
    const ch = chapters[chapterIndex];
    if (!ch) return [];
    if (blockCache.has(chapterIndex)) return blockCache.get(chapterIndex);
    const entry = findZipEntry(entries, ch.href);
    if (!entry) return [];
    const xhtml = await readZipEntryText(bytes, entry);
    const blocks = xhtmlToReadingBlocks(xhtml);
    blockCache.set(chapterIndex, blocks);
    return blocks;
  }

  return {
    title: pkg.title || '未命名电子书',
    author: pkg.author || null,
    language: pkg.language || null,
    chapters,
    toc,
    readChapterBlocks,
  };
}

function buildEpubSourceNote({
  title,
  author = null,
  epubVaultPath,
  chapterCount = null,
  priority = 50,
  interval = 3,
  nextReview,
  dateAdded,
  chapterIndex = null,
  chapterTitle = null,
  parentTitle = null,
  aFactor = 1.5,
} = {}) {
  const chIdx = chapterIndex != null ? Math.max(0, Math.floor(Number(chapterIndex) || 0)) : 0;
  const lines = [
    '---',
    'type: source',
    'source_type: epub',
    'status: active',
    `priority: ${priority}`,
    ...(parentTitle ? [`parent: ${JSON.stringify(`[[${parentTitle}]]`)}`] : []),
    ...(chapterIndex != null ? [`chapter_num: ${chIdx + 1}`] : []),
    `next_review: ${nextReview}`,
    `interval: ${interval}`,
    `a_factor: ${aFactor}`,
    'review_count: 0',
    'last_reviewed:',
    `epub_vault_path: ${JSON.stringify(String(epubVaultPath || ''))}`,
    `epub_chapter: ${chIdx + 1}`,
    `epub_cfi: ${JSON.stringify(formatEpubCfi(chIdx, 0))}`,
  ];
  if (chapterCount != null && Number(chapterCount) > 0) {
    lines.push(`total_chapters: ${Math.floor(Number(chapterCount))}`);
  }
  if (author) lines.push(`author: ${JSON.stringify(String(author))}`);
  lines.push(
    `date_added: ${dateAdded}`,
    'tags:',
    '  - incremental-reading',
    '  - ir/source',
    '  - ir/epub',
    ...(parentTitle ? ['  - ir/chapter'] : []),
    '---',
    '',
    `# ${String(chapterTitle || title || '未命名电子书').trim()}`,
    '',
  );
  if (parentTitle) {
    lines.push('> [!tip] Parent', `> [[${parentTitle}]] · 第 ${chIdx + 1} 章`, '');
  } else if (epubVaultPath) {
    lines.push(`> 电子书：[[${epubVaultPath}]]`, '');
  }
  lines.push('## Notes', '', '', '## Extracts', '');
  return lines.join('\n');
}

module.exports = {
  parseZipEntries,
  readZipEntryBytes,
  readZipEntryText,
  resolveZipRelativePath,
  parseContainerXml,
  parseOpfPackage,
  parseTocNcx,
  parseNavXhtml,
  xhtmlToReadingBlocks,
  formatEpubCfi,
  parseEpubCfi,
  collectEpubHighlightsForBook,
  splitTextWithHighlights,
  parseEpubArchive,
  buildEpubSourceNote,
};

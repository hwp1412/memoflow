'use strict';

const {
  normalizeVaultPath,
  normalizeLocator,
  locatorFromFrontmatter,
  createOpenResult,
} = require('./locator.js');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuidString(value) {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

function stripWikilinkTarget(raw) {
  if (raw == null) return '';
  let s = String(raw).trim();
  if (!s) return '';
  s = s.replace(/^['"]|['"]$/g, '').trim();
  s = s.replace(/^\[\[|\]\]$/g, '');
  s = s.split('|')[0];
  s = s.split('#')[0];
  return s.trim();
}

function leafSpecForMode(openMode) {
  if (openMode === 'tab') return 'tab';
  if (openMode === 'split') return 'split';
  return false;
}

class SourceOpener {
  constructor({ app, plugin = null, registry = null, identityIndex = null, normalizePath = null } = {}) {
    this.app = app || plugin?.app || null;
    this.plugin = plugin || null;
    this.registry = registry || (plugin && typeof plugin._getSourceRegistry === 'function' ? plugin._getSourceRegistry() : null);
    this.identityIndex = identityIndex || plugin?.identityIndex || null;
    this._normalizePath = normalizePath || null;
  }

  normalizePath(raw) {
    return normalizeVaultPath(raw, { normalizePath: this._normalizePath });
  }

  _getRows() {
    if (this.plugin && typeof this.plugin.getIRRows === 'function') {
      const rows = this.plugin.getIRRows();
      return Array.isArray(rows) ? rows : [];
    }
    return [];
  }

  _getFileByPath(rawPath) {
    const normalized = this.normalizePath(rawPath);
    if (!normalized || !this.app?.vault?.getAbstractFileByPath) return null;
    return this.app.vault.getAbstractFileByPath(normalized) || null;
  }

  _getFrontmatter(file) {
    if (!file || !this.app?.metadataCache?.getFileCache) return null;
    return this.app.metadataCache.getFileCache(file)?.frontmatter || null;
  }

  _buildIdIndex(rows) {
    const byId = new Map();
    for (const row of rows) {
      const fm = row?.fm || (row?.tfile ? this._getFrontmatter(row.tfile) : null);
      const id = typeof fm?.mf_id === 'string' ? fm.mf_id.trim().toLowerCase() : '';
      if (!id) continue;
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push({ file: row.tfile || row.file, fm, row });
    }
    return byId;
  }

  _resolveById(sourceId) {
    if (!sourceId || typeof sourceId !== 'string') {
      return { found: null, diagnostics: [] };
    }
    const wanted = sourceId.trim().toLowerCase();
    if (!wanted) return { found: null, diagnostics: [] };

    const idx = this.identityIndex || this.plugin?.identityIndex || null;
    if (idx) {
      const dupPaths = idx.duplicates && typeof idx.duplicates.get === 'function'
        ? idx.duplicates.get(wanted)
        : null;
      if (dupPaths && dupPaths.size > 1) {
        const paths = Array.from(dupPaths);
        return {
          found: null,
          ambiguous: true,
          diagnostics: [{
            code: 'DUPLICATE_SOURCE_ID',
            field: 'mf_id',
            value: sourceId,
            paths,
            message: `Multiple notes share mf_id "${sourceId}": ${paths.join(', ')}`,
          }],
        };
      }
      const indexedPath = typeof idx.getPath === 'function' ? idx.getPath(wanted) : null;
      if (indexedPath) {
        const indexedFile = this._getFileByPath(indexedPath);
        if (indexedFile) {
          const rows = this._getRows();
          const normIndexed = this.normalizePath(indexedFile.path);
          const matchedRow = rows.find(r => this.normalizePath((r?.tfile || r?.file)?.path) === normIndexed) || null;
          const fm = this._getFrontmatter(indexedFile) || matchedRow?.fm || null;
          return {
            found: { file: indexedFile, fm, row: matchedRow },
            diagnostics: [],
          };
        }
      }
    }

    const rows = this._getRows();
    const matches = [];
    for (const row of rows) {
      const file = row?.tfile || row?.file;
      if (!file) continue;
      const fm = row?.fm || this._getFrontmatter(file);
      const id = typeof fm?.mf_id === 'string' ? fm.mf_id.trim().toLowerCase() : '';
      if (id === wanted) matches.push({ file, fm, row });
    }

    if (matches.length === 1) {
      return { found: matches[0], diagnostics: [] };
    }
    if (matches.length > 1) {
      return {
        found: null,
        ambiguous: true,
        diagnostics: [{
          code: 'DUPLICATE_SOURCE_ID',
          field: 'mf_id',
          value: sourceId,
          paths: matches.map(m => m.file.path),
          message: `Multiple notes share mf_id "${sourceId}": ${matches.map(m => m.file.path).join(', ')}`,
        }],
      };
    }
    return {
      found: null,
      diagnostics: [{
        code: 'SOURCE_ID_NOT_FOUND',
        field: 'mf_id',
        value: sourceId,
        message: `No indexed MemoFlow note matches mf_id "${sourceId}"`,
      }],
    };
  }

  resolveSource({ sourceId = null, notePath = null } = {}) {
    const diagnostics = [];

    if (sourceId) {
      const idLookup = this._resolveById(sourceId);
      if (idLookup.found) {
        return {
          file: idLookup.found.file,
          fm: idLookup.found.fm,
          resolvedBy: 'mf_id',
          diagnostics,
        };
      }
      diagnostics.push(...idLookup.diagnostics);
      if (idLookup.ambiguous && !notePath) {
        return { file: null, fm: null, resolvedBy: null, diagnostics };
      }
    }

    if (notePath) {
      const normalized = this.normalizePath(notePath);
      const file = this._getFileByPath(normalized);
      if (file) {
        const fm = this._getFrontmatter(file);
        return {
          file,
          fm,
          resolvedBy: 'notePath',
          diagnostics,
        };
      }
      diagnostics.push({
        code: 'NOTE_PATH_NOT_FOUND',
        field: 'notePath',
        value: normalized || String(notePath),
        message: `Vault file not found at normalized path "${normalized || String(notePath)}"`,
      });
    }

    return { file: null, fm: null, resolvedBy: null, diagnostics };
  }

  async _openMarkdownFile(file, fm, { locator = null, openMode = 'current', focus = true } = {}) {
    const workspace = this.app?.workspace;
    if (!workspace || typeof workspace.getLeaf !== 'function') {
      return { ok: false, code: 'OPEN_HANDLER_UNAVAILABLE', message: '缺少 Obsidian workspace 打开器。' };
    }

    const line = Number(locator?.line) || Number(fm?.read_point_line) || null;
    let leaf = null;

    if (openMode === 'current' && typeof workspace.getLeavesOfType === 'function') {
      const targetNorm = this.normalizePath(file.path);
      leaf = (workspace.getLeavesOfType('markdown') || [])
        .find(candidate => this.normalizePath(candidate?.view?.file?.path) === targetNorm) || null;
    }

    if (leaf) {
      if (focus !== false && typeof workspace.setActiveLeaf === 'function') {
        workspace.setActiveLeaf(leaf, { focus: true });
      }
      if (typeof workspace.revealLeaf === 'function') workspace.revealLeaf(leaf);
    } else {
      leaf = workspace.getLeaf(leafSpecForMode(openMode));
      await leaf.openFile(file);
      if (focus !== false && typeof workspace.setActiveLeaf === 'function') {
        workspace.setActiveLeaf(leaf, { focus: true });
      }
      if (typeof workspace.revealLeaf === 'function') workspace.revealLeaf(leaf);
    }

    if (line && line > 0 && leaf?.view?.editor && typeof leaf.view.editor.setCursor === 'function') {
      const zeroLine = Math.max(0, Math.floor(line) - 1);
      leaf.view.editor.setCursor({ line: zeroLine, ch: 0 });
      leaf.view.editor.scrollIntoView?.({ from: { line: zeroLine, ch: 0 }, to: { line: zeroLine, ch: 0 } }, true);
    }

    return { ok: true, leaf, line };
  }

  _adapterContext(extra = {}) {
    return {
      app: this.app,
      plugin: this.plugin,
      normalizePath: this._normalizePath,
      getVaultFile: p => this._getFileByPath(p),
      ...extra,
    };
  }

  async open({
    sourceId = null,
    notePath = null,
    locator = null,
    openMode = 'current',
    focus = true,
    preferNoteShell = false,
    allowFallback = true,
  } = {}) {
    const resolved = this.resolveSource({ sourceId, notePath });
    const diagnostics = resolved.diagnostics.slice();

    if (!resolved.file) {
      return createOpenResult({
        ok: false,
        kind: 'unknown',
        mode: 'failed',
        sourceId: sourceId || null,
        notePath: notePath ? this.normalizePath(notePath) : null,
        targetPath: null,
        locator: locator ? normalizeLocator(locator, { normalizePath: this._normalizePath }) : null,
        usedFallback: false,
        code: diagnostics[0]?.code || 'SOURCE_NOT_FOUND',
        message: '找不到对应的来源笔记或文件。',
        diagnostics,
      });
    }

    let file = resolved.file;
    let fm = resolved.fm;
    const ext = String(file.extension || '').toLowerCase();

    // If caller passed a binary source file directly (e.g. .pdf / .epub / .mp4),
    // separate native binary opening vs opening its linked Markdown source shell note.
    if (ext && ext !== 'md') {
      const adapter = this.registry?.resolveForFile?.(file, this._adapterContext()) || null;
      const linkedRow = this.registry?.findSourceRowForFile?.(file, this._getRows(), this._adapterContext()) || null;

      if (preferNoteShell) {
        if (!linkedRow?.tfile) {
          diagnostics.push({
            code: 'NOTE_SHELL_NOT_FOUND',
            field: 'notePath',
            value: file.path,
            message: `No Markdown source shell note links to binary file "${file.path}"`,
          });
          return createOpenResult({
            ok: false,
            kind: adapter?.kind || 'unknown',
            mode: 'failed',
            sourceId: sourceId || null,
            notePath: null,
            targetPath: file.path,
            locator: locator ? normalizeLocator(locator, { normalizePath: this._normalizePath }) : null,
            usedFallback: false,
            code: 'NOTE_SHELL_NOT_FOUND',
            message: '找不到该媒体/文档关联的 Markdown 来源笔记壳。',
            diagnostics,
          });
        }
        const shellFm = linkedRow.fm || this._getFrontmatter(linkedRow.tfile);
        const shellOpen = await this._openMarkdownFile(linkedRow.tfile, shellFm, { locator, openMode, focus });
        return createOpenResult({
          ok: shellOpen.ok,
          kind: 'md',
          mode: shellOpen.ok ? 'note-shell' : 'failed',
          sourceId: shellFm?.mf_id || sourceId || null,
          notePath: linkedRow.tfile.path,
          targetPath: linkedRow.tfile.path,
          locator: normalizeLocator({ kind: 'md', line: shellOpen.line || null }),
          usedFallback: false,
          code: shellOpen.ok ? 'OK' : shellOpen.code,
          message: shellOpen.message || null,
          diagnostics,
        });
      }

      if (linkedRow?.tfile && adapter && typeof adapter.openSource === 'function') {
        const linkedFm = linkedRow.fm || this._getFrontmatter(linkedRow.tfile);
        const loc = locator
          ? normalizeLocator(locator, { normalizePath: this._normalizePath })
          : locatorFromFrontmatter(linkedFm, { normalizePath: this._normalizePath });
        const result = await adapter.openSource(
          linkedRow.tfile,
          linkedFm,
          this._adapterContext({ sourceFile: linkedRow.tfile, locator: loc, openMode, focus }),
        );
        return {
          ...result,
          diagnostics: [...diagnostics, ...(result.diagnostics || [])],
        };
      }

      // Direct binary file with no source shell note: open natively in Obsidian leaf.
      const workspace = this.app?.workspace;
      if (!workspace || typeof workspace.getLeaf !== 'function') {
        return createOpenResult({
          ok: false,
          kind: adapter?.kind || 'unknown',
          mode: 'failed',
          sourceId: sourceId || null,
          notePath: null,
          targetPath: file.path,
          code: 'OPEN_HANDLER_UNAVAILABLE',
          message: '缺少 Obsidian workspace 打开器。',
          diagnostics,
        });
      }
      const leaf = workspace.getLeaf(leafSpecForMode(openMode));
      await leaf.openFile(file);
      if (locator?.page && typeof leaf.setEphemeralState === 'function') {
        try { leaf.setEphemeralState({ page: locator.page }); } catch { /* ignore */ }
      }
      return createOpenResult({
        ok: true,
        kind: adapter?.kind || 'unknown',
        mode: 'native-source',
        sourceId: sourceId || null,
        notePath: null,
        targetPath: file.path,
        locator: locator ? normalizeLocator(locator, { normalizePath: this._normalizePath }) : null,
        usedFallback: false,
        code: 'OK',
        diagnostics,
      });
    }

    // Markdown note (Source shell / Extract / Card / plain Markdown)
    const effectiveSourceId = fm?.mf_id || sourceId || null;

    // Explicit Markdown source shell entry: NEVER route to PDF/EPUB native viewer.
    if (preferNoteShell) {
      const mdLoc = locator && locator.kind === 'md'
        ? normalizeLocator(locator, { normalizePath: this._normalizePath })
        : normalizeLocator({ kind: 'md', line: Number(locator?.line) || Number(fm?.read_point_line) || null });
      const opened = await this._openMarkdownFile(file, fm, { locator: mdLoc, openMode, focus });
      return createOpenResult({
        ok: opened.ok,
        kind: 'md',
        mode: opened.ok ? 'note-shell' : 'failed',
        sourceId: effectiveSourceId,
        notePath: file.path,
        targetPath: file.path,
        locator: mdLoc,
        usedFallback: false,
        code: opened.ok ? 'OK' : opened.code,
        message: opened.message || null,
        diagnostics,
      });
    }

    // Default native entry (`preferNoteShell: false`):
    // For Source notes backed by PDF/EPUB/Media/HTML adapters, route through adapter.
    if (fm?.type === 'source' && this.registry) {
      const ctx = this._adapterContext({
        sourceFile: file,
        openMode,
        focus,
        openMarkdownDefault: async (targetNote, targetFm) => this._openMarkdownFile(targetNote, targetFm, { locator, openMode, focus }),
      });
      const adapter = this.registry.resolveForFrontmatter(fm, ctx);
      if (adapter && adapter.kind !== 'md' && typeof adapter.openSource === 'function') {
        const effectiveLocator = locator
          ? normalizeLocator(locator, { normalizePath: this._normalizePath })
          : locatorFromFrontmatter(fm, { normalizePath: this._normalizePath });

        const adapterResult = await adapter.openSource(file, fm, {
          ...ctx,
          locator: effectiveLocator,
          hasLocatorOverride: Boolean(locator),
        });

        if (adapterResult && adapterResult.ok) {
          return {
            ...adapterResult,
            sourceId: adapterResult.sourceId || effectiveSourceId,
            notePath: adapterResult.notePath || this.normalizePath(file.path),
            diagnostics: [...diagnostics, ...(adapterResult.diagnostics || [])],
          };
        }

        const failureDiagnostics = [
          ...diagnostics,
          ...(adapterResult?.diagnostics || [{
            code: adapterResult?.code || 'ADAPTER_OPEN_FAILED',
            message: adapterResult?.message || `Adapter "${adapter.kind}" failed to open target source`,
          }]),
        ];

        // Safe fallback to the Markdown source shell note when binary asset is missing/unopenable.
        if (allowFallback) {
          const fallbackOpen = await this._openMarkdownFile(file, fm, { openMode, focus });
          return createOpenResult({
            ok: fallbackOpen.ok,
            kind: adapter.kind,
            mode: fallbackOpen.ok ? 'fallback-note-shell' : 'failed',
            sourceId: effectiveSourceId,
            notePath: file.path,
            targetPath: fallbackOpen.ok ? file.path : (adapterResult?.targetPath || null),
            locator: effectiveLocator,
            usedFallback: fallbackOpen.ok,
            code: fallbackOpen.ok ? 'FALLBACK_TO_NOTE_SHELL' : (adapterResult?.code || 'OPEN_FAILED'),
            message: fallbackOpen.ok
              ? '原文件缺失或不可打开，已安全回退到 Markdown 来源笔记壳。'
              : (adapterResult?.message || fallbackOpen.message || '打开来源失败。'),
            diagnostics: failureDiagnostics,
          });
        }

        return createOpenResult({
          ok: false,
          kind: adapter.kind,
          mode: 'failed',
          sourceId: effectiveSourceId,
          notePath: file.path,
          targetPath: adapterResult?.targetPath || null,
          locator: effectiveLocator,
          usedFallback: false,
          code: adapterResult?.code || 'TARGET_FILE_MISSING',
          message: adapterResult?.message || '无法打开目标原文件。',
          diagnostics: failureDiagnostics,
        });
      }
    }

    // Standard Markdown / Extract / Card note open
    const mdLoc = locator
      ? normalizeLocator(locator, { normalizePath: this._normalizePath })
      : locatorFromFrontmatter(fm, { normalizePath: this._normalizePath });
    const opened = await this._openMarkdownFile(file, fm, { locator: mdLoc, openMode, focus });
    return createOpenResult({
      ok: opened.ok,
      kind: 'md',
      mode: opened.ok ? 'native-source' : 'failed',
      sourceId: effectiveSourceId,
      notePath: file.path,
      targetPath: file.path,
      locator: mdLoc,
      usedFallback: false,
      code: opened.ok ? 'OK' : opened.code,
      message: opened.message || null,
      diagnostics,
    });
  }

  async openNoteShell(options = {}) {
    return this.open({ ...options, preferNoteShell: true });
  }

  async openNativeSource(options = {}) {
    return this.open({ ...options, preferNoteShell: false });
  }

  _resolveLinkTarget(rawLink, sourcePath) {
    const target = stripWikilinkTarget(rawLink);
    if (!target) return null;
    if (this.app?.metadataCache && typeof this.app.metadataCache.getFirstLinkpathDest === 'function') {
      const linked = this.app.metadataCache.getFirstLinkpathDest(target, sourcePath || '');
      if (linked) return linked;
    }
    const direct = this._getFileByPath(target);
    if (direct) return direct;
    if (!target.endsWith('.md')) {
      const withMd = this._getFileByPath(`${target}.md`);
      if (withMd) return withMd;
    }
    const rows = this._getRows();
    const wanted = target.toLowerCase();
    const byBasename = rows.filter(r => String(r?.tfile?.basename || '').toLowerCase() === wanted);
    if (byBasename.length === 1) return byBasename[0].tfile;
    return null;
  }

  async openParentOf(fileOrId, options = {}) {
    let childFile = null;
    let childFm = null;
    const diagnostics = [];

    if (typeof fileOrId === 'string') {
      const trimmed = fileOrId.trim();
      const resolved = isUuidString(trimmed)
        ? this.resolveSource({ sourceId: trimmed })
        : this.resolveSource({ notePath: trimmed });
      childFile = resolved.file;
      childFm = resolved.fm;
      diagnostics.push(...resolved.diagnostics);
    } else if (fileOrId && typeof fileOrId === 'object') {
      childFile = fileOrId.tfile || fileOrId.file || (typeof fileOrId.path === 'string' ? fileOrId : null);
      childFm = fileOrId.fm || (childFile ? this._getFrontmatter(childFile) : null);
    }

    if (!childFile || !childFm) {
      return createOpenResult({
        ok: false,
        kind: 'unknown',
        mode: 'failed',
        code: 'CHILD_NOT_FOUND',
        message: '找不到当前节点或其 Frontmatter，无法定位父级来源。',
        diagnostics: diagnostics.length ? diagnostics : [{
          code: 'CHILD_NOT_FOUND',
          message: 'Target child note or frontmatter could not be resolved',
        }],
      });
    }

    if (childFm.tree_root === true) {
      return createOpenResult({
        ok: false,
        kind: 'md',
        mode: 'failed',
        sourceId: childFm.mf_id || null,
        notePath: childFile.path,
        code: 'TREE_ROOT_NO_PARENT',
        message: '当前笔记为知识树根节点，没有父级来源。',
        diagnostics: [{ code: 'TREE_ROOT_NO_PARENT', message: 'Note is marked tree_root: true' }],
      });
    }

    // Priority: mf_parent_id -> parent link -> (for card or extract without parent) mf_root_id -> source link
    const hasParentField = Object.prototype.hasOwnProperty.call(childFm, 'parent');
    const parentIdCandidate = childFm.mf_parent_id || (!hasParentField ? childFm.mf_root_id : null) || null;
    const parentLinkCandidate = hasParentField
      ? childFm.parent
      : (childFm.source || null);

    let parentFile = null;
    let parentId = null;

    if (parentIdCandidate && isUuidString(parentIdCandidate)) {
      const idRes = this._resolveById(parentIdCandidate);
      if (idRes.found) {
        parentFile = idRes.found.file;
        parentId = idRes.found.fm?.mf_id || parentIdCandidate;
      } else {
        diagnostics.push(...idRes.diagnostics);
      }
    }

    if (!parentFile && parentLinkCandidate) {
      parentFile = this._resolveLinkTarget(parentLinkCandidate, childFile.path);
      if (parentFile) {
        const pFm = this._getFrontmatter(parentFile);
        parentId = pFm?.mf_id || null;
      }
    }

    if (!parentFile && childFm.mf_root_id && isUuidString(childFm.mf_root_id) && childFm.mf_root_id !== parentIdCandidate) {
      const rootRes = this._resolveById(childFm.mf_root_id);
      if (rootRes.found) {
        parentFile = rootRes.found.file;
        parentId = rootRes.found.fm?.mf_id || childFm.mf_root_id;
      }
    }

    if (!parentFile) {
      return createOpenResult({
        ok: false,
        kind: 'unknown',
        mode: 'failed',
        sourceId: childFm.mf_id || null,
        notePath: childFile.path,
        code: 'PARENT_NOT_FOUND',
        message: '未找到有效的父级来源（检查 mf_parent_id / parent / source）。',
        diagnostics: [
          ...diagnostics,
          {
            code: 'PARENT_NOT_FOUND',
            field: hasParentField ? 'parent' : 'source',
            value: parentIdCandidate || parentLinkCandidate || null,
            message: 'Unable to resolve parent note by mf_parent_id or link',
          },
        ],
      });
    }

    if (this.normalizePath(parentFile.path) === this.normalizePath(childFile.path)) {
      return createOpenResult({
        ok: false,
        kind: 'md',
        mode: 'failed',
        sourceId: childFm.mf_id || null,
        notePath: childFile.path,
        code: 'SELF_REFERENCE',
        message: '父级指向当前笔记本身，已拒绝循环跳转。',
        diagnostics: [{ code: 'SELF_REFERENCE', message: 'Parent points to the same note' }],
      });
    }

    // Carry child's read locator (e.g. PDF page or EPUB CFI) when jumping to parent source.
    let derivedLocator = options.locator || null;
    if (!derivedLocator && !options.preferNoteShell) {
      const parentFm = this._getFrontmatter(parentFile);
      if (parentFm?.type === 'source') {
        if ((parentFm.pdf_vault_path || parentFm.pdf_path || parentFm.source_type === 'pdf')
          && (childFm.page || childFm.read_point || childFm.page_start)) {
          derivedLocator = normalizeLocator({
            kind: 'pdf',
            path: parentFm.pdf_vault_path || parentFm.pdf_path,
            page: childFm.page || childFm.read_point || childFm.page_start,
            selection: childFm.pdf_selection || null,
          }, { normalizePath: this._normalizePath });
        } else if ((parentFm.epub_vault_path || parentFm.epub_path || parentFm.source_type === 'epub')
          && (childFm.epub_cfi || childFm.epub_chapter)) {
          derivedLocator = normalizeLocator({
            kind: 'epub',
            path: parentFm.epub_vault_path || parentFm.epub_path,
            cfi: childFm.epub_cfi || null,
            chapter: childFm.epub_chapter != null ? String(childFm.epub_chapter) : null,
          }, { normalizePath: this._normalizePath });
        }
      }
    }

    const result = await this.open({
      sourceId: parentId,
      notePath: parentFile.path,
      locator: derivedLocator,
      openMode: options.openMode || 'current',
      focus: options.focus !== false,
      preferNoteShell: Boolean(options.preferNoteShell),
      allowFallback: options.allowFallback !== false,
    });
    return {
      ...result,
      diagnostics: [...diagnostics, ...(result.diagnostics || [])],
    };
  }
}

function createSourceOpener(options = {}) {
  return new SourceOpener(options);
}

module.exports = {
  SourceOpener,
  createSourceOpener,
};

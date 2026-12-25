#!/usr/bin/env node
// Pure in-memory large-vault performance benchmark (1,000 & 5,000 notes).
//
// Measures end-to-end Obsidian interop / metadata scan / projection / queue /
// external-edit validation / Bases row projection without touching any disk or
// real Vault. Deterministic seeded inputs.

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { performance } from 'node:perf_hooks';

const require = createRequire(import.meta.url);
const rootUrl = new URL('../', import.meta.url);

const { addCalendarDays } = require(fileURLToPath(new URL('src/scheduling/dates.js', rootUrl)));
const { projectTopics } = require(fileURLToPath(new URL('src/integration/topic-projection.js', rootUrl)));
const { buildUnifiedQueue } = require(fileURLToPath(new URL('src/integration/unified-queue-source.js', rootUrl)));
const { computeCardNoteProjection, collectCardStatesForNote } = require(fileURLToPath(new URL('src/integration/properties-sync.js', rootUrl)));
const { validateFrontmatterProperties } = require(fileURLToPath(new URL('src/integration/external-edit-guard.js', rootUrl)));
const { createDefaultSourceRegistry, createSourceOpener } = require(fileURLToPath(new URL('src/sources/index.js', rootUrl)));
const { buildBasesStudyRow } = require(fileURLToPath(new URL('src/views/bases-view.js', rootUrl)));

const TODAY = '2026-12-24';
const SIZES = [1000, 5000];
const WARM_RUNS = 5;

function uuid(index) {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

export function buildSyntheticVault(size) {
  const rows = [];
  const fsrsStore = {};
  const filesByPath = new Map();
  const cacheByPath = new Map();

  for (let i = 0; i < size; i += 1) {
    const id = uuid(i + 1);
    const mod = i % 10;
    let type = 'extract';
    if (mod < 2) type = 'source';
    else if (mod >= 7) type = 'card';

    const folder = type === 'source' ? 'Sources' : (type === 'extract' ? 'Extracts' : 'Cards');
    const basename = `${type}-${String(i + 1).padStart(5, '0')}`;
    const filePath = `${folder}/${basename}.md`;
    const tfile = { path: filePath, basename, extension: 'md' };

    let fm;
    if (type === 'source') {
      const formatMod = i % 5;
      const sourceType = ['pdf', 'epub', 'md', 'media', 'html'][formatMod];
      fm = {
        type: 'source',
        source_type: sourceType,
        status: i % 19 === 0 ? 'done' : 'active',
        priority: ((i * 29) % 100) + 1,
        mf_id: id,
        mf_revision: 1,
        mf_scheduler_version: 1,
        mf_ideal_due: addCalendarDays(TODAY, ((i * 11) % 41) - 20),
        mf_not_before: i % 17 === 0 ? addCalendarDays(TODAY, 3) : null,
        mf_interval_days: 1 + ((i * 7) % 45),
        a_factor: 1.5,
        review_count: i % 6,
        date_added: '2026-11-01',
      };
      if (sourceType === 'pdf') {
        fm.pdf_vault_path = `Attachments/${basename}.pdf`;
        fm.read_point = (i % 120) + 1;
        fm.total_pages = 240;
      } else if (sourceType === 'epub') {
        fm.epub_vault_path = `Attachments/${basename}.epub`;
        fm.epub_cfi = `ch:${i % 8}:b:${i % 12}`;
      } else if (sourceType === 'media') {
        fm.video_path = `Attachments/${basename}.mp4`;
        fm.read_point_seconds = (i % 600);
      } else if (sourceType === 'html') {
        fm.html_vault_path = `Attachments/${basename}.html`;
        fm.source_url = `https://example.com/${basename}`;
      }
    } else if (type === 'extract') {
      const parentSourceIdx = Math.max(0, i - (i % 10));
      fm = {
        type: 'extract',
        status: i % 23 === 0 ? 'dismissed' : 'active',
        priority: ((i * 37) % 100) + 1,
        mf_id: id,
        mf_parent_id: uuid(parentSourceIdx + 1),
        mf_root_id: uuid(parentSourceIdx + 1),
        source: `[[source-${String(parentSourceIdx + 1).padStart(5, '0')}]]`,
        parent: `[[source-${String(parentSourceIdx + 1).padStart(5, '0')}]]`,
        mf_revision: 2,
        mf_scheduler_version: 1,
        mf_ideal_due: addCalendarDays(TODAY, ((i * 13) % 41) - 20),
        mf_not_before: null,
        mf_interval_days: 1 + ((i * 5) % 30),
        a_factor: 1.8,
        review_count: i % 4,
        date_added: '2026-11-15',
      };
    } else {
      const parentIdx = Math.max(0, i - 1);
      const subCount = (i % 3) + 1;
      const lapsesBase = i % 15 === 0 ? 9 : (i % 4);
      for (let s = 0; s < subCount; s += 1) {
        fsrsStore[`${id}::c${s + 1}`] = {
          state: s === 0 && i % 5 === 0 ? 'new' : 'review',
          due: addCalendarDays(TODAY, ((i + s) % 15) - 7),
          stability: 4.5 + (s * 2),
          difficulty: 5.2,
          reps: 2 + s,
          lapses: s === 0 ? lapsesBase : 0,
          lastReview: addCalendarDays(TODAY, -3),
          lastRating: 3,
        };
      }
      fm = {
        type: 'card',
        status: 'active',
        priority: ((i * 19) % 100) + 1,
        mf_id: id,
        mf_parent_id: uuid(parentIdx + 1),
        mf_root_id: uuid(Math.max(0, i - (i % 10)) + 1),
        source: `[[source-${String(Math.max(0, i - (i % 10)) + 1).padStart(5, '0')}]]`,
        mf_card_count: subCount,
        mf_card_due: addCalendarDays(TODAY, (i % 15) - 7),
        mf_card_lapses: lapsesBase,
        mf_is_leech: lapsesBase >= 8,
        mf_card_reps: subCount * 2,
        mf_scheduler: 'builtin-fsrs',
      };
    }

    rows.push({ tfile, fm });
    filesByPath.set(filePath, tfile);
    cacheByPath.set(filePath, { frontmatter: fm });
  }

  return { rows, fsrsStore, filesByPath, cacheByPath };
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  return Number(sorted[Math.floor(sorted.length / 2)].toFixed(3));
}

function measureSeries(fn, runs = WARM_RUNS) {
  const samples = [];
  let last;
  for (let r = 0; r < runs; r += 1) {
    const t0 = performance.now();
    last = fn();
    samples.push(performance.now() - t0);
  }
  return {
    medianMs: median(samples),
    maxMs: Number(Math.max(...samples).toFixed(3)),
    last,
  };
}

export function runLargeVaultBenchmark(sizes = SIZES, runs = WARM_RUNS) {
  const results = [];
  for (const size of sizes) {
    const { rows, fsrsStore, filesByPath, cacheByPath } = buildSyntheticVault(size);
    const cardRows = rows.filter(r => r.fm.type === 'card');

    // Index fsrsStore by note id once for O(1) per-card-note lookup during projection
    const statesByNoteId = new Map();
    for (const [key, state] of Object.entries(fsrsStore)) {
      const sep = key.indexOf('::');
      if (sep < 0) continue;
      const noteId = key.slice(0, sep);
      if (!statesByNoteId.has(noteId)) statesByNoteId.set(noteId, []);
      statesByNoteId.get(noteId).push({ cardId: key, state });
    }

    const scanAndProject = measureSeries(() => projectTopics(rows, { mode: 'unified' }), runs);
    const unifiedQueue = measureSeries(() => buildUnifiedQueue({ rows, mode: 'unified', today: TODAY }), runs);
    const cardProjections = measureSeries(() => cardRows.map(row => {
      const states = statesByNoteId.get(row.fm.mf_id) || [];
      return computeCardNoteProjection({ cardStates: states, todayIso: TODAY, schedulerId: 'builtin-fsrs' });
    }), runs);
    const guardValidation = measureSeries(() => {
      let invalid = 0;
      for (const row of rows) {
        const res = validateFrontmatterProperties(row.fm, { mode: 'unified', path: row.tfile.path });
        if (!res.ok) invalid += 1;
      }
      return invalid;
    }, runs);

    const app = {
      vault: { getAbstractFileByPath: p => filesByPath.get(p) || null },
      metadataCache: { getFileCache: f => cacheByPath.get(f?.path) || null },
      workspace: { getLeaf: () => ({ openFile: async () => {} }) },
    };
    const plugin = { app, getIRRows: () => rows, settings: { fsrs_store: fsrsStore } };
    const opener = createSourceOpener({ app, plugin, registry: createDefaultSourceRegistry() });
    const sampleLookups = [rows[0].fm.mf_id, rows[Math.floor(size / 2)].fm.mf_id, rows[size - 1].fm.mf_id];
    const openerLookup = measureSeries(() => sampleLookups.map(id => opener.resolveSource({ sourceId: id })), runs);

    const basesRows = measureSeries(() => {
      let count = 0;
      for (const row of rows) {
        const scopedStore = row.fm.type === 'card'
          ? Object.fromEntries((statesByNoteId.get(row.fm.mf_id) || []).map(x => [x.cardId, x.state]))
          : {};
        const viewRow = buildBasesStudyRow({
          file: row.tfile,
          fm: row.fm,
          todayIso: TODAY,
          fsrsStore: scopedStore,
          mode: 'unified',
        });
        if (viewRow.path) count += 1;
      }
      return count;
    }, runs);

    results.push({
      size,
      cardNotes: cardRows.length,
      topicNotes: size - cardRows.length,
      scanAndProjectMs: scanAndProject.medianMs,
      unifiedQueueMs: unifiedQueue.medianMs,
      queueSelected: unifiedQueue.last.queue.selected.length,
      cardProjectionMs: cardProjections.medianMs,
      guardValidationMs: guardValidation.medianMs,
      guardInvalidCount: guardValidation.last,
      openerLookup3IdsMs: openerLookup.medianMs,
      basesRowProjectionMs: basesRows.medianMs,
    });
  }

  return {
    measuredAt: new Date().toISOString(),
    today: TODAY,
    warmRuns: runs,
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuModel: os.cpus()[0]?.model || 'unknown',
      cpuCount: os.cpus().length,
    },
    results,
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const report = runLargeVaultBenchmark();
  console.log('=== MemoFlow Large Vault Benchmark (in-memory, 1k / 5k notes) ===');
  console.log(`node ${report.environment.node} | ${report.environment.platform}/${report.environment.arch} | ${report.environment.cpuModel}`);
  for (const r of report.results) {
    console.log(
      `notes=${String(r.size).padStart(4)} (topics=${r.topicNotes}, cards=${r.cardNotes}) | `
      + `project=${r.scanAndProjectMs}ms | queue=${r.unifiedQueueMs}ms (sel=${r.queueSelected}) | `
      + `cardProj=${r.cardProjectionMs}ms | guard=${r.guardValidationMs}ms (err=${r.guardInvalidCount}) | `
      + `basesRows=${r.basesRowProjectionMs}ms | opener3=${r.openerLookup3IdsMs}ms`,
    );
  }
  console.log('---JSON---');
  console.log(JSON.stringify(report, null, 2));
}

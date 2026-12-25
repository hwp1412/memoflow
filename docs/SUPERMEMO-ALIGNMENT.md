# SuperMemo workflow alignment

MemoFlow (forked from Incremental Reading Toolkit 1.1.8) is inspired by [SuperMemo's incremental reading](https://help.supermemo.org/wiki/Incremental_reading) workflow and by bjsi's [Incremental Writing plugin for Obsidian](https://github.com/bjsi/incremental-writing). It is an independent implementation for Obsidian, not a port of SuperMemo and not affiliated with or endorsed by either project.

For the detailed module-by-module audit and Stage A/B implementation inventory, see [docs/SUPERMEMO-GAP-AUDIT.md](SUPERMEMO-GAP-AUDIT.md).

## Summary

MemoFlow aligns with SuperMemo at the workflow level:

1. Bring sources (Markdown, PDF, EPUB, local HTML, media) into a managed reading collection with stable `mf_id` identities.
2. Revisit many sources in small, prioritized portions under **MF-US-1** unified topic scheduling.
3. Preserve read points (Markdown line, PDF page, EPUB location, media timestamp) between visits.
4. Extract important fragments (including `Schedule extract`, `Task extract`, `Ignore`, semantic highlight styles, and in-place refinement with history).
5. Turn selected knowledge into QA, reversed, or multi-cloze cards (`Schedule cloze` / quick cloze) scheduled by MemoFlow's built-in **FSRS-5.1** engine (or optional Spaced Repetition compat mode).
6. Review topics and cards in one configurable mixed stream (`topic/item` ratio) with undo, sharded JSONL analytics, and controlled overload management.

## Feature comparison

| SuperMemo concept | MemoFlow equivalent | Alignment |
| --- | --- | --- |
| Imported articles and topics | Source notes, clipping import, local HTML/EPUB import, PDF/media source notes, unified `SourceOpener` (separating native PDF/EPUB viewer vs Markdown note shell) | Strong |
| Reading many sources in small portions | MF-US-1 priority-aware topic queue, `Next element`, postponement, manual scheduling, and controlled migration wizard | Strong |
| Read points | Markdown read-point markers plus PDF page auto-save, EPUB location, and media timestamp progress | Strong |
| Extracts linked to their source | Extract notes with `parent`/`source` links and persistent `mf_id`/`mf_parent_id`/`mf_root_id` UUIDs (surviving renames/moves) | Strong |
| Topics and items | Sources/extracts are MF-US-1 reading topics; flashcards are scheduled by unified `CardScheduler` (**built-in FSRS-5.1** default, optional Spaced Repetition 1.15.4 compat) | Strong (native single-plugin loop; optional SR compat) |
| Cloze and QA generation | Basic, reversed, multi-cloze (`C1/C2/C3`), quick cloze, `Schedule cloze` (custom initial due date & stable `${noteMfId}::${subCardId}`), image & occlusion cards | Strong |
| A-Factor topic scheduling | MF-US-1 unified topic scheduler with progress-aware A-Factor intervals, `mf_ideal_due` / `mf_not_before` separation, and duration calibration | Similar, not algorithm-identical |
| Prioritization & Concepts | Numeric priority (`P1`–`P100`), Concept inheritance, Spread Priority across subtrees, urgency ordering, and inline editable `P` chips | Strong |
| Knowledge tree, Bases & Neural Review | Editable source/extract hierarchy, category notes, Neural Review (backlink/hierarchy/tag graph), Obsidian Properties card projection, and 5 `.base` templates + optional `BasesView` | Strong |
| Subset review | Filtered subset review by folder, tag, type, priority, Concept, or task checklist | Strong |
| Highlight styles, Ignore & Task extracts | Semantic highlight presets (`src/supermemo/highlight-styles.js`), reversible `Ignore` (`mf_extract_role: ignored`), and `Task extract` (`mf_extract_role: task`) with deadlines | Strong |
| Schedule extract / Schedule cloze | Explicit initial due date & priority planners wired via `src/supermemo/host-wiring.js` + `src/integration/supermemo-wiring.js` | Strong |
| Auto-sort / Auto-postpone & overload management | Mercy window spreading, subtree postponement, and controlled `Auto-policy` (`auto-policy.js`) — **preview-only by default in Unified mode, requires user confirmation + `planHash`, writes `mf_not_before` only (MF-US-1 A7/R4)** | Strong (preview + confirmation guardrail, intentionally non-silent) |
| Incremental writing | `src/supermemo/incremental-writing.js` (`writing-outline` + `writing-draft` sections reusing standard Topic scheduling, plus clean draft compilation/export) | Strong (Markdown-native workflow) |
| Topic / Item mixing & unified learning process | Single mixed daily stream with configurable `settings.queue.topic_item_ratio` (`1:1`, `1:3`, `2:1`, `topics-first`, `cards-first`) and zero 500-card truncation | Strong |
| Review history, undo & analytics | Sharded `.obsidian/plugins/memoflow/review-events/YYYY-MM.jsonl` log, single-step card undo (`UndoService`), True Retention / Accuracy, 90/365 heatmap, 7-day dual-date forecast, schedule explainer, and redacted JSON/CSV export | Strong |
| Article & book decomposition | Extracts, in-place refinement with restore history, split-on-heading, split-book, PDF TOC split, and EPUB chapter split | Strong |
| Incremental video and images | Timestamped media sources, PDF region screenshot extracts, image cards, and image occlusion | Partial |

## Intentional differences

### Card scheduling and review

MemoFlow unifies topic reading and flashcard review inside a single plugin loop via `CardScheduler` (`src/cards/`):

- **Default (`builtin-fsrs`)**: runs MemoFlow's built-in **FSRS-5.1** engine (with `w[17]`/`w[18]` same-day short-term formula, learning/relearning steps, Leech detection with parent-extract backtracking, and single-step undo) directly inside MemoFlow's review surface without requiring any third-party plugin.
- **Compatibility (`spaced-repetition`)**: optionally delegates card grading to [Spaced Repetition](https://github.com/st3v3nmw/obsidian-spaced-repetition) `1.15.4` for users who prefer keeping `<!--SR:...-->` scheduling ownership in SR.

In both modes, card scheduling remains strictly isolated from MF-US-1 topic scheduling, and card notes stay ordinary readable Markdown.

### Scheduling algorithms

- **Topic scheduling (MF-US-1)**: inspired by SuperMemo's A-Factor and priority queues, with explicit separation between ideal due date (`mf_ideal_due`) and administrative postponement (`mf_not_before`). It does **not** claim to reproduce SuperMemo's proprietary SM-18 algorithm.
- **Card scheduling (FSRS-5.1)**: implements FSRS-5 core dynamics with documented local adaptations (see [docs/FSRS-NOTES.md](FSRS-NOTES.md)).

### Overload tools (controlled Auto-policy & Mercy)

SuperMemo supports automatic postponement and auto-sort over massive collections. MemoFlow provides Mercy spreading, subtree postponement, and a controlled `Auto-policy` planner (`src/supermemo/auto-policy.js`):

- **MF-US-1 A7 invariant**: administrative postponement writes **only** `mf_not_before`, never mutating `mf_ideal_due`, `mf_interval_days`, `a_factor`, `review_count`, or `mf_revision`.
- **MF-US-1 R4 invariant**: in `unified` / `shadow` mode, silent auto-execution is explicitly forbidden; the policy generates a deterministic preview (`planHash`) and executes only after user confirmation.

### Incremental writing

MemoFlow includes a Markdown-native Incremental Writing workflow (`src/supermemo/incremental-writing.js` wired via `src/integration/supermemo-wiring.js`): users can create a `writing-outline` source note and ordered `writing-draft` extract sections that reuse standard MF-US-1 Topic scheduling, iterate drafts across sessions, and compile clean exportable Markdown without proprietary lock-in.

## Design target

The target is functional kinship with the core SuperMemo incremental-reading loop while preserving Obsidian-native files, links, Properties, and optional Bases interop:

- keep source material and cards inspectable as ordinary Markdown;
- make identities (`mf_id` / `${noteMfId}::${subCardId}`), progress, and provenance durable across renames and moves;
- let priority and configurable `topic/item` ratios decide what deserves attention;
- support full decomposition from source → extract → refined extract / draft / task → card;
- provide previewable, reversible overload tools without corrupting scheduling intervals;
- provide built-in FSRS-5.1 out of the box while keeping Spaced Repetition compatibility optional.

Proprietary SuperMemo features (SM-18 closed-source algorithm, binary collection databases, SleepChart circadian tracking) are explicitly outside MemoFlow's compatibility claim.

## Sources

- [SuperMemo: Incremental reading](https://help.supermemo.org/wiki/Incremental_reading)
- [SuperMemo: Incremental learning](https://help.supermemo.org/wiki/Incremental_learning)
- [SuperMemo: Incremental writing](https://help.supermemo.org/wiki/Incremental_writing)
- [Incremental Writing plugin for Obsidian](https://github.com/bjsi/incremental-writing)

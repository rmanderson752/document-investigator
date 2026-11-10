# Document Comparison Implementation Plan

> **For agentic workers:** Run inline with superpowers:executing-plans, per the project owner's standing rules. Steps use checkbox (`- [ ]`) syntax. No commit steps: the owner commits on request.

**Status:** Draft. Don't start until the decisions below are approved.

**Goal:** Let a visitor upload several PDFs, link two of them, and ask about differences, contradictions and changes between versions, with citations from both.

**Architecture:** A saved comparison links two ready documents owned by the same browser. Topic questions run the existing retrieval on each document separately. "What changed?" uses a change list built ahead of time by aligning sections, with no model calls.

**Tech Stack:** Existing stack only. No new dependencies.

**Spec:** This plan extends `docs/superpowers/specs/2026-11-06-document-investigator-mvp1-design.md`. Its design is in "The design" below.

## Decisions needed before building

| # | Decision | Recommendation | Why | Cost |
|---|---|---|---|---|
| 1 | How comparison retrieval works | Search each document separately, and align sections ahead of time | A shared search lets one document crowd out the other, and "what changed?" has no topic to search for | Alignment is new code to build and test |
| 2 | How the app knows the question type | Two explicit modes: **Ask about both** and **What changed?** | Predictable and free to test | One more control, and no automatic detection |
| 3 | What a link means | A link has a type: **versions** (older and newer) or **separate** | "Changed" only makes sense with an order | One more choice when linking |
| 4 | How far contradiction finding goes | Only within a question's topic | Checking every section pair could use up the budget | No "find all contradictions" button yet |
| 5 | Answer model | Stay on Haiku, and test Sonnet on a sample before switching | Comparing is harder, so measure first | About 3 cents a question on Sonnet by estimate, against under 1 cent |
| 6 | Test documents | Download Attention v1 and v7 (2.1 MB, 2.2 MB, arxiv.org) and the PostgreSQL 17 manual (15.4 MB, postgresql.org) | Real versions, plus seeded edits for exact answers | About 13 cents to embed the manual at list price |

**Out of scope:** more than two documents per comparison, chat history, comparing by uploading a third file into a comparison, a visual side-by-side diff, and a whole-document contradiction scan.

## Global Constraints

- Every read and write checks `owner_id` on both documents. Another browser's document returns a 404.
- Only `ready` documents can be linked.
- The spending limit stays $5 a month with a 50-cent daily slice, and every paid call goes through it.
- Evals keep the no-LLM-judge rule.
- Don't change single-document behavior.
- Document text never goes in a system prompt.

## Review Focus

1. Deleting a linked document removes its comparisons, and the delete confirmation says so. Test in Task 2.
2. Identical documents report no changes, rather than inventing some. Test in Task 3.
3. When only one document covers a topic, the answer says so, rather than calling it a contradiction. Test in Task 5.
4. One document's retrieval failing doesn't produce an answer that looks complete. The question fails with a clear error. Test in Task 5.
5. Linking the same pair twice returns the existing comparison, and linking a document to itself returns a 400. Test in Task 2.

## The design

### Why not one shared search

A question like "What's the default port?" could return 8 chunks from one document and none from the other. Searching each separately guarantees both sides are heard. Each side gets the existing 50-to-8 pipeline, then keeps its top 6, so 12 chunks reach the model.

### Why "What changed?" needs preparation

That question has no topic to search for, so vector search has nothing to match. Sending both documents whole doesn't scale either: the PostgreSQL manual alone is about 2M tokens. So we compare structure ahead of time:

1. Rebuild each section's text from its chunks, removing window overlap.
2. Match sections by title, ignoring section numbers, so a renumbered section still matches.
3. Match the leftovers by the similarity of their stored vectors, with no new embedding calls.
4. Mark each pair `unchanged`, `modified`, `added` or `removed`, by comparing normalized text.

Sections are compared rather than chunks, because one inserted sentence shifts every later chunk window.

### Cost per question, by estimate

| Mode | Embedding and reranking | Haiku | Sonnet |
|---|---|---|---|
| Ask about both | About 0.2 cents | About 0.2 cents | About 3 cents |
| What changed? | About 0.1 cents | About 0.2 cents | About 3 cents |

---

### Task 1: Upload several PDFs at once

**Files:** Modify `app/components/investigator.tsx`, `app/globals.css`.

- [ ] Add `multiple` to the file input, and accept several dropped files.
- [ ] Upload one at a time, showing each file's progress. A failed file reports its own error and doesn't stop the rest.
- [ ] Drive it in the browser with 3 files, including one over 50 MB and one that isn't a PDF. Expected: two clear errors, and the valid file still uploads.

### Task 2: Comparisons and ownership

**Files:** Create `db/migrations/004_comparisons.sql`, `lib/comparison/comparisons.ts`, `lib/api/comparisons.ts`, `app/api/comparisons/route.ts`, `app/api/comparisons/[id]/route.ts`. Test `tests/comparisons.integration.test.ts`.

**Schema:** `comparisons (id, owner_id, base_document_id, target_document_id, relationship check in ('versions','separate'), status check in ('aligning','ready','failed'), error_message, sections_changed int, heartbeat_at, created_at)`, with foreign keys `on delete cascade`, `check (base_document_id <> target_document_id)`, and unique `(owner_id, base_document_id, target_document_id)`. `comparison_sections (id, comparison_id on delete cascade, ordinal, change check in ('unchanged','modified','added','removed'), base_section_path text[], target_section_path text[], base_pages int4range, target_pages int4range, base_text text, target_text text, similarity real)`. `question_logs` gains a nullable `comparison_id`, and `document_id` becomes nullable, with a check that exactly one is set.

**Produces:** `createComparison(sql, ownerId, input): Promise<{ comparison: Comparison; created: boolean }>`, `getOwnedComparison(sql, id, ownerId)`, `handleCreateComparison`, `handleListComparisons`, `handleGetComparison`, `handleDeleteComparison`.

- [ ] Write failing tests: another browser's document returns 404 on either side; a document that isn't ready returns 409; the same document twice returns 400; a repeat link returns the existing comparison; deleting a linked document removes the comparison; existing `question_logs` rows survive the migration.
- [ ] Implement, then run `npm run test:integration`. Expected: PASS.

### Task 3: Section alignment

**Files:** Create `lib/comparison/align.ts`. Test `tests/align.test.ts`.

**Produces:**
- `sectionsFromChunks(chunks: ChunkRow[]): Section[]`, which merges chunks by section path and removes window overlap.
- `alignSections(base: Section[], target: Section[], options: { minSimilarity: number }): AlignedSection[]`

- [ ] Write failing tests on hand-built sections: identical input is all `unchanged`; an edited sentence is `modified`; a renumbered heading (`19.3.1` to `19.4.1`) still matches; a new section is `added`; a deleted one is `removed`; a renamed section with similar vectors matches; rebuilt text has no duplicate overlap lines; whitespace-only differences are `unchanged`.
- [ ] Implement with no I/O, then run `npm test`. Expected: PASS.

### Task 4: Alignment job

**Files:** Create `lib/comparison/run-alignment.ts`. Modify `lib/api/comparisons.ts`. Test `tests/alignment-job.integration.test.ts`.

**Produces:** `runAlignment(deps: { sql: Sql }, comparisonId: string): Promise<void>`, scheduled with `after()` when a comparison is created. It makes no paid calls.

- [ ] Write failing tests: results save in one transaction; a failure sets `failed` with a message; retrying replaces earlier results with no duplicates; a stale `aligning` status can be retried.
- [ ] Implement, reusing the heartbeat approach from ingestion, and run the tests. Expected: PASS.
- [ ] Time it on PostgreSQL 17 and 18. Expected: well under the 270-second budget. If not, stop and report it, because that changes the plan.

### Task 5: Ask about both

**Files:** Create `lib/comparison/answer.ts`, `lib/api/ask-comparison.ts`, `app/api/comparisons/[id]/ask/route.ts`. Modify `lib/answer/generate.ts` to share request building and citation parsing. Test `tests/comparison-answer.integration.test.ts`.

**Produces:** `retrieveFromBoth(deps, comparison, question): Promise<{ base: RankedChunk[]; target: RankedChunk[] }>`, keeping 6 per side, and `answerComparison(deps, comparison, question, mode): AsyncGenerator<AnswerEvent>`. Citations gain `documentId` and `documentTitle`.

The prompt requires: state what each document says, cite both, say so when only one covers the topic or when they agree, and only call something a contradiction when both sides are cited. Each search result's title names its document and, for versions, older or newer.

- [ ] Write failing tests with a fake client: both documents reach the request; each citation maps to the right document; a topic with no chunks on one side is labeled; retrieval failing on one side returns an error event; the budget limit stops the question before a model call; results and `comparison_id` are logged.
- [ ] Implement, then run the tests. Expected: PASS.

### Task 6: What changed?

**Files:** Modify `lib/comparison/answer.ts`. Test `tests/comparison-answer.integration.test.ts`.

- [ ] Write failing tests: identical documents return "No differences found" with no model call; only changed sections reach the model; with more than 12 changes, the reranker picks the most relevant to the question; the answer reports how many changed sections it didn't cover.
- [ ] Implement, then run the tests. Expected: PASS.

### Task 7: Comparison UI

**Files:** Create `app/components/comparison-panel.tsx`. Modify `app/components/investigator.tsx`, `app/components/ask-panel.tsx`, `app/components/types.ts`, `app/globals.css`.

- [ ] Add a compare action: choose two ready documents, then the type, and for versions which is older. List comparisons in the sidebar.
- [ ] Show alignment progress and failures, with a retry.
- [ ] Add the two modes. Show sources grouped by document, and the change count.
- [ ] Update the delete confirmation to name affected comparisons.
- [ ] Drive every state in the browser, in light, dark and mobile.

### Task 8: Comparison evals

**Files:** Create `evals/gold/comparisons.json`, `evals/run-comparison.ts`, `evals/fixtures/seeded-edits.ts`. Modify `evals/metrics.ts`. Test `tests/evals.test.ts`.

**Fixtures:** seeded edits make a copy of real chunks with known changes, so the right answers are exact. Real pairs are Attention v1 and v7, and PostgreSQL 17 and 18.

**Metrics, with no LLM judge:**
- **Alignment:** precision and recall against seeded edits, and how many unchanged sections are wrongly flagged.
- **Both sides:** citations from both documents when both should be cited.
- **Facts:** required old and new values present, each grounded in that side's citation.
- **No false differences:** questions where the documents agree, with a required statement that they agree.
- **One-sided topics:** the answer says only one document covers it.

- [ ] Write failing metric tests.
- [ ] Build 30 or more questions, each label checked against the PDFs, and get the owner's approval before any paid run.
- [ ] Run on Haiku, then on Sonnet with a sample of 10, and bring the numbers to the owner for decision 5.

**Known gap:** rules can't judge whether a contradiction is real, so a person reads the flagged and lowest-scoring answers.

### Task 9: Ship and document

- [ ] Run `npm test`, `npm run test:integration`, `npx tsc --noEmit` and `npm run build`.
- [ ] Back up `.env.local`, migrate Neon before deploying, then deploy.
- [ ] Smoke test on the live site with the owner: upload two versions, link them, and use both modes.
- [ ] Update the engineering journal with decisions, measurements and limits.

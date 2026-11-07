# Document Investigator MVP 1 Implementation Plan

> **For agentic workers:** Run inline with superpowers:executing-plans, per the project owner's standing rules. Steps use checkbox (`- [ ]`) syntax. No commit steps: the owner commits on request.

**Goal:** A deployed Next.js app where a visitor uploads a technical PDF, asks about it, and gets a cited answer, with resumable ingestion and a deterministic eval suite.

**Architecture:** Plain library modules take their dependencies as arguments, and Next.js routes are thin wrappers around them. Postgres holds all state. Chunks with no vector are the embedding checkpoint.

**Tech Stack:** Next.js, TypeScript, Vitest, `unpdf`, `postgres`, `@vercel/blob`, `voyageai`, `@anthropic-ai/sdk`, pgvector on Postgres 18.

**Spec:** `docs/superpowers/specs/2026-11-06-document-investigator-mvp1-design.md`

## Global Constraints

- PDF limit 50 MB, 1,000 pages, 900 MB total stored.
- Chunks: 500 estimated tokens, 50 overlap, tokens estimated as `ceil(chars / 4)`.
- `voyage-4` at 1024 dimensions, `input_type` always set. Answers from `claude-haiku-5-5`.
- Top 8 chunks, exact scan, no vector index.
- Job stops at 270 s. A running run with a heartbeat older than 300 s is stalled.
- Every document query filters on `owner_id`. Other browsers get a 404.
- No LLM judges in evals. No ORM. Document text never goes in a system prompt.
- Decline message, exactly: `This document doesn't cover that.`

## Review Focus

1. A renamed non-PDF or password-protected PDF fails with `invalid_pdf`, not a stuck run. Test in Task 3.
2. Re-entering the access code keeps the same `owner_id`, so a visitor doesn't lose their documents. Test in Task 5.
3. A tampered cookie is treated as no session. Test in Task 5.
4. Registering an upload that was never completed returns a 400 and creates no document. Test in Task 5.
5. Asking about a document that isn't `ready`, or an empty or over-long question (over 2,000 characters), returns a clear error and makes no paid call. Test in Task 6.

---

### Task 1: Project scaffold and database

**Files:** `package.json`, `tsconfig.json`, `next.config.ts`, `vitest.config.ts`, `.gitignore`, `.env.example`, `docker-compose.yml`, `lib/config.ts`, `lib/db/client.ts`, `lib/db/migrate.ts`, `db/migrations/001_init.sql`, `tests/db.integration.test.ts`

**Produces:** `getSql()`, `migrate(sql)`, and config constants matching Global Constraints.

- [ ] Scaffold with `engines.node >=24`. Compose uses a pgvector Postgres 18 image.
- [ ] Write the failing test: migration creates the four spec tables, and a second running run for one document violates the unique index.
- [ ] Implement the migration from the spec's schema, plus indexes on `documents(owner_id)` and `chunks(document_id)`.
- [ ] Run `npm run test:integration`. Expected: PASS.

### Task 2: Extraction, structure and chunking

**Files:** `lib/pdf/extract.ts`, `lib/pdf/structure.ts`, `lib/chunking/chunk.ts`, `scripts/fetch-test-pdfs.sh`, `tests/chunking.test.ts`, `tests/pdf.integration.test.ts`

**Produces:**
- `extractPdf(data: Uint8Array): Promise<ExtractedPdf>`, with pages of `Line { text, x0, x1, y, size, fontFamily, page }` and `OutlineItem { title, depth, page, top }`. Throws `IngestError("invalid_pdf")`.
- `removeRepeatedEdgeLines(pages): Line[]`
- `buildSectionTree(lines, outline): SectionNode`
- `chunkSections(lines, root, { target, overlap }): ChunkDraft[]`, with `{ ordinal, sectionPath, pageStart, pageEnd, content, tokenEstimate }`
- `embeddingText(chunk): string`

The spike proved the algorithms. Bookmarks are placed by stored position: the highest line at or below `top + 2`. Repeated lines match on rounded y and text on 3 or more pages.

- [ ] Write failing unit tests on hand-built lines: no chunk crosses a heading, a heading with no text makes no chunk but stays in its children's path, long text windows overlap by about 50 tokens, repeated edge lines are dropped, guessed headings work without bookmarks.
- [ ] Implement, then run `npm test`. Expected: PASS.
- [ ] Write the real-PDF test: "We call our particular attention" lands in `Model Architecture > Attention > Scaled Dot-Product Attention`, port 5432 lands in `19.3.1. Connection Settings` at p711, and the manual gives 6,503 chunks within 2%.
- [ ] Run `npm run test:integration`. Expected: PASS.

### Task 3: Resumable ingestion

**Files:** `lib/ingest/errors.ts`, `lib/ingest/runs.ts`, `lib/ingest/pipeline.ts`, `lib/embedding/voyage.ts`, `tests/ingest.integration.test.ts`

**Consumes:** Task 1 and Task 2 interfaces.

**Produces:**
- `claimRun(sql, documentId): Promise<Run>`. Throws `RunActiveError` on a live run. Marks a stalled run failed in the same transaction.
- `documentState(latestRun, now): DocumentState`
- `runIngestion(deps: { sql, embedder, readPdf, now, budgetMs }, documentId, run): Promise<void>`
- `Embedder { embed(texts, inputType): Promise<number[][]> }`, and `createVoyageEmbedder()` with retries on 429 and 5xx.

- [ ] Write failing tests with a fake embedder: a clean run reaches `ready`; a failure in batch 3 records stage, error and progress; resume embeds only the rest, and each chunk is embedded exactly once; a double claim throws; a stale run is claimed after 300 s; a time budget stop records `time_limit`; a non-PDF records `invalid_pdf`; a blank PDF records `no_text`; over 1,000 pages records `too_many_pages`.
- [ ] Implement, then run `npm run test:integration`. Expected: PASS.

### Task 4: Retrieval and answers

**Files:** `lib/retrieval/search.ts`, `lib/answer/generate.ts`, `tests/retrieval.integration.test.ts`, `tests/answer.test.ts`

**Produces:**
- `searchChunks(sql, documentId, queryVector, k): Promise<RetrievedChunk[]>`, with `score` as `1 - cosine distance`.
- `buildAnswerRequest(question, chunks)`
- `answerQuestion(deps, documentId, question): AsyncGenerator<AnswerEvent>`, yielding `text`, then `done` with citations, usage and latency. Writes a `question_logs` row.

- [ ] Write failing tests: search returns only this document's chunks in score order and skips null vectors; the request has search result blocks, citations enabled, chunk IDs as `source`, and no document text in the system prompt; citations map back to section and pages through a fake client; a `refusal` stop yields an error event.
- [ ] Implement, then run the tests. Expected: PASS.

### Task 5: Sessions and document API

**Files:** `lib/auth/session.ts`, `lib/api/*.ts`, `app/api/**/route.ts`, `tests/api.integration.test.ts`

**Consumes:** `claimRun`, `runIngestion`, `documentState`.

**Produces:** `handleAccess`, `handleRegister`, `handleList`, `handleGet`, `handleResume`, `handleDelete`, each `(req: Request, deps) => Promise<Response>`. Routes pass `after()` as `deps.schedule` and set `maxDuration = 300`.

- [ ] Write failing tests: wrong code returns 401; re-entering the code keeps `owner_id`; a tampered cookie returns 401; browser B gets a 404 on get, resume, delete and ask for browser A's document; a path outside the caller's prefix returns 403; an unfinished upload returns 400; uploads are refused over 900 MB total; a resume during a live run returns 409; delete removes the blob and rows.
- [ ] Implement, including the upload token route (PDF only, 50 MB limit, caller's prefix, private access).
- [ ] Run tests, then `npm run typecheck`. Expected: PASS.

### Task 6: Ask route and UI

**Files:** `lib/api/ask.ts`, `app/api/documents/[id]/ask/route.ts`, `app/page.tsx`, `app/components/*`, `app/globals.css`, `tests/ask.integration.test.ts`

- [ ] Write failing tests: empty, over-long and not-ready requests return an error with no embedder or model call; a good request streams NDJSON text and citations.
- [ ] Implement the route, then the page: access gate, upload, document list with state, progress, Resume and Delete, question box, citations with section, pages and passage.
- [ ] Run `npm run build` and drive the page in the browser. Expected: access gate, empty state and error states render.

### Task 7: Evals

**Files:** `evals/metrics.ts`, `evals/gold/questions.json`, `evals/gold/canaries.json`, `evals/run-retrieval.ts`, `evals/run-answers.ts`, `tests/evals.test.ts`

**Produces:** `recallAtK`, `unsupportedFacts`, `citationChecks`, `isDecline`, `cosine`, and the two `npm run eval:*` commands.

- [ ] Write failing metric tests, including the 8 fact-check cases from decision 0006, and a gold-set test that every labeled passage exists on its stated page.
- [ ] Implement metrics and runners. Answers are saved so re-grading makes no model call.
- [ ] Draft the gold set for the owner's review. **No paid run until the owner approves the questions and supplies about five real ones.**

### Task 8: Deploy and measure (needs the owner's accounts)

**Files:** `README.md`, `docs/decisions/*` as results come in

- [ ] Write the README: run, test, deploy, and why.
- [ ] With the owner's keys: deploy, run the migration on Neon, smoke test upload, ask, resume and delete.
- [ ] Measure ingestion time, exact-scan latency on about 6,500 chunks, and Voyage limits. Test a two-column paper once its download is approved.
- [ ] Run evals and record results.

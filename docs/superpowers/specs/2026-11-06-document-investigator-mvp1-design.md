# Document Investigator: MVP 1 Design

**Date:** 2026-11-06
**Status:** Approved, 2026-11-06
**Decision records:** `docs/decisions/`

## Goal

A live demo for applied AI engineer and AI systems engineer interviews. A user uploads a technical PDF, asks a question about it, and gets a grounded answer with citations they can check.

The demo has to work, and every decision behind it has to be defensible with evidence.

## Acceptance criteria

1. Someone with the access code can upload a text-based PDF through the live link.
2. The UI shows each document's ingestion state while it runs.
3. A failed ingestion shows the run ID, stage, error and progress. Resume continues from the failure point without re-embedding finished chunks.
4. A question about one document returns an answer whose citations show the section path, page range and cited passage.
5. When the document doesn't cover the question, the app gives a fixed decline message with no citations.
6. `npm run eval:retrieval` and `npm run eval:answers` run the gold questions and write a report.
7. The app is deployed on Vercel with Neon Postgres.
8. Only the browser that uploaded a document can see, resume, question or delete it. Any other browser gets a 404.

## Out of scope

- Scanned PDFs and OCR. These fail with a clear error.
- User accounts and login. A shared access code controls who can use the app, and an anonymous browser ID separates their documents.
- A shared sample document. Every visitor starts with an empty library.
- Recovering documents after cookies are cleared, and cleaning up documents left behind that way.
- Search across documents, and chat history. Each question stands alone.
- Hybrid search and reranking. Evals decide whether to add them next.
- Rebuilding tables and equations from PDF layout.
- Automatic resume, CI, and an in-app PDF viewer.

## Architecture

```
Browser
  | client upload, token issued by our API
  v
Vercel Blob (private store)
  |
Next.js API on Vercel (Node 24)
  | after(): extract -> chunk -> embed, checkpointed in Postgres
  v
Neon Postgres 18 + pgvector <--> Voyage voyage-4

Question: embed -> exact vector search within the document -> Claude Haiku 5.5 with citations
```

### Components

| Path | Responsibility |
|---|---|
| `lib/pdf/extract.ts` | Page-by-page text, positions and fonts through `unpdf` |
| `lib/pdf/structure.ts` | Section tree from bookmarks, or from guessed headings |
| `lib/chunking/chunk.ts` | Recursive section walk and fixed-length windows |
| `lib/embedding/voyage.ts` | Batched embeddings with retries |
| `lib/ingest/pipeline.ts` | Runs the stages and writes checkpoints |
| `lib/ingest/runs.ts` | Claims, heartbeats, fails and resumes runs |
| `lib/retrieval/search.ts` | Top-K search within one document |
| `lib/answer/generate.ts` | Claude call, citation mapping and decline handling |
| `app/api/*` | HTTP routes |
| `evals/` | Gold questions, runners and reports |

Dependencies: `next`, `react`, `@anthropic-ai/sdk`, Voyage's TypeScript client, `@vercel/blob`, `unpdf`, a Postgres driver, and `vitest`. No ORM. Migrations are plain SQL.

## Extraction and chunking

Tested on the Attention paper (15 pages) and the PostgreSQL 18 manual (3,329 pages). Results are in `docs/decisions/0004-extraction-and-chunking.md`.

1. Extract page by page with `unpdf`, keeping each line's position, font size and font family.
2. Drop lines that repeat at the same position near the page edge on 3 or more pages.
3. Build the section tree from bookmarks, using each bookmark's stored page position.
4. With no bookmarks, guess headings from font size and numbering. Depth comes from the section number, otherwise from relative font size.
5. Walk the tree recursively. A section's own text becomes one chunk if it fits in 500 estimated tokens. Longer text becomes 500-token windows with 50 tokens of overlap, cut at line boundaries.
6. A heading with no text of its own makes no chunk. Its title stays in the section path of the chunks below it.
7. Embed `section path + chunk text`, with `input_type: "document"`.

A document whose pages yield almost no text fails with `no_text`.

## Ingestion state and resume

### Schema

```sql
documents (
  id uuid primary key,
  owner_id uuid not null,       -- indexed; every query filters on it
  title text not null,
  blob_pathname text not null,
  size_bytes bigint not null,
  page_count int,
  created_at timestamptz not null
)

ingestion_runs (
  id uuid primary key,
  document_id uuid not null references documents on delete cascade,
  attempt int not null,
  stage text not null,          -- extracting | chunking | embedding | complete
  status text not null,         -- running | succeeded | failed
  error_code text,
  error_message text,
  chunks_total int,
  chunks_embedded int not null default 0,
  started_at timestamptz not null,
  heartbeat_at timestamptz not null,
  finished_at timestamptz
)
-- unique index on (document_id) where status = 'running'

chunks (
  id uuid primary key,
  document_id uuid not null references documents on delete cascade,
  ordinal int not null,
  section_path text[] not null,
  page_start int not null,
  page_end int not null,
  content text not null,
  token_estimate int not null,
  embedding vector(1024),
  unique (document_id, ordinal)
)

question_logs (
  id uuid primary key,
  document_id uuid not null references documents on delete cascade,
  question text not null,
  retrieved jsonb not null,     -- chunk IDs and scores
  answer text,
  citations jsonb,
  model text not null,
  input_tokens int,
  output_tokens int,
  latency_ms int not null,
  created_at timestamptz not null
)
```

### Document state

A document's state comes from its latest run, so state lives in one place.

| State | Meaning | Resume does |
|---|---|---|
| `uploaded` | PDF saved, no run yet | Starts extraction |
| `extracting` | Reading the saved PDF | Re-extracts |
| `chunking` | Writing all chunks in one transaction | Re-extracts, then chunks |
| `embedding` | Saving vectors batch by batch | Embeds chunks with no vector |
| `ready` | Every chunk has a vector | Nothing |
| `failed` | Failure recorded on the run | Continues from the recorded stage |
| `stalled` | Run still marked running, heartbeat over 5 minutes old | Marks the run failed, then resumes |

### Rules that make resume safe

- **Chunks are the checkpoint.** Chunks exist only if chunking committed. Remaining work is `WHERE embedding IS NULL`.
- **One active run per document.** The partial unique index rejects a double resume.
- **Heartbeat.** A killed function can't report its own failure, so each batch updates `heartbeat_at`. Vercel's free plan stops a function at 5 minutes, so a heartbeat older than that means the run is dead.
- **Stop before the limit.** At 270 seconds the job stops between batches and fails with `time_limit`, keeping its progress. The user resumes, so a long document can finish across several runs.
- **Embedding retries.** Retries with backoff on 429 and 5xx responses, then the run fails with the upstream error.
- **Stale work can't overwrite.** Vector writes only touch rows where `embedding IS NULL`.

## Retrieval and answers

- **Retrieval:** vector search picks the top 50 chunks within the document, with `input_type: "query"`, then Voyage `rerank-3` picks the final 8. Vector score is `1 - cosine distance`. If reranking fails, the top 8 by vector score are used. Added after MVP 1, based on the comparison in the engineering journal.
- **No vector index in MVP 1.** An exact scan filtered by `document_id`, on a btree index, returns exact results. An approximate index filters after its scan, which can return too few chunks for one document in a shared table. Latency gets measured on the manual's roughly 6,500 chunks, and an index is added only if the numbers call for it.
- **Answers:** `claude-haiku-5-5` through the Anthropic SDK. Retrieved chunks are sent as `search_result` blocks with citations enabled. `source` holds the chunk ID and `title` holds the section path and pages.
- **Citations in the UI:** section path, page range and cited passage, mapped through the chunk ID.
- **Decline:** the prompt requires one fixed sentence when the chunks don't answer the question.
- **Refusals:** Haiku has no server-side fallback, so the app handles `stop_reason: "refusal"` itself.
- **Untrusted text:** PDF content is data. The system prompt says so, and document text never goes in the system prompt.
- **Streaming:** answers stream to the browser, with citations included.

## API

| Route | Purpose |
|---|---|
| `POST /api/access` | Checks the access code and sets the signed browser identity cookie |
| `POST /api/blob/upload` | Issues a client upload token: PDF only, size limit, access check |
| `POST /api/documents` | Registers an uploaded PDF and starts ingestion |
| `GET /api/documents` | Lists documents with state |
| `GET /api/documents/:id` | Returns state, run history and progress |
| `POST /api/documents/:id/resume` | Starts a new run from the failure point |
| `DELETE /api/documents/:id` | Removes the PDF, chunks and logs |
| `POST /api/documents/:id/ask` | Answers a question, streaming |

## Limits

| Limit | Value | Why |
|---|---|---|
| PDF size | 50 MB | Protects storage |
| Pages | 1,000 (config) | Protects embedding cost; raise it after real timings |
| Total stored PDFs | 900 MB | Going over Blob's 1 GB free limit locks Blob for 30 days |

Uploads are refused at the 900 MB limit. Delete frees space.

## Spending limit

The app enforces $5 a month, with a daily slice of 50 cents (`MONTHLY_BUDGET_USD`). See `docs/decisions/0009-spending-limit.md`.

Each paid call reserves its estimated cost in `usage_ledger` before it runs, under a lock so simultaneous requests can't overshoot. Answers reserve the worst case and settle to real usage. Reaching the limit during ingestion stops the run with `budget_exceeded` and keeps its progress. A question at the limit gets a clear error and makes no model call.

The same limit is set by hand in the Anthropic Console as a provider-enforced backstop.

## Access and document ownership

- **Access code.** Controls who can use the app and spend API credits.
- **Browser identity.** Passing the access check issues a random `owner_id` in a signed, httpOnly cookie. It's an anonymous identity, not an account.
- **Ownership checks.** Every document query filters on `owner_id`. Another browser's document returns a 404, so its existence isn't revealed.
- **Upload paths.** PDFs are stored at `{owner_id}/{document_id}.pdf`. Registration rejects a path outside the caller's own prefix.
- **Private Blob store.** Uploaded documents aren't reachable by URL. Vercel doesn't allow changing a store's access mode after it's created.
- **Limit.** Clearing cookies or switching devices loses access to earlier documents. Those files keep using storage until removed by hand.

## Evals

No LLM judges. The only LLM calls are Haiku writing the answers being tested.

- `eval:retrieval` makes no LLM calls.
- `eval:answers` calls Haiku once per question and saves the answers, so re-grading is free.

| Layer | Metric |
|---|---|
| Retrieval | Recall@K at K = 1, 3, 5, 8 |
| Retrieval | Normalized vector score, gold chunk's rank, and gap to the best wrong chunk |
| Generation | Required facts present |
| Generation | Answer-to-gold vector score |
| Generation | Fixed decline message and no citations on unanswerable questions |
| Faithfulness | Citation exists, comes from a retrieved chunk, lands in the gold pages |
| Faithfulness | Every number and identifier in the answer appears in the cited text |
| Faithfulness | Sentence-to-citation vector score |

The report compares scores on hits versus misses and on answerable versus unanswerable questions, and lists the lowest-scoring answers to read by hand.

**Gold set:** about 40 questions, 30 answerable and 10 not. Most retrieval questions use the manual, because the Attention paper is too small to be a real retrieval test. Labels use the passage text and page range, not chunk IDs, and hold 1–3 lines with more than one accepted location where needed. Questions get approved before any paid run. About five come from the project owner.

**Canaries:** about five deliberately wrong answers, scored the same way, to show how far the vector score moves.

**Known gap:** a wrong claim with no number or identifier can pass the deterministic checks. Canaries and reading the worst cases are the mitigation.

The score threshold that could decline without calling the model stays off until evals show clean separation.

## Testing

- **Unit (Vitest):** known passages land in the expected section, no chunk crosses a heading, overlap is correct, headers are removed, fact checks behave.
- **Integration:** real Postgres with pgvector in Docker, with a fake Voyage client. Tests kill a run mid-embedding, resume it, and assert no chunk is embedded twice or skipped. They also try a double resume, and confirm a second browser gets a 404 on every document route.
- **Smoke test on the deployed app:** upload, ask, check citations, delete.

Test PDFs are downloaded by a script and not committed.

## Observability

`ingestion_runs` and `question_logs` are the record, because Vercel's free plan keeps runtime logs for only 1 hour. Console logs are structured and carry run IDs.

## Known limits

- Tables lose column alignment, equations fragment, and superscripts flatten ("10^20" becomes "1020"). Citations let readers check the source page.
- Text inside figures can run together.

## Not yet verified

- A real two-column paper. Testing one needs approval for another download.
- A PDF that truly has no bookmarks. So far this was simulated by hiding them.
- Embedding speed, total ingestion time, and Voyage's free-tier rate limits. No key yet.
- How well vector scores separate right from wrong answers.
- Extraction speed on Vercel's 1 vCPU. All timings so far are from a Mac.
- Exact-scan latency on about 6,500 chunks.

## Prerequisites from the project owner

- Node 24 locally (this Mac has 22.20).
- Accounts and keys: Vercel, Neon, Anthropic API, MongoDB Atlas (for Voyage).
- Docker Desktop running for integration tests.

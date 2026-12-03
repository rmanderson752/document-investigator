# Document Investigator

Upload a technical PDF, ask a question, and get an answer with citations you can check against the source passage. Link two documents to ask about both at once, or to see what changed between two versions.

- **Site:** https://document-investigator.vercel.app. Click "View the sample" to see real answers without an access code.
- **Engineering journal:** [`docs/ENGINEERING_JOURNAL.md`](docs/ENGINEERING_JOURNAL.md). Every decision, its tradeoffs and how it was measured. Shorter records of each decision are in [`docs/decisions/`](docs/decisions/).

## Results

No LLM grades anything: retrieval is scored with Recall@K, and answers with deterministic checks. Details and limits are in the journal, §7 and §10.

| Test | Result |
|---|---|
| Chunking the PostgreSQL 18 manual (3,329 pages) | 6,498 chunks, 0 crossing a section heading (49.2% did with fixed-size chunks). Ingested in 38.9 s |
| Retrieval, 78 answerable questions | Recall@1 0.59 → 0.81 after adding reranking. Recall@8 0.99 |
| Paraphrased questions only | Recall@1 0.39 → 0.61 with reranking |
| Exact vector search over 6,498 chunks | 23.6 ms average, with no vector index (local Postgres) |
| Comparison answers, 32 questions | Changed facts found in 13/15 in each mode. Removed topics 5/5. Topics in neither document declined 4/4 |
| Section matching, manual with 160 seeded edits | 160/160 found, 0 false flags, 866 ms (local Postgres) |

Most gold questions were written after reading the passages, so these numbers may flatter the system. The journal lists what isn't verified yet.

## How it works

```mermaid
flowchart LR
  U[Browser] -->|upload PDF| S[(Private Blob storage)]
  S --> I[Ingest job: extract, chunk by section, embed]
  I --> P[(Postgres + pgvector)]
  U -->|question| A[API]
  A -->|50 nearest chunks| P
  A -->|rerank, keep 8| V[Voyage rerank-3]
  A -->|8 passages| C[Claude Haiku]
  C -->|answer with citations| U
```

- **Chunks follow the document's structure.** Sections come from the PDF's bookmarks, or from guessed headings when there are none. A section that fits becomes one chunk, and longer ones become 500-token windows with 50 tokens of overlap. No chunk crosses a heading, so every citation points to one section.
- **Ingestion can resume.** Each run is tracked in Postgres with its stage, progress and heartbeat. Embeddings are saved batch by batch, so Resume only embeds the chunks that don't have a vector yet.
- **Search, then rerank.** Exact vector search picks 50 candidates. With no approximate index, a retrieval miss points to chunking or embeddings, not the index. Voyage `rerank-3` reads each candidate together with the question, and the top 8 go to Claude. If the reranker fails, the question is answered in plain vector order.
- **Answers cite their sources.** Claude's built-in citations tie each statement to a source passage. When the document doesn't cover the question, the answer is a fixed decline sentence that the app recognizes.
- **Comparing two documents.** "Ask about both" searches each document separately and keeps 6 passages from each, so neither side gets crowded out. "What changed?" matches sections without a model, first by title and then by vector similarity of 0.9 or more, and sends Claude only the changed lines. If an answer cites only one document, the page warns the reader.
- **A hard spending limit.** Each paid call reserves its estimated cost in a Postgres ledger before it runs, and is refused past $5 a month or $0.50 a day.
- **Private by default.** The access code issues a signed cookie with a random owner ID. Every query filters on it, so other browsers get a 404, and PDFs sit in private storage.

## Repository layout

| Path | What's there |
|---|---|
| `app/` | Next.js pages, interface components and API routes |
| `lib/pdf/`, `lib/chunking/` | Text extraction, section tree and structure-aware chunking |
| `lib/ingest/`, `lib/embedding/` | Background ingestion with resume, and Voyage embeddings |
| `lib/retrieval/`, `lib/answer/` | Vector search, reranking, and Claude answers with citations |
| `lib/comparison/` | Section matching and comparison answers |
| `lib/budget/` | The spending ledger |
| `db/migrations/` | Schema |
| `evals/` | Gold questions and eval scripts |
| `tests/` | Unit tests, and integration tests against real Postgres |

## Run it locally

Needs Node 24 and Docker.

```bash
npm install
```

```bash
cp .env.example .env.local
```

Fill in `.env.local`, then:

```bash
npm run db:up
```

```bash
npm run db:migrate
```

```bash
npm run dev
```

## Test it

```bash
npm test
```

Integration tests need Postgres running and the test PDFs:

```bash
sh scripts/fetch-test-pdfs.sh
```

```bash
npm run test:integration
```

## Evals

Reports are written to `evals/output/`. The first run embeds both test PDFs, including the full PostgreSQL manual.

Retrieval, with no LLM calls:

```bash
npm run eval:retrieval
```

Answers. Calls Haiku once per question and saves the answers, so re-grading makes no model calls:

```bash
npm run eval:answers
```

Vector, keyword, hybrid and reranked retrieval side by side:

```bash
npm run eval:compare
```

Comparison answers, on copies of the test documents with seeded edits:

```bash
npm run eval:comparison
```

## Deploy

Back up `.env.local` before running `vercel link` or `vercel env pull`. Both can overwrite it.

1. Create a Vercel project, a Neon database, and a **private** Vercel Blob store. A store's access mode can't be changed later.
2. Set `DATABASE_URL`, `ACCESS_CODE`, `SESSION_SECRET`, `ANTHROPIC_API_KEY`, `VOYAGE_API_KEY` and `BLOB_READ_WRITE_TOKEN` in Vercel.
3. Run `npm run db:migrate` with `DATABASE_URL` pointing at Neon.
4. Deploy.

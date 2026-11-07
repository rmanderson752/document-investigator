# Document Investigator

Upload a technical PDF, ask a question, and get an answer with citations you can check against the source passage.

Design: [`docs/superpowers/specs/2026-11-06-document-investigator-mvp1-design.md`](docs/superpowers/specs/2026-11-06-document-investigator-mvp1-design.md). Decisions and their tradeoffs: [`docs/decisions/`](docs/decisions/).

## How it works

1. The browser uploads the PDF straight to private storage, then registers it with the API.
2. A background job reads the PDF, walks its section tree, and splits it into chunks that never cross a heading.
3. The job embeds chunks in batches and saves each batch. If it stops, Resume continues with the chunks that have no vector yet.
4. A question is embedded, compared with that document's chunks, and answered by Claude Haiku using only the closest 8.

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

No LLM grades anything. Retrieval uses Recall@K and vector scores. Answers use deterministic checks and vector scores.

Makes no LLM calls:

```bash
npm run eval:retrieval
```

Calls Haiku once per question and saves the answers, so re-grading makes no model calls:

```bash
npm run eval:answers
```

Reports are written to `evals/output/`. The first run embeds both test PDFs, including the full PostgreSQL manual.

## Deploy

Back up `.env.local` before running `vercel link` or `vercel env pull`. Both can overwrite it.

1. Create a Vercel project, a Neon database, and a **private** Vercel Blob store. A store's access mode can't be changed later.
2. Set `DATABASE_URL`, `ACCESS_CODE`, `SESSION_SECRET`, `ANTHROPIC_API_KEY`, `VOYAGE_API_KEY` and `BLOB_READ_WRITE_TOKEN` in Vercel.
3. Run `npm run db:migrate` with `DATABASE_URL` pointing at Neon.
4. Deploy.

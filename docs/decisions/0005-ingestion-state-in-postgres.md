# 0005: Ingestion state and resume through Postgres checkpoints

**Status:** Accepted, 2026-11-06

**Problem:** When ingestion fails, we need to know where it failed and continue from that point using the saved PDF.

**Decision:** A background job using Next.js `after()`. Each attempt is a tracked run with an ID, stage, error, progress and heartbeat. PDFs stay in Blob. Embedding checkpoints batch by batch, and remaining work is `WHERE embedding IS NULL`.

**Alternatives:** Vercel Workflows, which provides retries and replay but adds a dependency and would likely still need status in Postgres for the UI. Vercel Queues, which is in beta and lower level. Restarting from scratch on failure (the engineer's first proposal, replaced by the project owner's requirement).

**Tradeoffs:** State is queryable and the logic is ours to explain. We have to write and test resume ourselves, including double resumes and killed functions. Chunking failures re-run extraction, which took about 6 s on the manual, instead of saving extraction output separately.

**Revisit if:** The pipeline grows many more stages or branches.

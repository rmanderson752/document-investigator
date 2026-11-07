# 0007: Exact vector search within a document, no vector index

**Status:** Accepted, 2026-11-06

**Problem:** Retrieve the top chunks for a question about one document, in a table shared by every document.

**Decision:** Filter by `document_id` and sort that document's chunks by exact cosine distance.

**Alternatives:** An HNSW index, which filters after its approximate scan and can return too few results for a small document. HNSW with pgvector's iterative scans. Partitioning by document.

**Tradeoffs:** Results are exact, so an eval miss points to chunking or embeddings rather than the index, and there's no index to store on Neon's 1 GB. Query time grows with document size. The 1,000-page cap means roughly 2,000 chunks.

**Measured:** On the PostgreSQL manual's 6,498 chunks, exact search averaged 23.6 ms and the slowest of 40 queries took 32.7 ms, in local Docker on a Mac. The chunks table is 48 MB with no vector index. Not yet measured on Neon.

**Revisit if:** Latency on Neon is too slow. The HNSW filtering behavior is from memory of pgvector, to be confirmed if we add an index.

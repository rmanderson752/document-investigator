# Engineering Journal: Document Investigator

This journal follows the engineering process from first question to live deployment. All work happened on 2026-11-06, and all nine decisions have the status Accepted, 2026-11-06.

**How to read it:**
- Each decision names the original record it came from, such as *(0005)*. Appendix A maps every record to its section.
- **"From session history"** marks facts that weren't in the records, taken from the working session.
- "Project owner" is the person making decisions. "Engineer" is the AI coding assistant, Claude.

---

## 1. Framing the problem

*From session history.*

**Goal:** a demo for applied AI engineer and AI systems engineer interviews. It has to work, and each decision has to be defensible with evidence.

**MVP 1:** accept a technical PDF, extract its text, create structured chunks, store embeddings in Postgres with pgvector, retrieve relevant chunks for a question, and generate a grounded answer with citations.

**Why the target role came first:** it decides where depth goes. For these roles, that meant retrieval quality, evals and failure handling, with a minimal UI.

---

## 2. Choosing the platform

### Stack: TypeScript and Next.js *(0001)*

- **Problem:** choose a stack for an interview demo aimed at applied AI and AI systems roles.
- **Decision:** TypeScript and Next.js. This was the project owner's call.
- **Alternatives:** Python, FastAPI and a plain page (the engineer's recommendation). Python and Streamlit.
- **Tradeoffs:** one language from database to UI, shared types, and an easy path to Vercel. We give up Python's PDF and eval tools.
- **Evidence:** one analysis of "AI Engineer" postings found Python in 82.5% and TypeScript in 23.4%, so this choice should be ready to explain in interviews.
- **What happened next:** the extraction test showed the TypeScript PDF tools are good enough for MVP 1 (section 4).

### Hosting: a live link from MVP 1 *(0002)*

- **Problem:** decide how interviewers see the project and where Postgres runs.
- **Decision:** deploy in MVP 1 on Vercel, with Neon Postgres, Vercel Blob for PDFs, and a shared access code.
- **Alternatives:** local with Postgres in Docker, deploying later (the engineer's recommendation). Supabase instead of Neon.
- **Tradeoffs:** a link can be sent to anyone, and real hosting limits shape the design. MVP 1 gets bigger: direct-to-storage uploads, work that respects a 5-minute function limit, and an access code.
- **Why Neon over Supabase:** free Supabase projects pause after 1 week of inactivity, which could break a demo link just as an interviewer opens it. Neon scales to zero and wakes on the next query. It also offers 1 GB per project against Supabase's 500 MB.
- **Limits that shaped the design:** 4.5 MB request bodies, 5-minute functions, and 2 GB memory on Vercel's free plan. Going over Blob's 1 GB limit locks Blob for 30 days.

---

## 3. Choosing the models

### Voyage embeddings, Claude Haiku answers, built-in citations *(0003)*

- **Problem:** choose the embedding model, the answer model and the citation method.
- **Decision:** `voyage-4` at 1024 dimensions, `claude-haiku-5-5`, and Claude's citations through `search_result` blocks.
- **Alternatives:** OpenAI `text-embedding-3-small`. Claude Opus 5.5 or Sonnet 5.5 for answers (Opus was the engineer's recommendation). Prompted citations.
- **Tradeoffs:** Haiku is the cheapest answer option, about 0.06 cents per question by estimate, but its citation quality was unknown until evals ran. Built-in citations return exact passages and valid pointers, but they tie us to Claude's format and can't be combined with structured outputs. Voyage adds a MongoDB Atlas account.
- **Reversibility:** the answer model is a config value. Changing the embedding model means re-embedding every document.
- **Not compared:** non-Claude answer models.

---

## 4. Testing extraction, then designing chunking

The chunking options depended on what the PDF tools could actually return, so testing came first.

### Extraction and recursive structure-aware chunking *(0004)*

- **Problem:** turn technical PDFs into chunks that retrieve well and support accurate citations.
- **Decision:** extract with `unpdf`. Walk the section tree recursively, using bookmarks first and guessed headings second. Sections that fit become one chunk. Longer sections become 500-token windows with 50 tokens of overlap.
- **Alternatives:** fixed-size chunks only. A layout-aware parser such as Docling, which would need a hosted Python service and wasn't tested.
- **Tradeoffs:** more chunks and more code than fixed-size. Tables, equations and superscripts lose detail. These numbers measure structure, not retrieval quality.
- **Why `unpdf`:** same pdf.js engine as `pdfjs-dist`, at 3.6 MB installed versus 37 MB. It asks for Node 24 or newer, which Vercel offers.

**Evidence (PostgreSQL 18 manual, 3,329 pages, on a Mac):**
- Extraction took 5.6 s with a 394 MB memory peak, with no garbled characters or empty pages.
- Bookmarks: 4,027, all mapped to a page. The heading line at the bookmark's position matched its title on 3,932.
- Chunks crossing a heading: 0, compared with 49.2% of chunks crossing into a new section on fixed-size alone.
- 6,503 chunks in the simulation, up from 4,120 on fixed-size alone. The real pipeline later produced 6,498 (section 8).

| Overlap | Chunks | Code blocks whole | Voyage list cost |
|---|---|---|---|
| 0 | 6,268 | 89.2% | $0.119 |
| 50 | 6,503 | 94.2% | $0.128 |
| 100 | 6,750 | 95.2% | $0.138 |

**Lessons from testing:**
- Matching headings by text mislabeled sections, because a figure caption contained two heading names. Bookmark positions fixed it.
- Repeating lines must be matched by position, or short chapters' running headers leak into chunks.

**From session history:**
- **The rule came from the project owner.** The engineer first simulated plain section-aware splitting. The owner specified recursive structure detection, with fixed-length overlapping windows only inside long sections.
- **The test paper was described wrongly.** The engineer called the Attention paper two-column, but it's single-column. Only the manual's 32 index pages tested two-column order, so real two-column papers remain untested.
- **Grader bug.** The first heading score was 0 of 22 because the check didn't account for section numbers. After the fix, numbering rules found 22 of 22 on the paper. Combined size and numbering rules found 4,001 of 4,027 on the manual with bookmarks hidden.
- **Other fixes found on real PDFs:** non-breaking spaces in titles broke matching, and headings wrapped over two lines leaked into body text.

---

## 5. Making ingestion recoverable

### Ingestion state and resume through Postgres checkpoints *(0005)*

- **Problem:** when ingestion fails, we need to know where it failed and continue from that point using the saved PDF.
- **Decision:** a background job using Next.js `after()`. Each attempt is a tracked run with an ID, stage, error, progress and heartbeat. PDFs stay in Blob. Embedding checkpoints batch by batch, and remaining work is `WHERE embedding IS NULL`.
- **Alternatives:** Vercel Workflows, which provides retries and replay but adds a dependency and would likely still need status in Postgres for the UI. Vercel Queues, which is in beta and lower level. Restarting from scratch on failure (the engineer's first proposal, replaced by the project owner's requirement).
- **Tradeoffs:** state is queryable and the logic is ours to explain. We have to write and test resume ourselves, including double resumes and killed functions. Chunking failures re-run extraction, which took about 6 s on the manual, instead of saving extraction output separately.
- **Revisit if:** the pipeline grows many more stages or branches.

**From session history:** the project owner rejected the engineer's proposal to delete PDFs after ingestion and rerun failures from scratch. That correction created this design. A later real failure proved it: Voyage rejected attempts 1 and 2, and attempt 3 finished all 31 chunks of the Attention paper.

---

## 6. Search and ownership

Both surfaced while reviewing the written spec.

### Exact vector search, no vector index *(0007)*

- **Problem:** retrieve the top chunks for a question about one document, in a table shared by every document.
- **Decision:** filter by `document_id` and sort that document's chunks by exact cosine distance.
- **Alternatives:** an HNSW index, which filters after its approximate scan and can return too few results for a small document. HNSW with pgvector's iterative scans. Partitioning by document.
- **Tradeoffs:** results are exact, so an eval miss points to chunking or embeddings rather than the index, and there's no index to store on Neon's 1 GB. Query time grows with document size. The 1,000-page cap means roughly 2,000 chunks.
- **Measured:** on the PostgreSQL manual's 6,498 chunks, exact search averaged 23.6 ms and the slowest of 40 queries took 32.7 ms, in local Docker on a Mac. The chunks table is 48 MB with no vector index. Not yet measured on Neon.
- **Revisit if:** latency on Neon is too slow. The HNSW filtering behavior is from memory of pgvector, to be confirmed if we add an index.

### Per-browser ownership and private storage *(0008)*

- **Problem:** only the person who uploaded a document should be able to see or delete it, without building accounts.
- **Decision:** passing the access check issues a random `owner_id` in a signed, httpOnly cookie. Every document query filters on it, and other browsers get a 404. PDFs live in a private Blob store under the owner's prefix. This was the project owner's call: each user must be the only one who can see and delete their documents.
- **Alternatives:** a shared library for everyone with the access code (the engineer's recommendation). Full user accounts. A public Blob store.
- **Tradeoffs:** real separation with no login. Clearing cookies or changing devices loses access, and those files keep using storage until removed by hand. There's no shared sample document, so every visitor starts empty. A private store means PDFs can only be read through our code, and this setting can't be changed after the store is created.

---

## 7. Measuring quality

### Deterministic evals with no LLM judge *(0006)*

- **Problem:** show that retrieval, generation and faithfulness work, while keeping LLM use low.
- **Decision:** about 40 gold questions in a plain TypeScript script. Retrieval uses Recall@K and normalized vector scores. Generation and faithfulness use deterministic checks and vector similarity. The only LLM calls are Haiku writing the answers under test, and those answers are saved.
- **Alternatives:** a Sonnet judge (the engineer's proposal). Promptfoo. Braintrust. Deferring evals.
- **Tradeoffs:** same output, same grade, at about 3 cents per run by estimate instead of about 20. We lose the ability to catch a wrong claim worded plausibly. In 8 hand-written cases, the fact check flagged wrong numbers and identifiers, passed two wrong claims in plain words, and raised one false alarm on a flattened superscript.
- **Mitigation:** wrong-answer canaries show how far the vector score moves, and the report lists the lowest scores to read by hand.
- **Sensitivity:** with 40 questions, treat differences under about 16 points as noise.

**First results (draft gold set):**
- Recall@1 0.70, Recall@3 0.87, Recall@5 0.90, Recall@8 0.97 on 30 answerable questions.
- Declined all 10 unanswerable questions.
- Top vector scores overlap: answerable 0.485–0.749, unanswerable 0.414–0.607. A score threshold can't separate them, so it stays off.
- Canaries confirm the known gap. A wrong number scored 0.884 against 0.895 for the real answer on one question, and a flipped meaning scored 0.790 against 0.811 on another. A high vector score doesn't prove an answer is right.
- The eval exposed that whole-chunk blocks made citations chunk-sized. Sentence-sized blocks cut the median cited text from 1,880 to 128 characters and raised the sentence-to-citation score from 0.673 to 0.893.
- Still open: 28 of 30 answers include uncited text, because Haiku tends to paraphrase and then cite a near-copy of the source.

These questions were drafted by the engineer after reading the passages, so the scores may be flattering until real questions are added.

**From session history:**
- **The approach came from the project owner.** The engineer proposed an LLM judge. The owner rejected it and specified Recall@K, a normalized vector score, and deterministic checks.
- **Checks changed after seeing results.** Two labels were widened ("one gigabyte" counts as "1 GB", and "ceiling" or "limit" count as "maximum"). Identifiers named in the question stopped counting as invented. This moved required facts from 29/30 to 30/30 and fact grounding from 24/30 to 27/30 without regenerating answers. The remaining three flags look like false alarms.
- **Prompt change had little effect.** Asking Haiku not to repeat source text moved answers with uncited text only from 30/30 to 28/30.
- **Other measurements:** a citation landed on the gold page in 29/30. The one retrieval miss was a question whose answer sits in a table row.
- **Sample size:** with the 30 answerable questions, noise is about ±18 points.

### A larger, harder gold set

Thirty questions had about ±18 points of noise, and many used the document's exact terms, which favors keyword search. So comparing retrieval methods needed a better test first. The set grew to 103 questions: 78 answerable, tagged exact, paraphrase, conceptual or real, and 25 unanswerable, including 15 near-misses that sound plausible but aren't in the document. A test checks each label against the real PDFs, and it caught mistakes, such as "AWS" matching inside "laws".

Baseline retrieval results for exact vector search, with about ±11 points of noise:

| Set | Questions | Recall@1 | Recall@3 | Recall@5 | Recall@8 |
|---|---|---|---|---|---|
| All answerable | 78 | 0.59 | 0.77 | 0.85 | 0.95 |
| Exact terms | 36 | 0.69 | 0.83 | 0.92 | 0.97 |
| Paraphrased | 31 | 0.39 | 0.68 | 0.74 | 0.90 |
| Conceptual | 10 | 0.80 | 0.80 | 0.90 | 1.00 |

The harder set lowered Recall@1 from 0.70 to 0.59, which is the point of having it. Top vector scores still overlap: found passages scored 0.381–0.749, and near-miss questions scored 0.415–0.639.

The questions are still drafts written after reading the passages, and only one is a real user question, so these numbers may still flatter the system.

### Comparing retrieval methods

We measured keyword, hybrid and reranked retrieval on the 78 answerable questions before changing the product. The benchmark is `npm run eval:compare`.

| Method | Recall@1 | Recall@3 | Recall@8 | Better than vector at @1 | Worse |
|---|---|---|---|---|---|
| Vector | 0.59 | 0.77 | 0.95 | - | - |
| Keyword | 0.21 | 0.35 | 0.60 | 4 | 34 |
| Hybrid (reciprocal rank fusion) | 0.45 | 0.69 | 0.83 | 8 | 19 |
| Vector + rerank | 0.81 | 0.96 | 0.99 | 18 | 1 |
| Hybrid + rerank | 0.82 | 0.97 | 0.97 | 18 | 0 |
| Keyword-first fallback (threshold 0.6) | 0.24 | 0.36 | 0.60 | 4 | 31 |

Reranking lifted paraphrased questions from 0.39 to 0.61 at Recall@1. Adding keywords on top of it made little difference, and hybrid without a reranker was worse than vectors alone.

The keyword method was Postgres full-text search with `ts_rank_cd` and OR-ed terms, computed at query time. That isn't BM25 or learned sparse vectors, so this result applies to our implementation, not to sparse retrieval in general. Keyword scores also didn't work as a fallback trigger: no threshold on the tuning half got above 0.28 Recall@1.

**Decision (project owner): vector search plus reranking.** Vector search picks 50 candidates, Voyage `rerank-3` reads each one with the question, and the top 8 go to Claude. Hybrid + rerank scored about the same but needs a keyword index, so the simpler system won. It can be revisited if real users search for exact identifiers that vectors miss entirely, because a reranker can only re-order what search found.

**Failure behavior:** if the reranker fails or returns unusable results, the question is still answered in plain vector order, the failure is logged, and rerank scores are stored as null. Reaching the spending limit stops the question, because that's a deliberate limit rather than an outage.

**Why two steps:** vector search compares a question and a passage that were each summarized on their own, which is fast but rough. A reranker reads them together, which is more accurate but too slow for every chunk. So the fast step narrows and the careful step decides.

**Verification:** on 8 sampled questions, the production code matched the benchmark's rank every time. Retrieval took about 0.7–1.0 s per question after a slower first call, including embedding, search and reranking. The full eval hasn't been re-run through the production path, and the effect on answer quality isn't measured yet.

### Citation coverage on live answers

Gold answers only exist for our test PDFs, so a newly uploaded document gets no eval. Citation coverage is a first live signal that needs no answer key and no model call: the share of an answer's letters and digits that sit inside cited segments. It's stored in `question_logs` and shown as a plain percentage. It isn't a warning, because most eval answers contain some uncited text.

It measures how much text is cited, not whether a claim is true. A paraphrase followed by a cited near-copy scores in the middle even when the fact is right.

---

## 8. Controlling cost and hitting real limits

### A $5 monthly spending limit enforced in the app *(0009)*

- **Problem:** spending should never pass a set amount. Anthropic offers a hard monthly limit. Voyage's docs describe no spending cap, and its billing data updates every 24 hours.
- **Decision:** a `usage_ledger` table in Postgres. Each paid call reserves its estimated cost under a lock before running, and is refused if that would pass $5 for the month or 50 cents for the day. The same limit is also set in the Anthropic Console (see Appendix B).
- **Alternatives:** daily request caps, which limit usage rather than dollars. Atlas billing alerts alone, which only notify after the fact. Atlas project rate limits, which only limit speed.
- **Tradeoffs:** a real ceiling that also survives simultaneous requests, at the cost of one table and an extra query per paid call. The daily slice means one busy day can pause the app until tomorrow, even with monthly budget left.
- **Limits of the guarantee:** Voyage costs are estimates, recorded 1.5 times high, and ignore free tokens, so the ledger should overstate spend. Each database keeps its own ledger, so local evals don't count against the deployed app. Anything else using the same keys isn't counted. Only Anthropic's limit is enforced by the provider.

**From session history:**
- **Voyage's free limit.** The first real run failed: with no payment method, Voyage allows 3 requests and 10K tokens per minute. Adding a card lifted the limit.
- **Real ingestion.** With the card on file, the manual ingested in 38.9 s, into 6,498 chunks. The ledger recorded about $0.19 for about 2.15M tokens, against about 13 cents at list price.
- **Training data.** MongoDB's docs say it can use data sent to Voyage to improve its models, and turning that off requires a payment method.

---

## 9. Deployment and what it taught us

*From session history.*

**What's deployed:** https://document-investigator.vercel.app, on Vercel's free plan with Node 24 and a private Blob store. Neon runs Postgres 18.6 with pgvector 0.8.6, in `us-east-2`, while Vercel functions default to Virginia.

**Protection setting:** Vercel login was changed to cover preview URLs but not the production address, so interviewers don't hit a Vercel login. The access code protects that address.

**Live test, on the 15-page Attention paper:** ingestion finished 31 chunks in 2.9 s. Five questions had a median answer time of 3.2 s. Three had citations, one declined, and one had neither. That last one hasn't been investigated.

### Incidents

| What happened | Cause | Resolution |
|---|---|---|
| A stray `package.json` appeared in the project, after the engineer said nothing had been added | `npm --prefix` with `init` wrote to the working folder | Removed, and the claim corrected |
| `.env.local` lost its API keys | `vercel link` overwrote the file, with no backup taken first | Restored from VS Code history, and a warning added to the README |
| Every API route returned 500 in production | `DATABASE_URL` was pasted twice in Vercel | Value replaced |
| The Neon password appeared in Vercel's logs and the session | The driver's error quoted the whole malformed URL | Password reset, and `createSql` now throws a generic error, with a test |

**Bugs that real services exposed and fakes didn't:**
- Postgres driver v4 treats a string sent as `::jsonb` as a JSON string, so values are cast through `text`.
- Claude returned a cited segment with empty text, which crashed the grader when it sent that to Voyage.

---

## 10. Comparing two documents

*Built 2026-11-07. Deployed 2026-11-08, after migration 004 was applied to Neon, together with the light redesign. A live smoke test with real answers is still pending.*

The goal: link two uploaded documents and ask what differs, what contradicts and what changed between versions. The project owner chose to build both approaches the engineer laid out. The engineer picked the defaults: two link types, contradictions judged per topic, and Haiku for answers.

### Ask about both: search each document separately

- **Problem:** pooling both documents into one search lets the longer or closer-worded one take every top slot. The model then only sees one side, and can't say they differ.
- **Decision:** run the normal search on each document in parallel and keep the top 6 from each, so the model always gets both sides. Each passage's title names its document and whether it's the older or newer version. The prompt allows a contradiction only when both sides are cited, and says to report a topic one document doesn't cover rather than call it a conflict.
- **Alternatives:** one pooled search, which is simpler but can silently drop a side. Asking the model to compare whole documents, which doesn't fit large documents in the context window and costs far more.
- **Tradeoffs:** two embeddings and two reranks per question, and roughly 12 passages instead of 8. If either search fails, the user gets an error instead of a one-sided answer that looks complete.
- **Engineering lesson:** retrieval quotas are a fairness rule. Ranking finds what's most similar, not what's balanced. When an answer needs evidence from several sources, reserve slots per source.

### What changed: match sections first, with no model

- **Problem:** "what changed?" isn't a search query. The changes can be anywhere, and sending two full manuals to a model is too expensive.
- **Decision:** a background job matches sections by title, ignoring section numbers. It matches leftover sections by the cosine similarity of their mean chunk vectors, starting at 0.9. Anything left over is marked added or removed. Only changed sections are stored with their text. A question sends just the lines unique to each side, at most 12 sections, picked by the reranker when there are more. Identical documents get a fixed "no differences" reply with no model call.
- **Alternatives:** a line-by-line diff of full text, which breaks when a page layout shifts. A model call per section pair, which is accurate but costly on a 3,329-page manual.
- **Tradeoffs:** linking is free and fast, but a heavily rewritten section can fall below the threshold and show as removed plus added. The answer says how many changed sections it covered out of the total, so users know when to narrow the question.
- **Engineering lesson:** do the deterministic part deterministically. Matching titles and comparing text is cheap and checkable. The model is only for summarizing differences that are already known.

**Schema:** `comparisons` and `comparison_sections`, both deleted along with either document. `question_logs` now records either a document or a comparison, enforced by a check constraint.

**Plan deviation, fixed:** the first version of the job used each section's first chunk vector instead of the mean. An edit at the start of a section would have changed its whole vector, so it now uses the mean.

**Verification:**
- 20 integration tests cover ownership, duplicate and self links, cascade delete, stale and failed jobs, a one-sided topic, one side's search failing, the spending limit, truncation and reranker fallback. 5 unit tests cover the eval checks.
- Free alignment eval on copies of the test documents:

  | Document | Pair | Sections | Expected flags | Flagged | False flags | Precision | Recall | Time |
  |---|---|---|---|---|---|---|---|---|
  | Attention | Identical copy | 22 | 0 | 0 | 0 | n/a | n/a | 11 ms |
  | Attention | Seeded edits, 2 renames | 25 | 9 | 9 | 0 | 1.000 | 1.000 | 12 ms |
  | PostgreSQL | Identical copy | 3,969 | 0 | 0 | 0 | n/a | n/a | 261 ms |
  | PostgreSQL | Seeded edits, 51 renames | 3,989 | 160 | 160 | 0 | 1.000 | 1.000 | 866 ms |

- **What that table doesn't prove:** the copies reuse their source embeddings, so a renamed section's vector is identical. The 0.9 threshold hasn't been tested on a real rewrite, and that needs a real version pair, such as Attention v1 and v7. Times are from a local database, not Neon.
- **Answer eval, 2026-11-08, Haiku, 32 questions, no LLM judge:**

  | Check | Result |
  |---|---|
  | Changed fact, Ask about both: both values stated and each grounded in its own document | 13/15 |
  | Changed fact, What changed: same check | 13/15 |
  | Unchanged topic: cites both, says they agree, claims no difference | 7/8 |
  | Topic removed from one side: answers from the older, says the newer lacks it | 5/5 |
  | Topic in neither: exact decline with no citations | 4/4 |
  | Mean citation coverage | 0.333 |

  Reading every failure by hand: the one real, repeated problem is a value stated with no citation to its own document (c08 and c10 in Ask about both, and c04 and c06 in What changed). The agreement miss is a correct answer that mentions differences "in other details", which tripped the wording check. On c08 the model also noticed that the seeded copy still says 5432 on other pages, which is true of the copy.

- **Fixes made after the first run, disclosed:** comparisons now decline with their own sentence, "Neither document covers that.", because the single-document wording ("This document…") led the model to paraphrase it, and the app missed the decline. One question (o06) was dropped because its "removed" topic still appeared elsewhere in the edited copy. c04 now also accepts "four thousand" and "eight thousand", which are equivalent wordings.
- **Guard added for the uncited side:** prompting already says to cite every fact, and the model still skipped it 4 times in 30 answers. So the page now checks which documents the citations come from. If a comparison answer has sources but none from one document, it shows: "No passage from [document] is cited, so anything this answer says about it isn't backed by a source." The check runs in the browser, costs nothing, and doesn't change the answer. It only stops a reader from assuming both sides were checked. It's quiet for declines, for answers with no sources (which already get a warning), and for identical documents. Unit tests cover these cases, and it was checked in the browser with stubbed answers.
- **Not verified:** the threshold on a real version pair, the browser flow with real answers, and a real multi-file upload.

**Interview explanation:** "Comparison uses two routes. For a topic question, I search each document separately so neither side gets crowded out, and the model can only claim a contradiction when it cites both. For 'what changed', I align sections without a model, by title first and then by vector similarity, and store the diffs. The model only summarizes what's known to differ, which keeps a 3,000-page comparison under a second to link and cheap to ask."

---

### A read-only sample for visitors without a code

*Decided by the project owner on 2026-11-10, after weighing it against a live read-only account.*

- **Problem:** the site's audience is hiring managers and technical reviewers. Without the access code, they only saw a sign-in screen.
- **Decision:** a "View the sample" button on the sign-in page opens the real interface, loaded from a saved snapshot, [sample-data.json](../app/components/sample-data.json). It holds 3 documents, a v1-vs-v7 comparison of the Attention paper, and 9 real answers. Asking, uploading, comparing and deleting stay locked behind the code.
- **How the snapshot is made:** [scripts/build-sample.ts](../scripts/build-sample.ts) runs the questions through the real code and models from the development machine against the local database, then saves the results. Answers are cached by question, so re-running it only pays for new or changed questions.
- **Alternatives:** a live read-only account in the database. It's more "live", but signed-out visitors could read through the API, and question logs don't store the answer pieces that place the citation markers.
- **Tradeoffs:** no new endpoints, no signed-out database access, and no cost per visitor. The snapshot goes stale until the script is re-run, so the page shows the recording date and model.
- **Findings while building it:**
  - v1 and v7 differ in 21 of 22 sections, mostly because references were renumbered throughout ([12] became [13], [34] became [38]). Section matching works correctly, but it doesn't separate a renumbered reference from a real change.
  - The "What changed" prompt let the model see source IDs ending in `:base` and `:target`, and it repeated those words. The IDs are now `:1` and `:2`.
  - Answers using `**bold**` showed raw asterisks. The answer view now renders bold text, which also fixes it for live answers.

## 11. Where things stand

**Done:** every MVP 1 step runs on the live site. Document comparison is built and tested locally, with 246 automated tests passing (57 unit, 189 integration) at last run.

**Open:**
- Run the paid comparison answer eval, test the alignment threshold on a real version pair, then migrate Neon and deploy comparison.
- Add real questions to the gold set, which still holds one real question, not yet labeled, plus the engineer's drafts.
- Investigate the live answer with neither citations nor a decline.
- Reduce uncited text, possibly with a stronger answer model.
- Test a real two-column paper and a PDF with no bookmarks.
- Add a rate limit on access code guesses.
- Measure search latency on Neon.
- Create the first git commit, on the project owner's request.

---

## Appendix A: Where each record went

| Record | Section |
|---|---|
| 0001 TypeScript and Next.js | 2 |
| 0002 Live link on Vercel and Neon | 2 |
| 0003 Models and citations | 3 |
| 0004 Extraction and chunking | 4 |
| 0005 Ingestion state in Postgres | 5 |
| 0006 Deterministic evals | 7 |
| 0007 Exact search without a vector index | 6 |
| 0008 Per-browser document ownership | 6 |
| 0009 Spending limit | 8 |

## Appendix B: Items to confirm during review

1. **Anthropic spend limit:** record 0009 says it's set in the Console. The engineer asked for this but never received confirmation.
2. **Voyage training setting:** the engineer asked for **Help Improve Voyage AI Models** to be turned off, and never received confirmation.
3. **Old Neon password:** the new string connects, but nobody has checked that the old password stopped working.
4. **Chunk count:** record 0004 gives 6,503 from the simulation, and record 0007 gives 6,498 from the real pipeline. Both are kept here and labeled.
5. **Standing rule:** the global `CLAUDE.md` says to keep decision records in `docs/decisions/`. If the originals are deleted, that rule should be updated, or new decisions will recreate the folder.

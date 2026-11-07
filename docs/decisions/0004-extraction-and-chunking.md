# 0004: Extraction and recursive structure-aware chunking

**Status:** Accepted, 2026-11-06

**Problem:** Turn technical PDFs into chunks that retrieve well and support accurate citations.

**Decision:** Extract with `unpdf`. Walk the section tree recursively, using bookmarks first and guessed headings second. Sections that fit become one chunk. Longer sections become 500-token windows with 50 tokens of overlap.

**Alternatives:** Fixed-size chunks only. A layout-aware parser such as Docling, which would need a hosted Python service and wasn't tested.

**Evidence (PostgreSQL 18 manual, 3,329 pages, on a Mac):**

- Extraction took 5.6 s with a 394 MB memory peak, with no garbled characters or empty pages.
- Bookmarks: 4,027, all mapped to a page. The heading line at the bookmark's position matched its title on 3,932.
- Chunks crossing a heading: 0, compared with 49.2% of chunks crossing into a new section on fixed-size alone.
- 6,503 chunks, up from 4,120 on fixed-size alone.

| Overlap | Chunks | Code blocks whole | Voyage list cost |
|---|---|---|---|
| 0 | 6,268 | 89.2% | $0.119 |
| 50 | 6,503 | 94.2% | $0.128 |
| 100 | 6,750 | 95.2% | $0.138 |

**Tradeoffs:** More chunks and more code than fixed-size. Tables, equations and superscripts lose detail. These numbers measure structure, not retrieval quality.

**Lessons from testing:** Matching headings by text mislabeled sections, because a figure caption contained two heading names. Bookmark positions fixed it. Repeating lines must be matched by position, or short chapters' running headers leak into chunks.

**Why `unpdf`:** Same pdf.js engine as `pdfjs-dist`, at 3.6 MB installed versus 37 MB. It asks for Node 24 or newer, which Vercel offers.

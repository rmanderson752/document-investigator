# 0003: Voyage embeddings, Claude Haiku answers, built-in citations

**Status:** Accepted, 2026-11-06

**Problem:** Choose the embedding model, the answer model and the citation method.

**Decision:** `voyage-4` at 1024 dimensions, `claude-haiku-5-5`, and Claude's citations through `search_result` blocks.

**Alternatives:** OpenAI `text-embedding-3-small`. Claude Opus 5.5 or Sonnet 5.5 for answers (Opus was the engineer's recommendation). Prompted citations.

**Tradeoffs:** Haiku is the cheapest answer option, about 0.06 cents per question by estimate, but its citation quality is unknown until evals run. Built-in citations return exact passages and valid pointers, but they tie us to Claude's format and can't be combined with structured outputs. Voyage adds a MongoDB Atlas account.

**Reversibility:** The answer model is a config value. Changing the embedding model means re-embedding every document.

**Not compared:** Non-Claude answer models.

# 0006: Deterministic evals with no LLM judge

**Status:** Accepted, 2026-11-06

**Problem:** Show that retrieval, generation and faithfulness work, while keeping LLM use low.

**Decision:** About 40 gold questions in a plain TypeScript script. Retrieval uses Recall@K and normalized vector scores. Generation and faithfulness use deterministic checks and vector similarity. The only LLM calls are Haiku writing the answers under test, and those answers are saved.

**Alternatives:** A Sonnet judge (the engineer's proposal). Promptfoo. Braintrust. Deferring evals.

**Tradeoffs:** Same output, same grade, at about 3 cents per run by estimate instead of about 20. We lose the ability to catch a wrong claim worded plausibly. In 8 hand-written cases, the fact check flagged wrong numbers and identifiers, passed two wrong claims in plain words, and raised one false alarm on a flattened superscript.

**Mitigation:** Wrong-answer canaries show how far the vector score moves, and the report lists the lowest scores to read by hand.

**Sensitivity:** With 40 questions, treat differences under about 16 points as noise.

**First results (draft gold set, 2026-11-06):**

- Recall@1 0.70, Recall@3 0.87, Recall@5 0.90, Recall@8 0.97 on 30 answerable questions.
- Declined all 10 unanswerable questions.
- Top vector scores overlap: answerable 0.485–0.749, unanswerable 0.414–0.607. A score threshold can't separate them, so it stays off.
- Canaries confirm the known gap. A wrong number scored 0.884 against 0.895 for the real answer on one question, and a flipped meaning scored 0.790 against 0.811 on another. A high vector score doesn't prove an answer is right.
- The eval exposed that whole-chunk blocks made citations chunk-sized. Sentence-sized blocks cut the median cited text from 1,880 to 128 characters and raised the sentence-to-citation score from 0.673 to 0.893.
- Still open: 28 of 30 answers include uncited text, because Haiku tends to paraphrase and then cite a near-copy of the source.

These questions were drafted by the engineer after reading the passages, so the scores may be flattering until real questions are added.

import { describe, expect, test } from "vitest";
import { citationChecks, cosine, goldRank, isDecline, missingRequiredFacts, recallAtK, scoreGap, unsupportedFacts, type RankedChunk } from "@/evals/metrics";

const chunk = (id: string, content: string, score: number): RankedChunk => ({ id, content, pageStart: 1, pageEnd: 1, score });
const passage = { page: 1, passage: "the TCP port  is\n5432" };

describe("retrieval", () => {
  const chunks = [chunk("a", "nothing here", 0.9), chunk("b", "The tcp port is 5432 by default", 0.7), chunk("c", "other", 0.5)];

  test("finds the gold rank regardless of case and line breaks", () => {
    expect(goldRank(chunks, [passage])).toBe(2);
    expect(goldRank(chunks, [{ page: 1, passage: "absent" }])).toBeNull();
  });

  test("any accepted location counts", () => {
    expect(goldRank(chunks, [{ page: 1, passage: "absent" }, { page: 2, passage: "other" }])).toBe(3);
  });

  test("Recall@K depends on rank", () => {
    expect([recallAtK(2, 1), recallAtK(2, 2), recallAtK(2, 8), recallAtK(null, 8)]).toEqual([0, 1, 1, 0]);
  });

  test("the gap compares gold with the best other chunk", () => {
    expect(scoreGap(chunks, 2)).toBeCloseTo(-0.2);
    expect(scoreGap(chunks, 1)).toBeCloseTo(0.2);
    expect(scoreGap(chunks, null)).toBeNull();
  });
});

test("cosine handles identical, opposite and zero vectors", () => {
  expect(cosine([1, 0], [1, 0])).toBeCloseTo(1);
  expect(cosine([1, 0], [-1, 0])).toBeCloseTo(-1);
  expect(cosine([0, 0], [1, 0])).toBe(0);
});

describe("fact grounding, from the cases in decision 0006", () => {
  const encoder = "The encoder is composed of a stack of N = 6 identical layers.";
  const stats = "The pg_stat_activity view shows one row per server process.";

  test("passes right facts", () => {
    expect(unsupportedFacts("The encoder is a stack of 6 identical layers.", encoder)).toEqual([]);
    expect(unsupportedFacts("Check pg_stat_activity for sessions.", stats)).toEqual([]);
  });

  test("flags wrong and invented facts", () => {
    expect(unsupportedFacts("The encoder is a stack of 8 identical layers.", encoder)).toEqual(["8"]);
    expect(unsupportedFacts("The encoder has 6 layers and was trained for 12 hours.", encoder)).toEqual(["12"]);
    expect(unsupportedFacts("Check pg_stat_statements for sessions.", stats)).toEqual(["pg_stat_statements"]);
  });

  test("a thousands separator doesn't change a number", () => {
    expect(unsupportedFacts("The first 4,000 warmup steps.", "warmup_steps = 4000")).toEqual([]);
  });

  test("a fact can't match inside a longer number", () => {
    expect(unsupportedFacts("It has 6 layers.", "It was published in 2016.")).toEqual(["6"]);
  });

  test("known gaps: plain-word errors pass and flattened superscripts raise a false alarm", () => {
    expect(unsupportedFacts("The decoder has no attention layers at all.", "The decoder inserts a third sub-layer, which performs multi-head attention.")).toEqual([]);
    expect(unsupportedFacts("It costs 1.0 · 10^20 FLOPs.", "Deep-Att + PosUnk [39] 39.2 1.0 · 1020")).toEqual(["10", "20"]);
  });
});

test("required facts: every group must match, and any option in a group counts", () => {
  expect(missingRequiredFacts("The default is 4 MB.", [["4MB", "4 MB", "four megabytes"]])).toEqual([]);
  expect(missingRequiredFacts("B-tree and GIN", [["B-tree"], ["GIN"], ["BRIN"]])).toEqual([["BRIN"]]);
});

test("citation checks report each failure separately", () => {
  const cited = { chunkId: "a", pageStart: 3, pageEnd: 4, citedText: "x" };
  expect(citationChecks([cited], ["a"], [{ page: 4, passage: "p" }])).toEqual({ hasCitation: true, allFromRetrieved: true, inGoldPages: true });
  expect(citationChecks([cited], ["b"], [{ page: 9, passage: "p" }])).toEqual({ hasCitation: true, allFromRetrieved: false, inGoldPages: false });
  expect(citationChecks([], ["a"], [{ page: 4, passage: "p" }])).toEqual({ hasCitation: false, allFromRetrieved: false, inGoldPages: false });
});

test("a decline needs the exact sentence and no citations", () => {
  expect(isDecline("This document doesn't cover that.", [])).toBe(true);
  expect(isDecline("This document doesn't cover that.", [{}])).toBe(false);
  expect(isDecline("I don't think so.", [])).toBe(false);
});

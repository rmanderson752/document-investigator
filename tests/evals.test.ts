import { describe, expect, test } from "vitest";
import { uncitedDocuments, type AnswerView } from "@/app/components/types";
import { alignmentScores, citationChecks, claimsDifference, cosine, goldRank, hasFact, isDecline, missingRequiredFacts, recallAtK, scoreGap, unsupportedFacts, saysOneSided, saysTheyAgree, sideChecks, type RankedChunk } from "@/evals/metrics";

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

describe("comparison", () => {
  test("a number only matches as a whole number", () => {
    expect(hasFact("uses 16 heads", "6")).toBe(false);
    expect(hasFact("a size of 512", "12")).toBe(false);
    expect(hasFact("N = 6 layers", "6")).toBe(true);
    expect(hasFact("typically 128MB", "128")).toBe(true);
    expect(hasFact("The Default is 4.0.", "4.0")).toBe(true);
  });

  test("alignment scores count wrong labels and false flags", () => {
    const expected = new Map([["a", "modified"], ["b", "removed"], ["c", "added"]]);
    const scores = alignmentScores(expected, [
      { key: "a", change: "modified" },
      { key: "b", change: "modified" },
      { key: "d", change: "modified" },
      { key: "e", change: "unchanged" },
    ]);
    expect(scores).toMatchObject({ expected: 3, flagged: 3, correct: 1, falseFlags: 1 });
    expect(scores.precision).toBeCloseTo(1 / 3);
    expect(scores.recall).toBeCloseTo(1 / 3);
  });

  test("no flags on identical documents has no precision to report", () => {
    expect(alignmentScores(new Map(), [{ key: "a", change: "unchanged" }])).toMatchObject({ flagged: 0, falseFlags: 0, precision: null, recall: null });
  });

  test("a side's fact must be in the answer and in that side's own citations", () => {
    const citations = [{ documentId: "old", citedText: "The port is 5432." }, { documentId: "new", citedText: "The port is 6000." }];
    expect(sideChecks("It was 5432 and is now 6000.", citations, "old", ["5432"])).toEqual({ cited: true, inAnswer: true, grounded: true });
    expect(sideChecks("It is now 6000.", citations, "old", ["6000"])).toEqual({ cited: true, inAnswer: true, grounded: false });
    expect(sideChecks("It is 5432.", [citations[0]], "new", ["6000"])).toEqual({ cited: false, inAnswer: false, grounded: false });
  });

  test("the wording checks read differences, agreement and one-sided answers", () => {
    expect(claimsDifference("The newer version differs from the older one.")).toBe(true);
    expect(claimsDifference("There is no difference between them.")).toBe(false);
    expect(saysTheyAgree("Both documents say 512.")).toBe(true);
    expect(saysTheyAgree("The older says 512.")).toBe(false);
    expect(saysOneSided("Only the older version covers this.")).toBe(true);
    expect(saysOneSided("The older says 512.")).toBe(false);
  });
});

describe("uncited document warning", () => {
  const documents = [{ id: "old", title: "v1.pdf" }, { id: "new", title: "v2.pdf" }];
  const cite = (documentId: string) => ({ chunkId: "c", sectionPath: [], pageStart: 1, pageEnd: 1, citedText: "t", documentId });
  const answer = (overrides: Partial<AnswerView>): AnswerView => ({ segments: [], citations: [], declined: false, citationCoverage: 1, ...overrides });

  test("names the document with no citation", () => {
    expect(uncitedDocuments(answer({ citations: [cite("old")] }), documents)).toEqual([documents[1]]);
  });

  test("stays quiet when both documents are cited", () => {
    expect(uncitedDocuments(answer({ citations: [cite("old"), cite("new")] }), documents)).toEqual([]);
  });

  test("stays quiet for declines, answers with no sources, identical documents and single-document answers", () => {
    expect(uncitedDocuments(answer({ declined: true }), documents)).toEqual([]);
    expect(uncitedDocuments(answer({ citations: [] }), documents)).toEqual([]);
    expect(uncitedDocuments(answer({ sectionsChanged: 0, citations: [cite("old")] }), documents)).toEqual([]);
    expect(uncitedDocuments(answer({ citations: [cite("old")] }), [])).toEqual([]);
  });
});

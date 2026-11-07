import type Anthropic from "@anthropic-ai/sdk";
import { expect, test } from "vitest";
import { citationCoverage, parseAnswer, toCitableBlocks } from "@/lib/answer/generate";

test("coverage is the share of an answer's letters and digits inside cited segments", () => {
  expect(citationCoverage([{ text: "abcd", citations: [] }, { text: "efgh", citations: [0] }])).toBe(0.5);
  expect(citationCoverage([{ text: "abcd", citations: [0] }])).toBe(1);
  expect(citationCoverage([{ text: "abcd", citations: [] }])).toBe(0);
});

test("punctuation and spacing don't change coverage", () => {
  expect(citationCoverage([{ text: "abcd", citations: [0] }, { text: " . ", citations: [] }])).toBe(1);
});

test("an answer with no text has no coverage rather than a misleading zero", () => {
  expect(citationCoverage([])).toBeNull();
  expect(citationCoverage([{ text: " ", citations: [] }])).toBeNull();
});

test("chunks split into sentence-sized blocks, keeping wrapped lines and numbers together", () => {
  const blocks = toCitableBlocks("The default is 4.0. This value can\nbe overridden. Use port 5432:\nCREATE TABLE t (\n    id int\n);");
  expect(blocks.map((b) => b.text)).toEqual(["The default is 4.0.", "This value can\nbe overridden.", "Use port 5432:", "CREATE TABLE t (\n    id int\n);"]);
});

test("every word of a chunk survives the split", () => {
  const content = "First sentence here. Second one?\nThird: yes.\n\nNew paragraph";
  const words = (s: string) => s.split(/\s+/).filter(Boolean);
  expect(toCitableBlocks(content).flatMap((b) => words(b.text))).toEqual(words(content));
});

const chunk = { id: "c1", ordinal: 0, sectionPath: ["Training"], pageStart: 7, pageEnd: 7, content: "text", score: 0.6 };
const cite = (text: string) => ({ type: "search_result_location", source: "c1", title: "t", cited_text: text, search_result_index: 0, start_block_index: 0, end_block_index: 1 });

test("two sentences citing the same passage share one source", () => {
  const message = {
    content: [
      { type: "text", text: "First.", citations: [cite("Same passage.")] },
      { type: "text", text: " Second.", citations: [cite("Same passage.")] },
      { type: "text", text: " Third.", citations: [cite("Another passage.")] },
    ],
  } as unknown as Anthropic.Message;

  const parsed = parseAnswer(message, [chunk]);
  expect(parsed.citations.map((c) => c.citedText)).toEqual(["Same passage.", "Another passage."]);
  expect(parsed.segments.map((s) => s.citations)).toEqual([[0], [0], [1]]);
});

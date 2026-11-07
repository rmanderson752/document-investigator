import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { normalizeText, type GoldQuestion } from "@/evals/metrics";
import { chunkSections, type ChunkDraft } from "@/lib/chunking/chunk";
import { CHUNK_OVERLAP_TOKENS, CHUNK_TOKENS } from "@/lib/config";
import { extractPdf } from "@/lib/pdf/extract";
import { buildSectionTree, removeRepeatedEdgeLines } from "@/lib/pdf/structure";

const gold: GoldQuestion[] = JSON.parse(readFileSync("evals/gold/questions.json", "utf8"));
const canaries: { questionId: string }[] = JSON.parse(readFileSync("evals/gold/canaries.json", "utf8"));
const files = { attention: "test-pdfs/attention.pdf", postgres: "test-pdfs/postgresql-18.pdf" };

const chunks = {} as Record<GoldQuestion["doc"], ChunkDraft[]>;
beforeAll(async () => {
  for (const doc of Object.keys(files) as GoldQuestion["doc"][]) {
    const pdf = await extractPdf(new Uint8Array(readFileSync(files[doc])), Number.MAX_SAFE_INTEGER);
    const lines = removeRepeatedEdgeLines(pdf.pages);
    chunks[doc] = chunkSections(lines, buildSectionTree(lines, pdf.outline), { target: CHUNK_TOKENS, overlap: CHUNK_OVERLAP_TOKENS });
  }
});

test("the set has about 100 questions with unique IDs, and every question is tagged", () => {
  expect(gold.length).toBeGreaterThanOrEqual(100);
  expect(new Set(gold.map((q) => q.id)).size).toBe(gold.length);
  for (const question of gold) {
    if (question.type === "answerable") expect(question.style, question.id).toBeDefined();
    else expect(question.kind, question.id).toBeDefined();
  }
});

describe("answerable labels", () => {
  for (const question of gold.filter((q) => q.type === "answerable")) {
    test(`${question.id} has a passage inside one chunk on its stated page, and an answer with its facts`, () => {
      for (const location of question.accepted!) {
        const holder = chunks[question.doc].find((c) => normalizeText(c.content).includes(normalizeText(location.passage)) && location.page >= c.pageStart && location.page <= c.pageEnd);
        expect(holder, `"${location.passage}" on p${location.page}`).toBeDefined();
      }
      const answer = normalizeText(question.answer!);
      for (const group of question.mustContain!) {
        expect(group.some((option) => answer.includes(normalizeText(option))), `${group}`).toBe(true);
      }
    });
  }
});

describe("unanswerable labels", () => {
  for (const question of gold.filter((q) => q.type === "unanswerable")) {
    test(`${question.id} really isn't covered`, () => {
      const text = chunks[question.doc].map((c) => c.content).join("\n");
      for (const term of question.absentTerms!) {
        expect(new RegExp(`\\b${term}\\b`, "i").test(text), term).toBe(false);
      }
    });
  }
});

test("every canary points at a real answerable question", () => {
  for (const canary of canaries) {
    expect(gold.find((q) => q.id === canary.questionId)?.type).toBe("answerable");
  }
});

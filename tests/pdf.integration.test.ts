import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { chunkSections, type ChunkDraft } from "@/lib/chunking/chunk";
import { CHUNK_OVERLAP_TOKENS, CHUNK_TOKENS } from "@/lib/config";
import { extractPdf } from "@/lib/pdf/extract";
import { buildSectionTree, removeRepeatedEdgeLines } from "@/lib/pdf/structure";

async function chunksFor(file: string): Promise<ChunkDraft[]> {
  const pdf = await extractPdf(new Uint8Array(readFileSync(file)), Number.MAX_SAFE_INTEGER);
  const lines = removeRepeatedEdgeLines(pdf.pages);
  return chunkSections(lines, buildSectionTree(lines, pdf.outline), { target: CHUNK_TOKENS, overlap: CHUNK_OVERLAP_TOKENS });
}
const holding = (chunks: ChunkDraft[], text: string) => chunks.find((c) => c.content.includes(text));

describe("Attention paper", () => {
  let chunks: ChunkDraft[];
  beforeAll(async () => {
    chunks = await chunksFor("test-pdfs/attention.pdf");
  });

  test("the caption bug stays fixed: text lands in its real section", () => {
    expect(holding(chunks, "We call our particular attention")?.sectionPath).toEqual(["Model Architecture", "Attention", "Scaled Dot-Product Attention"]);
    expect(holding(chunks, "Instead of performing a single attention function")?.sectionPath).toEqual(["Model Architecture", "Attention", "Multi-Head Attention"]);
  });

  test("a gold fact sits on the right page", () => {
    const chunk = holding(chunks, "composed of a stack of N = 6 identical layers");
    expect(chunk?.pageStart).toBe(3);
    expect(chunk?.sectionPath.at(-1)).toBe("Encoder and Decoder Stacks");
  });
});

describe("PostgreSQL manual", () => {
  let chunks: ChunkDraft[];
  beforeAll(async () => {
    chunks = await chunksFor("test-pdfs/postgresql-18.pdf");
  });

  test("chunk count is close to the spike's 6,503", () => {
    expect(chunks.length).toBeGreaterThan(6503 * 0.95);
    expect(chunks.length).toBeLessThan(6503 * 1.05);
  });

  test("a gold fact lands in the expected section and page", () => {
    const chunk = holding(chunks, "The TCP port the server listens on; 5432 by default");
    expect(chunk?.pageStart).toBe(711);
    expect(chunk?.sectionPath.at(-1)).toBe("19.3.1. Connection Settings");
  });

  test("running headers don't leak into chunks", () => {
    expect(chunks.some((c) => c.content.split("\n").includes("The SQL Language"))).toBe(false);
  });

  test("code keeps its indentation", () => {
    expect(holding(chunks, "CREATE TABLE weather (")?.content).toMatch(/CREATE TABLE weather \(\n\s+city\s+varchar\(80\)/);
  });
});

test("a file that isn't a PDF fails with invalid_pdf", async () => {
  await expect(extractPdf(new TextEncoder().encode("not a pdf"))).rejects.toMatchObject({ code: "invalid_pdf" });
});

test("a PDF over the page limit fails before reading its text", async () => {
  const data = new Uint8Array(readFileSync("test-pdfs/attention.pdf"));
  await expect(extractPdf(data, 5)).rejects.toMatchObject({ code: "too_many_pages" });
});

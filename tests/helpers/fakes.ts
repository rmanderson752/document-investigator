import { readFileSync } from "node:fs";
import { EMBEDDING_DIMENSIONS } from "@/lib/config";
import type { Embedder } from "@/lib/embedding/voyage";

export const attentionPdf = () => new Uint8Array(readFileSync("test-pdfs/attention.pdf"));

// A one-page PDF with no text at all.
export const blankPdf = () =>
  new TextEncoder().encode(
    "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
      "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF"
  );

export function unitVector(seed: number): number[] {
  const v = Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => Math.sin(seed * (i + 1)));
  const norm = Math.hypot(...v);
  return v.map((x) => x / norm);
}

export class FakeEmbedder implements Embedder {
  embedded: string[] = [];
  calls = 0;
  failOnCall: number | null = null;

  async embed(texts: string[]): Promise<number[][]> {
    this.calls++;
    if (this.calls === this.failOnCall) throw new Error("simulated Voyage 500");
    this.embedded.push(...texts);
    return texts.map((_, i) => unitVector(this.embedded.length + i + 1));
  }
}

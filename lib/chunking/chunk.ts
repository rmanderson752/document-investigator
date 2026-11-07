import { estimateTokens } from "@/lib/config";
import type { Line } from "@/lib/pdf/extract";
import type { SectionNode } from "@/lib/pdf/structure";

export interface ChunkDraft {
  ordinal: number;
  sectionPath: string[];
  pageStart: number;
  pageEnd: number;
  content: string;
  tokenEstimate: number;
}

export interface ChunkOptions {
  target: number;
  overlap: number;
}

const MONO_CHAR_WIDTH_RATIO = 0.6;

// Rebuilds code indentation from x positions, which is all a PDF keeps of it.
function renderLines(lines: Line[]): string {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].fontFamily !== "monospace") {
      out.push(lines[i].text);
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < lines.length && lines[j + 1].fontFamily === "monospace") j++;
    const block = lines.slice(i, j + 1);
    const left = Math.min(...block.map((l) => l.x0));
    for (const line of block) {
      const indent = Math.round((line.x0 - left) / (line.size * MONO_CHAR_WIDTH_RATIO));
      out.push(" ".repeat(Math.max(0, indent)) + line.text);
    }
    i = j + 1;
  }
  return out.join("\n");
}

export function chunkSections(lines: Line[], root: SectionNode, { target, overlap }: ChunkOptions): ChunkDraft[] {
  const chunks: ChunkDraft[] = [];

  const push = (from: number, to: number, path: string[]) => {
    const slice = lines.slice(from, to + 1);
    chunks.push({
      ordinal: chunks.length,
      sectionPath: path,
      pageStart: slice[0].page,
      pageEnd: slice[slice.length - 1].page,
      content: renderLines(slice),
      tokenEstimate: slice.reduce((sum, l) => sum + estimateTokens(l.text), 0),
    });
  };

  const emit = (from: number, to: number, path: string[]) => {
    if (from > to) return;
    let total = 0;
    for (let i = from; i <= to; i++) total += estimateTokens(lines[i].text);
    if (total <= target) {
      push(from, to, path);
      return;
    }
    let start = from;
    while (start <= to) {
      let end = start;
      let tokens = 0;
      while (end <= to && tokens < target) {
        tokens += estimateTokens(lines[end].text);
        end++;
      }
      end--;
      push(start, end, path);
      if (end >= to) break;
      let back = end;
      let carried = 0;
      while (back > start && carried < overlap) {
        carried += estimateTokens(lines[back].text);
        back--;
      }
      start = Math.max(start + 1, back + 1);
    }
  };

  const walk = (node: SectionNode, path: string[]) => {
    const here = node.title ? [...path, node.title] : path;
    emit(node.bodyFrom, node.bodyTo, here);
    for (const child of node.children) walk(child, here);
  };
  walk(root, []);
  return chunks;
}

export function embeddingText(chunk: Pick<ChunkDraft, "sectionPath" | "content">): string {
  return chunk.sectionPath.length ? `${chunk.sectionPath.join(" > ")}\n\n${chunk.content}` : chunk.content;
}

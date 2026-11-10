import { headingKey } from "@/lib/pdf/structure";

export interface ChunkRow {
  ordinal: number;
  sectionPath: string[];
  pageStart: number;
  pageEnd: number;
  content: string;
}

export interface Section {
  path: string[];
  pageStart: number;
  pageEnd: number;
  text: string;
  vector?: number[];
}

export type SectionChange = "unchanged" | "modified" | "added" | "removed";

export interface AlignedSection {
  ordinal: number;
  change: SectionChange;
  base: Section | null;
  target: Section | null;
  similarity: number | null;
}

export const pathKey = (path: string[]) => path.map(headingKey).join(">");

const comparableText = (text: string) => text.replace(/\s+/g, " ").trim();

function appendWithoutOverlap(lines: string[], next: string[]): string[] {
  for (let size = Math.min(lines.length, next.length); size > 0; size--) {
    const tail = lines.slice(lines.length - size);
    if (tail.every((line, i) => line === next[i])) return [...lines, ...next.slice(size)];
  }
  return [...lines, ...next];
}

export function sectionsFromChunks(chunks: ChunkRow[]): Section[] {
  const sections: (Section & { lines: string[] })[] = [];
  for (const chunk of [...chunks].sort((a, b) => a.ordinal - b.ordinal)) {
    const lines = chunk.content.split("\n");
    const current = sections[sections.length - 1];
    if (current && pathKey(current.path) === pathKey(chunk.sectionPath)) {
      current.lines = appendWithoutOverlap(current.lines, lines);
      current.pageEnd = Math.max(current.pageEnd, chunk.pageEnd);
    } else {
      sections.push({ path: chunk.sectionPath, pageStart: chunk.pageStart, pageEnd: chunk.pageEnd, text: "", lines });
    }
  }
  return sections.map(({ lines, ...section }) => ({ ...section, text: lines.join("\n") }));
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let left = 0;
  let right = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    left += a[i] * a[i];
    right += b[i] * b[i];
  }
  return left && right ? dot / Math.sqrt(left * right) : 0;
}

export function alignSections(base: Section[], target: Section[], options: { minSimilarity: number }): AlignedSection[] {
  const pairs = new Map<number, { baseIndex: number; similarity: number | null }>();
  const unmatchedBase = new Set(base.map((_, i) => i));

  const baseByPath = new Map<string, number[]>();
  base.forEach((section, i) => {
    const key = pathKey(section.path);
    baseByPath.set(key, [...(baseByPath.get(key) ?? []), i]);
  });
  target.forEach((section, targetIndex) => {
    const baseIndex = baseByPath.get(pathKey(section.path))?.shift();
    if (baseIndex === undefined) return;
    pairs.set(targetIndex, { baseIndex, similarity: null });
    unmatchedBase.delete(baseIndex);
  });

  const candidates: { baseIndex: number; targetIndex: number; similarity: number }[] = [];
  target.forEach((section, targetIndex) => {
    if (pairs.has(targetIndex) || !section.vector) return;
    for (const baseIndex of unmatchedBase) {
      const vector = base[baseIndex].vector;
      if (!vector) continue;
      const similarity = cosine(vector, section.vector);
      if (similarity >= options.minSimilarity) candidates.push({ baseIndex, targetIndex, similarity });
    }
  });
  for (const { baseIndex, targetIndex, similarity } of candidates.sort((a, b) => b.similarity - a.similarity)) {
    if (pairs.has(targetIndex) || !unmatchedBase.has(baseIndex)) continue;
    pairs.set(targetIndex, { baseIndex, similarity });
    unmatchedBase.delete(baseIndex);
  }

  const aligned: Omit<AlignedSection, "ordinal">[] = [];
  const sortKeys: number[] = [];
  target.forEach((section, targetIndex) => {
    const pair = pairs.get(targetIndex);
    const matched = pair ? base[pair.baseIndex] : null;
    const change: SectionChange = !matched ? "added" : comparableText(matched.text) === comparableText(section.text) ? "unchanged" : "modified";
    aligned.push({ change, base: matched, target: section, similarity: pair?.similarity ?? null });
    sortKeys.push(targetIndex);
  });
  for (const baseIndex of unmatchedBase) {
    aligned.push({ change: "removed", base: base[baseIndex], target: null, similarity: null });
    sortKeys.push(baseIndex - 0.5);
  }

  return aligned
    .map((section, i) => ({ section, key: sortKeys[i] }))
    .sort((a, b) => a.key - b.key)
    .map(({ section }, ordinal) => ({ ...section, ordinal }));
}

// Lines unique to each side, in order. Enough for the model to see what differs without the whole section.
export function changedLines(baseText: string, targetText: string): { base: string; target: string } {
  const counts = (lines: string[]) => {
    const map = new Map<string, number>();
    for (const line of lines) map.set(line.trim(), (map.get(line.trim()) ?? 0) + 1);
    return map;
  };
  const only = (lines: string[], other: Map<string, number>) => {
    const remaining = new Map(other);
    return lines.filter((line) => {
      const key = line.trim();
      const left = remaining.get(key) ?? 0;
      if (left > 0) {
        remaining.set(key, left - 1);
        return false;
      }
      return key.length > 0;
    });
  };
  const baseLines = baseText.split("\n");
  const targetLines = targetText.split("\n");
  return { base: only(baseLines, counts(targetLines)).join("\n"), target: only(targetLines, counts(baseLines)).join("\n") };
}

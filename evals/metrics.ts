import { COMPARISON_DECLINE_MESSAGE, DECLINE_MESSAGE } from "@/lib/config";

export interface GoldLocation {
  page: number;
  passage: string;
}

export interface GoldQuestion {
  id: string;
  doc: "attention" | "postgres";
  type: "answerable" | "unanswerable";
  // exact: uses the document's own terms. paraphrase: avoids them. conceptual: asks why or how. real: asked by a person.
  style?: "exact" | "paraphrase" | "conceptual" | "real";
  // absent-topic: the subject never appears. near-miss: sounds plausible but isn't in the document.
  kind?: "absent-topic" | "near-miss";
  question: string;
  answer?: string;
  accepted?: GoldLocation[];
  // Every group must match. Any string within a group satisfies it.
  mustContain?: string[][];
  absentTerms?: string[];
}

export interface RankedChunk {
  id: string;
  content: string;
  pageStart: number;
  pageEnd: number;
  score: number;
}

export interface CitationLike {
  chunkId: string;
  pageStart: number;
  pageEnd: number;
  citedText: string;
}

export const normalizeText = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

const holdsPassage = (chunk: Pick<RankedChunk, "content">, location: GoldLocation) => normalizeText(chunk.content).includes(normalizeText(location.passage));

export function goldRank(chunks: RankedChunk[], accepted: GoldLocation[]): number | null {
  const index = chunks.findIndex((chunk) => accepted.some((location) => holdsPassage(chunk, location)));
  return index < 0 ? null : index + 1;
}

export const recallAtK = (rank: number | null, k: number) => (rank !== null && rank <= k ? 1 : 0);

export function scoreGap(chunks: RankedChunk[], rank: number | null): number | null {
  if (rank === null) return null;
  const gold = chunks[rank - 1].score;
  const bestOther = chunks.find((_, i) => i !== rank - 1)?.score;
  return bestOther === undefined ? null : gold - bestOther;
}

export function cosine(a: number[], b: number[]): number {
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

export const factsIn = (text: string) =>
  new Set([...text.toLowerCase().replace(/(\d),(?=\d{3}\b)/g, "$1").matchAll(/\d+(?:\.\d+)*|[a-z]+(?:_[a-z0-9]+)+/g)].map((m) => m[0]));

export function unsupportedFacts(answer: string, citedText: string): string[] {
  const source = factsIn(citedText);
  return [...factsIn(answer)].filter((fact) => !source.has(fact));
}

export function missingRequiredFacts(answer: string, mustContain: string[][]): string[][] {
  const text = normalizeText(answer);
  return mustContain.filter((group) => !group.some((option) => text.includes(normalizeText(option))));
}

export function citationChecks(citations: CitationLike[], retrievedIds: string[], accepted: GoldLocation[]) {
  const hasCitation = citations.length > 0;
  const allFromRetrieved = hasCitation && citations.every((c) => retrievedIds.includes(c.chunkId));
  const inGoldPages = hasCitation && citations.some((c) => accepted.some((a) => a.page >= c.pageStart && a.page <= c.pageEnd));
  return { hasCitation, allFromRetrieved, inGoldPages };
}

export const isDecline = (answer: string, citations: unknown[]) => [DECLINE_MESSAGE, COMPARISON_DECLINE_MESSAGE].includes(answer.trim()) && citations.length === 0;

export function hasFact(text: string, fact: string): boolean {
  const escaped = normalizeText(fact).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\d.])${escaped}(?!\\d)`).test(normalizeText(text));
}

export function alignmentScores(expected: Map<string, string>, actual: { key: string; change: string }[]) {
  const flagged = actual.filter((row) => row.change !== "unchanged");
  const correct = flagged.filter((row) => expected.get(row.key) === row.change).length;
  return {
    expected: expected.size,
    flagged: flagged.length,
    correct,
    falseFlags: flagged.filter((row) => !expected.has(row.key)).length,
    precision: flagged.length ? correct / flagged.length : null,
    recall: expected.size ? correct / expected.size : null,
  };
}

export interface SideCitation {
  documentId?: string;
  citedText: string;
}

export function sideChecks(answer: string, citations: SideCitation[], documentId: string, facts: string[]) {
  const cited = citations.filter((c) => c.documentId === documentId);
  const citedText = cited.map((c) => c.citedText).join("\n");
  return { cited: cited.length > 0, inAnswer: facts.some((fact) => hasFact(answer, fact)), grounded: facts.some((fact) => hasFact(citedText, fact)) };
}

export const claimsDifference = (answer: string) => /\b(differ|differs|different|difference|contradicts?|contradiction|conflicts?|changed|whereas|in contrast)\b/i.test(answer) && !/\bno (difference|contradiction|conflict|change)/i.test(answer);

export const saysTheyAgree = (answer: string) => /\b(agree|agrees|both|same|identical|consistent|no (difference|contradiction|conflict|change))/i.test(answer);

export const saysOneSided = (answer: string) => /\b(only|does(n't| not)|do(n't| not)|not (cover|address|mention)|no passages?|absent|missing)\b/i.test(answer);

export const mean = (values: number[]) => (values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : null);

export const fmt = (value: number | null, digits = 3) => (value === null ? "n/a" : value.toFixed(digits));

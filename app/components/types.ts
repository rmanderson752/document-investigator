export type DocumentState = "uploaded" | "extracting" | "chunking" | "embedding" | "ready" | "failed" | "stalled";

export interface RunView {
  id: string;
  attempt: number;
  stage: "extracting" | "chunking" | "embedding" | "complete";
  status: "running" | "succeeded" | "failed";
  errorCode: string | null;
  errorMessage: string | null;
  chunksTotal: number | null;
  chunksEmbedded: number;
}

export interface DocumentView {
  id: string;
  title: string;
  sizeBytes: number;
  pageCount: number | null;
  state: DocumentState;
  latestRun: RunView | null;
}

export interface CitationView {
  chunkId: string;
  sectionPath: string[];
  pageStart: number;
  pageEnd: number;
  citedText: string;
  documentId?: string;
  documentTitle?: string;
}

export interface AnswerView {
  segments: { text: string; citations: number[] }[];
  citations: CitationView[];
  declined: boolean;
  citationCoverage: number | null;
  sectionsChanged?: number;
  sectionsCovered?: number;
}

export type ComparisonRelationship = "versions" | "separate";

export interface ComparisonView {
  id: string;
  relationship: ComparisonRelationship;
  status: "aligning" | "ready" | "failed";
  errorMessage: string | null;
  sectionsTotal: number | null;
  sectionsChanged: number | null;
  base: { id: string; title: string };
  target: { id: string; title: string };
}

export interface SampleExample {
  subjectId: string;
  mode?: "both" | "changes";
  question: string;
  answer: AnswerView;
}

export interface SampleData {
  recordedAt: string;
  model: string;
  documents: DocumentView[];
  comparisons: ComparisonView[];
  examples: SampleExample[];
}

// The model sometimes states one document's side without citing it, so the reader is told.
export function uncitedDocuments(answer: AnswerView, documents: { id: string; title: string }[]): { id: string; title: string }[] {
  if (answer.declined || answer.citations.length === 0 || answer.sectionsChanged === 0) return [];
  return documents.filter((document) => !answer.citations.some((citation) => citation.documentId === document.id));
}

export const ACTIVE_STATES: DocumentState[] = ["uploaded", "extracting", "chunking", "embedding"];

export async function readError(response: Response, fallback: string): Promise<string> {
  try {
    const body = await response.json();
    return body?.error?.message ?? fallback;
  } catch {
    return fallback;
  }
}

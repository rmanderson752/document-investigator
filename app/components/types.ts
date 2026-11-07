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
}

export interface AnswerView {
  segments: { text: string; citations: number[] }[];
  citations: CitationView[];
  declined: boolean;
  citationCoverage: number | null;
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

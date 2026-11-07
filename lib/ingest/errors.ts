export type IngestErrorCode = "invalid_pdf" | "no_text" | "too_many_pages" | "time_limit" | "embedding_failed" | "storage_failed" | "budget_exceeded" | "unknown";

export class IngestError extends Error {
  constructor(
    readonly code: IngestErrorCode,
    message: string
  ) {
    super(message);
    this.name = "IngestError";
  }
}

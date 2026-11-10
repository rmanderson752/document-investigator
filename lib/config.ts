export const MAX_PDF_BYTES = 50 * 1024 * 1024;
export const MAX_PAGES = 1000;
export const MAX_TOTAL_BYTES = 900 * 1024 * 1024;

export const CHUNK_TOKENS = 500;
export const CHUNK_OVERLAP_TOKENS = 50;

export const EMBEDDING_MODEL = "voyage-4";
export const EMBEDDING_DIMENSIONS = 1024;
export const EMBEDDING_BATCH_TEXTS = 128;
export const EMBEDDING_BATCH_TOKENS = 100_000;
export const VOYAGE_BASE_URL = "https://ai.mongodb.com/v1";

export const ANSWER_MODEL = "claude-haiku-5-5";
export const ANSWER_MAX_TOKENS = 8000;
export const TOP_K = 8;
export const RETRIEVAL_POOL = 50;
export const RERANK_MODEL = "rerank-3";

export const COMPARISON_CHUNKS_PER_SIDE = 6;
export const COMPARISON_MAX_CHANGED_SECTIONS = 12;
export const COMPARISON_MAX_SIDE_TOKENS = 1500;
export const ALIGN_MIN_SIMILARITY = 0.9;
export const NO_DIFFERENCES_MESSAGE = "No differences found between these documents.";
export const MAX_QUESTION_CHARS = 2000;
export const DECLINE_MESSAGE = "This document doesn't cover that.";
export const COMPARISON_DECLINE_MESSAGE = "Neither document covers that.";

export const RUN_BUDGET_MS = 270_000;
export const STALE_RUN_MS = 300_000;

export const estimateTokens = (text: string) => Math.ceil(text.length / 4);

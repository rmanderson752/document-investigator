import { BudgetExceededError } from "@/lib/budget/budget";
import { embeddingText } from "@/lib/chunking/chunk";
import { RETRIEVAL_POOL, TOP_K } from "@/lib/config";
import type { Sql } from "@/lib/db/client";
import type { Embedder } from "@/lib/embedding/voyage";
import type { Reranker } from "./rerank";
import { searchChunks, type RetrievedChunk } from "./search";

export interface RankedChunk extends RetrievedChunk {
  rerankScore: number | null;
}

export interface RetrieveDeps {
  sql: Sql;
  embedder: Embedder;
  reranker: Reranker;
}

export async function retrieve(deps: RetrieveDeps, documentId: string, question: string): Promise<RankedChunk[]> {
  const [queryVector] = await deps.embedder.embed([question], "query");
  const candidates = await searchChunks(deps.sql, documentId, queryVector, RETRIEVAL_POOL);
  const vectorOrder = candidates.slice(0, TOP_K).map((chunk) => ({ ...chunk, rerankScore: null }));
  if (candidates.length === 0) return vectorOrder;

  try {
    const documents = candidates.map((chunk) => embeddingText(chunk));
    const hits = await deps.reranker.rerank(question, documents, TOP_K);
    if (hits.length === 0 || hits.some((hit) => !candidates[hit.index])) throw new Error("Reranker returned unusable results");
    return hits.map((hit) => ({ ...candidates[hit.index], rerankScore: hit.score }));
  } catch (error) {
    if (error instanceof BudgetExceededError) throw error;
    console.error(JSON.stringify({ event: "rerank_failed", documentId, message: (error as Error).message.slice(0, 300) }));
    return vectorOrder;
  }
}

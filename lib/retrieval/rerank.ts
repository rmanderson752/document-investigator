import { VoyageAIClient } from "voyageai";
import { RERANK_MODEL, VOYAGE_BASE_URL } from "@/lib/config";

export interface RerankHit {
  index: number;
  score: number;
}

export interface Reranker {
  rerank(question: string, documents: string[], topK: number): Promise<RerankHit[]>;
}

const RERANK_TIMEOUT_SECONDS = 10;

export function createVoyageReranker(apiKey: string): Reranker {
  const client = new VoyageAIClient({ apiKey, environment: VOYAGE_BASE_URL });
  return {
    async rerank(question, documents, topK) {
      const response = await client.rerank(
        { query: question, documents, model: RERANK_MODEL, topK },
        { maxRetries: 1, timeoutInSeconds: RERANK_TIMEOUT_SECONDS }
      );
      return (response.data ?? []).map((item) => ({ index: item.index as number, score: item.relevanceScore as number }));
    },
  };
}

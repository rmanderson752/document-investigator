import { VoyageAIClient, VoyageAIError } from "voyageai";
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL, VOYAGE_BASE_URL } from "@/lib/config";
import { IngestError } from "@/lib/ingest/errors";

export type EmbedInputType = "document" | "query";

export interface Embedder {
  embed(texts: string[], inputType: EmbedInputType): Promise<number[][]>;
}

type RawEmbed = (texts: string[], inputType: EmbedInputType) => Promise<number[][]>;

const MAX_ATTEMPTS = 4;
const BASE_DELAY_MS = 1000;
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isRetryable(error: unknown): boolean {
  if (!(error instanceof VoyageAIError) && typeof (error as { statusCode?: unknown })?.statusCode !== "number") return true;
  const status = (error as { statusCode?: number }).statusCode;
  return status === undefined || status === 429 || status >= 500;
}

export function withRetries(raw: RawEmbed, sleep: (ms: number) => Promise<void> = defaultSleep): Embedder {
  return {
    async embed(texts, inputType) {
      for (let attempt = 1; ; attempt++) {
        try {
          return await raw(texts, inputType);
        } catch (error) {
          if (attempt >= MAX_ATTEMPTS || !isRetryable(error)) {
            throw new IngestError("embedding_failed", `Voyage request failed after ${attempt} attempt(s): ${(error as Error).message}`);
          }
          await sleep(BASE_DELAY_MS * 2 ** (attempt - 1) * (0.5 + Math.random() / 2));
        }
      }
    },
  };
}

export function createVoyageEmbedder(apiKey: string): Embedder {
  const client = new VoyageAIClient({ apiKey, environment: VOYAGE_BASE_URL });
  return withRetries(async (texts, inputType) => {
    const response = await client.embed(
      { input: texts, model: EMBEDDING_MODEL, inputType, outputDimension: EMBEDDING_DIMENSIONS },
      { maxRetries: 0 }
    );
    const data = response.data ?? [];
    if (data.length !== texts.length || data.some((d) => !d.embedding)) {
      throw new IngestError("embedding_failed", `Voyage returned ${data.length} vectors for ${texts.length} texts`);
    }
    return data.map((d) => d.embedding as number[]);
  });
}

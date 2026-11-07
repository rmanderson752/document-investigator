import type { AnswerClient } from "@/lib/answer/generate";
import type { Sql } from "@/lib/db/client";
import type { Embedder } from "@/lib/embedding/voyage";
import type { Reranker } from "@/lib/retrieval/rerank";

export interface BlobStore {
  head(pathname: string): Promise<{ size: number; contentType: string } | null>;
  read(pathname: string): Promise<Uint8Array>;
  del(pathname: string): Promise<void>;
}

export interface ApiDeps {
  sql: Sql;
  accessCode: string;
  sessionSecret: string;
  secureCookies: boolean;
  blob: BlobStore;
  embedder: Embedder;
  reranker: Reranker;
  answerClient: AnswerClient;
  schedule: (task: () => Promise<void>) => void;
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

export const apiError = (code: string, message: string, status: number) => json({ error: { code, message } }, status);

export const notFound = () => apiError("not_found", "Document not found.", 404);
export const unauthorized = () => apiError("unauthorized", "Enter the access code to continue.", 401);

export async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

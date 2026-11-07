import Anthropic from "@anthropic-ai/sdk";
import { BlobNotFoundError, del, get, head } from "@vercel/blob";
import { after } from "next/server";
import type { AnswerClient } from "@/lib/answer/generate";
import { withBudget, withRerankBudget } from "@/lib/budget/budget";
import { getSql } from "@/lib/db/client";
import { createVoyageEmbedder } from "@/lib/embedding/voyage";
import { IngestError } from "@/lib/ingest/errors";
import { createVoyageReranker } from "@/lib/retrieval/rerank";
import type { ApiDeps, BlobStore } from "./deps";

const ACCESS = "private" as const;

const blobStore: BlobStore = {
  async head(pathname) {
    try {
      const blob = await head(pathname);
      return { size: blob.size, contentType: blob.contentType };
    } catch (error) {
      if (error instanceof BlobNotFoundError) return null;
      throw error;
    }
  },
  async read(pathname) {
    const blob = await get(pathname, { access: ACCESS, useCache: false });
    if (!blob?.stream) throw new IngestError("storage_failed", "The saved PDF couldn't be read.");
    return new Uint8Array(await new Response(blob.stream).arrayBuffer());
  },
  del: (pathname) => del(pathname),
};

let cached: Omit<ApiDeps, "schedule"> | undefined;

export function getDeps(): ApiDeps {
  if (!cached) {
    const anthropic = new Anthropic();
    const answerClient: AnswerClient = { stream: (request) => anthropic.messages.stream(request) };
    cached = {
      sql: getSql(),
      accessCode: process.env.ACCESS_CODE ?? "",
      sessionSecret: process.env.SESSION_SECRET ?? "",
      secureCookies: process.env.NODE_ENV === "production",
      blob: blobStore,
      embedder: withBudget(createVoyageEmbedder(process.env.VOYAGE_API_KEY ?? ""), getSql()),
      reranker: withRerankBudget(createVoyageReranker(process.env.VOYAGE_API_KEY ?? ""), getSql()),
      answerClient,
    };
  }
  return { ...cached, schedule: (task) => after(task) };
}

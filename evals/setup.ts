import { mkdirSync, readFileSync } from "node:fs";
import { withBudget, withRerankBudget } from "@/lib/budget/budget";
import { createSql, type Sql } from "@/lib/db/client";
import { createVoyageEmbedder, type Embedder } from "@/lib/embedding/voyage";
import { runIngestion } from "@/lib/ingest/pipeline";
import { AlreadyReadyError, claimRun, toRun } from "@/lib/ingest/runs";
import { createVoyageReranker, type Reranker } from "@/lib/retrieval/rerank";
import type { GoldQuestion } from "./metrics";

export const OUTPUT_DIR = "evals/output";

export const EVAL_OWNER = "00000000-0000-4000-8000-000000000000";
const DOCUMENTS: Record<GoldQuestion["doc"], { id: string; file: string }> = {
  attention: { id: "00000000-0000-4000-8000-000000000001", file: "test-pdfs/attention.pdf" },
  postgres: { id: "00000000-0000-4000-8000-000000000002", file: "test-pdfs/postgresql-18.pdf" },
};

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`${name} is not set. Add it to .env.local and run this again.`);
    process.exit(1);
  }
  return value;
}

export function loadGold(): GoldQuestion[] {
  return JSON.parse(readFileSync("evals/gold/questions.json", "utf8"));
}

export function evalContext(): { sql: Sql; embedder: Embedder; reranker: Reranker } {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const sql = createSql(requireEnv("DATABASE_URL"));
  const apiKey = requireEnv("VOYAGE_API_KEY");
  return { sql, embedder: withBudget(createVoyageEmbedder(apiKey), sql), reranker: withRerankBudget(createVoyageReranker(apiKey), sql) };
}

// Evals go through the real pipeline, without the app's upload limits or time budget.
export async function ensureDocument(sql: Sql, embedder: Embedder, doc: GoldQuestion["doc"]): Promise<string> {
  return ensureFile(sql, embedder, { ...DOCUMENTS[doc], title: doc });
}

export async function ensureFile(sql: Sql, embedder: Embedder, { id, file, title }: { id: string; file: string; title: string }): Promise<string> {
  await sql`insert into documents (id, owner_id, title, blob_pathname, size_bytes)
            values (${id}, ${EVAL_OWNER}, ${title}, ${file}, 0) on conflict (id) do nothing`;
  try {
    const run = await claimRun(sql, id);
    const started = Date.now();
    await runIngestion({ sql, embedder, readPdf: async () => new Uint8Array(readFileSync(file)), maxPages: Number.MAX_SAFE_INTEGER, budgetMs: Number.MAX_SAFE_INTEGER }, id, run);
    const [row] = await sql`select * from ingestion_runs where id = ${run.id}`;
    const finished = toRun(row);
    if (finished.status !== "succeeded") {
      throw new Error(`Ingestion of ${title} stopped at ${finished.stage}: ${finished.errorMessage}`);
    }
    console.log(`Ingested ${title}: ${finished.chunksEmbedded} chunks in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  } catch (error) {
    if (!(error instanceof AlreadyReadyError)) throw error;
  }
  return id;
}

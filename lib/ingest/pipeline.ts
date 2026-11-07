import { randomUUID } from "node:crypto";
import { chunkSections, embeddingText, type ChunkDraft } from "@/lib/chunking/chunk";
import { CHUNK_OVERLAP_TOKENS, CHUNK_TOKENS, EMBEDDING_BATCH_TEXTS, EMBEDDING_BATCH_TOKENS, RUN_BUDGET_MS, estimateTokens } from "@/lib/config";
import { toVector, type Sql } from "@/lib/db/client";
import type { Embedder } from "@/lib/embedding/voyage";
import { extractPdf } from "@/lib/pdf/extract";
import { buildSectionTree, removeRepeatedEdgeLines } from "@/lib/pdf/structure";
import { IngestError } from "./errors";
import type { Run, RunStage } from "./runs";

export interface IngestDeps {
  sql: Sql;
  embedder: Embedder;
  readPdf: (pathname: string) => Promise<Uint8Array>;
  now?: () => number;
  budgetMs?: number;
  batchTexts?: number;
  maxPages?: number;
}

const MIN_CHARS_PER_PAGE = 20;
const INSERT_BATCH = 500;

const setStage = (sql: Sql, runId: string, stage: RunStage) =>
  sql`update ingestion_runs set stage = ${stage}, heartbeat_at = now() where id = ${runId}`;

async function insertChunks(sql: Sql, documentId: string, chunks: ChunkDraft[]) {
  await sql.begin(async (tx) => {
    for (let i = 0; i < chunks.length; i += INSERT_BATCH) {
      const rows = chunks.slice(i, i + INSERT_BATCH).map((c) => ({
        id: randomUUID(),
        ordinal: c.ordinal,
        section_path: c.sectionPath,
        page_start: c.pageStart,
        page_end: c.pageEnd,
        content: c.content,
        token_estimate: c.tokenEstimate,
      }));
      await tx`insert into chunks (id, document_id, ordinal, section_path, page_start, page_end, content, token_estimate)
               select r.id, ${documentId}::uuid, r.ordinal,
                      array(select jsonb_array_elements_text(r.section_path)),
                      r.page_start, r.page_end, r.content, r.token_estimate
               from jsonb_to_recordset((${JSON.stringify(rows)}::text)::jsonb)
                 as r(id uuid, ordinal int, section_path jsonb, page_start int, page_end int, content text, token_estimate int)`;
    }
  });
}

async function extractAndChunk(deps: IngestDeps, documentId: string, runId: string, pathname: string) {
  const { sql } = deps;
  await setStage(sql, runId, "extracting");
  const pdf = await extractPdf(await deps.readPdf(pathname), deps.maxPages);
  const textChars = pdf.pages.reduce((sum, page) => sum + page.reduce((s, l) => s + l.text.length, 0), 0);
  if (textChars < pdf.pageCount * MIN_CHARS_PER_PAGE) {
    throw new IngestError("no_text", "This PDF has almost no extractable text. Scanned documents aren't supported.");
  }
  await sql`update documents set page_count = ${pdf.pageCount} where id = ${documentId}`;

  await setStage(sql, runId, "chunking");
  const lines = removeRepeatedEdgeLines(pdf.pages);
  const chunks = chunkSections(lines, buildSectionTree(lines, pdf.outline), { target: CHUNK_TOKENS, overlap: CHUNK_OVERLAP_TOKENS });
  if (chunks.length === 0) throw new IngestError("no_text", "No text was left after removing page headers and footers.");
  await insertChunks(sql, documentId, chunks);
}

async function embedRemaining(deps: IngestDeps, documentId: string, runId: string, startedAt: number) {
  const { sql, embedder } = deps;
  const now = deps.now ?? Date.now;
  const budget = deps.budgetMs ?? RUN_BUDGET_MS;

  await setStage(sql, runId, "embedding");
  const [{ total }] = await sql`select count(*)::int as total from chunks where document_id = ${documentId}`;
  await sql`update ingestion_runs set chunks_total = ${total as number},
            chunks_embedded = (select count(*) from chunks where document_id = ${documentId} and embedding is not null)
            where id = ${runId}`;

  for (;;) {
    if (now() - startedAt >= budget) {
      throw new IngestError("time_limit", "Stopped before the time limit. Progress is saved, so this can be resumed.");
    }
    const rows = await sql`select id, section_path, content from chunks
                           where document_id = ${documentId} and embedding is null
                           order by ordinal limit ${deps.batchTexts ?? EMBEDDING_BATCH_TEXTS}`;
    if (rows.length === 0) return;

    const batch: { id: string; text: string }[] = [];
    let tokens = 0;
    for (const row of rows) {
      const text = embeddingText({ sectionPath: row.section_path as string[], content: row.content as string });
      const cost = estimateTokens(text);
      if (batch.length > 0 && tokens + cost > EMBEDDING_BATCH_TOKENS) break;
      batch.push({ id: row.id as string, text });
      tokens += cost;
    }

    const vectors = await embedder.embed(batch.map((b) => b.text), "document");
    const updates = batch.map((b, i) => ({ id: b.id, vec: toVector(vectors[i]) }));
    await sql.begin(async (tx) => {
      await tx`update chunks c set embedding = r.vec::vector
               from jsonb_to_recordset((${JSON.stringify(updates)}::text)::jsonb) as r(id uuid, vec text)
               where c.id = r.id and c.embedding is null`;
      await tx`update ingestion_runs set heartbeat_at = now(),
               chunks_embedded = (select count(*) from chunks where document_id = ${documentId} and embedding is not null)
               where id = ${runId}`;
    });
  }
}

export async function runIngestion(deps: IngestDeps, documentId: string, run: Pick<Run, "id">): Promise<void> {
  const { sql } = deps;
  const startedAt = (deps.now ?? Date.now)();
  try {
    const [document] = await sql`select blob_pathname from documents where id = ${documentId}`;
    if (!document) throw new IngestError("unknown", "Document no longer exists");

    const [{ count }] = await sql`select count(*)::int as count from chunks where document_id = ${documentId}`;
    if ((count as number) === 0) await extractAndChunk(deps, documentId, run.id, document.blob_pathname as string);
    await embedRemaining(deps, documentId, run.id, startedAt);

    await sql`update ingestion_runs set stage = 'complete', status = 'succeeded', finished_at = now(), heartbeat_at = now()
              where id = ${run.id} and status = 'running'`;
    console.log(JSON.stringify({ event: "ingestion_succeeded", runId: run.id, documentId }));
  } catch (error) {
    const code = error instanceof IngestError ? error.code : "unknown";
    const message = (error as Error).message.slice(0, 1000);
    await sql`update ingestion_runs set status = 'failed', error_code = ${code}, error_message = ${message}, finished_at = now()
              where id = ${run.id} and status = 'running'`;
    console.error(JSON.stringify({ event: "ingestion_failed", runId: run.id, documentId, code, message }));
  }
}

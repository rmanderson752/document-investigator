import { UUID, readOwner } from "@/lib/auth/session";
import { MAX_PDF_BYTES, MAX_TOTAL_BYTES } from "@/lib/config";
import type { Sql } from "@/lib/db/client";
import { runIngestion } from "@/lib/ingest/pipeline";
import { AlreadyReadyError, claimRun, documentState, RunActiveError, toRun, type Run } from "@/lib/ingest/runs";
import { apiError, json, notFound, readJson, unauthorized, type ApiDeps } from "./deps";

const MAX_TITLE_CHARS = 200;
const ACTIVE_STATES = new Set(["extracting", "chunking", "embedding"]);

export class UploadRefused extends Error {}

export async function findOwned(sql: Sql, id: string, ownerId: string) {
  if (!UUID.test(id)) return null;
  const [row] = await sql`select * from documents where id = ${id} and owner_id = ${ownerId}`;
  return row ?? null;
}

export async function latestRun(sql: Sql, documentId: string): Promise<Run | null> {
  const [row] = await sql`select * from ingestion_runs where document_id = ${documentId} order by attempt desc limit 1`;
  return row ? toRun(row) : null;
}

const runView = (run: Run) => ({
  id: run.id,
  attempt: run.attempt,
  stage: run.stage,
  status: run.status,
  errorCode: run.errorCode,
  errorMessage: run.errorMessage,
  chunksTotal: run.chunksTotal,
  chunksEmbedded: run.chunksEmbedded,
  startedAt: run.startedAt,
  finishedAt: run.finishedAt,
});

function documentView(row: Record<string, unknown>, run: Run | null) {
  return {
    id: row.id,
    title: row.title,
    sizeBytes: Number(row.size_bytes),
    pageCount: row.page_count,
    createdAt: row.created_at,
    state: documentState(run),
    latestRun: run ? runView(run) : null,
  };
}

async function storedBytes(sql: Sql): Promise<number> {
  const [{ total }] = await sql`select coalesce(sum(size_bytes), 0)::bigint as total from documents`;
  return Number(total);
}

function startRun(deps: ApiDeps, documentId: string, run: Run) {
  deps.schedule(() => runIngestion({ sql: deps.sql, embedder: deps.embedder, readPdf: deps.blob.read }, documentId, run));
}

export async function authorizeUpload(request: Request, pathname: string, deps: ApiDeps) {
  const ownerId = readOwner(request, deps.sessionSecret);
  if (!ownerId) throw new UploadRefused("Enter the access code to continue.");
  const [prefix, file, ...rest] = pathname.split("/");
  if (prefix !== ownerId || rest.length || !file?.endsWith(".pdf") || !UUID.test(file.slice(0, -4))) {
    throw new UploadRefused("Uploads must go to your own folder.");
  }
  if ((await storedBytes(deps.sql)) >= MAX_TOTAL_BYTES) throw new UploadRefused("Storage is full, so uploads are paused.");
  return { allowedContentTypes: ["application/pdf"], maximumSizeInBytes: MAX_PDF_BYTES, addRandomSuffix: false };
}

export async function handleRegister(request: Request, deps: ApiDeps): Promise<Response> {
  const ownerId = readOwner(request, deps.sessionSecret);
  if (!ownerId) return unauthorized();

  const body = await readJson(request);
  const id = typeof body?.id === "string" ? body.id : "";
  const pathname = typeof body?.pathname === "string" ? body.pathname : "";
  const title = typeof body?.title === "string" ? body.title.trim().slice(0, MAX_TITLE_CHARS) : "";
  if (!UUID.test(id) || !title) return apiError("bad_request", "A document ID and title are required.", 400);
  if (pathname !== `${ownerId}/${id}.pdf`) return apiError("forbidden", "That upload isn't in your folder.", 403);

  const blob = await deps.blob.head(pathname);
  if (!blob) return apiError("upload_missing", "The upload didn't finish. Please try again.", 400);
  if (blob.contentType !== "application/pdf") {
    await deps.blob.del(pathname);
    return apiError("not_pdf", "Only PDF files can be uploaded.", 415);
  }
  if (blob.size > MAX_PDF_BYTES) {
    await deps.blob.del(pathname);
    return apiError("too_large", "PDFs can be up to 50 MB.", 413);
  }
  if ((await storedBytes(deps.sql)) + blob.size > MAX_TOTAL_BYTES) {
    await deps.blob.del(pathname);
    return apiError("storage_full", "Storage is full, so uploads are paused.", 507);
  }

  const inserted = await deps.sql`insert into documents (id, owner_id, title, blob_pathname, size_bytes)
                                  values (${id}, ${ownerId}, ${title}, ${pathname}, ${blob.size})
                                  on conflict (id) do nothing returning *`;
  if (inserted.length === 0) return apiError("conflict", "This document is already registered.", 409);

  const run = await claimRun(deps.sql, id);
  startRun(deps, id, run);
  return json(documentView(inserted[0], run), 201);
}

export async function handleList(request: Request, deps: ApiDeps): Promise<Response> {
  const ownerId = readOwner(request, deps.sessionSecret);
  if (!ownerId) return unauthorized();
  const rows = await deps.sql`select * from documents where owner_id = ${ownerId} order by created_at desc`;
  const documents = await Promise.all(rows.map(async (row) => documentView(row, await latestRun(deps.sql, row.id as string))));
  return json({ documents });
}

export async function handleGet(request: Request, id: string, deps: ApiDeps): Promise<Response> {
  const ownerId = readOwner(request, deps.sessionSecret);
  if (!ownerId) return unauthorized();
  const row = await findOwned(deps.sql, id, ownerId);
  if (!row) return notFound();
  const runs = (await deps.sql`select * from ingestion_runs where document_id = ${id} order by attempt desc`).map(toRun);
  return json({ ...documentView(row, runs[0] ?? null), runs: runs.map(runView) });
}

export async function handleResume(request: Request, id: string, deps: ApiDeps): Promise<Response> {
  const ownerId = readOwner(request, deps.sessionSecret);
  if (!ownerId) return unauthorized();
  const row = await findOwned(deps.sql, id, ownerId);
  if (!row) return notFound();
  try {
    const run = await claimRun(deps.sql, id);
    startRun(deps, id, run);
    return json(documentView(row, run), 202);
  } catch (error) {
    if (error instanceof RunActiveError) return apiError("run_active", "This document is already being processed.", 409);
    if (error instanceof AlreadyReadyError) return apiError("already_ready", "This document is already ready.", 409);
    throw error;
  }
}

export async function handleDelete(request: Request, id: string, deps: ApiDeps): Promise<Response> {
  const ownerId = readOwner(request, deps.sessionSecret);
  if (!ownerId) return unauthorized();
  const row = await findOwned(deps.sql, id, ownerId);
  if (!row) return notFound();
  if (ACTIVE_STATES.has(documentState(await latestRun(deps.sql, id)))) {
    return apiError("run_active", "Wait for processing to stop before deleting this document.", 409);
  }
  try {
    await deps.blob.del(row.blob_pathname as string);
  } catch {
    return apiError("storage_failed", "The PDF couldn't be deleted. Please try again.", 502);
  }
  await deps.sql`delete from documents where id = ${id} and owner_id = ${ownerId}`;
  return new Response(null, { status: 204 });
}

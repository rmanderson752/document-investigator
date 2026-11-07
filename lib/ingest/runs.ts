import { randomUUID } from "node:crypto";
import { STALE_RUN_MS } from "@/lib/config";
import type { Sql } from "@/lib/db/client";

export type RunStage = "extracting" | "chunking" | "embedding" | "complete";
export type RunStatus = "running" | "succeeded" | "failed";
export type DocumentState = "uploaded" | "extracting" | "chunking" | "embedding" | "ready" | "failed" | "stalled";

export interface Run {
  id: string;
  documentId: string;
  attempt: number;
  stage: RunStage;
  status: RunStatus;
  errorCode: string | null;
  errorMessage: string | null;
  chunksTotal: number | null;
  chunksEmbedded: number;
  startedAt: Date;
  heartbeatAt: Date;
  finishedAt: Date | null;
}

export class RunActiveError extends Error {
  constructor() {
    super("This document already has a running ingestion");
    this.name = "RunActiveError";
  }
}

export class AlreadyReadyError extends Error {
  constructor() {
    super("This document is already ready");
    this.name = "AlreadyReadyError";
  }
}

export function toRun(row: Record<string, unknown>): Run {
  return {
    id: row.id as string,
    documentId: row.document_id as string,
    attempt: row.attempt as number,
    stage: row.stage as RunStage,
    status: row.status as RunStatus,
    errorCode: row.error_code as string | null,
    errorMessage: row.error_message as string | null,
    chunksTotal: row.chunks_total as number | null,
    chunksEmbedded: row.chunks_embedded as number,
    startedAt: row.started_at as Date,
    heartbeatAt: row.heartbeat_at as Date,
    finishedAt: row.finished_at as Date | null,
  };
}

const isStale = (run: Pick<Run, "heartbeatAt">, now: Date) => now.getTime() - run.heartbeatAt.getTime() > STALE_RUN_MS;

export function documentState(latest: Run | null, now: Date = new Date()): DocumentState {
  if (!latest) return "uploaded";
  if (latest.status === "succeeded") return "ready";
  if (latest.status === "failed") return "failed";
  if (isStale(latest, now)) return "stalled";
  return latest.stage === "complete" ? "ready" : latest.stage;
}

export async function claimRun(sql: Sql, documentId: string, now: Date = new Date()): Promise<Run> {
  return sql.begin(async (tx) => {
    await tx`select id from documents where id = ${documentId} for update`;
    const [latestRow] = await tx`select * from ingestion_runs where document_id = ${documentId} order by attempt desc limit 1`;
    const latest = latestRow ? toRun(latestRow) : null;

    if (latest?.status === "succeeded") throw new AlreadyReadyError();
    if (latest?.status === "running") {
      if (!isStale(latest, now)) throw new RunActiveError();
      await tx`update ingestion_runs
               set status = 'failed', error_code = 'stalled', finished_at = ${now},
                   error_message = ${`Run stopped responding during ${latest.stage}`}
               where id = ${latest.id}`;
    }

    const [row] = await tx`insert into ingestion_runs (id, document_id, attempt, stage, status, started_at, heartbeat_at)
                           values (${randomUUID()}, ${documentId}, ${(latest?.attempt ?? 0) + 1}, 'extracting', 'running', ${now}, ${now})
                           returning *`;
    return toRun(row);
  }) as Promise<Run>;
}

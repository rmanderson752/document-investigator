import { randomUUID } from "node:crypto";
import { STALE_RUN_MS } from "@/lib/config";
import type { Sql } from "@/lib/db/client";

export type ComparisonRelationship = "versions" | "separate";
export type ComparisonStatus = "aligning" | "ready" | "failed";

export interface Comparison {
  id: string;
  relationship: ComparisonRelationship;
  status: ComparisonStatus;
  errorMessage: string | null;
  sectionsTotal: number | null;
  sectionsChanged: number | null;
  base: { id: string; title: string };
  target: { id: string; title: string };
}

const STALLED_MESSAGE = "Comparing stopped responding. Try again.";

function toComparison(row: Record<string, unknown>, now: Date): Comparison {
  const stale = row.status === "aligning" && now.getTime() - (row.heartbeat_at as Date).getTime() > STALE_RUN_MS;
  return {
    id: row.id as string,
    relationship: row.relationship as ComparisonRelationship,
    status: stale ? "failed" : (row.status as ComparisonStatus),
    errorMessage: stale ? STALLED_MESSAGE : (row.error_message as string | null),
    sectionsTotal: row.sections_total as number | null,
    sectionsChanged: row.sections_changed as number | null,
    base: { id: row.base_document_id as string, title: row.base_title as string },
    target: { id: row.target_document_id as string, title: row.target_title as string },
  };
}

export async function listComparisons(sql: Sql, ownerId: string, now: Date = new Date()): Promise<Comparison[]> {
  const rows = await sql`select c.*, b.title as base_title, t.title as target_title
    from comparisons c
    join documents b on b.id = c.base_document_id
    join documents t on t.id = c.target_document_id
    where c.owner_id = ${ownerId}
    order by c.created_at desc`;
  return rows.map((row) => toComparison(row, now));
}

export async function getOwnedComparison(sql: Sql, id: string, ownerId: string, now: Date = new Date()): Promise<Comparison | null> {
  const [row] = await sql`select c.*, b.title as base_title, t.title as target_title
    from comparisons c
    join documents b on b.id = c.base_document_id
    join documents t on t.id = c.target_document_id
    where c.id = ${id} and c.owner_id = ${ownerId}`;
  return row ? toComparison(row, now) : null;
}

export async function createComparison(
  sql: Sql,
  ownerId: string,
  input: { baseDocumentId: string; targetDocumentId: string; relationship: ComparisonRelationship }
): Promise<{ comparison: Comparison; created: boolean }> {
  const id = randomUUID();
  const inserted = await sql`insert into comparisons (id, owner_id, base_document_id, target_document_id, relationship, status)
    values (${id}, ${ownerId}, ${input.baseDocumentId}, ${input.targetDocumentId}, ${input.relationship}, 'aligning')
    on conflict do nothing returning id`;
  if (inserted.length > 0) return { comparison: (await getOwnedComparison(sql, id, ownerId))!, created: true };

  const [existing] = await sql`select id from comparisons
    where owner_id = ${ownerId}
      and least(base_document_id, target_document_id) = least(${input.baseDocumentId}::uuid, ${input.targetDocumentId}::uuid)
      and greatest(base_document_id, target_document_id) = greatest(${input.baseDocumentId}::uuid, ${input.targetDocumentId}::uuid)`;
  return { comparison: (await getOwnedComparison(sql, existing.id as string, ownerId))!, created: false };
}

// Only one caller can win, so a double click can't start two alignment jobs.
export async function claimAlignmentRetry(sql: Sql, id: string, now: Date = new Date()): Promise<boolean> {
  const staleBefore = new Date(now.getTime() - STALE_RUN_MS);
  const rows = await sql`update comparisons set status = 'aligning', error_message = null, heartbeat_at = ${now}
    where id = ${id} and (status = 'failed' or (status = 'aligning' and heartbeat_at < ${staleBefore}))
    returning id`;
  return rows.length > 0;
}

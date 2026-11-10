import { randomUUID } from "node:crypto";
import { ALIGN_MIN_SIMILARITY } from "@/lib/config";
import type { Sql } from "@/lib/db/client";
import { alignSections, pathKey, sectionsFromChunks, type ChunkRow, type Section } from "./align";

const INSERT_BATCH = 500;

async function loadSections(sql: Sql, documentId: string): Promise<Section[]> {
  const rows = await sql`select ordinal, section_path, page_start, page_end, content from chunks where document_id = ${documentId} order by ordinal`;
  const chunks: ChunkRow[] = rows.map((row) => ({
    ordinal: row.ordinal as number,
    sectionPath: row.section_path as string[],
    pageStart: row.page_start as number,
    pageEnd: row.page_end as number,
    content: row.content as string,
  }));
  return sectionsFromChunks(chunks);
}

// Vectors are only needed for sections whose titles found no match, so most are never kept.
async function attachVectors(sql: Sql, documentId: string, sections: Section[], otherPaths: Set<string>) {
  const wanted = sections.filter((s) => !otherPaths.has(pathKey(s.path)));
  if (wanted.length === 0) return;
  const keys = new Set(wanted.map((s) => pathKey(s.path)));
  const rows = await sql`select section_path, embedding::text as embedding from chunks where document_id = ${documentId} and embedding is not null`;
  const totals = new Map<string, { sum: number[]; count: number }>();
  for (const row of rows) {
    const key = pathKey(row.section_path as string[]);
    if (!keys.has(key)) continue;
    const vector = JSON.parse(row.embedding as string) as number[];
    const total = totals.get(key);
    if (total) {
      vector.forEach((value, i) => (total.sum[i] += value));
      total.count++;
    } else {
      totals.set(key, { sum: vector, count: 1 });
    }
  }
  for (const section of wanted) {
    const total = totals.get(pathKey(section.path));
    if (total) section.vector = total.sum.map((value) => value / total.count);
  }
}

export async function runAlignment(deps: { sql: Sql }, comparisonId: string): Promise<void> {
  const { sql } = deps;
  try {
    const [comparison] = await sql`select base_document_id, target_document_id from comparisons where id = ${comparisonId}`;
    if (!comparison) return;
    const baseId = comparison.base_document_id as string;
    const targetId = comparison.target_document_id as string;

    const base = await loadSections(sql, baseId);
    const target = await loadSections(sql, targetId);
    await sql`update comparisons set heartbeat_at = now() where id = ${comparisonId}`;

    await attachVectors(sql, baseId, base, new Set(target.map((s) => pathKey(s.path))));
    await attachVectors(sql, targetId, target, new Set(base.map((s) => pathKey(s.path))));
    await sql`update comparisons set heartbeat_at = now() where id = ${comparisonId}`;

    const aligned = alignSections(base, target, { minSimilarity: ALIGN_MIN_SIMILARITY });
    const rows = aligned.map((section) => {
      const changed = section.change !== "unchanged";
      return {
        id: randomUUID(),
        ordinal: section.ordinal,
        change: section.change,
        base_section_path: section.base?.path ?? null,
        target_section_path: section.target?.path ?? null,
        base_page_start: section.base?.pageStart ?? null,
        base_page_end: section.base?.pageEnd ?? null,
        target_page_start: section.target?.pageStart ?? null,
        target_page_end: section.target?.pageEnd ?? null,
        base_text: changed ? (section.base?.text ?? null) : null,
        target_text: changed ? (section.target?.text ?? null) : null,
        similarity: section.similarity,
      };
    });

    await sql.begin(async (tx) => {
      await tx`delete from comparison_sections where comparison_id = ${comparisonId}`;
      for (let i = 0; i < rows.length; i += INSERT_BATCH) {
        const batch = JSON.stringify(rows.slice(i, i + INSERT_BATCH));
        await tx`insert into comparison_sections
            (id, comparison_id, ordinal, change, base_section_path, target_section_path, base_page_start, base_page_end, target_page_start, target_page_end, base_text, target_text, similarity)
          select r.id, ${comparisonId}::uuid, r.ordinal, r.change,
                 case when r.base_section_path is null then null else array(select jsonb_array_elements_text(r.base_section_path)) end,
                 case when r.target_section_path is null then null else array(select jsonb_array_elements_text(r.target_section_path)) end,
                 r.base_page_start, r.base_page_end, r.target_page_start, r.target_page_end, r.base_text, r.target_text, r.similarity
          from jsonb_to_recordset((${batch}::text)::jsonb) as r(
            id uuid, ordinal int, change text, base_section_path jsonb, target_section_path jsonb,
            base_page_start int, base_page_end int, target_page_start int, target_page_end int, base_text text, target_text text, similarity real)`;
      }
      const changedCount = rows.filter((r) => r.change !== "unchanged").length;
      await tx`update comparisons set status = 'ready', error_message = null, heartbeat_at = now(), sections_total = ${rows.length}, sections_changed = ${changedCount}
               where id = ${comparisonId}`;
    });
    console.log(JSON.stringify({ event: "alignment_succeeded", comparisonId, sections: rows.length }));
  } catch (error) {
    console.error(JSON.stringify({ event: "alignment_failed", comparisonId, message: (error as Error).message.slice(0, 300) }));
    await sql`update comparisons set status = 'failed', error_message = 'These documents could not be compared. Try again.' where id = ${comparisonId}`;
  }
}

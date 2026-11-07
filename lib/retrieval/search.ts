import { toVector, type Sql } from "@/lib/db/client";

export interface RetrievedChunk {
  id: string;
  ordinal: number;
  sectionPath: string[];
  pageStart: number;
  pageEnd: number;
  content: string;
  score: number;
}

export async function searchChunks(sql: Sql, documentId: string, queryVector: number[], k: number): Promise<RetrievedChunk[]> {
  const vector = toVector(queryVector);
  const rows = await sql`select id, ordinal, section_path, page_start, page_end, content,
                                1 - (embedding <=> ${vector}::vector) as score
                         from chunks
                         where document_id = ${documentId} and embedding is not null
                         order by embedding <=> ${vector}::vector
                         limit ${k}`;
  return rows.map((row) => ({
    id: row.id as string,
    ordinal: row.ordinal as number,
    sectionPath: row.section_path as string[],
    pageStart: row.page_start as number,
    pageEnd: row.page_end as number,
    content: row.content as string,
    score: Number(row.score),
  }));
}

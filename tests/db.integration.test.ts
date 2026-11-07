import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Sql } from "@/lib/db/client";
import { migrate } from "@/lib/db/migrate";
import { freshDatabase, insertDocument } from "./helpers/db";

let sql: Sql;
beforeAll(async () => {
  sql = await freshDatabase();
});
afterAll(async () => {
  await sql.end();
});

test("migration creates the spec's tables and can run twice", async () => {
  await migrate(sql);
  const rows = await sql`select table_name from information_schema.tables where table_schema = 'public'`;
  const names = rows.map((r) => r.table_name);
  expect(names).toEqual(expect.arrayContaining(["documents", "ingestion_runs", "chunks", "question_logs"]));
});

test("a document can only have one running run", async () => {
  const { id } = await insertDocument(sql);
  const insert = (attempt: number) =>
    sql`insert into ingestion_runs (id, document_id, attempt, stage, status)
        values (${randomUUID()}, ${id}, ${attempt}, 'extracting', 'running')`;
  await insert(1);
  await expect(insert(2)).rejects.toThrow(/ingestion_runs_one_running/);
});

test("the vector column has 1024 dimensions", async () => {
  const { id } = await insertDocument(sql);
  const wrong = `[${Array(3).fill(0.1).join(",")}]`;
  await expect(
    sql`insert into chunks (id, document_id, ordinal, section_path, page_start, page_end, content, token_estimate, embedding)
        values (${randomUUID()}, ${id}, 0, ${["A"]}::text[], 1, 1, 'x', 1, ${wrong}::vector)`
  ).rejects.toThrow(/1024/);
});

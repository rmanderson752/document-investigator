import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { createSql, type Sql } from "@/lib/db/client";
import { migrate } from "@/lib/db/migrate";

const url = process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5433/rag_test";

export async function freshDatabase(): Promise<Sql> {
  const parsed = new URL(url);
  const name = parsed.pathname.slice(1);
  parsed.pathname = "/postgres";
  const admin = postgres(parsed.toString(), { max: 1, onnotice: () => {} });
  const [exists] = await admin`select 1 from pg_database where datname = ${name}`;
  if (!exists) await admin.unsafe(`create database ${name}`);
  await admin.end();

  const sql = createSql(url);
  await sql.unsafe("drop schema public cascade; create schema public;");
  await migrate(sql);
  return sql;
}

export async function insertDocument(sql: Sql, ownerId = randomUUID()) {
  const id = randomUUID();
  await sql`insert into documents (id, owner_id, title, blob_pathname, size_bytes)
            values (${id}, ${ownerId}, 'Test', ${`${ownerId}/${id}.pdf`}, 100)`;
  return { id, ownerId };
}

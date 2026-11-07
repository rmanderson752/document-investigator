import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Sql } from "./client";

const MIGRATIONS_DIR = join(process.cwd(), "db", "migrations");

export async function migrate(sql: Sql): Promise<void> {
  await sql`create table if not exists schema_migrations (
    name text primary key,
    applied_at timestamptz not null default now()
  )`;
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
  for (const name of files) {
    const [done] = await sql`select 1 from schema_migrations where name = ${name}`;
    if (done) continue;
    const text = readFileSync(join(MIGRATIONS_DIR, name), "utf8");
    await sql.begin(async (tx) => {
      await tx.unsafe(text);
      await tx`insert into schema_migrations (name) values (${name})`;
    });
  }
}

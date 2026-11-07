import postgres from "postgres";

export type Sql = postgres.Sql;

let shared: Sql | undefined;

export function createSql(url: string): Sql {
  try {
    return postgres(url, { max: 5, prepare: false, onnotice: () => {} });
  } catch {
    // The driver's error can quote the whole URL, password included, so it never reaches the logs.
    throw new Error("The database connection string is invalid. Check DATABASE_URL.");
  }
}

export function getSql(): Sql {
  if (!shared) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not set");
    shared = createSql(url);
  }
  return shared;
}

export const toVector = (values: number[]) => `[${values.join(",")}]`;

import { createSql } from "@/lib/db/client";
import { migrate } from "@/lib/db/migrate";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
const sql = createSql(url);
await migrate(sql);
await sql.end();
console.log("migrations applied");

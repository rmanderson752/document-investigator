import { expect, test } from "vitest";
import { createSql } from "@/lib/db/client";

test("a malformed connection string fails without exposing the password", () => {
  const secret = "npg_secretpassword";
  const doubled = `postgresql://u:${secret}@host/db?sslmode=require&channel_binding=requirepostgresql://u:${secret}@host/db?sslmode=require`;
  let message = "";
  try {
    createSql(doubled);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toContain("DATABASE_URL");
  expect(message).not.toContain(secret);
});

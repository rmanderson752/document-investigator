import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { answerQuestion, type AnswerEvent } from "@/lib/answer/generate";
import { budgetLimits, BudgetExceededError, reserveAnswer, reserveSpend, settleAnswer, withBudget } from "@/lib/budget/budget";
import { toVector, type Sql } from "@/lib/db/client";
import { runIngestion } from "@/lib/ingest/pipeline";
import { claimRun, toRun } from "@/lib/ingest/runs";
import { freshDatabase, insertDocument } from "./helpers/db";
import { attentionPdf, FakeEmbedder, unitVector } from "./helpers/fakes";

let sql: Sql;
beforeAll(async () => {
  sql = await freshDatabase();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await sql`truncate usage_ledger`;
});

const limits = budgetLimits(5);
const reserve = (estimateUsd: number, budget = limits) => reserveSpend(sql, { provider: "voyage", model: "voyage-4", estimateUsd }, budget);
const addPast = (usd: number, interval: string) =>
  sql`insert into usage_ledger (id, provider, model, cost_usd, created_at)
      values (${randomUUID()}, 'voyage', 'voyage-4', ${usd}, now() - ${interval}::interval)`;

test("a $5 monthly limit gives a 50-cent daily slice, and the default is $5", () => {
  expect(limits).toEqual({ monthlyUsd: 5, dailyUsd: 0.5 });
  expect(budgetLimits().monthlyUsd).toBe(5);
});

test("spending within today's slice is allowed, and going over it is refused", async () => {
  await reserve(0.4);
  await reserve(0.09);
  await expect(reserve(0.02)).rejects.toMatchObject({ period: "day", code: "budget_exceeded" });
});

test("yesterday's spending doesn't count against today, but does count against the month", async () => {
  const startOfMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
  const isFirstOfMonth = new Date().getUTCDate() === 1;
  await addPast(0.45, "2 days");
  if (!isFirstOfMonth && Date.now() - startOfMonth.getTime() > 2 * 86_400_000) {
    await expect(reserve(0.1)).resolves.toBeTypeOf("string");
    const tight = { monthlyUsd: 0.5, dailyUsd: 0.5 };
    await expect(reserve(0.1, tight)).rejects.toMatchObject({ period: "month" });
  }
});

test("last month's spending doesn't count", async () => {
  await addPast(100, "40 days");
  await expect(reserve(0.1)).resolves.toBeTypeOf("string");
});

test("simultaneous requests can't overshoot the limit", async () => {
  const results = await Promise.allSettled(Array.from({ length: 20 }, () => reserve(0.1)));
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(5);
  const [{ total }] = await sql`select sum(cost_usd)::float8 as total from usage_ledger`;
  expect(total).toBeCloseTo(0.5);
});

test("an answer reserves the worst case, then settles to the real cost", async () => {
  const id = await reserveAnswer(sql, ["question"], limits);
  const [held] = await sql`select cost_usd::float8 as c from usage_ledger where id = ${id}`;
  expect(held.c).toBeCloseTo(1001 * 1e-7 + 8000 * 5e-7, 5);
  await settleAnswer(sql, id, 5000, 300);
  const [settled] = await sql`select cost_usd::float8 as c, output_tokens from usage_ledger where id = ${id}`;
  expect(settled.c).toBeCloseTo(0.00065, 6);
  expect(settled.output_tokens).toBe(300);
});

test("the budget embedder refuses before calling Voyage, and records its spend", async () => {
  const fake = new FakeEmbedder();
  const roomy = withBudget(fake, sql, limits);
  await roomy.embed(["a".repeat(4000)], "document");
  const [row] = await sql`select cost_usd::float8 as c, input_tokens from usage_ledger`;
  expect(row.input_tokens).toBe(1000);
  expect(row.c).toBeCloseTo(1000 * 0.06e-6 * 1.5, 7);

  const broke = withBudget(fake, sql, { monthlyUsd: 0, dailyUsd: 0 });
  await expect(broke.embed(["text"], "document")).rejects.toBeInstanceOf(BudgetExceededError);
  expect(fake.calls).toBe(1);
});

test("hitting the limit during ingestion keeps progress, and resume finishes the job", async () => {
  const { id } = await insertDocument(sql);
  const fake = new FakeEmbedder();
  const paid: string[] = [];
  let allowance = 2;
  const capped = {
    async embed(texts: string[]) {
      if (allowance-- <= 0) throw new BudgetExceededError("day");
      paid.push(...texts);
      return fake.embed(texts);
    },
  };
  const run = await claimRun(sql, id);
  await runIngestion({ sql, embedder: capped, readPdf: async () => attentionPdf(), batchTexts: 5 }, id, run);

  const [row] = await sql`select * from ingestion_runs where id = ${run.id}`;
  const stopped = toRun(row);
  expect(stopped.errorCode).toBe("budget_exceeded");
  expect(stopped.stage).toBe("embedding");
  expect(stopped.chunksEmbedded).toBe(10);

  allowance = 1000;
  await runIngestion({ sql, embedder: capped, readPdf: async () => attentionPdf(), batchTexts: 5 }, id, await claimRun(sql, id));
  const [{ total, embedded }] = await sql`select count(*)::int as total, count(embedding)::int as embedded from chunks where document_id = ${id}`;
  expect(embedded).toBe(total);
  expect(new Set(paid).size).toBe(total);
});

test("at the limit, a question stops with a clear error and makes no model call", async () => {
  const { id } = await insertDocument(sql);
  await sql`insert into chunks (id, document_id, ordinal, section_path, page_start, page_end, content, token_estimate, embedding)
            values (${randomUUID()}, ${id}, 0, ${["S"]}::text[], 1, 1, 'text', 1, ${toVector(unitVector(1))}::vector)`;
  const stream = vi.fn();
  const events: AnswerEvent[] = [];
  const zero = { monthlyUsd: 0, dailyUsd: 0 };
  for await (const event of answerQuestion(
    { sql, embedder: { embed: async () => [unitVector(1)] }, reranker: { rerank: async () => [{ index: 0, score: 1 }] }, client: { stream } as never, limits: zero },
    id,
    "Question?"
  )) {
    events.push(event);
  }
  expect(events).toEqual([expect.objectContaining({ type: "error", code: "budget_exceeded" })]);
  expect(stream).not.toHaveBeenCalled();
});

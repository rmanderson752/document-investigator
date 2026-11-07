import { randomUUID } from "node:crypto";
import { ANSWER_MAX_TOKENS, ANSWER_MODEL, EMBEDDING_MODEL, estimateTokens, RERANK_MODEL } from "@/lib/config";
import type { Sql } from "@/lib/db/client";
import type { Embedder } from "@/lib/embedding/voyage";
import { IngestError } from "@/lib/ingest/errors";
import type { Reranker } from "@/lib/retrieval/rerank";

const VOYAGE_USD_PER_TOKEN = 0.06 / 1e6;
const RERANK_USD_PER_TOKEN = 0.05 / 1e6;
const ANSWER_INPUT_USD_PER_TOKEN = 0.1 / 1e6;
const ANSWER_OUTPUT_USD_PER_TOKEN = 0.5 / 1e6;
const DEFAULT_MONTHLY_USD = 5;
const DAILY_SHARE = 0.1;
// Token counts are estimates from character length, so Voyage spend is recorded high.
const VOYAGE_SAFETY_FACTOR = 1.5;
const ANSWER_PROMPT_OVERHEAD_TOKENS = 1000;
const LEDGER_LOCK_ID = 7_340_001;

export interface BudgetLimits {
  monthlyUsd: number;
  dailyUsd: number;
}

export type BudgetPeriod = "month" | "day";

export class BudgetExceededError extends IngestError {
  constructor(readonly period: BudgetPeriod) {
    const when = period === "month" ? "next month" : "tomorrow";
    super("budget_exceeded", `The ${period === "month" ? "monthly" : "daily"} spending limit has been reached. Try again ${when}. Any saved progress is kept.`);
    this.name = "BudgetExceededError";
  }
}

export function budgetLimits(monthlyUsd: number = Number(process.env.MONTHLY_BUDGET_USD) || DEFAULT_MONTHLY_USD): BudgetLimits {
  return { monthlyUsd, dailyUsd: monthlyUsd * DAILY_SHARE };
}

// Reserves before the paid call, so simultaneous requests can't all pass the check.
export async function reserveSpend(sql: Sql, spend: { provider: "voyage" | "anthropic"; model: string; estimateUsd: number; inputTokens?: number }, limits: BudgetLimits = budgetLimits()): Promise<string> {
  return sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${LEDGER_LOCK_ID}::bigint)`;
    const [spent] = await tx`select
        coalesce(sum(cost_usd) filter (where created_at >= date_trunc('month', now(), 'UTC')), 0)::float8 as month,
        coalesce(sum(cost_usd) filter (where created_at >= date_trunc('day', now(), 'UTC')), 0)::float8 as day
      from usage_ledger`;
    if ((spent.month as number) + spend.estimateUsd > limits.monthlyUsd) throw new BudgetExceededError("month");
    if ((spent.day as number) + spend.estimateUsd > limits.dailyUsd) throw new BudgetExceededError("day");
    const id = randomUUID();
    await tx`insert into usage_ledger (id, provider, model, input_tokens, cost_usd)
             values (${id}, ${spend.provider}, ${spend.model}, ${spend.inputTokens ?? null}, ${spend.estimateUsd})`;
    return id;
  }) as Promise<string>;
}

export async function reserveAnswer(sql: Sql, promptText: string[], limits?: BudgetLimits): Promise<string> {
  const inputTokens = promptText.reduce((sum, text) => sum + estimateTokens(text), ANSWER_PROMPT_OVERHEAD_TOKENS);
  const estimateUsd = inputTokens * ANSWER_INPUT_USD_PER_TOKEN + ANSWER_MAX_TOKENS * ANSWER_OUTPUT_USD_PER_TOKEN;
  return reserveSpend(sql, { provider: "anthropic", model: ANSWER_MODEL, estimateUsd, inputTokens }, limits);
}

export async function settleAnswer(sql: Sql, id: string, inputTokens: number, outputTokens: number): Promise<void> {
  const actual = inputTokens * ANSWER_INPUT_USD_PER_TOKEN + outputTokens * ANSWER_OUTPUT_USD_PER_TOKEN;
  await sql`update usage_ledger set cost_usd = ${actual}, input_tokens = ${inputTokens}, output_tokens = ${outputTokens} where id = ${id}`;
}

export function withRerankBudget(reranker: Reranker, sql: Sql, limits?: BudgetLimits): Reranker {
  return {
    async rerank(question, documents, topK) {
      // Voyage bills the question once per document, plus each document's own tokens.
      const inputTokens = documents.reduce((sum, document) => sum + estimateTokens(question) + estimateTokens(document), 0);
      const estimateUsd = inputTokens * RERANK_USD_PER_TOKEN * VOYAGE_SAFETY_FACTOR;
      await reserveSpend(sql, { provider: "voyage", model: RERANK_MODEL, estimateUsd, inputTokens }, limits);
      return reranker.rerank(question, documents, topK);
    },
  };
}

export function withBudget(embedder: Embedder, sql: Sql, limits?: BudgetLimits): Embedder {
  return {
    async embed(texts, inputType) {
      const inputTokens = texts.reduce((sum, text) => sum + estimateTokens(text), 0);
      const estimateUsd = inputTokens * VOYAGE_USD_PER_TOKEN * VOYAGE_SAFETY_FACTOR;
      await reserveSpend(sql, { provider: "voyage", model: EMBEDDING_MODEL, estimateUsd, inputTokens }, limits);
      return embedder.embed(texts, inputType);
    },
  };
}

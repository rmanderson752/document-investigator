import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { answerQuestion, type AnswerEvent } from "@/lib/answer/generate";
import { BudgetExceededError, withRerankBudget } from "@/lib/budget/budget";
import { EMBEDDING_DIMENSIONS, RETRIEVAL_POOL, TOP_K } from "@/lib/config";
import { toVector, type Sql } from "@/lib/db/client";
import type { Reranker } from "@/lib/retrieval/rerank";
import { retrieve } from "@/lib/retrieval/retrieve";
import { freshDatabase, insertDocument } from "./helpers/db";

let sql: Sql;
let errorLog: ReturnType<typeof vi.spyOn>;
beforeAll(async () => {
  sql = await freshDatabase();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await sql`truncate usage_ledger`;
  errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
  errorLog.mockClear();
});

// Chunk 0 is the closest by vector, and each later chunk is a little further away.
const tilted = (i: number) => {
  const v = Array(EMBEDDING_DIMENSIONS).fill(0) as number[];
  const tilt = i / 200;
  v[0] = Math.sqrt(1 - tilt * tilt);
  v[1] = tilt;
  return v;
};
const embedder = { embed: async () => [tilted(0)] };

async function documentWith(count: number) {
  const { id } = await insertDocument(sql);
  for (let i = 0; i < count; i++) {
    await sql`insert into chunks (id, document_id, ordinal, section_path, page_start, page_end, content, token_estimate, embedding)
              values (${randomUUID()}, ${id}, ${i}, ${["Sec"]}::text[], 1, 1, ${`chunk ${i}`}, 5, ${toVector(tilted(i))}::vector)`;
  }
  return id;
}

test("the reranker sees the top 50 by vector and decides the final 8", async () => {
  const id = await documentWith(60);
  const seen: string[][] = [];
  const reversed: Reranker = {
    async rerank(_question, documents, topK) {
      seen.push(documents);
      return documents.map((_, i) => ({ index: documents.length - 1 - i, score: 1 - i / 100 })).slice(0, topK);
    },
  };

  const chunks = await retrieve({ sql, embedder, reranker: reversed }, id, "Question?");

  expect(seen[0]).toHaveLength(RETRIEVAL_POOL);
  expect(seen[0][0]).toBe("Sec\n\nchunk 0");
  expect(chunks).toHaveLength(TOP_K);
  expect(chunks[0].content).toBe("chunk 49");
  expect(chunks[0].rerankScore).toBe(1);
  expect(chunks[0].score).toBeGreaterThan(0);
});

test("a reranker failure falls back to vector order and is logged", async () => {
  const id = await documentWith(10);
  const broken: Reranker = {
    rerank: async () => {
      throw new Error("Voyage is down");
    },
  };
  const chunks = await retrieve({ sql, embedder, reranker: broken }, id, "Question?");

  expect(chunks.map((c) => c.content)).toEqual(Array.from({ length: TOP_K }, (_, i) => `chunk ${i}`));
  expect(chunks.every((c) => c.rerankScore === null)).toBe(true);
  expect(errorLog.mock.calls[0][0]).toContain("rerank_failed");
});

test("nonsense results from the reranker also fall back", async () => {
  const id = await documentWith(10);
  for (const hits of [[], [{ index: 999, score: 1 }]]) {
    const chunks = await retrieve({ sql, embedder, reranker: { rerank: async () => hits } }, id, "Question?");
    expect(chunks[0].content).toBe("chunk 0");
    expect(chunks[0].rerankScore).toBeNull();
  }
});

test("a document with no embedded chunks skips the reranker", async () => {
  const { id } = await insertDocument(sql);
  const rerank = vi.fn(async () => []);
  await expect(retrieve({ sql, embedder, reranker: { rerank } }, id, "Question?")).resolves.toEqual([]);
  expect(rerank).not.toHaveBeenCalled();
});

test("reranking is charged to the budget, and hitting the limit makes no call", async () => {
  const fake: Reranker = { rerank: vi.fn(async () => [{ index: 0, score: 1 }]) };
  await withRerankBudget(fake, sql, { monthlyUsd: 5, dailyUsd: 0.5 }).rerank("q".repeat(40), ["d".repeat(400)], 1);
  const [row] = await sql`select model, input_tokens, cost_usd::float8 as cost from usage_ledger`;
  expect(row).toMatchObject({ model: "rerank-3", input_tokens: 110 });
  expect(row.cost).toBeCloseTo(110 * 0.05e-6 * 1.5, 5);

  const broke = withRerankBudget(fake, sql, { monthlyUsd: 0, dailyUsd: 0 });
  await expect(broke.rerank("q", ["d"], 1)).rejects.toBeInstanceOf(BudgetExceededError);
  expect(fake.rerank).toHaveBeenCalledTimes(1);
});

test("at the spending limit, a question stops instead of falling back, with no model call", async () => {
  const id = await documentWith(3);
  const stream = vi.fn();
  const atLimit: Reranker = {
    rerank: async () => {
      throw new BudgetExceededError("day");
    },
  };
  const events: AnswerEvent[] = [];
  for await (const event of answerQuestion({ sql, embedder, reranker: atLimit, client: { stream } as never }, id, "Question?")) {
    events.push(event);
  }
  expect(events).toEqual([expect.objectContaining({ type: "error", code: "budget_exceeded" })]);
  expect(stream).not.toHaveBeenCalled();
});

test("only the final 8 reach Claude, and rerank scores are logged", async () => {
  const id = await documentWith(20);
  const requests: { messages: { content: { type: string; source?: string }[] }[] }[] = [];
  const message = { model: "m", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: "Answer", citations: null }] };
  const client = {
    stream(request: never) {
      requests.push(request);
      async function* events() {}
      return Object.assign(events(), { finalMessage: async () => message });
    },
  };
  const reranker: Reranker = { rerank: async (_q, documents, k) => documents.slice(0, k).map((_, index) => ({ index, score: 0.9 - index / 100 })) };

  for await (const _ of answerQuestion({ sql, embedder, reranker, client: client as never }, id, "Question?")) void _;

  expect(requests[0].messages[0].content.filter((block) => block.type === "search_result")).toHaveLength(TOP_K);
  const [log] = await sql`select retrieved from question_logs where document_id = ${id}`;
  const retrieved = log.retrieved as { rerankScore: number }[];
  expect(retrieved).toHaveLength(TOP_K);
  expect(retrieved[0].rerankScore).toBeCloseTo(0.9);
});

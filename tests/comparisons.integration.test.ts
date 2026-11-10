import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { handleAskComparison, handleCreateComparison, handleDeleteComparison, handleGetComparison, handleListComparisons, handleRetryComparison } from "@/lib/api/comparisons";
import type { ApiDeps } from "@/lib/api/deps";
import { handleDelete } from "@/lib/api/documents";
import { sessionCookie } from "@/lib/auth/session";
import { BOTH_SYSTEM_PROMPT, CHANGES_SYSTEM_PROMPT } from "@/lib/comparison/answer";
import { runAlignment } from "@/lib/comparison/run-alignment";
import { COMPARISON_DECLINE_MESSAGE, EMBEDDING_DIMENSIONS, NO_DIFFERENCES_MESSAGE, STALE_RUN_MS } from "@/lib/config";
import { toVector, type Sql } from "@/lib/db/client";
import { BudgetExceededError } from "@/lib/budget/budget";
import { freshDatabase } from "./helpers/db";

const SECRET = "test-secret";
let sql: Sql;
let deps: ApiDeps;
let tasks: (() => Promise<void>)[];
let requests: Anthropic.MessageCreateParamsNonStreaming[];
let replyContent: unknown[];

beforeAll(async () => {
  sql = await freshDatabase();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await sql`truncate documents cascade`;
  await sql`truncate usage_ledger`;
  tasks = [];
  requests = [];
  replyContent = [{ type: "text", text: "An answer", citations: null }];
  deps = {
    sql,
    accessCode: "code",
    sessionSecret: SECRET,
    secureCookies: true,
    embedder: { embed: async () => [unit()] },
    reranker: { rerank: async (_q, documents, k) => documents.slice(0, k).map((_, index) => ({ index, score: 1 - index / 100 })) },
    schedule: (task) => tasks.push(task),
    blob: { head: async () => null, read: async () => new Uint8Array(), del: async () => {} },
    answerClient: {
      stream(request) {
        requests.push(request);
        async function* events() {}
        const message = { model: "m", stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 10 }, content: replyContent };
        return Object.assign(events(), { finalMessage: async () => message as unknown as Anthropic.Message });
      },
    },
  };
});

const unit = (axis = 0) => {
  const v = Array(EMBEDDING_DIMENSIONS).fill(0) as number[];
  v[axis] = 1;
  return v;
};
const browser = () => {
  const ownerId = randomUUID();
  return { ownerId, cookie: sessionCookie(ownerId, SECRET, false).split(";")[0] };
};
const request = (cookie: string | undefined, body?: unknown) =>
  new Request("http://test/x", {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

interface ChunkSeed {
  path: string[];
  content: string;
  page?: number;
  axis?: number;
}

async function document(ownerId: string, title: string, chunks: ChunkSeed[], state: "succeeded" | "running" = "succeeded") {
  const id = randomUUID();
  await sql`insert into documents (id, owner_id, title, blob_pathname, size_bytes) values (${id}, ${ownerId}, ${title}, ${`${ownerId}/${id}.pdf`}, 10)`;
  await sql`insert into ingestion_runs (id, document_id, attempt, stage, status) values (${randomUUID()}, ${id}, 1, ${state === "succeeded" ? "complete" : "embedding"}, ${state})`;
  for (const [ordinal, chunk] of chunks.entries()) {
    await sql`insert into chunks (id, document_id, ordinal, section_path, page_start, page_end, content, token_estimate, embedding)
              values (${randomUUID()}, ${id}, ${ordinal}, ${chunk.path}::text[], ${chunk.page ?? 1}, ${chunk.page ?? 1}, ${chunk.content}, 5, ${toVector(unit(chunk.axis ?? 0))}::vector)`;
  }
  return id;
}

async function link(cookie: string, base: string, target: string, relationship = "versions") {
  const response = await handleCreateComparison(request(cookie, { baseDocumentId: base, targetDocumentId: target, relationship }), deps);
  return { response, body: (await response.json()) as { id: string; status: string; sectionsChanged: number | null; base: { title: string } } };
}
const runScheduled = async () => {
  for (const task of tasks.splice(0)) await task();
};
const askEvents = async (cookie: string, id: string, body: unknown) => (await (await handleAskComparison(request(cookie, body), id, deps)).text()).trim().split("\n").map((line) => JSON.parse(line));

const OLD = [
  { path: ["Setup"], content: "Install the package." },
  { path: ["Network"], content: "The default port is 5432.\nConnections use TCP.", page: 4 },
  { path: ["Legacy"], content: "The old flag is supported.", page: 9, axis: 3 },
];
const NEW = [
  { path: ["Setup"], content: "Install the package." },
  { path: ["Network"], content: "The default port is 6000.\nConnections use TCP.", page: 5 },
  { path: ["Metrics"], content: "A new metrics endpoint exists.", page: 12, axis: 4 },
];

test("linking needs a session, and two different documents of yours that are ready", async () => {
  const a = browser();
  const other = browser();
  const one = await document(a.ownerId, "one.pdf", OLD);
  const two = await document(a.ownerId, "two.pdf", NEW);
  const theirs = await document(other.ownerId, "theirs.pdf", OLD);
  const busy = await document(a.ownerId, "busy.pdf", OLD, "running");

  expect((await handleCreateComparison(request(undefined, {}), deps)).status).toBe(401);
  expect((await link(a.cookie, one, one)).response.status).toBe(400);
  expect((await link(a.cookie, one, two, "nonsense")).response.status).toBe(400);
  expect((await link(a.cookie, one, theirs)).response.status).toBe(404);
  expect((await link(a.cookie, theirs, one)).response.status).toBe(404);
  expect((await link(a.cookie, one, busy)).response.status).toBe(409);
  expect((await sql`select id from comparisons`).length).toBe(0);
  expect(tasks).toHaveLength(0);
});

test("linking the same pair twice, in either order, returns the existing comparison and starts one job", async () => {
  const a = browser();
  const one = await document(a.ownerId, "one.pdf", OLD);
  const two = await document(a.ownerId, "two.pdf", NEW);
  const first = await link(a.cookie, one, two);
  const again = await link(a.cookie, one, two);
  const reversed = await link(a.cookie, two, one);
  expect([first.response.status, again.response.status, reversed.response.status]).toEqual([201, 200, 200]);
  expect(new Set([first.body.id, again.body.id, reversed.body.id]).size).toBe(1);
  expect(tasks).toHaveLength(1);
});

test("another browser can't see, delete, retry or ask about a comparison", async () => {
  const a = browser();
  const other = browser();
  const { body } = await link(a.cookie, await document(a.ownerId, "one.pdf", OLD), await document(a.ownerId, "two.pdf", NEW));
  await runScheduled();

  expect((await handleGetComparison(request(other.cookie), body.id, deps)).status).toBe(404);
  expect((await handleRetryComparison(request(other.cookie, {}), body.id, deps)).status).toBe(404);
  expect((await handleDeleteComparison(request(other.cookie), body.id, deps)).status).toBe(404);
  expect((await handleAskComparison(request(other.cookie, { mode: "both", question: "q" }), body.id, deps)).status).toBe(404);
  expect(await (await handleListComparisons(request(other.cookie), deps)).json()).toEqual({ comparisons: [] });
  expect(requests).toHaveLength(0);
});

test("alignment records what changed, and keeps text only for changed sections", async () => {
  const a = browser();
  const { body } = await link(a.cookie, await document(a.ownerId, "one.pdf", OLD), await document(a.ownerId, "two.pdf", NEW));
  expect(body.status).toBe("aligning");
  await runScheduled();

  const view = await (await handleGetComparison(request(a.cookie), body.id, deps)).json();
  expect(view).toMatchObject({ status: "ready", sectionsTotal: 4, sectionsChanged: 3 });

  const rows = await sql`select change, base_text, target_text, base_page_start, target_page_start from comparison_sections where comparison_id = ${body.id} order by ordinal`;
  expect(rows.map((r) => r.change).sort()).toEqual(["added", "modified", "removed", "unchanged"]);
  const unchanged = rows.find((r) => r.change === "unchanged")!;
  expect(unchanged.base_text).toBeNull();
  const modified = rows.find((r) => r.change === "modified")!;
  expect([modified.base_page_start, modified.target_page_start]).toEqual([4, 5]);
});

test("running alignment again replaces results, with no duplicates", async () => {
  const a = browser();
  const { body } = await link(a.cookie, await document(a.ownerId, "one.pdf", OLD), await document(a.ownerId, "two.pdf", NEW));
  await runScheduled();
  await runAlignment({ sql }, body.id);
  const [{ n }] = await sql`select count(*)::int as n from comparison_sections where comparison_id = ${body.id}`;
  expect(n).toBe(4);
});

test("a failed alignment records a safe message and can be retried once", async () => {
  const a = browser();
  const { body } = await link(a.cookie, await document(a.ownerId, "one.pdf", OLD), await document(a.ownerId, "two.pdf", NEW));
  const failing = { begin: () => Promise.reject(new Error("secret database detail")) };
  await runAlignment({ sql: new Proxy(sql, { get: (target, key) => (key === "begin" ? failing.begin : Reflect.get(target, key)) }) as Sql }, body.id);

  const failed = await (await handleGetComparison(request(a.cookie), body.id, deps)).json();
  expect(failed.status).toBe("failed");
  expect(failed.errorMessage).not.toContain("secret");

  tasks.splice(0);
  const responses = await Promise.all([handleRetryComparison(request(a.cookie, {}), body.id, deps), handleRetryComparison(request(a.cookie, {}), body.id, deps)]);
  expect(responses.map((r) => r.status).sort()).toEqual([202, 409]);
  await runScheduled();
  expect((await (await handleGetComparison(request(a.cookie), body.id, deps)).json()).status).toBe("ready");
});

test("an alignment that went quiet shows as failed and can be retried", async () => {
  const a = browser();
  const { body } = await link(a.cookie, await document(a.ownerId, "one.pdf", OLD), await document(a.ownerId, "two.pdf", NEW));
  tasks.splice(0);
  await sql`update comparisons set heartbeat_at = now() - (${STALE_RUN_MS + 60_000} * interval '1 millisecond') where id = ${body.id}`;
  expect((await (await handleGetComparison(request(a.cookie), body.id, deps)).json()).status).toBe("failed");
  expect((await handleRetryComparison(request(a.cookie, {}), body.id, deps)).status).toBe(202);
});

test("deleting a linked document removes its comparison", async () => {
  const a = browser();
  const one = await document(a.ownerId, "one.pdf", OLD);
  const { body } = await link(a.cookie, one, await document(a.ownerId, "two.pdf", NEW));
  await runScheduled();
  expect((await handleDelete(request(a.cookie), one, deps)).status).toBe(204);
  expect((await sql`select id from comparisons where id = ${body.id}`).length).toBe(0);
  expect((await sql`select id from comparison_sections where comparison_id = ${body.id}`).length).toBe(0);
});

test("single-document question logs still work next to comparison logs", async () => {
  const a = browser();
  const one = await document(a.ownerId, "one.pdf", OLD);
  await expect(sql`insert into question_logs (id, question, retrieved, model, latency_ms) values (${randomUUID()}, 'q', '[]'::jsonb, 'm', 1)`).rejects.toThrow(/question_logs_one_subject/);
  await sql`insert into question_logs (id, document_id, question, retrieved, model, latency_ms) values (${randomUUID()}, ${one}, 'q', '[]'::jsonb, 'm', 1)`;
});

test("Ask about both sends passages from each document, labeled, and logs the comparison", async () => {
  const a = browser();
  const { body } = await link(a.cookie, await document(a.ownerId, "old.pdf", OLD), await document(a.ownerId, "new.pdf", NEW));
  const events = await askEvents(a.cookie, body.id, { mode: "both", question: "What is the default port?" });

  expect(events.at(-1).type).toBe("done");
  const request0 = requests[0];
  expect(request0.system).toBe(BOTH_SYSTEM_PROMPT);
  const content = request0.messages[0].content as { type: string; title?: string; text?: string }[];
  const titles = content.filter((b) => b.type === "search_result").map((b) => b.title!);
  expect(titles.some((t) => t.startsWith("old.pdf (older version)"))).toBe(true);
  expect(titles.some((t) => t.startsWith("new.pdf (newer version)"))).toBe(true);
  expect(JSON.stringify(request0.system)).not.toContain("5432");

  const [log] = await sql`select comparison_id, document_id, retrieved from question_logs`;
  expect(log.comparison_id).toBe(body.id);
  expect(log.document_id).toBeNull();
  expect(new Set((log.retrieved as { documentId: string }[]).map((r) => r.documentId)).size).toBe(2);
});

test("the comparison decline sentence is recognized as a decline", async () => {
  const a = browser();
  const { body } = await link(a.cookie, await document(a.ownerId, "old.pdf", OLD), await document(a.ownerId, "new.pdf", NEW));
  replyContent = [{ type: "text", text: COMPARISON_DECLINE_MESSAGE, citations: null }];
  const events = await askEvents(a.cookie, body.id, { mode: "both", question: "Sourdough?" });
  expect(JSON.stringify(requests[0].system)).toContain(COMPARISON_DECLINE_MESSAGE);
  expect(events.at(-1).result).toMatchObject({ declined: true, citationCoverage: null });
});

test("a topic with passages from only one document is labeled for the model", async () => {
  const a = browser();
  const { body } = await link(a.cookie, await document(a.ownerId, "old.pdf", OLD), await document(a.ownerId, "empty.pdf", []));
  await askEvents(a.cookie, body.id, { mode: "both", question: "What is the port?" });
  const content = requests[0].messages[0].content as { type: string; text?: string }[];
  expect(content.at(-1)?.text).toContain("No passages were found in empty.pdf.");
});

test("citations say which document they came from", async () => {
  const a = browser();
  const base = await document(a.ownerId, "old.pdf", OLD);
  const { body } = await link(a.cookie, base, await document(a.ownerId, "new.pdf", NEW));
  const [chunk] = await sql`select id from chunks where document_id = ${base} and content like '%5432%'`;
  replyContent = [{ type: "text", text: "The older one says 5432.", citations: [{ type: "search_result_location", source: chunk.id, title: "t", cited_text: "The default port is 5432.", search_result_index: 0, start_block_index: 0, end_block_index: 1 }] }];
  const events = await askEvents(a.cookie, body.id, { mode: "both", question: "Port?" });
  expect(events.at(-1).result.citations[0]).toMatchObject({ documentId: base, documentTitle: "old.pdf", pageStart: 4 });
});

test("search failing on one document gives an error, not a one-sided answer", async () => {
  const a = browser();
  const { body } = await link(a.cookie, await document(a.ownerId, "old.pdf", OLD), await document(a.ownerId, "new.pdf", NEW));
  let calls = 0;
  deps.embedder = {
    embed: async () => {
      if (++calls === 2) throw new Error("secret upstream detail");
      return [unit()];
    },
  };
  const events = await askEvents(a.cookie, body.id, { mode: "both", question: "Port?" });
  expect(events.at(-1)).toMatchObject({ type: "error", code: "answer_failed" });
  expect(JSON.stringify(events)).not.toContain("secret");
  expect(requests).toHaveLength(0);
});

test("the spending limit stops a comparison question before any model call", async () => {
  const a = browser();
  const { body } = await link(a.cookie, await document(a.ownerId, "old.pdf", OLD), await document(a.ownerId, "new.pdf", NEW));
  deps.reranker = {
    rerank: async () => {
      throw new BudgetExceededError("day");
    },
  };
  const events = await askEvents(a.cookie, body.id, { mode: "both", question: "Port?" });
  expect(events).toEqual([expect.objectContaining({ type: "error", code: "budget_exceeded" })]);
  expect(requests).toHaveLength(0);
});

test("bad requests make no paid call", async () => {
  const a = browser();
  const { body } = await link(a.cookie, await document(a.ownerId, "old.pdf", OLD), await document(a.ownerId, "new.pdf", NEW));
  const embed = vi.fn(async () => [unit()]);
  deps.embedder = { embed };
  const status = async (b: unknown) => (await handleAskComparison(request(a.cookie, b), body.id, deps)).status;
  expect(await status({ mode: "nonsense", question: "q" })).toBe(400);
  expect(await status({ mode: "both", question: " " })).toBe(400);
  expect(await status({ mode: "both", question: "x".repeat(2001) })).toBe(400);
  expect(await status({ mode: "changes" })).toBe(409);
  expect(embed).not.toHaveBeenCalled();
});

test("What changed sends only changed text, marked by side", async () => {
  const a = browser();
  const { body } = await link(a.cookie, await document(a.ownerId, "old.pdf", OLD), await document(a.ownerId, "new.pdf", NEW));
  await runScheduled();
  const events = await askEvents(a.cookie, body.id, { mode: "changes" });

  expect(requests[0].system).toBe(CHANGES_SYSTEM_PROMPT);
  const sent = JSON.stringify(requests[0].messages);
  expect(sent).toContain("The default port is 5432.");
  expect(sent).toContain("The default port is 6000.");
  expect(sent).not.toContain("Connections use TCP.");
  expect(sent).not.toContain("Install the package.");
  expect(sent).toContain("removed");
  expect(sent).toContain("added");
  expect(events.at(-1).result).toMatchObject({ sectionsChanged: 3, sectionsCovered: 3 });
});

test("identical documents report no differences without a model call", async () => {
  const a = browser();
  const { body } = await link(a.cookie, await document(a.ownerId, "one.pdf", OLD), await document(a.ownerId, "copy.pdf", OLD));
  await runScheduled();
  const events = await askEvents(a.cookie, body.id, { mode: "changes" });
  expect(events.at(-1).result).toMatchObject({ answer: NO_DIFFERENCES_MESSAGE, sectionsChanged: 0, citations: [] });
  expect(requests).toHaveLength(0);
});

test("with many changes, the reranker picks 12 and the answer reports the total", async () => {
  const a = browser();
  const many = Array.from({ length: 20 }, (_, i) => ({ path: [`Section ${"abcdefghijklmnopqrst"[i]}`], content: `old ${i}` }));
  const changed = many.map((chunk, i) => ({ ...chunk, content: `new ${i}` }));
  const { body } = await link(a.cookie, await document(a.ownerId, "old.pdf", many), await document(a.ownerId, "new.pdf", changed));
  await runScheduled();
  const events = await askEvents(a.cookie, body.id, { mode: "changes", question: "Anything about section q?" });
  expect(events.at(-1).result).toMatchObject({ sectionsChanged: 20, sectionsCovered: 12 });
  expect((requests[0].messages[0].content as { type: string }[]).filter((b) => b.type === "search_result")).toHaveLength(24);
});

test("a reranker failure in What changed falls back to the first 12", async () => {
  const a = browser();
  const many = Array.from({ length: 15 }, (_, i) => ({ path: [`Section ${"abcdefghijklmno"[i]}`], content: `old ${i}` }));
  const changed = many.map((chunk, i) => ({ ...chunk, content: `new ${i}` }));
  const { body } = await link(a.cookie, await document(a.ownerId, "old.pdf", many), await document(a.ownerId, "new.pdf", changed));
  await runScheduled();
  deps.reranker = {
    rerank: async () => {
      throw new Error("down");
    },
  };
  const events = await askEvents(a.cookie, body.id, { mode: "changes" });
  expect(events.at(-1).result).toMatchObject({ sectionsChanged: 15, sectionsCovered: 12 });
});

test("a very long changed section is truncated, and the budget is charged for what's sent", async () => {
  const a = browser();
  const long = "x".repeat(40_000);
  const { body } = await link(a.cookie, await document(a.ownerId, "old.pdf", [{ path: ["A"], content: `${long}a` }]), await document(a.ownerId, "new.pdf", [{ path: ["A"], content: `${long}b` }]));
  await runScheduled();
  await askEvents(a.cookie, body.id, { mode: "changes" });
  expect(JSON.stringify(requests[0].messages)).toContain("[Truncated]");
  const [{ n }] = await sql`select count(*)::int as n from usage_ledger where provider = 'anthropic'`;
  expect(n).toBe(1);
});

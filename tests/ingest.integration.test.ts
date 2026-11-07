import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { STALE_RUN_MS } from "@/lib/config";
import type { Sql } from "@/lib/db/client";
import { withRetries } from "@/lib/embedding/voyage";
import { runIngestion } from "@/lib/ingest/pipeline";
import { AlreadyReadyError, claimRun, documentState, RunActiveError, toRun, type Run } from "@/lib/ingest/runs";
import { freshDatabase, insertDocument } from "./helpers/db";
import { attentionPdf, blankPdf, FakeEmbedder } from "./helpers/fakes";

let sql: Sql;
beforeAll(async () => {
  sql = await freshDatabase();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterAll(async () => {
  await sql.end();
});

const latestRun = async (id: string) => {
  const [row] = await sql`select * from ingestion_runs where document_id = ${id} order by attempt desc limit 1`;
  return toRun(row);
};
const counts = async (id: string) => {
  const [row] = await sql`select count(*)::int as total, count(embedding)::int as embedded from chunks where document_id = ${id}`;
  return row as unknown as { total: number; embedded: number };
};
const ingest = async (id: string, embedder: FakeEmbedder, extra: object = {}) => {
  const run = await claimRun(sql, id);
  await runIngestion({ sql, embedder, readPdf: async () => attentionPdf(), ...extra }, id, run);
  return run;
};

test("a clean run reaches ready with every chunk embedded", async () => {
  const { id } = await insertDocument(sql);
  const embedder = new FakeEmbedder();
  await ingest(id, embedder);

  const run = await latestRun(id);
  const { total, embedded } = await counts(id);
  expect(documentState(run)).toBe("ready");
  expect(total).toBeGreaterThan(20);
  expect(embedded).toBe(total);
  expect(run.chunksEmbedded).toBe(total);
  const [doc] = await sql`select page_count from documents where id = ${id}`;
  expect(doc.page_count).toBe(15);
});

test("a failed batch records where it failed, and resume embeds only the rest", async () => {
  const { id } = await insertDocument(sql);
  const embedder = new FakeEmbedder();
  embedder.failOnCall = 3;
  await ingest(id, embedder, { batchTexts: 5 });

  const failed = await latestRun(id);
  expect(documentState(failed)).toBe("failed");
  expect(failed.stage).toBe("embedding");
  expect(failed.errorMessage).toContain("simulated Voyage 500");
  expect(failed.chunksEmbedded).toBe(10);
  const before = await counts(id);
  expect(before.embedded).toBe(10);

  const resume = new FakeEmbedder();
  const readPdf = vi.fn(async () => attentionPdf());
  const run = await claimRun(sql, id);
  expect(run.attempt).toBe(2);
  await runIngestion({ sql, embedder: resume, readPdf, batchTexts: 5 }, id, run);

  expect(readPdf).not.toHaveBeenCalled();
  expect(resume.embedded).toHaveLength(before.total - 10);
  expect(new Set([...embedder.embedded, ...resume.embedded]).size).toBe(before.total);
  expect(documentState(await latestRun(id))).toBe("ready");
  expect((await counts(id)).embedded).toBe(before.total);
});

test("killing a run mid-embedding loses nothing and embeds no chunk twice", async () => {
  const { id } = await insertDocument(sql);
  const seen: string[] = [];
  let calls = 0;
  // The third batch never returns, like a function killed mid-request: no failure gets recorded.
  const dying = {
    embed(batch: string[]) {
      if (++calls === 3) return new Promise<number[][]>(() => {});
      seen.push(...batch);
      return new FakeEmbedder().embed(batch);
    },
  };
  const run = await claimRun(sql, id);
  void runIngestion({ sql, embedder: dying, readPdf: async () => attentionPdf(), batchTexts: 5 }, id, run);
  await vi.waitFor(async () => expect(calls).toBe(3), { timeout: 30_000 });
  await vi.waitFor(async () => expect((await counts(id)).embedded).toBe(10));

  const dead = await latestRun(id);
  expect(dead.status).toBe("running");
  expect(documentState(dead)).toBe("embedding");
  await sql`update ingestion_runs set heartbeat_at = now() - interval '6 minutes' where id = ${run.id}`;
  expect(documentState(await latestRun(id))).toBe("stalled");

  const resume = new FakeEmbedder();
  const next = await claimRun(sql, id);
  const [old] = await sql`select status, error_code, error_message from ingestion_runs where id = ${run.id}`;
  expect(old).toMatchObject({ status: "failed", error_code: "stalled", error_message: "Run stopped responding during embedding" });
  await runIngestion({ sql, embedder: resume, readPdf: async () => attentionPdf(), batchTexts: 5 }, id, next);

  const { total, embedded } = await counts(id);
  expect(embedded).toBe(total);
  expect(seen.length + resume.embedded.length).toBe(total);
  expect(new Set([...seen, ...resume.embedded]).size).toBe(total);
});

test("a second resume during a live run is rejected", async () => {
  const { id } = await insertDocument(sql);
  await claimRun(sql, id);
  await expect(claimRun(sql, id)).rejects.toBeInstanceOf(RunActiveError);
});

test("two resumes at the same moment produce one run", async () => {
  const { id } = await insertDocument(sql);
  const results = await Promise.allSettled([claimRun(sql, id), claimRun(sql, id), claimRun(sql, id)]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const [{ n }] = await sql`select count(*)::int as n from ingestion_runs where document_id = ${id}`;
  expect(n).toBe(1);
});

test("a run with a fresh heartbeat isn't stalled, and one past the limit is", () => {
  const now = new Date();
  const run = (ageMs: number) => ({ status: "running", stage: "embedding", heartbeatAt: new Date(now.getTime() - ageMs) }) as Run;
  expect(documentState(run(STALE_RUN_MS - 1000), now)).toBe("embedding");
  expect(documentState(run(STALE_RUN_MS + 1000), now)).toBe("stalled");
  expect(documentState(null, now)).toBe("uploaded");
});

test("a ready document can't be resumed", async () => {
  const { id } = await insertDocument(sql);
  await ingest(id, new FakeEmbedder());
  await expect(claimRun(sql, id)).rejects.toBeInstanceOf(AlreadyReadyError);
});

test("the time budget stops between batches and keeps progress", async () => {
  const { id } = await insertDocument(sql);
  let clock = 0;
  const embedder = new FakeEmbedder();
  await ingest(id, embedder, { now: () => (clock += 1000), budgetMs: 2500, batchTexts: 5 });

  const run = await latestRun(id);
  expect(run.errorCode).toBe("time_limit");
  expect(run.stage).toBe("embedding");
  expect(embedder.calls).toBe(2);
  expect(run.chunksEmbedded).toBe(10);
  const resume = new FakeEmbedder();
  await runIngestion({ sql, embedder: resume, readPdf: async () => attentionPdf() }, id, await claimRun(sql, id));
  expect(documentState(await latestRun(id))).toBe("ready");
});

test("a file that isn't a PDF fails with invalid_pdf at the extracting stage", async () => {
  const { id } = await insertDocument(sql);
  await ingest(id, new FakeEmbedder(), { readPdf: async () => new TextEncoder().encode("not a pdf") });
  const run = await latestRun(id);
  expect([run.errorCode, run.stage]).toEqual(["invalid_pdf", "extracting"]);
});

test("a PDF with no text fails with no_text", async () => {
  const { id } = await insertDocument(sql);
  await ingest(id, new FakeEmbedder(), { readPdf: async () => blankPdf() });
  expect((await latestRun(id)).errorCode).toBe("no_text");
});

test("embedding retries transient errors, then gives up with a clear code", async () => {
  const sleep = vi.fn(async () => {});
  let calls = 0;
  const flaky = withRetries(async (texts) => {
    if (++calls < 3) throw Object.assign(new Error("rate limited"), { statusCode: 429 });
    return texts.map(() => [1]);
  }, sleep);
  await expect(flaky.embed(["a"], "document")).resolves.toEqual([[1]]);
  expect(calls).toBe(3);

  const denied = withRetries(async () => {
    throw Object.assign(new Error("bad key"), { statusCode: 401 });
  }, sleep);
  await expect(denied.embed(["a"], "document")).rejects.toMatchObject({ code: "embedding_failed" });
});

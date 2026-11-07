import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { handleAccess, handleSession } from "@/lib/api/access";
import { handleAsk } from "@/lib/api/ask";
import type { ApiDeps } from "@/lib/api/deps";
import { authorizeUpload, handleDelete, handleGet, handleList, handleRegister, handleResume, UploadRefused } from "@/lib/api/documents";
import { MAX_TOTAL_BYTES } from "@/lib/config";
import { toVector, type Sql } from "@/lib/db/client";
import { freshDatabase } from "./helpers/db";
import { attentionPdf, FakeEmbedder, unitVector } from "./helpers/fakes";

let sql: Sql;
let deps: ApiDeps;
let blobs: Map<string, { size: number; contentType: string }>;
let tasks: (() => Promise<void>)[];
let embedder: FakeEmbedder;
let modelCalls: number;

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
  blobs = new Map();
  tasks = [];
  modelCalls = 0;
  embedder = new FakeEmbedder();
  deps = {
    sql,
    accessCode: "open-sesame",
    sessionSecret: "test-secret",
    secureCookies: true,
    embedder,
    reranker: { rerank: async (_q, documents, k) => documents.slice(0, k).map((_, index) => ({ index, score: 1 - index / 100 })) },
    schedule: (task) => tasks.push(task),
    blob: {
      head: async (pathname) => blobs.get(pathname) ?? null,
      read: async () => attentionPdf(),
      del: async (pathname) => {
        blobs.delete(pathname);
      },
    },
    answerClient: {
      stream() {
        modelCalls++;
        async function* events() {
          yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } } as Anthropic.MessageStreamEvent;
        }
        const message = { model: "m", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: "Hello", citations: null }] };
        return Object.assign(events(), { finalMessage: async () => message as unknown as Anthropic.Message });
      },
    },
  };
});

const request = (path: string, init: { method?: string; cookie?: string; body?: unknown } = {}) =>
  new Request(`http://test${path}`, {
    method: init.method ?? "GET",
    headers: { ...(init.cookie ? { cookie: init.cookie } : {}), "content-type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

async function signIn(cookie?: string) {
  const response = await handleAccess(request("/api/access", { method: "POST", cookie, body: { code: "open-sesame" } }), deps);
  expect(response.status).toBe(200);
  const { ownerId } = await response.json();
  return { ownerId: ownerId as string, cookie: response.headers.get("set-cookie")!.split(";")[0] };
}

async function upload(session: { ownerId: string; cookie: string }) {
  const id = randomUUID();
  const pathname = `${session.ownerId}/${id}.pdf`;
  blobs.set(pathname, { size: 1000, contentType: "application/pdf" });
  const response = await handleRegister(request("/api/documents", { method: "POST", cookie: session.cookie, body: { id, pathname, title: "Paper" } }), deps);
  return { id, pathname, response };
}

async function runScheduled() {
  const pending = tasks.splice(0);
  await Promise.all(pending.map((task) => task()));
}

test("a wrong access code is rejected and sets no cookie", async () => {
  const response = await handleAccess(request("/api/access", { method: "POST", body: { code: "nope" } }), deps);
  expect(response.status).toBe(401);
  expect(response.headers.get("set-cookie")).toBeNull();
});

test("an unset access code can't be matched by an empty one", async () => {
  const response = await handleAccess(request("/api/access", { method: "POST", body: { code: "" } }), { ...deps, accessCode: "" });
  expect(response.status).toBe(401);
});

test("the cookie is httpOnly and re-entering the code keeps the same owner", async () => {
  const first = await handleAccess(request("/api/access", { method: "POST", body: { code: "open-sesame" } }), deps);
  const header = first.headers.get("set-cookie")!;
  expect(header).toContain("HttpOnly");
  expect(header).toContain("Secure");
  const session = await signIn(header.split(";")[0]);
  expect(session.ownerId).toBe((await first.json()).ownerId);
});

test("a tampered cookie counts as no session", async () => {
  const { cookie } = await signIn();
  const forged = `session=${randomUUID()}.${cookie.split(".")[1]}`;
  expect((await handleList(request("/api/documents", { cookie: forged }), deps)).status).toBe(401);
  expect(await (await handleSession(request("/api/access", { cookie: forged }), deps)).json()).toEqual({ ownerId: null });
});

test("every route rejects a request with no session", async () => {
  const id = randomUUID();
  const responses = await Promise.all([
    handleList(request("/x"), deps),
    handleRegister(request("/x", { method: "POST", body: {} }), deps),
    handleGet(request("/x"), id, deps),
    handleResume(request("/x", { method: "POST" }), id, deps),
    handleDelete(request("/x", { method: "DELETE" }), id, deps),
    handleAsk(request("/x", { method: "POST", body: { question: "q" } }), id, deps),
  ]);
  expect(responses.map((r) => r.status)).toEqual([401, 401, 401, 401, 401, 401]);
});

test("registering a finished upload starts ingestion through to ready", async () => {
  const session = await signIn();
  const { id, response } = await upload(session);
  expect(response.status).toBe(201);
  expect((await response.json()).state).toBe("extracting");

  await runScheduled();
  const detail = await (await handleGet(request("/x", { cookie: session.cookie }), id, deps)).json();
  expect(detail.state).toBe("ready");
  expect(detail.pageCount).toBe(15);
  expect(detail.runs).toHaveLength(1);
  expect(detail.latestRun.chunksEmbedded).toBe(detail.latestRun.chunksTotal);
});

test("an upload that never finished returns 400 and creates nothing", async () => {
  const session = await signIn();
  const id = randomUUID();
  const response = await handleRegister(
    request("/x", { method: "POST", cookie: session.cookie, body: { id, pathname: `${session.ownerId}/${id}.pdf`, title: "T" } }),
    deps
  );
  expect(response.status).toBe(400);
  expect((await sql`select id from documents`).length).toBe(0);
});

test("registering another browser's path is forbidden", async () => {
  const a = await signIn();
  const b = await signIn();
  const id = randomUUID();
  const pathname = `${a.ownerId}/${id}.pdf`;
  blobs.set(pathname, { size: 10, contentType: "application/pdf" });
  const response = await handleRegister(request("/x", { method: "POST", cookie: b.cookie, body: { id, pathname, title: "T" } }), deps);
  expect(response.status).toBe(403);
});

test("the upload token only covers the caller's own folder", async () => {
  const a = await signIn();
  const b = await signIn();
  const id = randomUUID();
  const asA = request("/x", { cookie: a.cookie });
  await expect(authorizeUpload(asA, `${a.ownerId}/${id}.pdf`, deps)).resolves.toMatchObject({
    allowedContentTypes: ["application/pdf"],
    maximumSizeInBytes: 50 * 1024 * 1024,
  });
  await expect(authorizeUpload(asA, `${b.ownerId}/${id}.pdf`, deps)).rejects.toBeInstanceOf(UploadRefused);
  await expect(authorizeUpload(asA, `${a.ownerId}/../${id}.pdf`, deps)).rejects.toBeInstanceOf(UploadRefused);
  await expect(authorizeUpload(asA, `${a.ownerId}/notes.txt`, deps)).rejects.toBeInstanceOf(UploadRefused);
  await expect(authorizeUpload(request("/x"), `${a.ownerId}/${id}.pdf`, deps)).rejects.toBeInstanceOf(UploadRefused);
});

test("a wrong file type or oversize upload is rejected and removed from storage", async () => {
  const session = await signIn();
  for (const [meta, status] of [
    [{ size: 10, contentType: "text/plain" }, 415],
    [{ size: 51 * 1024 * 1024, contentType: "application/pdf" }, 413],
  ] as const) {
    const id = randomUUID();
    const pathname = `${session.ownerId}/${id}.pdf`;
    blobs.set(pathname, meta);
    const response = await handleRegister(request("/x", { method: "POST", cookie: session.cookie, body: { id, pathname, title: "T" } }), deps);
    expect(response.status).toBe(status);
    expect(blobs.has(pathname)).toBe(false);
  }
});

test("uploads are refused once total storage reaches the limit", async () => {
  const a = await signIn();
  const b = await signIn();
  await sql`insert into documents (id, owner_id, title, blob_pathname, size_bytes)
            values (${randomUUID()}, ${a.ownerId}, 'big', 'p', ${MAX_TOTAL_BYTES})`;
  const id = randomUUID();
  const pathname = `${b.ownerId}/${id}.pdf`;
  await expect(authorizeUpload(request("/x", { cookie: b.cookie }), pathname, deps)).rejects.toThrow(/full/);
  blobs.set(pathname, { size: 10, contentType: "application/pdf" });
  const response = await handleRegister(request("/x", { method: "POST", cookie: b.cookie, body: { id, pathname, title: "T" } }), deps);
  expect(response.status).toBe(507);
  expect(blobs.has(pathname)).toBe(false);
});

test("a second browser gets a 404 on every route, and the document survives", async () => {
  const owner = await signIn();
  const other = await signIn();
  const { id, pathname } = await upload(owner);
  await runScheduled();

  const cookie = other.cookie;
  expect((await handleGet(request("/x", { cookie }), id, deps)).status).toBe(404);
  expect((await handleResume(request("/x", { method: "POST", cookie }), id, deps)).status).toBe(404);
  expect((await handleDelete(request("/x", { method: "DELETE", cookie }), id, deps)).status).toBe(404);
  expect((await handleAsk(request("/x", { method: "POST", cookie, body: { question: "q" } }), id, deps)).status).toBe(404);
  expect((await (await handleList(request("/x", { cookie }), deps)).json()).documents).toEqual([]);

  expect(blobs.has(pathname)).toBe(true);
  expect((await (await handleList(request("/x", { cookie: owner.cookie }), deps)).json()).documents).toHaveLength(1);
  expect(modelCalls).toBe(0);
});

test("a malformed document ID is a 404, not a database error", async () => {
  const session = await signIn();
  expect((await handleGet(request("/x", { cookie: session.cookie }), "not-a-uuid", deps)).status).toBe(404);
});

test("resume is refused during a live run and allowed after a failure", async () => {
  const session = await signIn();
  const { id } = await upload(session);
  expect((await handleResume(request("/x", { method: "POST", cookie: session.cookie }), id, deps)).status).toBe(409);

  embedder.failOnCall = 1;
  await runScheduled();
  const failed = await (await handleGet(request("/x", { cookie: session.cookie }), id, deps)).json();
  expect(failed.state).toBe("failed");

  const resumed = await handleResume(request("/x", { method: "POST", cookie: session.cookie }), id, deps);
  expect(resumed.status).toBe(202);
  await runScheduled();
  const detail = await (await handleGet(request("/x", { cookie: session.cookie }), id, deps)).json();
  expect(detail.state).toBe("ready");
  expect(detail.runs.map((r: { status: string }) => r.status)).toEqual(["succeeded", "failed"]);

  const again = await handleResume(request("/x", { method: "POST", cookie: session.cookie }), id, deps);
  expect(again.status).toBe(409);
});

test("delete removes the PDF and every row, but waits for a live run", async () => {
  const session = await signIn();
  const { id, pathname } = await upload(session);
  expect((await handleDelete(request("/x", { method: "DELETE", cookie: session.cookie }), id, deps)).status).toBe(409);

  await runScheduled();
  expect((await handleDelete(request("/x", { method: "DELETE", cookie: session.cookie }), id, deps)).status).toBe(204);
  expect(blobs.has(pathname)).toBe(false);
  expect((await sql`select id from documents where id = ${id}`).length).toBe(0);
  expect((await sql`select id from chunks where document_id = ${id}`).length).toBe(0);
});

test("a failed PDF delete keeps the document so it can be retried", async () => {
  const session = await signIn();
  const { id } = await upload(session);
  await runScheduled();
  const failing = { ...deps, blob: { ...deps.blob, del: async () => Promise.reject(new Error("down")) } };
  expect((await handleDelete(request("/x", { method: "DELETE", cookie: session.cookie }), id, failing)).status).toBe(502);
  expect((await sql`select id from documents where id = ${id}`).length).toBe(1);
});

test("bad questions and unready documents make no paid call", async () => {
  const session = await signIn();
  const { id } = await upload(session);
  const ask = (question: unknown) => handleAsk(request("/x", { method: "POST", cookie: session.cookie, body: { question } }), id, deps);
  const before = embedder.calls;

  expect((await ask("")).status).toBe(400);
  expect((await ask("   ")).status).toBe(400);
  expect((await ask(123)).status).toBe(400);
  expect((await ask("x".repeat(2001))).status).toBe(400);
  expect((await ask("A fine question")).status).toBe(409);
  expect(embedder.calls).toBe(before);
  expect(modelCalls).toBe(0);
});

test("a good question streams text and a final result as NDJSON", async () => {
  const session = await signIn();
  const { id } = await upload(session);
  await runScheduled();
  await sql`update chunks set embedding = ${toVector(unitVector(1))}::vector where document_id = ${id}`;

  const response = await handleAsk(request("/x", { method: "POST", cookie: session.cookie, body: { question: "What is this?" } }), id, deps);
  expect(response.headers.get("content-type")).toBe("application/x-ndjson");
  const events = (await response.text()).trim().split("\n").map((l) => JSON.parse(l));
  expect(events[0]).toEqual({ type: "text", text: "Hello" });
  expect(events.at(-1).type).toBe("done");
  expect(events.at(-1).result.retrieved).toHaveLength(8);
});

test("a failure while answering reaches the browser as an error event, without details", async () => {
  const session = await signIn();
  const { id } = await upload(session);
  await runScheduled();
  const broken = {
    ...deps,
    answerClient: {
      stream() {
        throw new Error("secret upstream detail");
      },
    },
  };
  const response = await handleAsk(request("/x", { method: "POST", cookie: session.cookie, body: { question: "q" } }), id, broken);
  const text = await response.text();
  expect(JSON.parse(text.trim())).toMatchObject({ type: "error", code: "answer_failed" });
  expect(text).not.toContain("secret");
});

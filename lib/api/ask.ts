import { answerQuestion } from "@/lib/answer/generate";
import { readOwner } from "@/lib/auth/session";
import { MAX_QUESTION_CHARS } from "@/lib/config";
import { documentState } from "@/lib/ingest/runs";
import { apiError, notFound, readJson, unauthorized, type ApiDeps } from "./deps";
import { findOwned, latestRun } from "./documents";

export async function handleAsk(request: Request, id: string, deps: ApiDeps): Promise<Response> {
  const ownerId = readOwner(request, deps.sessionSecret);
  if (!ownerId) return unauthorized();
  if (!(await findOwned(deps.sql, id, ownerId))) return notFound();

  const body = await readJson(request);
  const question = typeof body?.question === "string" ? body.question.trim() : "";
  if (!question) return apiError("bad_request", "Enter a question.", 400);
  if (question.length > MAX_QUESTION_CHARS) return apiError("too_long", `Questions can be up to ${MAX_QUESTION_CHARS} characters.`, 400);
  if (documentState(await latestRun(deps.sql, id)) !== "ready") return apiError("not_ready", "This document isn't ready yet.", 409);

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: unknown) => controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      try {
        for await (const event of answerQuestion({ sql: deps.sql, embedder: deps.embedder, reranker: deps.reranker, client: deps.answerClient }, id, question)) {
          send(event);
        }
      } catch (error) {
        console.error(JSON.stringify({ event: "answer_failed", documentId: id, message: (error as Error).message }));
        send({ type: "error", code: "answer_failed", message: "Something went wrong while answering. Please try again." });
      }
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
}

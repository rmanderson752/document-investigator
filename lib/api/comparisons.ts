import { readOwner, UUID } from "@/lib/auth/session";
import { answerComparison, DEFAULT_CHANGES_QUESTION, type ComparisonMode } from "@/lib/comparison/answer";
import { claimAlignmentRetry, createComparison, getOwnedComparison, listComparisons, type ComparisonRelationship } from "@/lib/comparison/comparisons";
import { runAlignment } from "@/lib/comparison/run-alignment";
import { MAX_QUESTION_CHARS } from "@/lib/config";
import { documentState } from "@/lib/ingest/runs";
import { apiError, json, notFound, readJson, unauthorized, type ApiDeps } from "./deps";
import { findOwned, latestRun } from "./documents";

const RELATIONSHIPS: ComparisonRelationship[] = ["versions", "separate"];
const MODES: ComparisonMode[] = ["both", "changes"];

const notFoundComparison = () => apiError("not_found", "Comparison not found.", 404);

export async function handleCreateComparison(request: Request, deps: ApiDeps): Promise<Response> {
  const ownerId = readOwner(request, deps.sessionSecret);
  if (!ownerId) return unauthorized();

  const body = await readJson(request);
  const baseDocumentId = typeof body?.baseDocumentId === "string" ? body.baseDocumentId : "";
  const targetDocumentId = typeof body?.targetDocumentId === "string" ? body.targetDocumentId : "";
  const relationship = body?.relationship as ComparisonRelationship;
  if (!UUID.test(baseDocumentId) || !UUID.test(targetDocumentId) || !RELATIONSHIPS.includes(relationship)) {
    return apiError("bad_request", "Choose two documents and how they're related.", 400);
  }
  if (baseDocumentId === targetDocumentId) return apiError("same_document", "Choose two different documents.", 400);

  for (const id of [baseDocumentId, targetDocumentId]) {
    if (!(await findOwned(deps.sql, id, ownerId))) return notFound();
    if (documentState(await latestRun(deps.sql, id)) !== "ready") return apiError("not_ready", "Both documents need to be ready first.", 409);
  }

  const { comparison, created } = await createComparison(deps.sql, ownerId, { baseDocumentId, targetDocumentId, relationship });
  if (created) deps.schedule(() => runAlignment({ sql: deps.sql }, comparison.id));
  return json(comparison, created ? 201 : 200);
}

export async function handleListComparisons(request: Request, deps: ApiDeps): Promise<Response> {
  const ownerId = readOwner(request, deps.sessionSecret);
  if (!ownerId) return unauthorized();
  return json({ comparisons: await listComparisons(deps.sql, ownerId) });
}

export async function handleGetComparison(request: Request, id: string, deps: ApiDeps): Promise<Response> {
  const ownerId = readOwner(request, deps.sessionSecret);
  if (!ownerId) return unauthorized();
  const comparison = UUID.test(id) ? await getOwnedComparison(deps.sql, id, ownerId) : null;
  return comparison ? json(comparison) : notFoundComparison();
}

export async function handleDeleteComparison(request: Request, id: string, deps: ApiDeps): Promise<Response> {
  const ownerId = readOwner(request, deps.sessionSecret);
  if (!ownerId) return unauthorized();
  if (!UUID.test(id) || !(await getOwnedComparison(deps.sql, id, ownerId))) return notFoundComparison();
  await deps.sql`delete from comparisons where id = ${id} and owner_id = ${ownerId}`;
  return new Response(null, { status: 204 });
}

export async function handleRetryComparison(request: Request, id: string, deps: ApiDeps): Promise<Response> {
  const ownerId = readOwner(request, deps.sessionSecret);
  if (!ownerId) return unauthorized();
  if (!UUID.test(id) || !(await getOwnedComparison(deps.sql, id, ownerId))) return notFoundComparison();
  if (!(await claimAlignmentRetry(deps.sql, id))) return apiError("not_failed", "This comparison doesn't need a retry.", 409);
  deps.schedule(() => runAlignment({ sql: deps.sql }, id));
  return json(await getOwnedComparison(deps.sql, id, ownerId), 202);
}

export async function handleAskComparison(request: Request, id: string, deps: ApiDeps): Promise<Response> {
  const ownerId = readOwner(request, deps.sessionSecret);
  if (!ownerId) return unauthorized();
  const comparison = UUID.test(id) ? await getOwnedComparison(deps.sql, id, ownerId) : null;
  if (!comparison) return notFoundComparison();

  const body = await readJson(request);
  const mode = body?.mode as ComparisonMode;
  if (!MODES.includes(mode)) return apiError("bad_request", "Choose how to compare.", 400);
  const typed = typeof body?.question === "string" ? body.question.trim() : "";
  if (typed.length > MAX_QUESTION_CHARS) return apiError("too_long", `Questions can be up to ${MAX_QUESTION_CHARS} characters.`, 400);
  if (mode === "both" && !typed) return apiError("bad_request", "Enter a question.", 400);
  if (mode === "changes" && comparison.status !== "ready") return apiError("not_ready", "This comparison isn't ready yet.", 409);
  const question = typed || DEFAULT_CHANGES_QUESTION;

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: unknown) => controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      try {
        for await (const event of answerComparison({ sql: deps.sql, embedder: deps.embedder, reranker: deps.reranker, client: deps.answerClient }, comparison, question, mode)) {
          send(event);
        }
      } catch (error) {
        console.error(JSON.stringify({ event: "comparison_answer_failed", comparisonId: id, message: (error as Error).message.slice(0, 300) }));
        send({ type: "error", code: "answer_failed", message: "Something went wrong while answering. Please try again." });
      }
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
}

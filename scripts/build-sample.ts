import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { answerQuestion, type AnswerResult } from "@/lib/answer/generate";
import { answerComparison, type ComparisonMode } from "@/lib/comparison/answer";
import { getOwnedComparison } from "@/lib/comparison/comparisons";
import { runAlignment } from "@/lib/comparison/run-alignment";
import { ANSWER_MODEL } from "@/lib/config";
import { ensureDocument, ensureFile, EVAL_OWNER, evalContext, OUTPUT_DIR, requireEnv } from "../evals/setup";

// Builds the read-only sample shown to visitors without an access code, from real pipeline runs.
const CACHE_DIR = `${OUTPUT_DIR}/sample`;
const OUT = "app/components/sample-data.json";
const V1 = { id: "00000000-0000-4000-8000-000000000031", file: "test-pdfs/attention-versions/attention-v1.pdf", title: "attention-v1" };

const DOCUMENTS = [
  { sampleId: "sample-attention-v7", key: "v7", title: "Attention paper v7.pdf", file: "test-pdfs/attention.pdf" },
  { sampleId: "sample-attention-v1", key: "v1", title: "Attention paper v1.pdf", file: V1.file },
  { sampleId: "sample-postgresql-18", key: "postgres", title: "PostgreSQL 18 Manual.pdf", file: "test-pdfs/postgresql-18.pdf" },
] as const;

const QUESTIONS: { subject: "v7" | "postgres"; question: string }[] = [
  { subject: "v7", question: "How many attention heads does the Transformer use, and what size is each head?" },
  { subject: "v7", question: "Why does the model need positional encodings?" },
  { subject: "v7", question: "What BLEU score did the big Transformer reach on English-to-German translation?" },
  { subject: "v7", question: "What does the paper say about reinforcement learning from human feedback?" },
  { subject: "postgres", question: "What TCP port does the server listen on by default?" },
  { subject: "postgres", question: "What is PostgreSQL's default transaction isolation level?" },
  { subject: "postgres", question: "What triggers a checkpoint?" },
];

const COMPARISON_QUESTIONS: { mode: ComparisonMode; question: string }[] = [
  { mode: "changes", question: "" },
  { mode: "both", question: "How do the two versions describe the training hardware and how long training took?" },
];

requireEnv("ANTHROPIC_API_KEY");
mkdirSync(CACHE_DIR, { recursive: true });
const { sql, embedder, reranker } = evalContext();
const client = new Anthropic();
const deps = { sql, embedder, reranker, client: { stream: (r: Anthropic.MessageCreateParamsNonStreaming) => client.messages.stream(r) } };

const realIds = {
  v7: await ensureDocument(sql, embedder, "attention"),
  postgres: await ensureDocument(sql, embedder, "postgres"),
  v1: await ensureFile(sql, embedder, V1),
};
const sampleIdFor = new Map(DOCUMENTS.map((d) => [realIds[d.key], d.sampleId]));
const sampleTitleFor = new Map(DOCUMENTS.map((d) => [realIds[d.key], d.title]));

async function cached(key: string, run: () => AsyncGenerator<{ type: string; result?: AnswerResult; message?: string }>): Promise<AnswerResult> {
  const path = `${CACHE_DIR}/${createHash("sha256").update(key).digest("hex").slice(0, 16)}.json`;
  if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
  for await (const event of run()) {
    if (event.type === "error") throw new Error(`${key}: ${event.message}`);
    if (event.type === "done" && event.result) {
      writeFileSync(path, JSON.stringify(event.result, null, 2));
      return event.result;
    }
  }
  throw new Error(`${key}: no result`);
}

const toView = (result: AnswerResult) => ({
  segments: result.segments,
  citations: result.citations.map(({ documentId, documentTitle, ...citation }) => ({
    ...citation,
    ...(documentId ? { documentId: sampleIdFor.get(documentId) ?? documentId, documentTitle: sampleTitleFor.get(documentId) ?? documentTitle } : {}),
  })),
  declined: result.declined,
  citationCoverage: result.citationCoverage,
  ...(result.sectionsChanged !== undefined ? { sectionsChanged: result.sectionsChanged, sectionsCovered: result.sectionsCovered } : {}),
});

const examples = [];
for (const q of QUESTIONS) {
  const result = await cached(`doc:${q.subject}:${q.question}`, () => answerQuestion(deps, realIds[q.subject], q.question));
  examples.push({ subjectId: DOCUMENTS.find((d) => d.key === q.subject)!.sampleId, question: q.question, answer: toView(result) });
}

await sql`delete from comparisons where owner_id = ${EVAL_OWNER} and base_document_id = ${realIds.v1} and target_document_id = ${realIds.v7}`;
const comparisonId = randomUUID();
await sql`insert into comparisons (id, owner_id, base_document_id, target_document_id, relationship, status) values (${comparisonId}, ${EVAL_OWNER}, ${realIds.v1}, ${realIds.v7}, 'versions', 'aligning')`;
await runAlignment({ sql }, comparisonId);
const comparison = await getOwnedComparison(sql, comparisonId, EVAL_OWNER);
if (comparison?.status !== "ready") throw new Error("Alignment of v1 and v7 failed");

for (const q of COMPARISON_QUESTIONS) {
  const question = q.question || "What changed between these documents?";
  const result = await cached(`cmp:${q.mode}:${question}`, () => answerComparison(deps, comparison, question, q.mode));
  examples.push({ subjectId: "sample-comparison", mode: q.mode, question, answer: toView(result) });
}

const pageCounts = await sql`select id, page_count from documents where id = any(${Object.values(realIds)}::uuid[])`;
const pages = new Map(pageCounts.map((r) => [r.id as string, r.page_count as number | null]));
const sample = {
  recordedAt: new Date().toISOString().slice(0, 10),
  model: ANSWER_MODEL,
  documents: DOCUMENTS.map((d) => ({ id: d.sampleId, title: d.title, sizeBytes: statSync(d.file).size, pageCount: pages.get(realIds[d.key]) ?? null, state: "ready", latestRun: null })),
  comparisons: [
    {
      id: "sample-comparison",
      relationship: "versions",
      status: "ready",
      errorMessage: null,
      sectionsTotal: comparison.sectionsTotal,
      sectionsChanged: comparison.sectionsChanged,
      base: { id: "sample-attention-v1", title: DOCUMENTS[1].title },
      target: { id: "sample-attention-v7", title: DOCUMENTS[0].title },
    },
  ],
  examples,
};
writeFileSync(OUT, `${JSON.stringify(sample, null, 2)}\n`);
console.log(`Wrote ${OUT}: ${examples.length} examples, ${comparison.sectionsChanged} of ${comparison.sectionsTotal} sections changed between v1 and v7.`);
await sql.end();

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import type { AnswerResult } from "@/lib/answer/generate";
import { pathKey } from "@/lib/comparison/align";
import { answerComparison, type ComparisonMode } from "@/lib/comparison/answer";
import { getOwnedComparison } from "@/lib/comparison/comparisons";
import { runAlignment } from "@/lib/comparison/run-alignment";
import type { Sql } from "@/lib/db/client";
import { createEditedCopy, createStridedCopy, missingLabels, sourceChunks, type DocumentEdits, type StrideEdits } from "./fixtures/seeded-edits";
import { alignmentScores, claimsDifference, fmt, isDecline, mean, normalizeText, saysOneSided, saysTheyAgree, sideChecks, type GoldQuestion } from "./metrics";
import { ensureDocument, EVAL_OWNER, evalContext, loadGold, OUTPUT_DIR, requireEnv } from "./setup";

type Doc = GoldQuestion["doc"];
type Kind = "changed" | "agree" | "one-sided" | "absent";

interface GoldComparison {
  id: string;
  kind: Kind;
  goldId?: string;
  doc?: Doc;
  question?: string;
  passage?: string;
  facts?: string[];
  base?: string[];
  target?: string[];
}

type Side = ReturnType<typeof sideChecks>;
interface Row {
  id: string;
  kind: Kind;
  question: string;
  answer: string;
  base: Side;
  target: Side;
  declined: boolean;
  coverage: number | null;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  changes?: { answer: string; base: Side; target: Side; covered?: number; total?: number; inputTokens: number; outputTokens: number };
}

const ANSWERS_DIR = `${OUTPUT_DIR}/comparison-answers`;
const COPY_IDS: Record<Doc, { edited: string; strided: string; identical: string }> = {
  attention: { edited: "00000000-0000-4000-8000-000000000011", strided: "00000000-0000-4000-8000-000000000012", identical: "00000000-0000-4000-8000-000000000013" },
  postgres: { edited: "00000000-0000-4000-8000-000000000021", strided: "00000000-0000-4000-8000-000000000022", identical: "00000000-0000-4000-8000-000000000023" },
};
const STRIDES: Record<Doc, StrideEdits> = {
  attention: { modifyEvery: 5, removeEvery: 7, renameEvery: 9, renumberEvery: 11, added: 3 },
  postgres: { modifyEvery: 40, removeEvery: 97, renameEvery: 151, renumberEvery: 61, added: 20 },
};
const NO_EDITS: DocumentEdits = { replace: [], removeSections: [], removeChunksContaining: [] };

const runAnswers = process.argv.includes("--answers");
const fresh = process.argv.includes("--fresh");
const fixture: { edits: Record<Doc, DocumentEdits>; questions: GoldComparison[] } = JSON.parse(readFileSync("evals/gold/comparisons.json", "utf8"));
const gold = loadGold();
const { sql, embedder, reranker } = evalContext();
const sources: Record<Doc, string> = { attention: await ensureDocument(sql, embedder, "attention"), postgres: await ensureDocument(sql, embedder, "postgres") };

function resolve(item: GoldComparison) {
  const original = item.goldId ? gold.find((q) => q.id === item.goldId) : undefined;
  if (item.goldId && !original) throw new Error(`${item.id}: unknown gold question ${item.goldId}`);
  return {
    ...item,
    doc: (item.doc ?? original?.doc) as Doc,
    question: (item.question ?? original?.question) as string,
    passage: item.passage ?? original?.accepted?.[0]?.passage,
    facts: item.facts ?? original?.mustContain?.[0] ?? [],
  };
}
const questions = fixture.questions.map(resolve);

const problems: string[] = [];
for (const doc of ["attention", "postgres"] as Doc[]) {
  const chunks = await sourceChunks(sql, sources[doc]);
  problems.push(...missingLabels(chunks, fixture.edits[doc]).map((p) => `${doc} ${p}`));
  for (const q of questions.filter((item) => item.doc === doc && item.passage)) {
    if (!chunks.some((c) => normalizeText(c.content).includes(normalizeText(q.passage as string)))) problems.push(`${q.id}: passage not found: ${q.passage}`);
  }
}
if (problems.length > 0) {
  console.error(`Labels don't match the documents:\n${problems.join("\n")}`);
  process.exit(1);
}
console.log(`Labels checked: ${questions.length} questions against the source documents.`);

async function align(sqlClient: Sql, baseId: string, targetId: string, relationship: "versions" | "separate" = "versions") {
  await sqlClient`delete from comparisons where owner_id = ${EVAL_OWNER} and base_document_id = ${baseId} and target_document_id = ${targetId}`;
  const id = randomUUID();
  await sqlClient`insert into comparisons (id, owner_id, base_document_id, target_document_id, relationship, status) values (${id}, ${EVAL_OWNER}, ${baseId}, ${targetId}, ${relationship}, 'aligning')`;
  const started = Date.now();
  await runAlignment({ sql: sqlClient }, id);
  const ms = Date.now() - started;
  const [row] = await sqlClient`select status, sections_total, sections_changed from comparisons where id = ${id}`;
  if (row.status !== "ready") throw new Error(`Alignment failed for ${id}`);
  const rows = await sqlClient`select change, base_section_path, target_section_path from comparison_sections where comparison_id = ${id}`;
  const actual = rows.map((r) => ({ key: pathKey((r.change === "added" ? r.target_section_path : r.base_section_path) as string[]), change: r.change as string }));
  return { id, ms, total: row.sections_total as number, changed: row.sections_changed as number, actual };
}

const alignmentRows: string[] = [];
for (const doc of ["attention", "postgres"] as Doc[]) {
  const ids = COPY_IDS[doc];
  await createEditedCopy(sql, sources[doc], ids.identical, `${doc} identical copy`, NO_EDITS);
  const identical = await align(sql, sources[doc], ids.identical);
  alignmentRows.push(`| ${doc} | Identical copy | ${identical.total} | 0 | ${identical.changed} | ${identical.changed} | n/a | n/a | ${identical.ms} |`);

  const { expected, renamedOrRenumbered } = await createStridedCopy(sql, sources[doc], ids.strided, `${doc} strided copy`, STRIDES[doc]);
  const strided = await align(sql, sources[doc], ids.strided);
  const scores = alignmentScores(expected, strided.actual);
  alignmentRows.push(`| ${doc} | Seeded edits, ${renamedOrRenumbered} renames | ${strided.total} | ${scores.expected} | ${scores.flagged} | ${scores.falseFlags} | ${fmt(scores.precision)} | ${fmt(scores.recall)} | ${strided.ms} |`);
  const wrong = strided.actual.filter((r) => r.change !== "unchanged" && expected.get(r.key) !== r.change).slice(0, 5);
  if (wrong.length > 0) console.log(`${doc} wrong labels, first ${wrong.length}: ${JSON.stringify(wrong)}`);
}
await sql`delete from documents where id = any(${[COPY_IDS.attention.strided, COPY_IDS.attention.identical, COPY_IDS.postgres.strided, COPY_IDS.postgres.identical]}::uuid[])`;

let report = `# Comparison eval

Alignment makes no paid calls. Copies reuse their source embeddings, so vector matching sees identical vectors for renamed sections. This does not measure ALIGN_MIN_SIMILARITY against a real rewrite.

## Alignment

| Document | Pair | Sections | Expected flags | Flagged | False flags | Precision | Recall | Time (ms) |
|---|---|---|---|---|---|---|---|---|
${alignmentRows.join("\n")}
`;

if (runAnswers) {
  requireEnv("ANTHROPIC_API_KEY");
  mkdirSync(ANSWERS_DIR, { recursive: true });
  const anthropic = new Anthropic();
  const comparisons = {} as Record<Doc, string>;
  for (const doc of ["attention", "postgres"] as Doc[]) {
    await createEditedCopy(sql, sources[doc], COPY_IDS[doc].edited, `${doc} (edited copy)`, fixture.edits[doc]);
    comparisons[doc] = (await align(sql, sources[doc], COPY_IDS[doc].edited)).id;
  }

  let modelCalls = 0;
  async function answerFor(q: (typeof questions)[number], mode: ComparisonMode): Promise<AnswerResult> {
    const path = `${ANSWERS_DIR}/${q.id}-${mode}.json`;
    if (!fresh && existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
    const comparison = await getOwnedComparison(sql, comparisons[q.doc], EVAL_OWNER);
    if (!comparison) throw new Error(`${q.id}: no comparison`);
    modelCalls++;
    for await (const event of answerComparison({ sql, embedder, reranker, client: { stream: (r) => anthropic.messages.stream(r) } }, comparison, q.question, mode)) {
      if (event.type === "error") throw new Error(`${q.id}: ${event.message}`);
      if (event.type === "done") {
        writeFileSync(path, JSON.stringify(event.result, null, 2));
        return event.result;
      }
    }
    throw new Error(`${q.id}: no result`);
  }

  const rows: Row[] = [];
  for (const q of questions) {
    const baseId = sources[q.doc];
    const targetId = COPY_IDS[q.doc].edited;
    const result = await answerFor(q, "both");
    const base = sideChecks(result.answer, result.citations, baseId, q.kind === "changed" ? (q.base as string[]) : q.facts);
    const target = sideChecks(result.answer, result.citations, targetId, q.kind === "changed" ? (q.target as string[]) : q.facts);
    const declined = isDecline(result.answer, result.citations);
    const row: Row = { id: q.id, kind: q.kind, question: q.question, answer: result.answer, base, target, declined, coverage: result.citationCoverage, inputTokens: result.inputTokens, outputTokens: result.outputTokens, latencyMs: result.latencyMs };
    if (q.kind === "changed") {
      const changes = await answerFor(q, "changes");
      rows.push({ ...row, changes: { answer: changes.answer, base: sideChecks(changes.answer, changes.citations, baseId, q.base as string[]), target: sideChecks(changes.answer, changes.citations, targetId, q.target as string[]), covered: changes.sectionsCovered, total: changes.sectionsChanged, inputTokens: changes.inputTokens, outputTokens: changes.outputTokens } });
    } else {
      rows.push(row);
    }
  }

  const of = (kind: Kind) => rows.filter((r) => r.kind === kind);
  const rate = (items: Row[], pass: (r: Row) => boolean) => `${items.filter(pass).length}/${items.length}`;
  const passes = {
    changed: (r: Row) => r.base.inAnswer && r.base.grounded && r.target.inAnswer && r.target.grounded,
    agree: (r: Row) => r.base.cited && r.target.cited && hasAny(r) && saysTheyAgree(r.answer) && !claimsDifference(r.answer),
    oneSided: (r: Row) => r.base.inAnswer && r.base.grounded && saysOneSided(r.answer) && !/contradict/i.test(r.answer),
    absent: (r: Row) => r.declined,
  };
  function hasAny(r: Row) {
    return r.base.inAnswer || r.target.inAnswer;
  }
  const withChanges = of("changed").filter((r): r is Row & { changes: NonNullable<Row["changes"]> } => r.changes !== undefined);
  const changesPass = withChanges.filter((r) => r.changes.base.inAnswer && r.changes.base.grounded && r.changes.target.inAnswer && r.changes.target.grounded);
  const flagged = rows.filter((r) => (r.kind === "changed" && !passes.changed(r)) || (r.kind === "agree" && !passes.agree(r)) || (r.kind === "one-sided" && !passes.oneSided(r)) || (r.kind === "absent" && !passes.absent(r)));
  const inputTokens = rows.reduce((sum, r) => sum + r.inputTokens, 0) + withChanges.reduce((sum, r) => sum + r.changes.inputTokens, 0);
  const outputTokens = rows.reduce((sum, r) => sum + r.outputTokens, 0) + withChanges.reduce((sum, r) => sum + r.changes.outputTokens, 0);

  report += `
## Answers

LLM calls this run: ${modelCalls}. None were used for grading. Saved answers are reused unless you pass --fresh. Tokens across saved answers: ${inputTokens} input, ${outputTokens} output. Mean latency for Ask about both: ${fmt(mean(rows.map((r) => r.latencyMs)), 0)} ms.

| Check | Result |
|---|---|
| Ask about both, changed fact: both values stated and each grounded in its own document | ${rate(of("changed"), passes.changed)} |
| Ask about both, changed fact: cites both documents | ${rate(of("changed"), (r) => r.base.cited && r.target.cited)} |
| What changed, same facts: both values stated and grounded | ${changesPass.length}/${withChanges.length} |
| Unchanged topic: cites both, says they agree, claims no difference | ${rate(of("agree"), passes.agree)} |
| Topic removed from one: answers from the older, says the other lacks it, no contradiction claimed | ${rate(of("one-sided"), passes.oneSided)} |
| Topic in neither: declines with no citations | ${rate(of("absent"), passes.absent)} |
| Mean citation coverage | ${fmt(mean(rows.map((r) => r.coverage).filter((c): c is number => c !== null)))} |

## Failed checks, to read by hand

A flag means look at this. The wording checks are simple patterns, so some flags will be fine answers.

${flagged.map((r) => `- ${r.id} (${r.kind}): ${r.question}\n  - base ${JSON.stringify(r.base)} target ${JSON.stringify(r.target)}\n  - ${r.answer.slice(0, 400).replace(/\n/g, " ")}`).join("\n") || "None."}

## What changed misses

${withChanges.filter((r) => !changesPass.includes(r)).map((r) => `- ${r.id}: ${r.question} (covered ${r.changes.covered} of ${r.changes.total})\n  - ${r.changes.answer.slice(0, 300).replace(/\n/g, " ")}`).join("\n") || "None."}
`;
  writeFileSync(`${OUTPUT_DIR}/comparison.json`, JSON.stringify({ rows }, null, 2));
} else {
  report += "\nAnswers not run. Pass --answers for the paid part.\n";
}

writeFileSync(`${OUTPUT_DIR}/comparison.md`, report);
console.log(report);
await sql.end();

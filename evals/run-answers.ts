import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { answerQuestion, citationCoverage, type AnswerResult } from "@/lib/answer/generate";
import { citationChecks, cosine, fmt, isDecline, mean, missingRequiredFacts, unsupportedFacts } from "./metrics";
import { ensureDocument, evalContext, loadGold, OUTPUT_DIR, requireEnv } from "./setup";

const ANSWERS_DIR = `${OUTPUT_DIR}/answers`;
const LOWEST_TO_READ = 5;

interface Canary {
  questionId: string;
  kind: string;
  wrongAnswer: string;
}

requireEnv("ANTHROPIC_API_KEY");
mkdirSync(ANSWERS_DIR, { recursive: true });
const fresh = process.argv.includes("--fresh");
const { sql, embedder, reranker } = evalContext();
const anthropic = new Anthropic();
const gold = loadGold();
const canaries: Canary[] = JSON.parse(readFileSync("evals/gold/canaries.json", "utf8"));
const documentIds = {
  attention: await ensureDocument(sql, embedder, "attention"),
  postgres: await ensureDocument(sql, embedder, "postgres"),
};

let modelCalls = 0;
async function answerFor(question: (typeof gold)[number]): Promise<AnswerResult> {
  const path = `${ANSWERS_DIR}/${question.id}.json`;
  if (!fresh && existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
  modelCalls++;
  for await (const event of answerQuestion({ sql, embedder, reranker, client: { stream: (r) => anthropic.messages.stream(r) } }, documentIds[question.doc], question.question)) {
    if (event.type === "error") throw new Error(`${question.id}: ${event.message}`);
    if (event.type === "done") {
      writeFileSync(path, JSON.stringify(event.result, null, 2));
      return event.result;
    }
  }
  throw new Error(`${question.id}: no result`);
}

const embedOne = async (text: string) => (await embedder.embed([text], "document"))[0];
const similarity = async (a: string, b: string) => {
  const [left, right] = await embedder.embed([a, b], "document");
  return cosine(left, right);
};

async function grade(question: (typeof gold)[number]) {
  const result = await answerFor(question);
  const retrievedIds = result.retrieved.map((r) => r.chunkId);
  const base = { id: question.id, doc: question.doc, type: question.type, question: question.question, answer: result.answer, latencyMs: result.latencyMs, inputTokens: result.inputTokens, outputTokens: result.outputTokens };

  if (question.type === "unanswerable") {
    return { ...base, declinedCorrectly: isDecline(result.answer, result.citations) };
  }

  const citedText = result.citations.map((c) => c.citedText).join("\n");
  const sentenceScores: number[] = [];
  for (const segment of result.segments) {
    if (segment.citations.length === 0 || !segment.text.trim()) continue;
    const cited = segment.citations.map((i) => result.citations[i].citedText).join("\n");
    sentenceScores.push(await similarity(segment.text, cited));
  }
  const uncitedSegments = result.segments.filter((s) => s.citations.length === 0 && s.text.trim().length > 20).length;

  return {
    ...base,
    wronglyDeclined: isDecline(result.answer, result.citations),
    missingFacts: missingRequiredFacts(result.answer, question.mustContain ?? []),
    goldSimilarity: await similarity(result.answer, question.answer ?? ""),
    ...citationChecks(result.citations, retrievedIds, question.accepted ?? []),
    unsupported: unsupportedFacts(result.answer, `${citedText}\n${question.question}`),
    sentenceScore: mean(sentenceScores),
    uncitedSegments,
    citationCoverage: citationCoverage(result.segments),
  };
}

const rows: Awaited<ReturnType<typeof grade>>[] = [];
for (const question of gold) rows.push(await grade(question));

const canaryRows = [];
for (const canary of canaries) {
  const question = gold.find((q) => q.id === canary.questionId);
  if (!question?.answer) continue;
  const [goldVector, wrongVector] = await Promise.all([embedOne(question.answer), embedOne(canary.wrongAnswer)]);
  const row = rows.find((r) => r.id === canary.questionId) as { answer: string } | undefined;
  const actual = row ? cosine(goldVector, await embedOne(row.answer)) : null;
  canaryRows.push({ ...canary, wrongScore: cosine(goldVector, wrongVector), actualScore: actual });
}

type Answerable = Extract<(typeof rows)[number], { goldSimilarity: number }>;
const answerable = rows.filter((r): r is Answerable => "goldSimilarity" in r);
const unanswerable = rows.filter((r): r is Extract<(typeof rows)[number], { declinedCorrectly: boolean }> => "declinedCorrectly" in r);
const rate = (values: boolean[]) => `${values.filter(Boolean).length}/${values.length}`;
const inputTokens = rows.reduce((sum, r) => sum + r.inputTokens, 0);
const outputTokens = rows.reduce((sum, r) => sum + r.outputTokens, 0);

const lowest = [...answerable].sort((a, b) => a.goldSimilarity - b.goldSimilarity).slice(0, LOWEST_TO_READ);
const flagged = answerable.filter((r) => r.unsupported.length > 0 || r.missingFacts.length > 0 || r.wronglyDeclined);

const report = `# Answer eval

LLM calls this run: ${modelCalls} (answers under test only, none for grading). Saved answers are reused unless you pass --fresh.
Tokens across saved answers: ${inputTokens} input, ${outputTokens} output.
Mean latency per question: ${fmt(mean(rows.map((r) => r.latencyMs)), 0)} ms.

## Generation

| Check | Result |
|---|---|
| Required facts all present | ${rate(answerable.map((r) => r.missingFacts.length === 0))} |
| Answered instead of declining | ${rate(answerable.map((r) => !r.wronglyDeclined))} |
| Declined unanswerable questions, with no citations | ${rate(unanswerable.map((r) => r.declinedCorrectly))} |
| Mean answer-to-gold score | ${fmt(mean(answerable.map((r) => r.goldSimilarity)))} |

## Faithfulness

| Check | Result |
|---|---|
| Has a citation | ${rate(answerable.map((r) => r.hasCitation))} |
| Every citation came from a retrieved chunk | ${rate(answerable.map((r) => r.allFromRetrieved))} |
| A citation lands on the gold page | ${rate(answerable.map((r) => r.inGoldPages))} |
| Every number and identifier appears in the cited text | ${rate(answerable.map((r) => r.unsupported.length === 0))} |
| Mean sentence-to-citation score | ${fmt(mean(answerable.map((r) => r.sentenceScore).filter((s): s is number => s !== null)))} |
| Answers with an uncited segment | ${answerable.filter((r) => r.uncitedSegments > 0).length}/${answerable.length} |
| Mean citation coverage | ${fmt(mean(answerable.map((r) => r.citationCoverage).filter((c): c is number => c !== null)))} |

## Canaries: what does the vector score mean?

| Question | Wrong answer kind | Wrong answer vs gold | Real answer vs gold |
|---|---|---|---|
${canaryRows.map((c) => `| ${c.questionId} | ${c.kind} | ${fmt(c.wrongScore)} | ${fmt(c.actualScore)} |`).join("\n")}

If wrong answers score close to real ones, a high vector score doesn't prove an answer is right.

## Flagged by the deterministic checks

A flag means look at this, not that it's definitely wrong.

${flagged.map((r) => `- ${r.id}: missing ${JSON.stringify(r.missingFacts)}, unsupported ${JSON.stringify(r.unsupported)}, declined ${r.wronglyDeclined}\n  - ${r.answer.slice(0, 300)}`).join("\n") || "None."}

## Lowest answer-to-gold scores, to read by hand

${lowest.map((r) => `- ${r.id} (${fmt(r.goldSimilarity)}): ${r.question}\n  - ${r.answer.slice(0, 300)}`).join("\n")}

## Questions that should have declined but didn't

${unanswerable.filter((r) => !r.declinedCorrectly).map((r) => `- ${r.id}: ${r.question}\n  - ${r.answer.slice(0, 300)}`).join("\n") || "None."}
`;

writeFileSync(`${OUTPUT_DIR}/answers.json`, JSON.stringify({ rows, canaries: canaryRows }, null, 2));
writeFileSync(`${OUTPUT_DIR}/answers.md`, report);
console.log(report);
await sql.end();

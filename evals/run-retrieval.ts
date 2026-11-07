import { writeFileSync } from "node:fs";
import { retrieve } from "@/lib/retrieval/retrieve";
import { fmt, goldRank, mean, recallAtK, scoreGap, type GoldQuestion } from "./metrics";
import { ensureDocument, evalContext, loadGold, OUTPUT_DIR } from "./setup";

const KS = [1, 3, 5, 8];

const { sql, embedder, reranker } = evalContext();
const gold = loadGold();
const documentIds = {
  attention: await ensureDocument(sql, embedder, "attention"),
  postgres: await ensureDocument(sql, embedder, "postgres"),
};

async function evaluate(question: GoldQuestion) {
  const started = performance.now();
  const retrieved = await retrieve({ sql, embedder, reranker }, documentIds[question.doc], question.question);
  const searchMs = performance.now() - started;
  const chunks = retrieved.map((chunk) => ({ ...chunk, score: chunk.rerankScore ?? chunk.score }));
  const rank = question.accepted ? goldRank(chunks, question.accepted) : null;
  return {
    id: question.id,
    doc: question.doc,
    type: question.type,
    style: question.style,
    kind: question.kind,
    question: question.question,
    rank,
    topScore: chunks[0]?.score ?? null,
    goldScore: rank ? chunks[rank - 1].score : null,
    gap: scoreGap(chunks, rank),
    searchMs,
    ...Object.fromEntries(KS.map((k) => [`recall${k}`, recallAtK(rank, k)])),
  };
}

const rows: Awaited<ReturnType<typeof evaluate>>[] = [];
for (const question of gold) rows.push(await evaluate(question));

const answerable = rows.filter((r) => r.type === "answerable");
const unanswerable = rows.filter((r) => r.type === "unanswerable");
const scores = (list: typeof rows) => list.map((r) => r.topScore).filter((s): s is number => s !== null);
const recallLine = (label: string, list: typeof answerable) =>
  `| ${label} | ${list.length} | ${KS.map((k) => fmt(mean(list.map((r) => (r as unknown as Record<string, number>)[`recall${k}`])), 2)).join(" | ")} |`;

const report = `# Retrieval eval

LLM calls: 0. Retrieval: vector search, then reranking. Scores below are reranker scores.

| Set | Questions | ${KS.map((k) => `Recall@${k}`).join(" | ")} |
|---|---|${KS.map(() => "---").join("|")}|
${recallLine("All answerable", answerable)}
${recallLine("Attention paper", answerable.filter((r) => r.doc === "attention"))}
${recallLine("PostgreSQL manual", answerable.filter((r) => r.doc === "postgres"))}
${(["exact", "paraphrase", "conceptual", "real"] as const).map((style) => recallLine(`Style: ${style}`, answerable.filter((r) => r.style === style))).join("\n")}

## Do vector scores track correctness?

| Group | Questions | Mean top score | Lowest | Highest |
|---|---|---|---|---|
${[
  ["Hit within 8", answerable.filter((r) => r.rank !== null)],
  ["Missed", answerable.filter((r) => r.rank === null)],
  ["Unanswerable, absent topic", unanswerable.filter((r) => r.kind === "absent-topic")],
  ["Unanswerable, near-miss", unanswerable.filter((r) => r.kind === "near-miss")],
]
  .map(([label, list]) => {
    const values = scores(list as typeof rows);
    return `| ${label} | ${(list as typeof rows).length} | ${fmt(mean(values))} | ${values.length ? fmt(Math.min(...values)) : "n/a"} | ${values.length ? fmt(Math.max(...values)) : "n/a"} |`;
  })
  .join("\n")}

Mean gap between the gold chunk and the best other chunk: ${fmt(mean(answerable.map((r) => r.gap).filter((g): g is number => g !== null)))}

Retrieval time including embedding and reranking, mean: ${fmt(mean(rows.map((r) => r.searchMs)), 1)} ms. Slowest: ${fmt(Math.max(...rows.map((r) => r.searchMs)), 1)} ms.

## Misses

${answerable.filter((r) => r.rank === null).map((r) => `- ${r.id}: ${r.question} (top score ${fmt(r.topScore)})`).join("\n") || "None."}
`;

writeFileSync(`${OUTPUT_DIR}/retrieval.json`, JSON.stringify(rows, null, 2));
writeFileSync(`${OUTPUT_DIR}/retrieval.md`, report);
console.log(report);
await sql.end();

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { VoyageAIClient } from "voyageai";
import { reserveSpend } from "@/lib/budget/budget";
import { estimateTokens, VOYAGE_BASE_URL } from "@/lib/config";
import type { Sql } from "@/lib/db/client";
import { searchChunks, type RetrievedChunk } from "@/lib/retrieval/search";
import { fmt, goldRank, mean, recallAtK, type GoldQuestion } from "./metrics";
import { ensureDocument, evalContext, loadGold, OUTPUT_DIR, requireEnv } from "./setup";

const KS = [1, 3, 5, 8];
const FINAL_K = 8;
const POOL = 50;
const RRF_K = 60;
const RERANK_MODEL = "rerank-3";
const RERANK_USD_PER_TOKEN = 0.05 / 1e6;
const FALLBACK_THRESHOLDS = [0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6];
const RERANK_CACHE = `${OUTPUT_DIR}/rerank-cache.json`;

type Ranked = RetrievedChunk[];

async function keywordSearch(sql: Sql, documentId: string, question: string, k: number): Promise<Ranked> {
  const rows = await sql`select id, ordinal, section_path, page_start, page_end, content,
      ts_rank_cd(to_tsvector('english', array_to_string(section_path, ' ') || ' ' || content), q.query, 32) as score
    from chunks,
      (select replace(plainto_tsquery('english', ${question})::text, '&', '|')::tsquery as query) q
    where document_id = ${documentId}
      and to_tsvector('english', array_to_string(section_path, ' ') || ' ' || content) @@ q.query
    order by score desc
    limit ${k}`;
  return rows.map((row) => ({
    id: row.id as string,
    ordinal: row.ordinal as number,
    sectionPath: row.section_path as string[],
    pageStart: row.page_start as number,
    pageEnd: row.page_end as number,
    content: row.content as string,
    score: Number(row.score),
  }));
}

function reciprocalRankFusion(lists: Ranked[]): Ranked {
  const scores = new Map<string, { chunk: RetrievedChunk; score: number }>();
  for (const list of lists) {
    list.forEach((chunk, index) => {
      const entry = scores.get(chunk.id) ?? { chunk, score: 0 };
      entry.score += 1 / (RRF_K + index + 1);
      scores.set(chunk.id, entry);
    });
  }
  return [...scores.values()].sort((a, b) => b.score - a.score).map(({ chunk, score }) => ({ ...chunk, score }));
}

const client = new VoyageAIClient({ apiKey: requireEnv("VOYAGE_API_KEY"), environment: VOYAGE_BASE_URL });
const rerankCache: Record<string, string[]> = existsSync(RERANK_CACHE) ? JSON.parse(readFileSync(RERANK_CACHE, "utf8")) : {};
const rerankTimes: number[] = [];

async function rerank(sql: Sql, question: string, candidates: Ranked): Promise<Ranked> {
  const pool = candidates.slice(0, POOL);
  const cacheKey = `${question}|${pool.map((c) => c.id).join(",")}`;
  const byId = new Map(pool.map((c) => [c.id, c]));
  const documents = pool.map((c) => `${c.sectionPath.join(" > ")}\n\n${c.content}`);

  if (!rerankCache[cacheKey]) {
    const tokens = documents.reduce((sum, d) => sum + estimateTokens(d) + estimateTokens(question), 0);
    await reserveSpend(sql, { provider: "voyage", model: RERANK_MODEL, estimateUsd: tokens * RERANK_USD_PER_TOKEN, inputTokens: tokens });
    const started = performance.now();
    const response = await client.rerank({ query: question, documents, model: RERANK_MODEL, topK: FINAL_K });
    rerankTimes.push(performance.now() - started);
    rerankCache[cacheKey] = (response.data ?? []).map((item) => pool[item.index as number].id);
    writeFileSync(RERANK_CACHE, JSON.stringify(rerankCache));
  }
  return rerankCache[cacheKey].map((id) => byId.get(id)!).filter(Boolean);
}

const { sql, embedder } = evalContext();
const gold = loadGold().filter((q) => q.type === "answerable");
const documentIds = {
  attention: await ensureDocument(sql, embedder, "attention"),
  postgres: await ensureDocument(sql, embedder, "postgres"),
};

const vectors = await embedder.embed(gold.map((q) => q.question), "query");

interface Row {
  question: GoldQuestion;
  ranks: Record<string, number | null>;
  keywordTop: number;
  keywordHits: number;
  vectorMs: number;
  keywordMs: number;
}

const rows: Row[] = [];
for (let i = 0; i < gold.length; i++) {
  const question = gold[i];
  const documentId = documentIds[question.doc];

  let started = performance.now();
  const vector = await searchChunks(sql, documentId, vectors[i], POOL);
  const vectorMs = performance.now() - started;

  started = performance.now();
  const keyword = await keywordSearch(sql, documentId, question.question, POOL);
  const keywordMs = performance.now() - started;

  const hybrid = reciprocalRankFusion([vector, keyword]);
  const vectorReranked = await rerank(sql, question.question, vector);
  const hybridReranked = await rerank(sql, question.question, hybrid);

  const rankOf = (list: Ranked) => goldRank(list.slice(0, FINAL_K), question.accepted ?? []);
  rows.push({
    question,
    keywordTop: keyword[0]?.score ?? 0,
    keywordHits: keyword.length,
    vectorMs,
    keywordMs,
    ranks: {
      vector: rankOf(vector),
      keyword: rankOf(keyword),
      hybrid: rankOf(hybrid),
      "vector + rerank": rankOf(vectorReranked),
      "hybrid + rerank": rankOf(hybridReranked),
    },
  });
}

// The keyword-first fallback: trust keywords when their top score clears a threshold, otherwise use vectors.
const fallbackRank = (row: Row, threshold: number) => (row.keywordTop >= threshold ? row.ranks.keyword : row.ranks.vector);
const recallFor = (list: Row[], rank: (r: Row) => number | null, k: number) => mean(list.map((r) => recallAtK(rank(r), k)));

// Tune on one half and report on the other, so the threshold isn't graded on the questions that chose it.
const tune = rows.filter((_, i) => i % 2 === 0);
const heldOut = rows.filter((_, i) => i % 2 === 1);
const sweep = FALLBACK_THRESHOLDS.map((t) => ({ t, tuneRecall1: recallFor(tune, (r) => fallbackRank(r, t), 1) ?? 0 }));
const bestThreshold = sweep.reduce((a, b) => (b.tuneRecall1 > a.tuneRecall1 ? b : a)).t;
for (const row of rows) row.ranks[`keyword-first fallback (${bestThreshold})`] = fallbackRank(row, bestThreshold);

const methods = Object.keys(rows[0].ranks);
const styles = ["exact", "paraphrase", "conceptual"] as const;

const table = (list: Row[]) =>
  `| Method | ${KS.map((k) => `Recall@${k}`).join(" | ")} | Better at @1 | Worse at @1 |
|---|${KS.map(() => "---").join("|")}|---|---|
${methods
  .map((m) => {
    const better = list.filter((r) => recallAtK(r.ranks[m], 1) > recallAtK(r.ranks.vector, 1)).length;
    const worse = list.filter((r) => recallAtK(r.ranks[m], 1) < recallAtK(r.ranks.vector, 1)).length;
    return `| ${m} | ${KS.map((k) => fmt(recallFor(list, (r) => r.ranks[m], k), 2)).join(" | ")} | ${m === "vector" ? "-" : better} | ${m === "vector" ? "-" : worse} |`;
  })
  .join("\n")}`;

const report = `# Retrieval comparison

Answerable gold questions: ${rows.length}. LLM calls: 0. Better and worse count questions compared with plain vector search.

## All questions

${table(rows)}

${styles.map((s) => `## ${s} (${rows.filter((r) => r.question.style === s).length})\n\n${table(rows.filter((r) => r.question.style === s))}`).join("\n\n")}

## Held-out half, with the fallback threshold chosen on the other half

${table(heldOut)}

Threshold sweep on the tuning half: ${sweep.map((s) => `${s.t}: ${fmt(s.tuneRecall1, 2)}`).join(", ")}

Questions where keyword search found nothing: ${rows.filter((r) => r.keywordHits === 0).length}

## Latency (local Docker, ${POOL} candidates)

- Vector: mean ${fmt(mean(rows.map((r) => r.vectorMs)), 0)} ms
- Keyword, computed at query time with no index: mean ${fmt(mean(rows.map((r) => r.keywordMs)), 0)} ms
- Rerank API calls this run: ${rerankTimes.length}, mean ${fmt(mean(rerankTimes), 0)} ms
`;

writeFileSync(`${OUTPUT_DIR}/compare.md`, report);
writeFileSync(`${OUTPUT_DIR}/compare.json`, JSON.stringify(rows.map((r) => ({ id: r.question.id, doc: r.question.doc, style: r.question.style, keywordTop: r.keywordTop, ranks: r.ranks })), null, 2));
console.log(report);
await sql.end();

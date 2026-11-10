import { pathKey } from "@/lib/comparison/align";
import { toVector, type Sql } from "@/lib/db/client";
import { EMBEDDING_DIMENSIONS } from "@/lib/config";
import { normalizeText } from "../metrics";
import { EVAL_OWNER } from "../setup";

export interface DocumentEdits {
  replace: { find: string; replace: string }[];
  removeSections: string[][];
  removeChunksContaining: string[];
}

export interface StrideEdits {
  modifyEvery: number;
  removeEvery: number;
  renameEvery: number;
  renumberEvery: number;
  added: number;
}

interface SourceChunk {
  ordinal: number;
  path: string[];
  content: string;
}

const flexible = (text: string) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"), "g");
const contains = (content: string, passage: string) => normalizeText(content).includes(normalizeText(passage));
const sameId = (id: string) => id;

async function loadSource(sql: Sql, documentId: string): Promise<SourceChunk[]> {
  const rows = await sql`select ordinal, section_path, content from chunks where document_id = ${documentId} order by ordinal`;
  return rows.map((row) => ({ ordinal: row.ordinal as number, path: row.section_path as string[], content: row.content as string }));
}

// Copies keep their source embeddings, so these runs need no paid calls.
async function createCopy(sql: Sql, sourceId: string, copyId: string, title: string, removedOrdinals: number[]) {
  await sql`delete from documents where id = ${copyId}`;
  await sql`insert into documents (id, owner_id, title, blob_pathname, size_bytes) values (${copyId}, ${EVAL_OWNER}, ${title}, ${`eval-copy/${copyId}.pdf`}, 0)`;
  await sql`insert into chunks (id, document_id, ordinal, section_path, page_start, page_end, content, token_estimate, embedding)
    select gen_random_uuid(), ${copyId}, ordinal, section_path, page_start, page_end, content, token_estimate, embedding
    from chunks where document_id = ${sourceId} and not (ordinal = any(${removedOrdinals}::int[]))`;
}

export async function createEditedCopy(sql: Sql, sourceId: string, copyId: string, title: string, edits: DocumentEdits) {
  const chunks = await loadSource(sql, sourceId);
  const removedSections = new Set(edits.removeSections.map(pathKey));
  const removed = chunks.filter((c) => removedSections.has(pathKey(c.path)) || edits.removeChunksContaining.some((passage) => contains(c.content, passage))).map((c) => c.ordinal);
  await createCopy(sql, sourceId, copyId, title, removed);
  const gone = new Set(removed);
  const expected = new Map<string, string>();
  for (const chunk of chunks) if (gone.has(chunk.ordinal)) expected.set(pathKey(chunk.path), "removed");
  for (const chunk of chunks) {
    if (gone.has(chunk.ordinal)) continue;
    let content = chunk.content;
    for (const edit of edits.replace) content = content.replace(flexible(edit.find), edit.replace);
    if (content === chunk.content) continue;
    await sql`update chunks set content = ${content} where document_id = ${copyId} and ordinal = ${chunk.ordinal}`;
    expected.set(pathKey(chunk.path), "modified");
  }
  return { expected };
}

export function missingLabels(chunks: { content: string; path: string[] }[], edits: DocumentEdits): string[] {
  const has = (passage: string) => chunks.some((c) => flexible(passage).test(c.content) || contains(c.content, passage));
  const keys = new Set(chunks.map((c) => pathKey(c.path)));
  return [
    ...edits.replace.filter((e) => !has(e.find)).map((e) => `replace: ${e.find}`),
    ...edits.removeChunksContaining.filter((p) => !has(p)).map((p) => `remove chunk: ${p}`),
    ...edits.removeSections.filter((p) => !keys.has(pathKey(p))).map((p) => `remove section: ${p.join(" > ")}`),
  ];
}

export async function sourceChunks(sql: Sql, documentId: string) {
  return loadSource(sql, sameId(documentId));
}

// A section qualifies only if its title appears once, so each edit has a single right label.
export async function createStridedCopy(sql: Sql, sourceId: string, copyId: string, title: string, stride: StrideEdits) {
  const chunks = await loadSource(sql, sourceId);
  const runs = new Map<string, { first: number; ordinals: number[]; path: string[]; contiguous: boolean }>();
  let previous: string | null = null;
  for (const chunk of chunks) {
    const key = pathKey(chunk.path);
    const run = runs.get(key);
    if (run) {
      if (previous !== key) run.contiguous = false;
      run.ordinals.push(chunk.ordinal);
    } else {
      runs.set(key, { first: chunk.ordinal, ordinals: [chunk.ordinal], path: chunk.path, contiguous: true });
    }
    previous = key;
  }
  const sections = [...runs.entries()].filter(([key, run]) => key !== "" && run.contiguous && run.path.length > 0);

  const expected = new Map<string, string>();
  const removed: number[] = [];
  const modified: number[] = [];
  const renames: { ordinals: number[]; path: string[] }[] = [];
  let renamedOrRenumbered = 0;
  sections.forEach(([key, run], index) => {
    if (index % stride.removeEvery === 2) {
      expected.set(key, "removed");
      removed.push(...run.ordinals);
    } else if (index % stride.modifyEvery === 1) {
      expected.set(key, "modified");
      modified.push(run.ordinals[run.ordinals.length - 1]);
    } else if (index % stride.renameEvery === 3) {
      renames.push({ ordinals: run.ordinals, path: [...run.path.slice(0, -1), `Renamed ${run.path[run.path.length - 1]}`] });
      renamedOrRenumbered++;
    } else if (index % stride.renumberEvery === 4 && /^\d+(\.\d+)*\.?\s/.test(run.path[run.path.length - 1])) {
      renames.push({ ordinals: run.ordinals, path: [...run.path.slice(0, -1), run.path[run.path.length - 1].replace(/^\d+/, (n) => String(Number(n) + 1))] });
      renamedOrRenumbered++;
    }
  });

  await createCopy(sql, sourceId, copyId, title, removed);
  for (const ordinal of modified) {
    await sql`update chunks set content = content || ${"\nSeeded edit: this line was added."} where document_id = ${copyId} and ordinal = ${ordinal}`;
  }
  for (const rename of renames) {
    await sql`update chunks set section_path = ${rename.path}::text[] where document_id = ${copyId} and ordinal = any(${rename.ordinals}::int[])`;
  }
  const lastOrdinal = chunks[chunks.length - 1].ordinal;
  for (let i = 0; i < stride.added; i++) {
    const vector = Array.from({ length: EMBEDDING_DIMENSIONS }, (_, axis) => Math.sin((axis + 1) * (i + 7) * 12.9898) * 43758.5453 % 1);
    const name = `Seeded New Section ${"abcdefghijklmnopqrstuvwxyz"[i]}`;
    expected.set(pathKey([name]), "added");
    await sql`insert into chunks (id, document_id, ordinal, section_path, page_start, page_end, content, token_estimate, embedding)
      values (gen_random_uuid(), ${copyId}, ${lastOrdinal + 1 + i}, ${[name]}::text[], 1, 1, ${`Text only in the edited copy, number ${i}.`}, 10, ${toVector(vector)}::vector)`;
  }
  return { expected, renamedOrRenumbered };
}

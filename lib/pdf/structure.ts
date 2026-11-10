import type { Line, OutlineItem } from "./extract";

export interface SectionNode {
  title: string | null;
  depth: number;
  bodyFrom: number;
  bodyTo: number;
  children: SectionNode[];
}

interface Mark {
  title: string;
  depth: number;
  start: number;
  bodyFrom: number;
}

const EDGE_LINES = 2;
const MIN_REPEATS = 3;
const HEADING_SIZE_RATIO = 1.08;
const NUMBERED_HEADING = /^(\d+(\.\d+)*\.?|[A-Z]\.\d+(\.\d+)*\.?|Appendix [A-Z]\.?)\s+[A-Z]/;
const LEADING_NUMBER = /^\s*(Appendix\s+[A-Z]\.?|Chapter\s+\d+\.?|Part\s+[IVXLC]+\.?|[A-Z]\.\d+(\.\d+)*\.?|\d+(\.\d+)*\.?)\s+/i;

const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
export const headingKey = (s: string) => normalize(s.replace(LEADING_NUMBER, ""));

export function removeRepeatedEdgeLines(pages: Line[][]): Line[] {
  const keyOf = (l: Line) => `${Math.round(l.y)}|${l.text.replace(/\d+/g, "#").slice(0, 70)}`;
  const edgeOf = (page: Line[]) => {
    const sorted = [...page].sort((a, b) => b.y - a.y);
    return new Set([...sorted.slice(0, EDGE_LINES), ...sorted.slice(-EDGE_LINES)]);
  };

  const counts = new Map<string, number>();
  for (const page of pages) {
    const keys = new Set([...edgeOf(page)].map(keyOf));
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const kept: Line[] = [];
  for (const page of pages) {
    const edge = edgeOf(page);
    for (const line of page) {
      if (edge.has(line) && (counts.get(keyOf(line)) ?? 0) >= MIN_REPEATS) continue;
      kept.push(line);
    }
  }
  return kept;
}

function bodySize(lines: Line[]): number {
  const chars = new Map<number, number>();
  for (const line of lines) {
    const size = Math.round(line.size * 2) / 2;
    chars.set(size, (chars.get(size) ?? 0) + line.text.length);
  }
  return [...chars.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
}

// Consumes a heading that may wrap across lines. A line holding more than the
// title stays in the body, so no text is ever dropped.
function bodyStartAfterHeading(lines: Line[], at: number, title: string): number {
  const target = headingKey(title);
  if (!target) return at;
  let seen = "";
  for (let i = at; i < lines.length && lines[i].page === lines[at].page; i++) {
    seen += i === at ? headingKey(lines[i].text) : normalize(lines[i].text);
    if (seen === target) return i + 1;
    if (!seen || !target.startsWith(seen)) return at;
  }
  return at;
}

function marksFromOutline(lines: Line[], outline: OutlineItem[]): Mark[] {
  const onPage = new Map<number, number[]>();
  lines.forEach((line, i) => {
    onPage.set(line.page, [...(onPage.get(line.page) ?? []), i]);
  });

  const marks: (Mark & { order: number })[] = [];
  outline.forEach((item, order) => {
    if (item.page == null) return;
    const indexes = onPage.get(item.page) ?? [];
    let at = -1;
    if (item.top != null) {
      let bestY = -Infinity;
      for (const i of indexes) {
        if (lines[i].y <= item.top + 2 && lines[i].y > bestY) {
          bestY = lines[i].y;
          at = i;
        }
      }
    }
    if (at < 0) at = indexes[0] ?? lines.findIndex((l) => l.page >= item.page!);
    if (at < 0) return;
    marks.push({ title: item.title, depth: item.depth, start: at, bodyFrom: bodyStartAfterHeading(lines, at, item.title), order });
  });
  return marks.sort((a, b) => a.start - b.start || a.order - b.order);
}

function marksFromGuesses(lines: Line[]): Mark[] {
  const body = bodySize(lines);
  const threshold = body * HEADING_SIZE_RATIO;
  const larger = [...new Set(lines.map((l) => Math.round(l.size * 2) / 2))].filter((s) => s >= threshold).sort((a, b) => b - a);
  const marks: Mark[] = [];
  lines.forEach((line, i) => {
    const text = line.text;
    if (text.length < 3 || text.length > 140 || /[.,;:]$/.test(text) || !/[a-z]/i.test(text)) return;
    const numbered = text.length <= 100 && NUMBERED_HEADING.test(text);
    if (!numbered && line.size < threshold) return;
    const number = text.match(/^(\d+(?:\.\d+)*)/);
    const depth = number ? number[1].split(".").length : larger.indexOf(Math.round(line.size * 2) / 2) + 1;
    marks.push({ title: text, depth: Math.max(1, depth), start: i, bodyFrom: i + 1 });
  });
  return marks;
}

export function buildSectionTree(lines: Line[], outline: OutlineItem[]): SectionNode {
  const marks = outline.some((o) => o.page != null) ? marksFromOutline(lines, outline) : marksFromGuesses(lines);
  const root: SectionNode = { title: null, depth: 0, bodyFrom: 0, bodyTo: (marks[0]?.start ?? lines.length) - 1, children: [] };
  const stack = [root];
  marks.forEach((mark, k) => {
    const node: SectionNode = {
      title: mark.title,
      depth: mark.depth,
      bodyFrom: mark.bodyFrom,
      bodyTo: (marks[k + 1]?.start ?? lines.length) - 1,
      children: [],
    };
    while (stack[stack.length - 1].depth >= mark.depth) stack.pop();
    stack[stack.length - 1].children.push(node);
    stack.push(node);
  });
  return root;
}

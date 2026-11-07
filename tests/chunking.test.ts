import { describe, expect, test } from "vitest";
import { chunkSections, embeddingText } from "@/lib/chunking/chunk";
import type { Line, OutlineItem } from "@/lib/pdf/extract";
import { buildSectionTree, removeRepeatedEdgeLines } from "@/lib/pdf/structure";

const line = (text: string, page: number, y: number, extra: Partial<Line> = {}): Line => ({
  text,
  x0: 72,
  x1: 400,
  y,
  size: 10,
  fontFamily: "serif",
  page,
  ...extra,
});
const body = (word: string, count: number, page = 1, startY = 700) =>
  Array.from({ length: count }, (_, i) => line(`${word} ${i} ${"x".repeat(70)}`, page, startY - i));
const options = { target: 500, overlap: 50 };

describe("section tree", () => {
  const outline: OutlineItem[] = [
    { title: "Part One", depth: 1, page: 1, top: 760 },
    { title: "Alpha", depth: 2, page: 1, top: 740 },
    { title: "Beta", depth: 2, page: 1, top: 500 },
  ];
  const lines = [
    line("Part One", 1, 755, { size: 14 }),
    line("Alpha", 1, 735, { size: 12 }),
    line("alpha text", 1, 700),
    line("Caption mentions Beta and Alpha", 1, 600),
    line("Beta", 1, 495, { size: 12 }),
    line("beta text", 1, 400),
  ];

  test("uses bookmark positions, so a caption naming a heading can't steal it", () => {
    const chunks = chunkSections(lines, buildSectionTree(lines, outline), options);
    expect(chunks.map((c) => c.sectionPath.join(" > "))).toEqual(["Part One > Alpha", "Part One > Beta"]);
    expect(chunks[0].content).toContain("alpha text");
    expect(chunks[1].content).toBe("beta text");
  });

  test("a heading with no text makes no chunk but stays in its children's path", () => {
    const chunks = chunkSections(lines, buildSectionTree(lines, outline), options);
    expect(chunks.some((c) => c.sectionPath.join() === "Part One")).toBe(false);
  });

  test("a heading wrapped across two lines doesn't leak into the body", () => {
    const wrapped = [line("Chapter 24. Routine Database", 1, 755, { size: 14 }), line("Maintenance Tasks", 1, 738, { size: 14 }), line("real body", 1, 700)];
    const tree = buildSectionTree(wrapped, [{ title: "Chapter 24. Routine Database Maintenance Tasks", depth: 1, page: 1, top: 760 }]);
    expect(chunkSections(wrapped, tree, options)[0].content).toBe("real body");
  });

  test("a line holding more than the title stays in the body", () => {
    const runIn = [line("Dropout We apply dropout to each layer", 1, 700)];
    const tree = buildSectionTree(runIn, [{ title: "Dropout", depth: 1, page: 1, top: 705 }]);
    expect(chunkSections(runIn, tree, options)[0].content).toContain("We apply dropout");
  });

  test("guesses headings from size and numbering when there are no bookmarks", () => {
    const guessed = [line("Big Heading", 1, 750, { size: 16 }), ...body("intro", 3, 1, 730), line("2.1 Numbered Heading", 1, 700), ...body("more", 3, 1, 690)];
    const chunks = chunkSections(guessed, buildSectionTree(guessed, []), options);
    expect(chunks.map((c) => c.sectionPath.at(-1))).toEqual(["Big Heading", "2.1 Numbered Heading"]);
  });

  test("text before the first heading is kept with an empty path", () => {
    const front = [line("Title page text", 1, 750), line("Intro", 1, 700, { size: 12 }), line("intro text", 1, 650)];
    const chunks = chunkSections(front, buildSectionTree(front, [{ title: "Intro", depth: 1, page: 1, top: 705 }]), options);
    expect(chunks[0].sectionPath).toEqual([]);
    expect(chunks[0].content).toBe("Title page text");
  });
});

describe("windows", () => {
  const lines = [line("Long", 1, 760, { size: 14 }), ...body("word", 200)];
  const outline: OutlineItem[] = [{ title: "Long", depth: 1, page: 1, top: 765 }];
  const chunks = chunkSections(lines, buildSectionTree(lines, outline), options);

  test("long sections become windows near the target size", () => {
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks.slice(0, -1)) {
      expect(c.tokenEstimate).toBeGreaterThanOrEqual(500);
      expect(c.tokenEstimate).toBeLessThan(530);
    }
  });

  test("neighboring windows overlap by about 50 tokens and lose nothing", () => {
    for (let i = 1; i < chunks.length; i++) {
      const previous = chunks[i - 1].content.split("\n");
      const shared = chunks[i].content.split("\n").filter((l) => previous.includes(l));
      const tokens = shared.reduce((sum, l) => sum + Math.ceil(l.length / 4), 0);
      expect(tokens).toBeGreaterThanOrEqual(50);
      expect(tokens).toBeLessThan(100);
    }
    const all = new Set(chunks.flatMap((c) => c.content.split("\n")));
    expect(all.size).toBe(200);
  });

  test("a short section is one chunk with no windows", () => {
    const short = [line("Short", 1, 760), line("tiny", 1, 700)];
    expect(chunkSections(short, buildSectionTree(short, [{ title: "Short", depth: 1, page: 1, top: 765 }]), options)).toHaveLength(1);
  });

  test("chunks record the full page range", () => {
    const spread = [...body("a", 2, 3), ...body("b", 2, 4)];
    const chunk = chunkSections(spread, buildSectionTree(spread, [{ title: "S", depth: 1, page: 3, top: 900 }]), options)[0];
    expect([chunk.pageStart, chunk.pageEnd]).toEqual([3, 4]);
  });

  test("code indentation is rebuilt from positions", () => {
    const code = [line("CREATE TABLE t (", 1, 700, { fontFamily: "monospace", x0: 120 }), line("id int", 1, 690, { fontFamily: "monospace", x0: 144 })];
    const chunk = chunkSections(code, buildSectionTree(code, [{ title: "S", depth: 1, page: 1, top: 900 }]), options)[0];
    expect(chunk.content).toBe("CREATE TABLE t (\n    id int");
  });

  test("embedding text leads with the section path", () => {
    expect(embeddingText({ sectionPath: ["A", "B"], content: "text" })).toBe("A > B\n\ntext");
    expect(embeddingText({ sectionPath: [], content: "text" })).toBe("text");
  });
});

describe("repeated edge lines", () => {
  const page = (n: number) => [
    line("Running Header", n, 780),
    line(`first line ${"a".repeat(n)}`, n, 740),
    line(`body ${"b".repeat(n)}`, n, 500),
    line(`last line ${"c".repeat(n)}`, n, 80),
    line(`${n}`, n, 40),
  ];

  test("drops headers and page numbers that repeat at the same position", () => {
    const kept = removeRepeatedEdgeLines([page(1), page(2), page(3)]);
    expect(kept.some((l) => l.text === "Running Header")).toBe(false);
    expect(kept.some((l) => /^\d+$/.test(l.text))).toBe(false);
    expect(kept.filter((l) => l.text.startsWith("body"))).toHaveLength(3);
  });

  test("keeps a line seen on only two pages", () => {
    const kept = removeRepeatedEdgeLines([page(1), page(2)]);
    expect(kept.filter((l) => l.text === "Running Header")).toHaveLength(2);
  });
});

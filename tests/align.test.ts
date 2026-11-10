import { describe, expect, test } from "vitest";
import { alignSections, changedLines, sectionsFromChunks, type ChunkRow, type Section } from "@/lib/comparison/align";

const section = (path: string[], text: string, vector?: number[]): Section => ({ path, pageStart: 1, pageEnd: 1, text, vector });
const options = { minSimilarity: 0.9 };

describe("sections from chunks", () => {
  const chunk = (ordinal: number, sectionPath: string[], content: string, pageStart = 1, pageEnd = pageStart): ChunkRow => ({ ordinal, sectionPath, pageStart, pageEnd, content });

  test("window overlap isn't duplicated when rebuilding a section", () => {
    const [built] = sectionsFromChunks([chunk(0, ["A"], "one\ntwo\nthree"), chunk(1, ["A"], "two\nthree\nfour")]);
    expect(built.text).toBe("one\ntwo\nthree\nfour");
  });

  test("chunks merge by section, in order, with the full page range", () => {
    const built = sectionsFromChunks([chunk(2, ["B"], "b", 5), chunk(0, ["A"], "a1", 1), chunk(1, ["A"], "a2", 2, 3)]);
    expect(built.map((s) => s.path[0])).toEqual(["A", "B"]);
    expect([built[0].pageStart, built[0].pageEnd]).toEqual([1, 3]);
  });

  test("text before the first heading stays as its own section", () => {
    expect(sectionsFromChunks([chunk(0, [], "front"), chunk(1, ["A"], "a")]).map((s) => s.path)).toEqual([[], ["A"]]);
  });
});

describe("alignment", () => {
  test("identical documents have no changes", () => {
    const docs = [section(["A"], "one"), section(["B"], "two")];
    expect(alignSections(docs, docs, options).every((s) => s.change === "unchanged")).toBe(true);
  });

  test("an edited sentence is modified", () => {
    const [aligned] = alignSections([section(["A"], "The port is 5432.")], [section(["A"], "The port is 5433.")], options);
    expect(aligned.change).toBe("modified");
  });

  test("a whitespace-only difference is unchanged", () => {
    const [aligned] = alignSections([section(["A"], "one  two\nthree")], [section(["A"], "one two three")], options);
    expect(aligned.change).toBe("unchanged");
  });

  test("a renumbered heading still matches", () => {
    const [aligned] = alignSections([section(["19.3.1. Connection Settings"], "text")], [section(["19.4.1. Connection Settings"], "text")], options);
    expect(aligned.change).toBe("unchanged");
  });

  test("new and deleted sections are added and removed, in document order", () => {
    const aligned = alignSections([section(["A"], "a"), section(["Gone"], "x"), section(["C"], "c")], [section(["A"], "a"), section(["New"], "y"), section(["C"], "c")], options);
    expect(aligned.map((s) => s.change).sort()).toEqual(["added", "removed", "unchanged", "unchanged"]);
    expect(aligned[0].base?.path).toEqual(["A"]);
    expect(aligned.at(-1)?.target?.path).toEqual(["C"]);
    expect(aligned.map((s) => s.ordinal)).toEqual([0, 1, 2, 3]);
  });

  test("a renamed section with similar vectors matches, and a dissimilar one doesn't", () => {
    const renamed = alignSections([section(["Old name"], "text", [1, 0])], [section(["New name"], "text", [0.99, 0.1])], options);
    expect(renamed).toHaveLength(1);
    expect(renamed[0].change).toBe("unchanged");
    expect(renamed[0].similarity).toBeGreaterThan(0.9);

    const different = alignSections([section(["Old name"], "text", [1, 0])], [section(["New name"], "other", [0, 1])], options);
    expect(different.map((s) => s.change).sort()).toEqual(["added", "removed"]);
  });

  test("repeated headings under the same path pair up in order", () => {
    const aligned = alignSections([section(["Notes"], "first"), section(["Notes"], "second")], [section(["Notes"], "first"), section(["Notes"], "changed")], options);
    expect(aligned.map((s) => s.change)).toEqual(["unchanged", "modified"]);
  });

  test("one vector can't be matched to two sections", () => {
    const aligned = alignSections([section(["Old"], "a", [1, 0])], [section(["New 1"], "a", [1, 0]), section(["New 2"], "a", [1, 0])], options);
    expect(aligned.filter((s) => s.base !== null)).toHaveLength(1);
    expect(aligned.filter((s) => s.change === "added")).toHaveLength(1);
  });

  test("empty documents align to nothing", () => {
    expect(alignSections([], [], options)).toEqual([]);
  });
});

describe("changed lines", () => {
  test("shows only the lines that differ, from each side", () => {
    expect(changedLines("same\nport 5432\nend", "same\nport 5433\nend")).toEqual({ base: "port 5432", target: "port 5433" });
  });

  test("identical text has nothing to show", () => {
    expect(changedLines("a\nb", "a\nb")).toEqual({ base: "", target: "" });
  });

  test("a line repeated more often on one side counts as changed", () => {
    expect(changedLines("a", "a\na")).toEqual({ base: "", target: "a" });
  });
});

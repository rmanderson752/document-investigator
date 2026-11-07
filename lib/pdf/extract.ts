import { getDocumentProxy } from "unpdf";
import { MAX_PAGES } from "@/lib/config";
import { IngestError } from "@/lib/ingest/errors";

export interface Line {
  text: string;
  x0: number;
  x1: number;
  y: number;
  size: number;
  fontFamily: string | null;
  page: number;
}

export interface OutlineItem {
  title: string;
  depth: number;
  page: number | null;
  top: number | null;
}

export interface ExtractedPdf {
  pageCount: number;
  pages: Line[][];
  outline: OutlineItem[];
}

interface PdfTextItem {
  str: string;
  transform: number[];
  width: number;
  fontName: string;
}

type PdfProxy = Awaited<ReturnType<typeof getDocumentProxy>>;

const cleanText = (text: string) => text.replace(/ /g, " ").trim();

function groupLines(items: PdfTextItem[], styles: Record<string, { fontFamily?: string }>, page: number): Line[] {
  const lines: (Line & { fonts: Record<string, number> })[] = [];
  let current: (typeof lines)[number] | null = null;

  for (const item of items) {
    const size = Math.hypot(item.transform[2], item.transform[3]);
    const x = item.transform[4];
    const y = item.transform[5];
    if (!current || Math.abs(y - current.y) > Math.max(current.size, size) * 0.5) {
      current = { text: "", x0: x, x1: x, y, size: 0, fontFamily: null, page, fonts: {} };
      lines.push(current);
    }
    if (!item.str) continue;
    const gap = x - current.x1;
    if (current.text && gap > size * 0.15 && !current.text.endsWith(" ") && !item.str.startsWith(" ")) {
      current.text += " ";
    }
    current.text += item.str;
    current.x1 = Math.max(current.x1, x + item.width);
    if (item.str.trim()) {
      current.size = Math.max(current.size, size);
      current.fonts[item.fontName] = (current.fonts[item.fontName] ?? 0) + item.str.length;
    }
  }

  return lines
    .filter((l) => l.text.trim())
    .map(({ fonts, ...line }) => {
      const top = Object.entries(fonts).sort((a, b) => b[1] - a[1])[0]?.[0];
      return { ...line, text: cleanText(line.text), fontFamily: top ? (styles[top]?.fontFamily ?? null) : null };
    });
}

async function readOutline(pdf: PdfProxy): Promise<OutlineItem[]> {
  const out: OutlineItem[] = [];
  const walk = async (items: Awaited<ReturnType<PdfProxy["getOutline"]>> | undefined, depth: number) => {
    for (const item of items ?? []) {
      let page: number | null = null;
      let top: number | null = null;
      try {
        const dest = typeof item.dest === "string" ? await pdf.getDestination(item.dest) : item.dest;
        const ref = dest?.[0];
        if (ref && typeof ref === "object") page = (await pdf.getPageIndex(ref as never)) + 1;
        else if (typeof ref === "number") page = ref + 1;
        const kind = (dest?.[1] as { name?: string } | undefined)?.name;
        if (kind === "XYZ") top = (dest?.[3] as number | null) ?? null;
        else if (kind === "FitH" || kind === "FitBH") top = (dest?.[2] as number | null) ?? null;
      } catch {
        // A broken bookmark is treated as having no location.
      }
      out.push({ title: cleanText(item.title), depth, page, top });
      await walk(item.items, depth + 1);
    }
  };
  await walk(await pdf.getOutline(), 1);
  return out;
}

export async function extractPdf(data: Uint8Array, maxPages: number = MAX_PAGES): Promise<ExtractedPdf> {
  let pdf: PdfProxy;
  try {
    pdf = await getDocumentProxy(data, { verbosity: 0 });
  } catch (error) {
    throw new IngestError("invalid_pdf", `Could not open this file as a PDF: ${(error as Error).message}`);
  }
  if (pdf.numPages > maxPages) {
    throw new IngestError("too_many_pages", `This PDF has ${pdf.numPages} pages. The limit is ${maxPages}.`);
  }

  const pages: Line[][] = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    const content = await page.getTextContent();
    const items = content.items.filter((i) => "str" in i) as unknown as PdfTextItem[];
    pages.push(groupLines(items, content.styles, n));
    page.cleanup();
  }
  return { pageCount: pdf.numPages, pages, outline: await readOutline(pdf) };
}

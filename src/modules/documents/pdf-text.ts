/**
 * Leitura da camada de texto de PDFs gerados por editores (Word, LibreOffice etc.), sem IA e sem
 * serviço externo. PDFs digitalizados (só imagem) não têm essa camada e devolvem páginas vazias.
 */

interface TextItem {
  str?: string;
  hasEOL?: boolean;
}

interface PdfDocument {
  numPages: number;
  getPage(page: number): Promise<{ getTextContent(): Promise<{ items: TextItem[] }>; cleanup(): void }>;
  loadingTask: { destroy(): Promise<void> };
}

interface Unpdf {
  getDocumentProxy(data: Uint8Array, options?: { verbosity?: number }): Promise<PdfDocument>;
}

/** Abaixo disso a página é tratada como sem texto (só número de página, carimbo etc.) */
const MIN_PAGE_CHARS = 20;

// unpdf só existe como módulo ES; o TypeScript (commonjs) transformaria import() em require()
const importEsm = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<unknown>;
let unpdf: Promise<Unpdf> | undefined;

/** Junta os pedaços de texto de uma página em linhas, sem espaços repetidos */
export function pageText(items: TextItem[]): string {
  const raw = items.map((item) => (item.str ?? "") + (item.hasEOL ? "\n" : "")).join("");
  return raw
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim()) // espaços, tabs e espaço rígido viram um espaço
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Texto das páginas from..to (limitadas ao total do arquivo); página sem texto vem com content vazio */
export async function pdfPagesText(bytes: Buffer, from: number, to: number) {
  unpdf ??= importEsm("unpdf") as Promise<Unpdf>;
  const { getDocumentProxy } = await unpdf;
  const pdf = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0 }); // 0 = só erros
  try {
    const last = Math.min(to, pdf.numPages);
    const pages: { page: number; content: string }[] = [];
    for (let number = from; number <= last; number++) {
      const page = await pdf.getPage(number);
      const content = pageText((await page.getTextContent()).items);
      page.cleanup();
      pages.push({ page: number, content: content.replace(/\s/g, "").length >= MIN_PAGE_CHARS ? content : "" });
    }
    return { pageCount: pdf.numPages, pages };
  } finally {
    await pdf.loadingTask.destroy();
  }
}

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { env } from '../config/env.js';

const execFileAsync = promisify(execFile);

let cachedPythonSpec: { bin: string; baseArgs: string[] } | null = null;

async function canImportPyMuPdf(
  bin: string,
  baseArgs: string[]
): Promise<boolean> {
  try {
    await execFileAsync(bin, [...baseArgs, '-c', 'import pymupdf'], {
      timeout: 8000,
    });
    return true;
  } catch {
    return false;
  }
}

export async function resolvePythonWithPyMuPdf(): Promise<{
  bin: string;
  baseArgs: string[];
}> {
  if (cachedPythonSpec) {
    return cachedPythonSpec;
  }

  const candidates: Array<{ bin: string; baseArgs: string[] }> = [];
  if (env.pythonBin) {
    candidates.push({ bin: env.pythonBin, baseArgs: [] });
  }

  const localAppData = process.env.LOCALAPPDATA || '';
  if (process.platform === 'win32') {
    candidates.push({ bin: 'py', baseArgs: ['-3.12'] });
    if (localAppData) {
      candidates.push({
        bin: path.join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe'),
        baseArgs: [],
      });
      candidates.push({
        bin: path.join(localAppData, 'Programs', 'Python', 'Python313', 'python.exe'),
        baseArgs: [],
      });
      candidates.push({
        bin: path.join(localAppData, 'Programs', 'Python', 'Python314', 'python.exe'),
        baseArgs: [],
      });
    }
  }
  candidates.push({ bin: 'python', baseArgs: [] });
  candidates.push({ bin: 'python3', baseArgs: [] });

  for (const candidate of candidates) {
    if (await canImportPyMuPdf(candidate.bin, candidate.baseArgs)) {
      cachedPythonSpec = candidate;
      return candidate;
    }
  }

  throw new Error(
    'Unable to find a Python interpreter with pymupdf installed. Set PYTHON_BIN in .env to a Python executable that has pymupdf.'
  );
}

export interface PdfScanInfo {
  pages: number;
  meta: Record<string, string>;
}

/**
 * Uses the existing extract.py scan_document() function directly without modifying extract.py.
 */
export async function inspectPdf(pdfPath: string): Promise<PdfScanInfo> {
  if (!fs.existsSync(env.extractScriptPath)) {
    throw new Error(`extract.py not found at ${env.extractScriptPath}`);
  }
  const py = await resolvePythonWithPyMuPdf();
  const inline = [
    'import json, sys, pymupdf as fitz',
    'doc = fitz.open(sys.argv[1])',
    'if doc.needs_pass: raise SystemExit("PDF_PASSWORD_PROTECTED")',
    'info = {"pages": len(doc), "meta": doc.metadata or {}}',
    'doc.close()',
    'print(json.dumps(info))',
  ].join('\n');

  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      py.bin,
      [...py.baseArgs, '-c', inline, pdfPath],
      { timeout: 60000, maxBuffer: 10 * 1024 * 1024 }
    ));
  } catch (err) {
    const details = err as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
    const message = `${details.message || ''} ${details.stderr || ''}`;
    if (message.includes('PDF_PASSWORD_PROTECTED')) {
      throw new Error('PDF is password protected. Remove the password and upload it again.');
    }
    if (details.killed || details.code === 'ETIMEDOUT') {
      throw new Error('PDF inspection timed out. Try a smaller or less damaged PDF.');
    }
    throw new Error('PDF is corrupted or cannot be read. Please repair it and upload it again.');
  }

  const parsed = JSON.parse(stdout.trim()) as PdfScanInfo;
  return {
    pages: Math.max(1, Number(parsed.pages || 1)),
    meta: parsed.meta || {},
  };
}

/**
 * Runs extract.py unchanged for the selected page range and returns the generated book.md text.
 */
export async function extractPdfRange(
  pdfPath: string,
  outDir: string,
  startPage: number,
  endPage: number,
  timeoutMs: number = 180000
): Promise<{ markdownPath: string; markdown: string }> {
  if (!fs.existsSync(env.extractScriptPath)) {
    throw new Error(`extract.py not found at ${env.extractScriptPath}`);
  }

  fs.mkdirSync(outDir, { recursive: true });
  const py = await resolvePythonWithPyMuPdf();
  const pageSpec = `${startPage}-${endPage}`;

  await execFileAsync(
    py.bin,
    [
      ...py.baseArgs,
      env.extractScriptPath,
      pdfPath,
      '-o',
      outDir,
      '--pages',
      pageSpec,
      '--workers',
      '2',
    ],
    {
      cwd: env.rootDir,
      timeout: timeoutMs,
      maxBuffer: 20 * 1024 * 1024,
    }
  );

  const markdownPath = path.join(outDir, 'book.md');
  if (!fs.existsSync(markdownPath)) {
    throw new Error(`extract.py completed without generating ${markdownPath}`);
  }

  const markdown = fs.readFileSync(markdownPath, 'utf-8');
  return { markdownPath, markdown };
}

/** Create a one-page PDF before extraction so only selected pages enter the parser. */
export async function cutPdfPage(
  pdfPath: string,
  pageNumber: number,
  outputPath: string
): Promise<void> {
  const py = await resolvePythonWithPyMuPdf();
  const inline = [
    'import sys, pymupdf as fitz',
    'src=fitz.open(sys.argv[1])',
    'page=int(sys.argv[3])',
    'if src.needs_pass: raise SystemExit("PDF_PASSWORD_PROTECTED")',
    'if page < 1 or page > len(src): raise SystemExit("PDF_PAGE_RANGE_INVALID")',
    'out=fitz.open()',
    'out.insert_pdf(src, from_page=page-1, to_page=page-1)',
    'out.save(sys.argv[2])',
    'out.close(); src.close()',
  ].join('\n');
  try {
    await execFileAsync(
      py.bin,
      [...py.baseArgs, '-c', inline, pdfPath, outputPath, String(pageNumber)],
      { timeout: 15000, maxBuffer: 1024 * 1024 }
    );
  } catch (err) {
    const details = err as NodeJS.ErrnoException & { stderr?: string };
    const message = `${details.message || ''} ${details.stderr || ''}`;
    if (message.includes('PDF_PASSWORD_PROTECTED')) {
      throw new Error('PDF is password protected. Remove the password and upload it again.');
    }
    if (message.includes('PDF_PAGE_RANGE_INVALID')) {
      throw new Error(`Page ${pageNumber} is outside this PDF.`);
    }
    throw new Error('PDF is corrupted or cannot be read.');
  }
}

export async function renderPdfPagePng(
  pdfPath: string,
  pageNumber: number,
  outputPath: string
): Promise<Buffer> {
  const py = await resolvePythonWithPyMuPdf();
  const inline = [
    'import sys, pymupdf as fitz',
    'doc=fitz.open(sys.argv[1])',
    'if doc.needs_pass: raise SystemExit("PDF_PASSWORD_PROTECTED")',
    'page=int(sys.argv[3])',
    'if page < 1 or page > len(doc): raise SystemExit("PDF_PAGE_RANGE_INVALID")',
    'doc[page-1].get_pixmap(matrix=fitz.Matrix(2,2), alpha=False).save(sys.argv[2])',
    'doc.close()',
  ].join('\n');
  await execFileAsync(
    py.bin,
    [...py.baseArgs, '-c', inline, pdfPath, outputPath, String(pageNumber)],
    { timeout: 15000, maxBuffer: 1024 * 1024 }
  );
  return fs.readFileSync(outputPath);
}

export interface ParsedMarkdownPages {
  hasPageMarkers: boolean;
  minPage: number;
  maxPage: number;
  totalPages: number;
  pageNumbers: number[];
  pages: Map<number, string>;
}

const PAGE_MARKER_LINE_RE =
  /^\s*(?:<!--\s*page\s*:?\s*(\d+)\s*-->|---\s*page\s*:?\s*(\d+)\s*---|\[page\s*:?\s*(\d+)\]|#{1,3}\s*page\s+(\d+)\b.*)$/i;

export function parseMarkdownPages(markdown: string): ParsedMarkdownPages {
  const normalized = markdown.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const pages = new Map<number, string[]>();

  let currentPage: number | null = null;
  let foundMarkers = false;
  const preface: string[] = [];

  for (const line of lines) {
    const match = line.match(PAGE_MARKER_LINE_RE);
    if (match) {
      const pageNum = Number(match[1] || match[2] || match[3] || match[4]);
      if (Number.isInteger(pageNum) && pageNum >= 1) {
        foundMarkers = true;
        currentPage = pageNum;
        if (!pages.has(currentPage)) {
          pages.set(currentPage, []);
        }
        if (preface.length > 0 && currentPage !== null) {
          const prefaceText = preface.join('\n').trim();
          if (prefaceText) {
            pages.get(currentPage)!.push(prefaceText);
          }
          preface.length = 0;
        }
        continue;
      }
    }

    if (currentPage === null) {
      preface.push(line);
    } else {
      pages.get(currentPage)!.push(line);
    }
  }

  if (!foundMarkers) {
    const single = new Map<number, string>();
    single.set(1, normalized.trim());
    return {
      hasPageMarkers: false,
      minPage: 1,
      maxPage: 1,
      totalPages: 1,
      pageNumbers: [1],
      pages: single,
    };
  }

  const pageNumbers = Array.from(pages.keys()).sort((a, b) => a - b);
  const pageTextMap = new Map<number, string>();
  for (const p of pageNumbers) {
    pageTextMap.set(p, (pages.get(p) || []).join('\n').trim());
  }

  const minPage = pageNumbers[0] ?? 1;
  const maxPage = pageNumbers[pageNumbers.length - 1] ?? 1;

  return {
    hasPageMarkers: true,
    minPage,
    maxPage,
    totalPages: maxPage,
    pageNumbers,
    pages: pageTextMap,
  };
}

/**
 * Strips local image references generated by extract.py (since images must not be embedded or attached)
 * while retaining any OCR or text-in-figure content and all original headings/structure.
 */
export function sanitizeSourceMarkdownForAi(markdown: string): string {
  return markdown
    .replace(/!\[[^\]]*\]\(images\/[^)]+\)/gi, '[Diagram/visual figure in source material]')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function sliceMarkdownByPageRange(
  markdown: string,
  startPage: number,
  endPage: number
): {
  slicedMarkdown: string;
  pageMap: Map<number, string>;
  includedPages: number[];
} {
  const parsed = parseMarkdownPages(markdown);
  const pageMap = new Map<number, string>();

  if (!parsed.hasPageMarkers) {
    const content = sanitizeSourceMarkdownForAi(parsed.pages.get(1) || '');
    pageMap.set(1, content);
    return {
      slicedMarkdown: `<!-- page 1 -->\n${content}`,
      pageMap,
      includedPages: [1],
    };
  }

  const includedPages = parsed.pageNumbers.filter(
    (p) => p >= startPage && p <= endPage
  );
  const chunks: string[] = [];

  for (const pageNum of includedPages) {
    const raw = parsed.pages.get(pageNum) || '';
    const cleaned = sanitizeSourceMarkdownForAi(raw);
    pageMap.set(pageNum, cleaned);
    chunks.push(`<!-- page ${pageNum} -->\n${cleaned}`);
  }

  return {
    slicedMarkdown: chunks.join('\n\n'),
    pageMap,
    includedPages,
  };
}

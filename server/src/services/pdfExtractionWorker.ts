import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getCourseById } from '../db/courseRepo.js';
import {
  getNextPdfPage,
  getPdfExtractionStatus,
  listPdfExtractionCourseIds,
  setCourseExtractionState,
  updatePdfPage,
} from '../db/pdfPageRepo.js';
import {
  assessPdfPageQuality,
} from '../extractor/pdfQuality.js';
import {
  cutPdfPage,
  extractPdfRange,
  renderPdfPagePng,
  sliceMarkdownByPageRange,
} from '../extractor/pdfExtractor.js';
import { GeminiFlashOcrProvider } from '../extractor/ocrProvider.js';
import { getStorage } from '../storage/cloudinaryStorage.js';

const OCR_MAX_ATTEMPTS = 3;
const OCR_PROVIDER = new GeminiFlashOcrProvider();

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function processOnePage(
  courseId: string,
  sourcePdf: string,
  workDir: string,
  deadlineAt: number,
  startPage: number,
  endPage: number
): Promise<boolean> {
  const page = await getNextPdfPage(courseId, startPage, endPage);
  if (!page) return false;
  const course = await getCourseById(courseId);
  if (!course) return false;

  const singlePagePdf = path.join(workDir, `page-${page.page_number}.pdf`);
  const outDir = path.join(workDir, `out-${page.page_number}`);
  try {
    if (page.status === 'pending') {
      await cutPdfPage(sourcePdf, page.page_number, singlePagePdf);
      const extracted = await extractPdfRange(singlePagePdf, outDir, 1, 1, 15000);
      const sliced = sliceMarkdownByPageRange(extracted.markdown, 1, 1);
      const markdown = sliced.pageMap.get(1) || '';
      const quality = assessPdfPageQuality(markdown, course.name);
      if (quality.needsOcr) {
        await updatePdfPage(page.id, {
          markdown,
          method: 'text',
          status: 'ocr_needed',
          quality_score: quality.score,
          error: quality.reasons.join('; '),
        });
      } else {
        await updatePdfPage(page.id, {
          markdown,
          method: 'text',
          status: 'extracted',
          quality_score: quality.score,
          error: null,
        });
        return true;
      }
    } else {
      await cutPdfPage(sourcePdf, page.page_number, singlePagePdf);
    }

    if (Date.now() > deadlineAt - 14000) return false;
    const imagePath = path.join(workDir, `page-${page.page_number}.png`);
    const image = await renderPdfPagePng(singlePagePdf, 1, imagePath);
    let lastError = 'OCR did not complete.';
    for (let attempt = 0; attempt < OCR_MAX_ATTEMPTS; attempt += 1) {
      if (Date.now() > deadlineAt - 13000) return false;
      try {
        const markdown = await OCR_PROVIDER.transcribePage(image);
        const quality = assessPdfPageQuality(markdown, course.name);
        if (quality.needsOcr && quality.score < 0.1) {
          throw new Error(`OCR output still failed page quality checks: ${quality.reasons.join('; ')}`);
        }
        await updatePdfPage(page.id, {
          markdown,
          method: 'ocr',
          status: 'ocr_done',
          quality_score: quality.score,
          error: null,
        });
        return true;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        if (lastError.includes('GEMINI_API_KEY is required')) break;
        if (attempt < OCR_MAX_ATTEMPTS - 1) await sleep(500 * (attempt + 1));
      }
    }
    await updatePdfPage(page.id, {
      markdown: page.markdown,
      method: 'ocr',
      status: 'failed',
      quality_score: page.quality_score,
      error: lastError,
    });
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await updatePdfPage(page.id, {
      markdown: page.markdown,
      status: 'failed',
      quality_score: page.quality_score,
      error: message,
    });
    return true;
  }
}

/** Process a small persisted page batch so Render restarts do not lose progress. */
export async function processPdfExtractionBatch(
  deadlineAt: number,
  maxPages: number = 5
): Promise<string[]> {
  const completedCourseIds: string[] = [];
  const courseIds = await listPdfExtractionCourseIds();
  for (const courseId of courseIds) {
    if (Date.now() > deadlineAt - 15000) break;
    const course = await getCourseById(courseId);
    if (!course || course.source_type !== 'pdf') continue;
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `pdf-job-${courseId}-`));
    const sourcePdf = path.join(workDir, 'source.pdf');
    let processed = 0;
    try {
      await getStorage().downloadAssetToFile({
        publicId: course.source_public_id,
        resourceType: (course.source_resource_type as 'raw') || 'raw',
        destPath: sourcePdf,
      });
      while (processed < maxPages && Date.now() < deadlineAt - 1000) {
        const didProcess = await processOnePage(
          courseId,
          sourcePdf,
          workDir,
          deadlineAt,
          course.start_page,
          course.end_page
        );
        if (!didProcess) break;
        processed += 1;
      }
      const status = await getPdfExtractionStatus(
        courseId,
        course.start_page,
        course.end_page
      );
      const allTerminal = status.total > 0 && status.done >= status.total;
      if (allTerminal) {
        const warning = status.failedPages.length
          ? `; failed pages: ${status.failedPages.join(', ')}`
          : '';
        await setCourseExtractionState(
          courseId,
          'done',
          `${status.done}/${status.total} pages extracted${warning}`
        );
        completedCourseIds.push(courseId);
      } else {
        await setCourseExtractionState(
          courseId,
          'running',
          `${status.done}/${status.total} pages extracted`
        );
      }
    } catch (err) {
      // Keep the persisted job running; transient Cloudinary/network errors are retried next tick.
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[pdf extraction] Course ${courseId} will retry: ${message}`);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
  return completedCourseIds;
}

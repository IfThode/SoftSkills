import crypto from 'node:crypto';
import { getDb, type DbExecutor } from './connection.js';

export type PdfPageStatus =
  | 'pending'
  | 'extracted'
  | 'ocr_needed'
  | 'ocr_done'
  | 'failed';

export interface PdfPageRecord {
  id: string;
  course_id: string;
  page_number: number;
  markdown: string;
  method: 'text' | 'ocr';
  status: PdfPageStatus;
  quality_score: number | null;
  error: string | null;
}

export async function ensurePdfPageRows(
  courseId: string,
  startPage: number,
  endPage: number,
  db: DbExecutor = getDb()
): Promise<void> {
  const values: unknown[] = [];
  const tuples: string[] = [];
  for (let page = startPage; page <= endPage; page += 1) {
    const id = `pdf-${crypto.createHash('sha256').update(`${courseId}:${page}`).digest('hex').slice(0, 32)}`;
    const offset = values.length;
    values.push(id, courseId, page);
    tuples.push(`($${offset + 1}, $${offset + 2}, $${offset + 3})`);
  }
  if (tuples.length === 0) return;
  await db.query(
    `INSERT INTO pdf_pages (id, course_id, page_number)
     VALUES ${tuples.join(', ')}
     ON CONFLICT (course_id, page_number) DO NOTHING`,
    values
  );
}

export async function setCourseExtractionState(
  courseId: string,
  status: 'idle' | 'running' | 'done' | 'failed',
  progress: string,
  db: DbExecutor = getDb()
): Promise<void> {
  await db.query(
    `UPDATE courses SET extraction_status = $1, extraction_progress = $2,
       updated_at = NOW() WHERE id = $3`,
    [status, progress, courseId]
  );
}

export async function listPdfExtractionCourseIds(
  limit: number = 10,
  db: DbExecutor = getDb()
): Promise<string[]> {
  const res = await db.query<{ course_id: string }>(
    `SELECT DISTINCT p.course_id
     FROM pdf_pages p JOIN courses c ON c.id = p.course_id
     WHERE c.extraction_status = 'running'
       AND p.page_number BETWEEN c.start_page AND c.end_page
       AND p.status IN ('pending', 'ocr_needed')
     ORDER BY p.course_id ASC LIMIT $1`,
    [Math.min(25, Math.max(1, limit))]
  );
  return res.rows.map((row) => row.course_id);
}

export async function listPdfCoursesReadyForGeneration(
  db: DbExecutor = getDb()
): Promise<string[]> {
  const res = await db.query<{ id: string }>(
    `SELECT id FROM courses
     WHERE source_type = 'pdf'
       AND extraction_status = 'done'
       AND (status = 'generating' OR (status = 'error' AND generation_progress IS NOT NULL))
     ORDER BY updated_at ASC LIMIT 10`
  );
  return res.rows.map((row) => row.id);
}

export async function getNextPdfPage(
  courseId: string,
  startPage: number,
  endPage: number,
  db: DbExecutor = getDb()
): Promise<PdfPageRecord | null> {
  const res = await db.query<Record<string, unknown>>(
    `SELECT * FROM pdf_pages
     WHERE course_id = $1 AND page_number BETWEEN $2 AND $3
       AND status IN ('pending', 'ocr_needed')
     ORDER BY page_number ASC LIMIT 1`,
    [courseId, startPage, endPage]
  );
  const row = res.rows[0];
  return row
    ? {
        id: String(row.id),
        course_id: String(row.course_id),
        page_number: Number(row.page_number),
        markdown: String(row.markdown || ''),
        method: row.method === 'ocr' ? 'ocr' : 'text',
        status: row.status as PdfPageStatus,
        quality_score: row.quality_score === null ? null : Number(row.quality_score),
        error: row.error ? String(row.error) : null,
      }
    : null;
}

export async function updatePdfPage(
  pageId: string,
  update: {
    markdown?: string;
    method?: 'text' | 'ocr';
    status: PdfPageStatus;
    quality_score?: number | null;
    error?: string | null;
  },
  db: DbExecutor = getDb()
): Promise<void> {
  await db.query(
    `UPDATE pdf_pages SET markdown = COALESCE($1, markdown),
       method = COALESCE($2, method), status = $3,
       quality_score = $4, error = $5, updated_at = NOW()
     WHERE id = $6`,
    [update.markdown ?? null, update.method ?? null, update.status,
      update.quality_score ?? null, update.error ?? null, pageId]
  );
}

export async function listPdfPages(
  courseId: string,
  startPage: number,
  endPage: number,
  db: DbExecutor = getDb()
): Promise<PdfPageRecord[]> {
  const res = await db.query<Record<string, unknown>>(
    `SELECT * FROM pdf_pages
     WHERE course_id = $1 AND page_number BETWEEN $2 AND $3
     ORDER BY page_number ASC`,
    [courseId, startPage, endPage]
  );
  return res.rows.map((row) => ({
    id: String(row.id),
    course_id: String(row.course_id),
    page_number: Number(row.page_number),
    markdown: String(row.markdown || ''),
    method: row.method === 'ocr' ? 'ocr' : 'text',
    status: row.status as PdfPageStatus,
    quality_score: row.quality_score === null ? null : Number(row.quality_score),
    error: row.error ? String(row.error) : null,
  }));
}

export async function getPdfExtractionStatus(
  courseId: string,
  startPage: number,
  endPage: number,
  db: DbExecutor = getDb()
): Promise<{
  status: 'idle' | 'running' | 'done' | 'failed';
  progress: string;
  total: number;
  done: number;
  failedPages: number[];
  pages: PdfPageRecord[];
}> {
  const [courseRes, pages] = await Promise.all([
    db.query<{ extraction_status: string; extraction_progress: string }>(
      'SELECT extraction_status, extraction_progress FROM courses WHERE id = $1',
      [courseId]
    ),
    listPdfPages(courseId, startPage, endPage, db),
  ]);
  const terminal = pages.filter((p) => ['extracted', 'ocr_done', 'failed'].includes(p.status));
  return {
    status: (courseRes.rows[0]?.extraction_status as 'idle' | 'running' | 'done' | 'failed') || 'idle',
    progress: courseRes.rows[0]?.extraction_progress || `${terminal.length}/${pages.length}`,
    total: pages.length,
    done: terminal.length,
    failedPages: pages.filter((p) => p.status === 'failed').map((p) => p.page_number),
    pages,
  };
}

export async function retryFailedPdfPages(
  courseId: string,
  startPage: number,
  endPage: number,
  db: DbExecutor = getDb()
): Promise<number> {
  const res = await db.query(
    `UPDATE pdf_pages SET
       status = CASE WHEN method = 'ocr' THEN 'ocr_needed' ELSE 'pending' END,
       error = NULL, updated_at = NOW()
     WHERE course_id = $1 AND page_number BETWEEN $2 AND $3 AND status = 'failed'`,
    [courseId, startPage, endPage]
  );
  return res.rowCount || 0;
}

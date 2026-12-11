-- Additive reliability migration. Existing lesson/course state names are preserved.
-- `retry_count`, `next_retry_at`, `delivered_at`, and `last_error` already exist and remain authoritative.
ALTER TABLE lessons ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ;
ALTER TABLE lessons ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
UPDATE lessons SET attempts = GREATEST(attempts, retry_count + CASE WHEN delivered_at IS NOT NULL THEN 1 ELSE 0 END);
UPDATE lessons SET locked_at = updated_at
  WHERE status = 'sending' AND locked_at IS NULL;

ALTER TABLE courses ADD COLUMN IF NOT EXISTS extraction_status TEXT NOT NULL DEFAULT 'idle';
ALTER TABLE courses ADD COLUMN IF NOT EXISTS extraction_progress TEXT NOT NULL DEFAULT '';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'courses_extraction_status_check') THEN
    ALTER TABLE courses ADD CONSTRAINT courses_extraction_status_check
      CHECK (extraction_status IN ('idle', 'running', 'done', 'failed'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS pdf_pages (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  page_number INTEGER NOT NULL CHECK (page_number > 0),
  markdown TEXT NOT NULL DEFAULT '',
  method TEXT NOT NULL DEFAULT 'text' CHECK (method IN ('text', 'ocr')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'extracted', 'ocr_needed', 'ocr_done', 'failed')),
  quality_score REAL,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(course_id, page_number)
);

CREATE INDEX IF NOT EXISTS idx_lessons_delivery_retry
  ON lessons(status, next_retry_at, locked_at);
CREATE INDEX IF NOT EXISTS idx_courses_delivery_schedule
  ON courses(status, next_delivery_at);
CREATE INDEX IF NOT EXISTS idx_pdf_pages_course_status
  ON pdf_pages(course_id, status, page_number);

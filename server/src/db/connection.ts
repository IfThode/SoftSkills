import {
  Pool,
  type PoolClient,
  type QueryResult,
  type QueryResultRow,
} from 'pg';
import { env } from '../config/env.js';

export interface DbExecutor {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[]
  ): Promise<QueryResult<T>>;
}

let poolInstance: Pool | null = null;
let testExecutorOverride: DbExecutor | null = null;

function resolveSslConfig(
  connectionString: string
): false | { rejectUnauthorized: boolean } {
  const lower = connectionString.toLowerCase();
  if (lower.includes('sslmode=disable')) {
    return false;
  }
  const isLocal =
    lower.includes('localhost') ||
    lower.includes('127.0.0.1') ||
    lower.includes('::1');
  if (isLocal && !lower.includes('sslmode=require')) {
    return false;
  }
  return { rejectUnauthorized: false };
}

export function createPgPool(connectionString: string, max: number = 10): Pool {
  if (!connectionString) {
    throw new Error(
      'DATABASE_URL is not configured. Provide your Neon PostgreSQL connection string.'
    );
  }
  return new Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 12000,
    ssl: resolveSslConfig(connectionString),
  });
}

export function getDb(): DbExecutor {
  if (testExecutorOverride) {
    return testExecutorOverride;
  }
  if (!poolInstance) {
    poolInstance = createPgPool(env.databaseUrl, 10);
    poolInstance.on('error', (err) => {
      console.error('[db] Unexpected Neon PostgreSQL pool error:', err.message);
    });
  }
  return poolInstance;
}

export function setDbExecutorForTest(executor: DbExecutor | null): void {
  testExecutorOverride = executor;
}

export async function withTransaction<T>(
  fn: (client: DbExecutor) => Promise<T>
): Promise<T> {
  if (testExecutorOverride) {
    return fn(testExecutorOverride);
  }
  const pool = getDb() as Pool;
  const client: PoolClient = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS courses (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    source_type TEXT NOT NULL CHECK (source_type IN ('pdf', 'md')),
    original_filename TEXT NOT NULL,
    source_public_id TEXT NOT NULL,
    source_resource_type TEXT NOT NULL DEFAULT 'raw',
    source_url TEXT NOT NULL,
    extracted_md_public_id TEXT,
    extracted_md_resource_type TEXT DEFAULT 'raw',
    extracted_md_url TEXT,
    extracted_images_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    total_pages INTEGER NOT NULL DEFAULT 1,
    start_page INTEGER NOT NULL DEFAULT 1,
    end_page INTEGER NOT NULL DEFAULT 1,
    total_days INTEGER NOT NULL DEFAULT 7,
    daily_send_time TEXT NOT NULL DEFAULT '09:00',
    timezone TEXT NOT NULL DEFAULT 'UTC',
    day_numbering_mode TEXT NOT NULL DEFAULT 'topic' CHECK (day_numbering_mode IN ('topic', 'course')),
    telegram_chat_id TEXT NOT NULL DEFAULT '',
    telegram_group_name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'generating', 'ready', 'active', 'paused', 'completed', 'error')),
    generation_progress TEXT,
    next_due_day INTEGER,
    next_delivery_at TIMESTAMPTZ,
    extraction_status TEXT NOT NULL DEFAULT 'idle' CHECK (extraction_status IN ('idle', 'running', 'done', 'failed')),
    extraction_progress TEXT NOT NULL DEFAULT '',
    last_error TEXT,
    pdf_reading_seconds INTEGER NOT NULL DEFAULT 0 CHECK (pdf_reading_seconds >= 0),
    pdf_last_read_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS course_topics (
    id TEXT PRIMARY KEY,
    course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
    course_topic_name TEXT NOT NULL,
    topic_slug TEXT NOT NULL,
    telegram_topic_name TEXT NOT NULL DEFAULT '',
    message_thread_id INTEGER,
    sort_order INTEGER NOT NULL DEFAULT 0,
    UNIQUE(course_id, topic_slug)
  );

  CREATE TABLE IF NOT EXISTS lessons (
    id TEXT PRIMARY KEY,
    course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
    topic_id TEXT NOT NULL REFERENCES course_topics(id) ON DELETE RESTRICT,
    study_day INTEGER NOT NULL,
    topic_day_number INTEGER NOT NULL,
    filename TEXT NOT NULL,
    cloudinary_public_id TEXT,
    cloudinary_resource_type TEXT NOT NULL DEFAULT 'raw',
    cloudinary_url TEXT,
    title TEXT NOT NULL,
    source_pages_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    outline_sections_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    learning_objectives TEXT NOT NULL DEFAULT '',
    prerequisite_summary TEXT NOT NULL DEFAULT '',
    has_content BOOLEAN NOT NULL DEFAULT FALSE,
    read_progress INTEGER NOT NULL DEFAULT 0 CHECK (read_progress >= 0 AND read_progress <= 100),
    reading_seconds INTEGER NOT NULL DEFAULT 0 CHECK (reading_seconds >= 0),
    last_read_at TIMESTAMPTZ,
    status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'generating', 'ready', 'sending', 'delivered', 'failed')),
    delivery_mode TEXT CHECK (delivery_mode IN ('scheduled', 'manual_override', 'manual_resend', 'retry')),
    attempts INTEGER NOT NULL DEFAULT 0,
    retry_count INTEGER NOT NULL DEFAULT 0,
    next_retry_at TIMESTAMPTZ,
    locked_at TIMESTAMPTZ,
    last_error TEXT,
    telegram_message_id BIGINT,
    generated_at TIMESTAMPTZ,
    delivered_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(course_id, filename)
  );

  CREATE TABLE IF NOT EXISTS delivery_logs (
    id BIGSERIAL PRIMARY KEY,
    course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
    lesson_id TEXT REFERENCES lessons(id) ON DELETE SET NULL,
    study_day INTEGER NOT NULL,
    filename TEXT NOT NULL,
    telegram_chat_id TEXT NOT NULL,
    message_thread_id INTEGER NOT NULL,
    trigger_type TEXT NOT NULL CHECK (trigger_type IN ('scheduled', 'manual_override', 'manual_resend', 'retry')),
    status TEXT NOT NULL CHECK (status IN ('delivered', 'failed')),
    telegram_message_id BIGINT,
    error_message TEXT,
    attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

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

  CREATE TABLE IF NOT EXISTS gemini_api_keys (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL DEFAULT 'gemini' CHECK (provider IN ('gemini', 'groq')),
    label TEXT NOT NULL DEFAULT '',
    api_key_encrypted TEXT NOT NULL,
    masked_key TEXT NOT NULL,
    key_fingerprint TEXT NOT NULL UNIQUE,
    source TEXT NOT NULL DEFAULT 'ui' CHECK (source IN ('env', 'ui')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'rate_limited', 'invalid', 'disabled')),
    cooldown_until TIMESTAMPTZ,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    total_requests INTEGER NOT NULL DEFAULT 0,
    last_used_at TIMESTAMPTZ,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS app_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- Non-destructive incremental upgrades preserving all existing Neon records
  ALTER TABLE gemini_api_keys
    ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'gemini';

  ALTER TABLE lessons
    ADD COLUMN IF NOT EXISTS read_progress INTEGER NOT NULL DEFAULT 0;

  ALTER TABLE lessons
    ADD COLUMN IF NOT EXISTS reading_seconds INTEGER NOT NULL DEFAULT 0;

  ALTER TABLE lessons
    ADD COLUMN IF NOT EXISTS last_read_at TIMESTAMPTZ;

  ALTER TABLE courses
    ADD COLUMN IF NOT EXISTS pdf_reading_seconds INTEGER NOT NULL DEFAULT 0;

  ALTER TABLE courses
    ADD COLUMN IF NOT EXISTS pdf_last_read_at TIMESTAMPTZ;

  ALTER TABLE courses
    ADD COLUMN IF NOT EXISTS extraction_status TEXT NOT NULL DEFAULT 'idle';

  ALTER TABLE courses
    ADD COLUMN IF NOT EXISTS extraction_progress TEXT NOT NULL DEFAULT '';

  DO $$ BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint WHERE conname = 'courses_extraction_status_check'
    ) THEN
      ALTER TABLE courses ADD CONSTRAINT courses_extraction_status_check
        CHECK (extraction_status IN ('idle', 'running', 'done', 'failed'));
    END IF;
  END $$;

  ALTER TABLE lessons
    ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ;

  ALTER TABLE lessons
    ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;

  UPDATE lessons SET attempts = GREATEST(attempts, retry_count + CASE WHEN delivered_at IS NOT NULL THEN 1 ELSE 0 END);

  UPDATE lessons SET locked_at = updated_at
    WHERE status = 'sending' AND locked_at IS NULL;

  DO $$
  DECLARE
    con_name TEXT;
  BEGIN
    FOR con_name IN
      SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      WHERE t.relname = 'gemini_api_keys'
        AND c.contype = 'c'
        AND pg_get_constraintdef(c.oid) ILIKE '%provider%'
    LOOP
      EXECUTE format('ALTER TABLE gemini_api_keys DROP CONSTRAINT IF EXISTS %I', con_name);
    END LOOP;
    ALTER TABLE gemini_api_keys
      ADD CONSTRAINT gemini_api_keys_provider_check CHECK (provider IN ('gemini', 'groq'));

    FOR con_name IN
      SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      WHERE t.relname = 'lessons'
        AND c.contype = 'c'
        AND pg_get_constraintdef(c.oid) ILIKE '%delivery_mode%'
        AND pg_get_constraintdef(c.oid) NOT ILIKE '%manual_resend%'
    LOOP
      EXECUTE format('ALTER TABLE lessons DROP CONSTRAINT IF EXISTS %I', con_name);
    END LOOP;
    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      WHERE t.relname = 'lessons'
        AND c.contype = 'c'
        AND pg_get_constraintdef(c.oid) ILIKE '%manual_resend%'
    ) THEN
      ALTER TABLE lessons
        ADD CONSTRAINT lessons_delivery_mode_check
        CHECK (delivery_mode IN ('scheduled', 'manual_override', 'manual_resend', 'retry'));
    END IF;

    FOR con_name IN
      SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      WHERE t.relname = 'delivery_logs'
        AND c.contype = 'c'
        AND pg_get_constraintdef(c.oid) ILIKE '%trigger_type%'
        AND pg_get_constraintdef(c.oid) NOT ILIKE '%manual_resend%'
    LOOP
      EXECUTE format('ALTER TABLE delivery_logs DROP CONSTRAINT IF EXISTS %I', con_name);
    END LOOP;
    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      WHERE t.relname = 'delivery_logs'
        AND c.contype = 'c'
        AND pg_get_constraintdef(c.oid) ILIKE '%manual_resend%'
    ) THEN
      ALTER TABLE delivery_logs
        ADD CONSTRAINT delivery_logs_trigger_type_check
        CHECK (trigger_type IN ('scheduled', 'manual_override', 'manual_resend', 'retry'));
    END IF;
  END $$;

  CREATE INDEX IF NOT EXISTS idx_lessons_course_day ON lessons(course_id, study_day);
  CREATE INDEX IF NOT EXISTS idx_lessons_status ON lessons(status);
  CREATE INDEX IF NOT EXISTS idx_delivery_logs_course ON delivery_logs(course_id, attempted_at DESC);
  CREATE INDEX IF NOT EXISTS idx_gemini_keys_status ON gemini_api_keys(status, cooldown_until);
  CREATE INDEX IF NOT EXISTS idx_ai_keys_provider_status ON gemini_api_keys(provider, status, cooldown_until);
  CREATE INDEX IF NOT EXISTS idx_lessons_delivery_retry ON lessons(status, next_retry_at, locked_at);
  CREATE INDEX IF NOT EXISTS idx_courses_delivery_schedule ON courses(status, next_delivery_at);
  CREATE INDEX IF NOT EXISTS idx_pdf_pages_course_status ON pdf_pages(course_id, status, page_number);
`;

export async function runMigrations(
  directConnectionString: string = env.databaseDirectUrl
): Promise<void> {
  if (testExecutorOverride) {
    await testExecutorOverride.query(SCHEMA_SQL);
    return;
  }

  const directPool = createPgPool(directConnectionString, 2);
  try {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await directPool.query(SCHEMA_SQL);
        lastError = undefined;
        break;
      } catch (err) {
        lastError = err;
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
        }
      }
    }
    if (lastError) throw lastError;
  } finally {
    await directPool.end();
  }
}

export async function recoverStaleInFlightStates(): Promise<void> {
  const db = getDb();
  await db.query(
    `UPDATE lessons
     SET status = CASE WHEN has_content THEN 'ready' ELSE 'failed' END,
         last_error = COALESCE(last_error, 'Interrupted by server restart or timeout'),
         locked_at = NULL,
         updated_at = NOW()
     WHERE status IN ('sending', 'generating')
       AND updated_at < NOW() - INTERVAL '5 minutes'`
  );

  await db.query(
    `UPDATE courses
     SET status = 'error',
         last_error = COALESCE(last_error, 'Lesson generation interrupted by server restart or timeout'),
         updated_at = NOW()
     WHERE status = 'generating'
       AND updated_at < NOW() - INTERVAL '10 minutes'
       AND NOT (source_type = 'pdf' AND extraction_status = 'running')`
  );
}

export async function initDatabase(): Promise<void> {
  if (!testExecutorOverride && !env.databaseUrl) {
    throw new Error('DATABASE_URL environment variable is required.');
  }
  await runMigrations();
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await getDb().query('SELECT 1');
      lastError = undefined;
      break;
    } catch (err) {
      lastError = err;
      if (attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
      }
    }
  }
  if (lastError) throw lastError;
  await recoverStaleInFlightStates();
}

export async function checkDatabaseHealth(): Promise<boolean> {
  try {
    await getDb().query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

export async function tryWithAdvisoryLock<T>(
  lockId: number,
  fn: () => Promise<T>
): Promise<{ acquired: boolean; result?: T }> {
  if (testExecutorOverride) {
    const result = await fn();
    return { acquired: true, result };
  }

  const pool = getDb() as Pool;
  const client = await pool.connect();
  let acquired = false;
  try {
    const res = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [lockId]
    );
    acquired = Boolean(res.rows[0]?.locked);
    if (!acquired) {
      return { acquired: false };
    }
    const result = await fn();
    return { acquired: true, result };
  } finally {
    if (acquired) {
      await client
        .query('SELECT pg_advisory_unlock($1)', [lockId])
        .catch(() => {});
    }
    client.release();
  }
}

export async function closeDatabase(): Promise<void> {
  if (poolInstance) {
    await poolInstance.end();
    poolInstance = null;
  }
}

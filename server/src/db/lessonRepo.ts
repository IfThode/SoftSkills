import crypto from 'node:crypto';
import { getDb, withTransaction, type DbExecutor } from './connection.js';

export type LessonStatus =
  | 'planned'
  | 'generating'
  | 'ready'
  | 'sending'
  | 'delivered'
  | 'failed';

export type DeliveryMode =
  | 'scheduled'
  | 'manual_override'
  | 'manual_resend'
  | 'retry';

export interface LessonRecord {
  id: string;
  course_id: string;
  topic_id: string;
  study_day: number;
  topic_day_number: number;
  filename: string;
  cloudinary_public_id: string | null;
  cloudinary_resource_type: string;
  cloudinary_url: string | null;
  title: string;
  learning_objectives: string;
  prerequisite_summary: string;
  has_content: boolean;
  read_progress: number;
  reading_seconds: number;
  last_read_at: string | null;
  status: LessonStatus;
  delivery_mode: DeliveryMode | null;
  attempts: number;
  retry_count: number;
  next_retry_at: string | null;
  locked_at: string | null;
  last_error: string | null;
  telegram_message_id: number | null;
  generated_at: string | null;
  delivered_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface LessonView extends LessonRecord {
  course_topic_name: string;
  topic_slug: string;
  telegram_topic_name: string;
  message_thread_id: number | null;
  source_pages: number[];
  outline_sections: string[];
}

export interface DeliveryLogRecord {
  id: number;
  course_id: string;
  lesson_id: string | null;
  study_day: number;
  filename: string;
  telegram_chat_id: string;
  message_thread_id: number;
  trigger_type: DeliveryMode;
  status: 'delivered' | 'failed';
  telegram_message_id: number | null;
  error_message: string | null;
  attempted_at: string;
}

function toIso(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function parseJsonArray<T>(val: unknown): T[] {
  if (Array.isArray(val)) return val as T[];
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function hydrateLesson(row: Record<string, unknown>): LessonView {
  return {
    id: String(row.id),
    course_id: String(row.course_id),
    topic_id: String(row.topic_id),
    study_day: Number(row.study_day),
    topic_day_number: Number(row.topic_day_number),
    filename: String(row.filename),
    cloudinary_public_id: row.cloudinary_public_id
      ? String(row.cloudinary_public_id)
      : null,
    cloudinary_resource_type: String(row.cloudinary_resource_type || 'raw'),
    cloudinary_url: row.cloudinary_url ? String(row.cloudinary_url) : null,
    title: String(row.title),
    learning_objectives: String(row.learning_objectives || ''),
    prerequisite_summary: String(row.prerequisite_summary || ''),
    has_content: Boolean(row.has_content),
    read_progress: Math.min(100, Math.max(0, Number(row.read_progress || 0))),
    reading_seconds: Math.max(0, Number(row.reading_seconds || 0)),
    last_read_at: toIso(row.last_read_at),
    status: row.status as LessonStatus,
    delivery_mode: (row.delivery_mode as DeliveryMode | null) ?? null,
    attempts: Number(row.attempts || 0),
    retry_count: Number(row.retry_count || 0),
    next_retry_at: toIso(row.next_retry_at),
    locked_at: toIso(row.locked_at),
    last_error: row.last_error ? String(row.last_error) : null,
    telegram_message_id:
      row.telegram_message_id !== null && row.telegram_message_id !== undefined
        ? Number(row.telegram_message_id)
        : null,
    generated_at: toIso(row.generated_at),
    delivered_at: toIso(row.delivered_at),
    created_at: toIso(row.created_at) || new Date().toISOString(),
    updated_at: toIso(row.updated_at) || new Date().toISOString(),
    course_topic_name: String(row.course_topic_name || ''),
    topic_slug: String(row.topic_slug || ''),
    telegram_topic_name: String(row.telegram_topic_name || ''),
    message_thread_id:
      row.message_thread_id !== null && row.message_thread_id !== undefined
        ? Number(row.message_thread_id)
        : null,
    source_pages: parseJsonArray<number>(row.source_pages_json),
    outline_sections: parseJsonArray<string>(row.outline_sections_json),
  };
}

export async function listLessonsByCourse(
  courseId: string,
  db: DbExecutor = getDb()
): Promise<LessonView[]> {
  const res = await db.query<Record<string, unknown>>(
    `SELECT l.*, t.course_topic_name, t.topic_slug, t.telegram_topic_name, t.message_thread_id
     FROM lessons l
     JOIN course_topics t ON t.id = l.topic_id
     WHERE l.course_id = $1
     ORDER BY l.study_day ASC, t.sort_order ASC, l.filename ASC`,
    [courseId]
  );
  return res.rows.map(hydrateLesson);
}

export async function getLessonById(
  lessonId: string,
  db: DbExecutor = getDb()
): Promise<LessonView | null> {
  const res = await db.query<Record<string, unknown>>(
    `SELECT l.*, t.course_topic_name, t.topic_slug, t.telegram_topic_name, t.message_thread_id
     FROM lessons l
     JOIN course_topics t ON t.id = l.topic_id
     WHERE l.id = $1`,
    [lessonId]
  );
  return res.rows[0] ? hydrateLesson(res.rows[0]) : null;
}

export async function deleteNonDeliveredLessons(
  courseId: string,
  db: DbExecutor = getDb()
): Promise<void> {
  await db.query(
    `DELETE FROM lessons WHERE course_id = $1 AND status != 'delivered'`,
    [courseId]
  );
}

export async function deleteLessonById(
  lessonId: string,
  db: DbExecutor = getDb()
): Promise<LessonView | null> {
  const existing = await getLessonById(lessonId, db);
  if (!existing) return null;
  await db.query('DELETE FROM lessons WHERE id = $1', [lessonId]);
  return existing;
}

export async function deleteLessonsByCourse(
  courseId: string,
  db: DbExecutor = getDb()
): Promise<LessonView[]> {
  const existing = await listLessonsByCourse(courseId, db);
  if (existing.length === 0) return [];
  await db.query('DELETE FROM lessons WHERE course_id = $1', [courseId]);
  return existing;
}

export async function insertPlannedLessons(
  courseId: string,
  items: Array<{
    topic_id: string;
    study_day: number;
    topic_day_number: number;
    filename: string;
    title: string;
    source_pages: number[];
    outline_sections: string[];
    learning_objectives: string;
    prerequisite_summary: string;
  }>,
  preserveDelivered: boolean = true
): Promise<LessonView[]> {
  const now = new Date().toISOString();

  await withTransaction(async (tx) => {
    if (preserveDelivered) {
      await tx.query(
        `DELETE FROM lessons WHERE course_id = $1 AND status != 'delivered'`,
        [courseId]
      );
    } else {
      await tx.query('DELETE FROM lessons WHERE course_id = $1', [courseId]);
    }

    const existingRes = await tx.query<{ filename: string }>(
      'SELECT filename FROM lessons WHERE course_id = $1',
      [courseId]
    );
    const existingFilenames = new Set(existingRes.rows.map((r) => r.filename));

    for (const item of items) {
      if (existingFilenames.has(item.filename)) continue;

      await tx.query(
        `INSERT INTO lessons (
          id, course_id, topic_id, study_day, topic_day_number, filename,
          title, source_pages_json, outline_sections_json,
          learning_objectives, prerequisite_summary, has_content, status,
          created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, FALSE, 'planned', $12, $13)`,
        [
          crypto.randomUUID(),
          courseId,
          item.topic_id,
          item.study_day,
          item.topic_day_number,
          item.filename,
          item.title,
          JSON.stringify(item.source_pages),
          JSON.stringify(item.outline_sections),
          item.learning_objectives,
          item.prerequisite_summary,
          now,
          now,
        ]
      );
    }
  });

  return listLessonsByCourse(courseId);
}

export async function updateLessonContentMeta(
  lessonId: string,
  patch: {
    title?: string;
    cloudinary_public_id?: string | null;
    cloudinary_resource_type?: string;
    cloudinary_url?: string | null;
    has_content?: boolean;
    status?: LessonStatus;
    last_error?: string | null;
    generated_at?: string | null;
  },
  db: DbExecutor = getDb()
): Promise<LessonView | null> {
  const current = await getLessonById(lessonId, db);
  if (!current) return null;

  const now = new Date().toISOString();
  await db.query(
    `UPDATE lessons SET
      title = $1,
      cloudinary_public_id = $2,
      cloudinary_resource_type = $3,
      cloudinary_url = $4,
      has_content = $5,
      status = $6,
      last_error = $7,
      generated_at = $8,
      updated_at = $9
     WHERE id = $10`,
    [
      patch.title !== undefined ? patch.title : current.title,
      patch.cloudinary_public_id !== undefined
        ? patch.cloudinary_public_id
        : current.cloudinary_public_id,
      patch.cloudinary_resource_type !== undefined
        ? patch.cloudinary_resource_type
        : current.cloudinary_resource_type,
      patch.cloudinary_url !== undefined
        ? patch.cloudinary_url
        : current.cloudinary_url,
      patch.has_content !== undefined ? patch.has_content : current.has_content,
      patch.status !== undefined ? patch.status : current.status,
      patch.last_error !== undefined ? patch.last_error : current.last_error,
      patch.generated_at !== undefined
        ? patch.generated_at
        : current.generated_at,
      now,
      lessonId,
    ]
  );

  return getLessonById(lessonId, db);
}

async function claimLessonWithStatuses(
  lessonId: string,
  allowResend: boolean,
  db: DbExecutor = getDb()
): Promise<boolean> {
  const now = new Date().toISOString();
  const sql = allowResend
    ? `UPDATE lessons
       SET status = 'sending', attempts = attempts + 1, locked_at = $1, updated_at = $1
       WHERE id = $2
         AND status = 'delivered'
         AND has_content = TRUE
       RETURNING id`
    : `UPDATE lessons
       SET status = 'sending', attempts = attempts + 1, locked_at = $1, updated_at = $1
       WHERE id = $2
         AND status IN ('ready', 'failed')
         AND has_content = TRUE
       RETURNING id`;
  const res = await db.query<{ id: string }>(sql, [now, lessonId]);
  return (res.rowCount || 0) === 1;
}

/**
 * Claim one due lesson in a single PostgreSQL statement. SKIP LOCKED makes this
 * safe across independent Render instances and external cron triggers.
 */
export async function claimDueLessons(
  limit: number = 1,
  maxRetries: number = 5,
  db: DbExecutor = getDb()
): Promise<LessonView[]> {
  const boundedLimit = Math.min(20, Math.max(1, Math.floor(limit)));
  const res = await db.query<Record<string, unknown>>(
    `WITH candidates AS (
       SELECT l.id
       FROM lessons l
       JOIN courses c ON c.id = l.course_id
       WHERE c.status = 'active'
         AND l.has_content = TRUE
         AND (
           (l.status = 'ready'
             AND c.next_due_day = l.study_day
             AND c.next_delivery_at <= NOW())
           OR (l.status = 'failed'
             AND l.retry_count < $2
             AND l.next_retry_at IS NOT NULL
             AND l.next_retry_at <= NOW())
           OR (l.status = 'sending'
             AND l.locked_at < NOW() - INTERVAL '5 minutes')
         )
       ORDER BY COALESCE(l.next_retry_at, c.next_delivery_at, l.updated_at) ASC,
                l.study_day ASC, l.id ASC
       LIMIT $1
       FOR UPDATE OF l SKIP LOCKED
     ), claimed AS (
       UPDATE lessons l
       SET status = 'sending', attempts = attempts + 1, locked_at = NOW(), updated_at = NOW()
       FROM candidates c
       WHERE l.id = c.id
       RETURNING l.*
     )
     SELECT claimed.*, t.course_topic_name, t.topic_slug,
            t.telegram_topic_name, t.message_thread_id
     FROM claimed
     JOIN course_topics t ON t.id = claimed.topic_id
     ORDER BY claimed.study_day ASC, claimed.filename ASC`,
    [boundedLimit, maxRetries]
  );
  return res.rows.map(hydrateLesson);
}

/**
 * Atomically acquire send lock in PostgreSQL so concurrent cron ticks/clicks cannot double-send.
 */
export async function claimLessonForDelivery(
  lessonId: string,
  db: DbExecutor = getDb()
): Promise<boolean> {
  return claimLessonWithStatuses(lessonId, false, db);
}

/**
 * Atomically acquire send lock for an intentional manual resend of a previously delivered lesson.
 */
export async function claimLessonForResend(
  lessonId: string,
  db: DbExecutor = getDb()
): Promise<boolean> {
  return claimLessonWithStatuses(lessonId, true, db);
}

/**
 * Restores a previously delivered lesson after a manual resend attempt fails,
 * preserving its prior successful delivery record without turning it back into pending retry.
 */
export async function restoreLessonDeliveredState(
  lessonId: string,
  errorMessage: string,
  db: DbExecutor = getDb()
): Promise<LessonView | null> {
  const now = new Date().toISOString();
  await db.query(
    `UPDATE lessons SET
      status = 'delivered',
      last_error = $1,
      locked_at = NULL,
      updated_at = $2
     WHERE id = $3`,
    [errorMessage, now, lessonId]
  );

  return getLessonById(lessonId, db);
}

export async function markLessonDelivered(
  lessonId: string,
  details: {
    delivery_mode: DeliveryMode;
    telegram_message_id: number | null;
    delivered_at: string;
  },
  db: DbExecutor = getDb()
): Promise<LessonView | null> {
  await db.query(
    `UPDATE lessons SET
      status = 'delivered',
      delivery_mode = $1,
      telegram_message_id = $2,
      delivered_at = $3,
      next_retry_at = NULL,
      locked_at = NULL,
      last_error = NULL,
      updated_at = $4
     WHERE id = $5`,
    [
      details.delivery_mode,
      details.telegram_message_id,
      details.delivered_at,
      details.delivered_at,
      lessonId,
    ]
  );

  return getLessonById(lessonId, db);
}

export async function markLessonFailed(
  lessonId: string,
  details: {
    error_message: string;
    next_retry_at: string | null;
  },
  db: DbExecutor = getDb()
): Promise<LessonView | null> {
  const now = new Date().toISOString();
  await db.query(
    `UPDATE lessons SET
      status = 'failed',
      retry_count = retry_count + 1,
      next_retry_at = $1,
      last_error = $2,
      updated_at = $3,
      locked_at = NULL
     WHERE id = $4`,
    [details.next_retry_at, details.error_message, now, lessonId]
  );

  return getLessonById(lessonId, db);
}

export async function scheduleLessonRetryWithoutPenalty(
  lessonId: string,
  details: { error_message: string; next_retry_at: string },
  db: DbExecutor = getDb()
): Promise<LessonView | null> {
  const now = new Date().toISOString();
  await db.query(
    `UPDATE lessons SET
      status = 'failed',
      attempts = GREATEST(0, attempts - 1),
      next_retry_at = $1,
      last_error = $2,
      locked_at = NULL,
      updated_at = $3
     WHERE id = $4`,
    [details.next_retry_at, details.error_message, now, lessonId]
  );
  return getLessonById(lessonId, db);
}

export async function recordDeliveryLog(
  entry: {
    course_id: string;
    lesson_id: string | null;
    study_day: number;
    filename: string;
    telegram_chat_id: string;
    message_thread_id: number;
    trigger_type: DeliveryMode;
    status: 'delivered' | 'failed';
    telegram_message_id?: number | null;
    error_message?: string | null;
  },
  db: DbExecutor = getDb()
): Promise<void> {
  await db.query(
    `INSERT INTO delivery_logs (
      course_id, lesson_id, study_day, filename, telegram_chat_id,
      message_thread_id, trigger_type, status, telegram_message_id,
      error_message, attempted_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      entry.course_id,
      entry.lesson_id,
      entry.study_day,
      entry.filename,
      entry.telegram_chat_id,
      entry.message_thread_id,
      entry.trigger_type,
      entry.status,
      entry.telegram_message_id ?? null,
      entry.error_message ?? null,
      new Date().toISOString(),
    ]
  );
}

export async function listDeliveryLogs(
  courseId: string,
  limit: number = 100,
  db: DbExecutor = getDb()
): Promise<DeliveryLogRecord[]> {
  const res = await db.query<Record<string, unknown>>(
    `SELECT * FROM delivery_logs
     WHERE course_id = $1
     ORDER BY attempted_at DESC, id DESC
     LIMIT $2`,
    [courseId, limit]
  );
  return res.rows.map((r) => ({
    id: Number(r.id),
    course_id: String(r.course_id),
    lesson_id: r.lesson_id ? String(r.lesson_id) : null,
    study_day: Number(r.study_day),
    filename: String(r.filename),
    telegram_chat_id: String(r.telegram_chat_id),
    message_thread_id: Number(r.message_thread_id),
    trigger_type: r.trigger_type as DeliveryMode,
    status: r.status as 'delivered' | 'failed',
    telegram_message_id:
      r.telegram_message_id !== null && r.telegram_message_id !== undefined
        ? Number(r.telegram_message_id)
        : null,
    error_message: r.error_message ? String(r.error_message) : null,
    attempted_at: toIso(r.attempted_at) || new Date().toISOString(),
  }));
}

export async function listLessonsDueForRetry(
  nowIso: string,
  maxRetries: number = 5,
  db: DbExecutor = getDb()
): Promise<LessonView[]> {
  const res = await db.query<Record<string, unknown>>(
    `SELECT l.*, t.course_topic_name, t.topic_slug, t.telegram_topic_name, t.message_thread_id
     FROM lessons l
     JOIN course_topics t ON t.id = l.topic_id
     JOIN courses c ON c.id = l.course_id
     WHERE c.status = 'active'
       AND l.status = 'failed'
       AND l.retry_count < $1
       AND l.next_retry_at IS NOT NULL
       AND l.next_retry_at <= $2
     ORDER BY l.next_retry_at ASC`,
    [maxRetries, nowIso]
  );
  return res.rows.map(hydrateLesson);
}

export async function findNextPendingStudyDay(
  courseId: string,
  db: DbExecutor = getDb()
): Promise<number | null> {
  const res = await db.query<{ next_day: number | null }>(
    `SELECT MIN(study_day) AS next_day
     FROM lessons
     WHERE course_id = $1
       AND status != 'delivered'`,
    [courseId]
  );
  const raw = res.rows[0]?.next_day;
  return raw !== null && raw !== undefined ? Number(raw) : null;
}

export async function recordLessonReadingActivity(
  lessonId: string,
  input: {
    read_progress?: number;
    delta_seconds?: number;
    allow_decrease?: boolean;
  },
  db: DbExecutor = getDb()
): Promise<LessonView | null> {
  const normalizedProgress =
    input.read_progress !== undefined && Number.isFinite(input.read_progress)
      ? Math.min(100, Math.max(0, Math.round(input.read_progress)))
      : null;
  const normalizedDeltaSeconds =
    input.delta_seconds !== undefined && Number.isFinite(input.delta_seconds)
      ? Math.min(3600, Math.max(0, Math.round(input.delta_seconds)))
      : 0;
  const allowDecrease = Boolean(input.allow_decrease);
  const now = new Date().toISOString();

  const res = await db.query(
    `UPDATE lessons SET
      read_progress = CASE
        WHEN $1::integer IS NULL THEN COALESCE(read_progress, 0)
        WHEN $2::boolean THEN $1::integer
        ELSE GREATEST(COALESCE(read_progress, 0), $1::integer)
      END,
      reading_seconds = COALESCE(reading_seconds, 0) + $3::integer,
      last_read_at = CASE
        WHEN $3::integer > 0 OR ($1::integer IS NOT NULL AND $1::integer > 0) THEN $4::timestamptz
        ELSE last_read_at
      END,
      updated_at = $4::timestamptz
     WHERE id = $5`,
    [normalizedProgress, allowDecrease, normalizedDeltaSeconds, now, lessonId]
  );

  if ((res.rowCount || 0) === 0) return null;
  return getLessonById(lessonId, db);
}

export async function resetLessonReadingActivity(
  lessonId: string,
  db: DbExecutor = getDb()
): Promise<LessonView | null> {
  const now = new Date().toISOString();
  const res = await db.query(
    `UPDATE lessons
     SET read_progress = 0,
         reading_seconds = 0,
         last_read_at = NULL,
         updated_at = $1::timestamptz
     WHERE id = $2`,
    [now, lessonId]
  );

  if ((res.rowCount || 0) === 0) return null;
  return getLessonById(lessonId, db);
}

export async function deleteDeliveryLogById(
  courseId: string,
  logId: number,
  db: DbExecutor = getDb()
): Promise<boolean> {
  const res = await db.query(
    'DELETE FROM delivery_logs WHERE id = $1 AND course_id = $2',
    [logId, courseId]
  );
  return (res.rowCount || 0) > 0;
}

export async function clearDeliveryLogsByCourse(
  courseId: string,
  db: DbExecutor = getDb()
): Promise<number> {
  const res = await db.query(
    'DELETE FROM delivery_logs WHERE course_id = $1',
    [courseId]
  );
  return res.rowCount || 0;
}

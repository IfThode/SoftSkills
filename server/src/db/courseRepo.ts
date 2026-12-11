import crypto from 'node:crypto';
import { getDb, withTransaction, type DbExecutor } from './connection.js';

export type SourceType = 'pdf' | 'md';
export type DayNumberingMode = 'topic' | 'course';
export type CourseStatus =
  | 'draft'
  | 'generating'
  | 'ready'
  | 'active'
  | 'paused'
  | 'completed'
  | 'error';

export interface ExtractedImageRef {
  filename: string;
  public_id: string;
  resource_type: 'image';
  url: string;
}

export interface CourseRecord {
  id: string;
  name: string;
  source_type: SourceType;
  original_filename: string;
  source_public_id: string;
  source_resource_type: string;
  source_url: string;
  extracted_md_public_id: string | null;
  extracted_md_resource_type: string | null;
  extracted_md_url: string | null;
  extracted_images: ExtractedImageRef[];
  total_pages: number;
  start_page: number;
  end_page: number;
  total_days: number;
  daily_send_time: string;
  timezone: string;
  day_numbering_mode: DayNumberingMode;
  telegram_chat_id: string;
  telegram_group_name: string;
  status: CourseStatus;
  generation_progress: string | null;
  next_due_day: number | null;
  next_delivery_at: string | null;
  extraction_status: 'idle' | 'running' | 'done' | 'failed';
  extraction_progress: string;
  last_error: string | null;
  pdf_reading_seconds: number;
  pdf_last_read_at: string | null;
  reading_progress: number;
  total_reading_seconds: number;
  lessons_count: number;
  lessons_read_count: number;
  created_at: string;
  updated_at: string;
}

export interface CourseTopicRecord {
  id: string;
  course_id: string;
  course_topic_name: string;
  topic_slug: string;
  telegram_topic_name: string;
  message_thread_id: number | null;
  sort_order: number;
}

export interface CourseWithTopics extends CourseRecord {
  topics: CourseTopicRecord[];
}

function toIso(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function hydrateCourse(row: Record<string, unknown>): CourseRecord {
  let images: ExtractedImageRef[] = [];
  const rawImages = row.extracted_images_json;
  if (Array.isArray(rawImages)) {
    images = rawImages as ExtractedImageRef[];
  } else if (typeof rawImages === 'string') {
    try {
      images = JSON.parse(rawImages) as ExtractedImageRef[];
    } catch {
      images = [];
    }
  }

  return {
    id: String(row.id),
    name: String(row.name),
    source_type: row.source_type as SourceType,
    original_filename: String(row.original_filename),
    source_public_id: String(row.source_public_id),
    source_resource_type: String(row.source_resource_type || 'raw'),
    source_url: String(row.source_url),
    extracted_md_public_id: row.extracted_md_public_id
      ? String(row.extracted_md_public_id)
      : null,
    extracted_md_resource_type: row.extracted_md_resource_type
      ? String(row.extracted_md_resource_type)
      : null,
    extracted_md_url: row.extracted_md_url ? String(row.extracted_md_url) : null,
    extracted_images: images,
    total_pages: Number(row.total_pages),
    start_page: Number(row.start_page),
    end_page: Number(row.end_page),
    total_days: Number(row.total_days),
    daily_send_time: String(row.daily_send_time),
    timezone: String(row.timezone),
    day_numbering_mode: row.day_numbering_mode as DayNumberingMode,
    telegram_chat_id: String(row.telegram_chat_id || ''),
    telegram_group_name: String(row.telegram_group_name || ''),
    status: row.status as CourseStatus,
    generation_progress: row.generation_progress
      ? String(row.generation_progress)
      : null,
    next_due_day:
      row.next_due_day !== null && row.next_due_day !== undefined
        ? Number(row.next_due_day)
        : null,
    next_delivery_at: toIso(row.next_delivery_at),
    extraction_status:
      (row.extraction_status as CourseRecord['extraction_status']) || 'idle',
    extraction_progress: String(row.extraction_progress || ''),
    last_error: row.last_error ? String(row.last_error) : null,
    pdf_reading_seconds: Math.max(0, Number(row.pdf_reading_seconds || 0)),
    pdf_last_read_at: toIso(row.pdf_last_read_at),
    reading_progress: Number(row.reading_progress || 0),
    total_reading_seconds: Number(row.total_reading_seconds || 0),
    lessons_count: Number(row.lessons_count || 0),
    lessons_read_count: Number(row.lessons_read_count || 0),
    created_at: toIso(row.created_at) || new Date().toISOString(),
    updated_at: toIso(row.updated_at) || new Date().toISOString(),
  };
}

interface CourseReadingAggregateRow {
  course_id: string;
  lessons_count: number | string;
  lessons_read_count: number | string;
  sum_read_progress: number | string;
  total_reading_seconds: number | string;
}

function buildCourseReadingStats(
  row?: CourseReadingAggregateRow,
  pdfReadingSeconds: number = 0
): {
  reading_progress: number;
  total_reading_seconds: number;
  lessons_count: number;
  lessons_read_count: number;
} {
  const safePdfSeconds = Math.max(0, Number(pdfReadingSeconds || 0));
  if (!row) {
    return {
      reading_progress: 0,
      total_reading_seconds: safePdfSeconds,
      lessons_count: 0,
      lessons_read_count: 0,
    };
  }
  const lessonsCount = Math.max(0, Number(row.lessons_count || 0));
  const lessonsReadCount = Math.max(0, Number(row.lessons_read_count || 0));
  const sumReadProgress = Math.max(0, Number(row.sum_read_progress || 0));
  const lessonReadingSeconds = Math.max(
    0,
    Number(row.total_reading_seconds || 0)
  );
  const readingProgress =
    lessonsCount > 0
      ? Math.min(100, Math.max(0, Math.round(sumReadProgress / lessonsCount)))
      : 0;
  return {
    reading_progress: readingProgress,
    total_reading_seconds: lessonReadingSeconds + safePdfSeconds,
    lessons_count: lessonsCount,
    lessons_read_count: lessonsReadCount,
  };
}

async function listAllCourseReadingAggregateRows(
  db: DbExecutor = getDb()
): Promise<Map<string, CourseReadingAggregateRow>> {
  const res = await db.query<CourseReadingAggregateRow>(
    `SELECT course_id,
            COUNT(*)::int AS lessons_count,
            COUNT(*) FILTER (WHERE read_progress >= 100)::int AS lessons_read_count,
            COALESCE(SUM(read_progress), 0)::int AS sum_read_progress,
            COALESCE(SUM(reading_seconds), 0)::int AS total_reading_seconds
     FROM lessons
     GROUP BY course_id`
  );
  const map = new Map<string, CourseReadingAggregateRow>();
  for (const row of res.rows) {
    map.set(String(row.course_id), row);
  }
  return map;
}

async function getCourseReadingStats(
  courseId: string,
  pdfReadingSeconds: number = 0,
  db: DbExecutor = getDb()
): Promise<ReturnType<typeof buildCourseReadingStats>> {
  const res = await db.query<CourseReadingAggregateRow>(
    `SELECT course_id,
            COUNT(*)::int AS lessons_count,
            COUNT(*) FILTER (WHERE read_progress >= 100)::int AS lessons_read_count,
            COALESCE(SUM(read_progress), 0)::int AS sum_read_progress,
            COALESCE(SUM(reading_seconds), 0)::int AS total_reading_seconds
     FROM lessons
     WHERE course_id = $1
     GROUP BY course_id`,
    [courseId]
  );
  return buildCourseReadingStats(res.rows[0], pdfReadingSeconds);
}

export function slugifyTopic(name: string): string {
  const cleaned = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'topic';
}

export async function createCourse(
  input: {
    id?: string;
    name: string;
    source_type: SourceType;
    original_filename: string;
    source_public_id: string;
    source_resource_type?: string;
    source_url: string;
    total_pages: number;
    start_page: number;
    end_page: number;
    total_days: number;
    daily_send_time: string;
    timezone: string;
    day_numbering_mode?: DayNumberingMode;
    telegram_chat_id?: string;
    telegram_group_name?: string;
  },
  db: DbExecutor = getDb()
): Promise<CourseWithTopics> {
  const id = input.id || crypto.randomUUID();
  const now = new Date().toISOString();

  await db.query(
    `INSERT INTO courses (
      id, name, source_type, original_filename,
      source_public_id, source_resource_type, source_url,
      total_pages, start_page, end_page, total_days,
      daily_send_time, timezone, day_numbering_mode,
      telegram_chat_id, telegram_group_name, status, created_at, updated_at
    ) VALUES (
      $1, $2, $3, $4,
      $5, $6, $7,
      $8, $9, $10, $11,
      $12, $13, $14,
      $15, $16, 'draft', $17, $18
    )`,
    [
      id,
      input.name.trim(),
      input.source_type,
      input.original_filename,
      input.source_public_id,
      input.source_resource_type || 'raw',
      input.source_url,
      input.total_pages,
      input.start_page,
      input.end_page,
      input.total_days,
      input.daily_send_time,
      input.timezone,
      input.day_numbering_mode ?? 'topic',
      (input.telegram_chat_id || '').trim(),
      (input.telegram_group_name || '').trim(),
      now,
      now,
    ]
  );

  return (await getCourseById(id, db))!;
}

export async function listCourseTopics(
  courseId: string,
  db: DbExecutor = getDb()
): Promise<CourseTopicRecord[]> {
  const res = await db.query<CourseTopicRecord>(
    `SELECT id, course_id, course_topic_name, topic_slug,
            telegram_topic_name, message_thread_id, sort_order
     FROM course_topics
     WHERE course_id = $1
     ORDER BY sort_order ASC, course_topic_name ASC`,
    [courseId]
  );
  return res.rows.map((r) => ({
    ...r,
    message_thread_id:
      r.message_thread_id !== null && r.message_thread_id !== undefined
        ? Number(r.message_thread_id)
        : null,
    sort_order: Number(r.sort_order),
  }));
}

export async function listCourses(
  db: DbExecutor = getDb()
): Promise<CourseWithTopics[]> {
  const [res, statsMap] = await Promise.all([
    db.query<Record<string, unknown>>(
      'SELECT * FROM courses ORDER BY created_at DESC'
    ),
    listAllCourseReadingAggregateRows(db),
  ]);
  return Promise.all(
    res.rows.map(async (row) => {
      const hydrated = hydrateCourse(row);
      const stats = buildCourseReadingStats(
        statsMap.get(hydrated.id),
        hydrated.pdf_reading_seconds
      );
      return {
        ...hydrated,
        ...stats,
        topics: await listCourseTopics(hydrated.id, db),
      };
    })
  );
}

export async function getCourseById(
  courseId: string,
  db: DbExecutor = getDb()
): Promise<CourseWithTopics | null> {
  const res = await db.query<Record<string, unknown>>(
    'SELECT * FROM courses WHERE id = $1',
    [courseId]
  );
  if (res.rows.length === 0) return null;
  const hydrated = hydrateCourse(res.rows[0]);
  const [topics, stats] = await Promise.all([
    listCourseTopics(courseId, db),
    getCourseReadingStats(courseId, hydrated.pdf_reading_seconds, db),
  ]);
  return {
    ...hydrated,
    ...stats,
    topics,
  };
}

export async function updateCourseConfig(
  courseId: string,
  patch: Partial<{
    name: string;
    start_page: number;
    end_page: number;
    total_days: number;
    daily_send_time: string;
    timezone: string;
    day_numbering_mode: DayNumberingMode;
    telegram_chat_id: string;
    telegram_group_name: string;
    extracted_md_public_id: string | null;
    extracted_md_resource_type: string | null;
    extracted_md_url: string | null;
    extracted_images: ExtractedImageRef[];
    status: CourseStatus;
    generation_progress: string | null;
    next_due_day: number | null;
    next_delivery_at: string | null;
    last_error: string | null;
  }>,
  db: DbExecutor = getDb()
): Promise<CourseWithTopics | null> {
  const existing = await getCourseById(courseId, db);
  if (!existing) return null;

  const updated = {
    name: patch.name !== undefined ? patch.name.trim() : existing.name,
    start_page: patch.start_page !== undefined ? patch.start_page : existing.start_page,
    end_page: patch.end_page !== undefined ? patch.end_page : existing.end_page,
    total_days: patch.total_days !== undefined ? patch.total_days : existing.total_days,
    daily_send_time:
      patch.daily_send_time !== undefined
        ? patch.daily_send_time
        : existing.daily_send_time,
    timezone: patch.timezone !== undefined ? patch.timezone : existing.timezone,
    day_numbering_mode:
      patch.day_numbering_mode !== undefined
        ? patch.day_numbering_mode
        : existing.day_numbering_mode,
    telegram_chat_id:
      patch.telegram_chat_id !== undefined
        ? patch.telegram_chat_id.trim()
        : existing.telegram_chat_id,
    telegram_group_name:
      patch.telegram_group_name !== undefined
        ? patch.telegram_group_name.trim()
        : existing.telegram_group_name,
    extracted_md_public_id:
      patch.extracted_md_public_id !== undefined
        ? patch.extracted_md_public_id
        : existing.extracted_md_public_id,
    extracted_md_resource_type:
      patch.extracted_md_resource_type !== undefined
        ? patch.extracted_md_resource_type
        : existing.extracted_md_resource_type,
    extracted_md_url:
      patch.extracted_md_url !== undefined
        ? patch.extracted_md_url
        : existing.extracted_md_url,
    extracted_images:
      patch.extracted_images !== undefined
        ? patch.extracted_images
        : existing.extracted_images,
    status: patch.status !== undefined ? patch.status : existing.status,
    generation_progress:
      patch.generation_progress !== undefined
        ? patch.generation_progress
        : existing.generation_progress,
    next_due_day:
      patch.next_due_day !== undefined ? patch.next_due_day : existing.next_due_day,
    next_delivery_at:
      patch.next_delivery_at !== undefined
        ? patch.next_delivery_at
        : existing.next_delivery_at,
    last_error:
      patch.last_error !== undefined ? patch.last_error : existing.last_error,
    updated_at: new Date().toISOString(),
  };

  await db.query(
    `UPDATE courses SET
      name = $1, start_page = $2, end_page = $3, total_days = $4,
      daily_send_time = $5, timezone = $6, day_numbering_mode = $7,
      telegram_chat_id = $8, telegram_group_name = $9,
      extracted_md_public_id = $10, extracted_md_resource_type = $11,
      extracted_md_url = $12, extracted_images_json = $13::jsonb,
      status = $14, generation_progress = $15, next_due_day = $16,
      next_delivery_at = $17, last_error = $18, updated_at = $19
     WHERE id = $20`,
    [
      updated.name,
      updated.start_page,
      updated.end_page,
      updated.total_days,
      updated.daily_send_time,
      updated.timezone,
      updated.day_numbering_mode,
      updated.telegram_chat_id,
      updated.telegram_group_name,
      updated.extracted_md_public_id,
      updated.extracted_md_resource_type,
      updated.extracted_md_url,
      JSON.stringify(updated.extracted_images),
      updated.status,
      updated.generation_progress,
      updated.next_due_day,
      updated.next_delivery_at,
      updated.last_error,
      updated.updated_at,
      courseId,
    ]
  );

  return getCourseById(courseId, db);
}

export interface TopicMappingInput {
  id?: string;
  course_topic_name: string;
  topic_slug?: string;
  telegram_topic_name?: string;
  message_thread_id?: number | null;
}

export async function replaceCourseTopics(
  courseId: string,
  topics: TopicMappingInput[]
): Promise<CourseTopicRecord[]> {
  return withTransaction(async (tx) => {
    const existingTopics = await listCourseTopics(courseId, tx);
    const existingById = new Map(existingTopics.map((t) => [t.id, t]));
    const existingBySlug = new Map(existingTopics.map((t) => [t.topic_slug, t]));
    const usedSlugs = new Set<string>();

    const normalized = topics.map((topic, index) => {
      const baseSlug = slugifyTopic(topic.topic_slug || topic.course_topic_name);
      let slug = baseSlug;
      let suffix = 2;
      while (usedSlugs.has(slug)) {
        slug = `${baseSlug}_${suffix}`;
        suffix += 1;
      }
      usedSlugs.add(slug);

      const matched =
        (topic.id ? existingById.get(topic.id) : undefined) ||
        existingBySlug.get(slug);

      return {
        id: matched?.id || topic.id || crypto.randomUUID(),
        course_id: courseId,
        course_topic_name: topic.course_topic_name.trim(),
        topic_slug: slug,
        telegram_topic_name: (topic.telegram_topic_name || '').trim(),
        message_thread_id:
          topic.message_thread_id !== undefined &&
          topic.message_thread_id !== null
            ? Number(topic.message_thread_id)
            : null,
        sort_order: index,
      };
    });

    const keepIds = new Set(normalized.map((n) => n.id));
    for (const old of existingTopics) {
      if (!keepIds.has(old.id)) {
        const res = await tx.query<{ cnt: string }>(
          'SELECT COUNT(*) AS cnt FROM lessons WHERE topic_id = $1',
          [old.id]
        );
        if (Number(res.rows[0]?.cnt || 0) > 0) {
          throw new Error(
            `Cannot remove topic "${old.course_topic_name}" because it already has generated lessons.`
          );
        }
        await tx.query('DELETE FROM course_topics WHERE id = $1', [old.id]);
      }
    }

    for (const item of normalized) {
      if (existingById.has(item.id)) {
        await tx.query(
          `UPDATE course_topics SET
            course_topic_name = $1, topic_slug = $2, telegram_topic_name = $3,
            message_thread_id = $4, sort_order = $5
           WHERE id = $6`,
          [
            item.course_topic_name,
            item.topic_slug,
            item.telegram_topic_name,
            item.message_thread_id,
            item.sort_order,
            item.id,
          ]
        );
      } else {
        await tx.query(
          `INSERT INTO course_topics (
            id, course_id, course_topic_name, topic_slug,
            telegram_topic_name, message_thread_id, sort_order
          ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            item.id,
            item.course_id,
            item.course_topic_name,
            item.topic_slug,
            item.telegram_topic_name,
            item.message_thread_id,
            item.sort_order,
          ]
        );
      }
    }

    await tx.query('UPDATE courses SET updated_at = $1 WHERE id = $2', [
      new Date().toISOString(),
      courseId,
    ]);

    return listCourseTopics(courseId, tx);
  });
}

export async function deleteCourse(
  courseId: string,
  db: DbExecutor = getDb()
): Promise<boolean> {
  const res = await db.query('DELETE FROM courses WHERE id = $1', [courseId]);
  return (res.rowCount || 0) > 0;
}

export async function recordCoursePdfReadingActivity(
  courseId: string,
  deltaSeconds: number,
  db: DbExecutor = getDb()
): Promise<CourseWithTopics | null> {
  const safeDelta = Number.isFinite(deltaSeconds)
    ? Math.min(3600, Math.max(0, Math.round(deltaSeconds)))
    : 0;
  const now = new Date().toISOString();

  const res = await db.query(
    `UPDATE courses
     SET pdf_reading_seconds = COALESCE(pdf_reading_seconds, 0) + $1::integer,
         pdf_last_read_at = CASE WHEN $1::integer > 0 THEN $2::timestamptz ELSE pdf_last_read_at END,
         updated_at = $2::timestamptz
     WHERE id = $3`,
    [safeDelta, now, courseId]
  );

  if ((res.rowCount || 0) === 0) return null;
  return getCourseById(courseId, db);
}

export async function resetCoursePdfReadingActivity(
  courseId: string,
  db: DbExecutor = getDb()
): Promise<CourseWithTopics | null> {
  const now = new Date().toISOString();
  const res = await db.query(
    `UPDATE courses
     SET pdf_reading_seconds = 0,
         pdf_last_read_at = NULL,
         updated_at = $1::timestamptz
     WHERE id = $2`,
    [now, courseId]
  );

  if ((res.rowCount || 0) === 0) return null;
  return getCourseById(courseId, db);
}

export async function resetAllCourseReadingActivity(
  courseId: string,
  db?: DbExecutor
): Promise<CourseWithTopics | null> {
  const now = new Date().toISOString();
  let updatedRows = 0;

  const executeReset = async (exec: DbExecutor) => {
    const res = await exec.query(
      `UPDATE courses
       SET pdf_reading_seconds = 0,
           pdf_last_read_at = NULL,
           updated_at = $1::timestamptz
       WHERE id = $2`,
      [now, courseId]
    );
    updatedRows = res.rowCount || 0;
    if (updatedRows > 0) {
      await exec.query(
        `UPDATE lessons
         SET read_progress = 0,
             reading_seconds = 0,
             last_read_at = NULL,
             updated_at = $1::timestamptz
         WHERE course_id = $2`,
        [now, courseId]
      );
    }
  };

  if (db) {
    await executeReset(db);
  } else {
    await withTransaction(executeReset);
  }

  if (updatedRows === 0) return null;
  return getCourseById(courseId, db ?? getDb());
}

export async function listActiveCoursesDue(
  nowIso: string,
  db: DbExecutor = getDb()
): Promise<CourseWithTopics[]> {
  const res = await db.query<Record<string, unknown>>(
    `SELECT * FROM courses
     WHERE status = 'active'
       AND next_due_day IS NOT NULL
       AND next_delivery_at IS NOT NULL
       AND next_delivery_at <= $1
     ORDER BY next_delivery_at ASC`,
    [nowIso]
  );

  return Promise.all(
    res.rows.map(async (row) => {
      const hydrated = hydrateCourse(row);
      return {
        ...hydrated,
        topics: await listCourseTopics(hydrated.id, db),
      };
    })
  );
}

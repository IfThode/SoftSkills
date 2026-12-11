import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { QueryResult, QueryResultRow } from 'pg';
import type { DbExecutor } from '../src/db/connection.js';
import type {
  CloudinaryResourceType,
  StorageBackend,
  StoredCloudinaryAsset,
} from '../src/storage/cloudinaryStorage.js';

export class InMemoryStorageBackend implements StorageBackend {
  readonly files = new Map<
    string,
    { resourceType: CloudinaryResourceType; data: Buffer }
  >();

  isConfigured(): boolean {
    return true;
  }

  async uploadRawFromFile(params: {
    filePath: string;
    folder: string;
    filename: string;
  }): Promise<StoredCloudinaryAsset> {
    const buf = fs.readFileSync(params.filePath);
    return this.uploadRawBuffer({
      content: buf,
      folder: params.folder,
      filename: params.filename,
    });
  }

  async uploadRawBuffer(params: {
    content: string | Buffer;
    folder: string;
    filename: string;
  }): Promise<StoredCloudinaryAsset> {
    const publicId = `course-delivery/${params.folder}/${params.filename}`;
    const data =
      typeof params.content === 'string'
        ? Buffer.from(params.content, 'utf-8')
        : params.content;
    this.files.set(publicId, { resourceType: 'raw', data });
    return {
      publicId,
      resourceType: 'raw',
      url: `https://res.cloudinary.com/test/raw/authenticated/${publicId}`,
      bytes: data.length,
    };
  }

  async uploadImageFromFile(params: {
    filePath: string;
    folder: string;
    filename: string;
  }): Promise<StoredCloudinaryAsset> {
    const buf = fs.readFileSync(params.filePath);
    const name = path.parse(params.filename).name;
    const publicId = `course-delivery/${params.folder}/${name}`;
    this.files.set(publicId, { resourceType: 'image', data: buf });
    return {
      publicId,
      resourceType: 'image',
      url: `https://res.cloudinary.com/test/image/authenticated/${publicId}`,
      bytes: buf.length,
    };
  }

  async downloadAssetToFile(params: {
    publicId: string;
    resourceType: CloudinaryResourceType;
    destPath: string;
  }): Promise<void> {
    const entry = this.files.get(params.publicId);
    if (!entry) {
      throw new Error(`Missing test asset: ${params.publicId}`);
    }
    fs.mkdirSync(path.dirname(params.destPath), { recursive: true });
    fs.writeFileSync(params.destPath, entry.data);
  }

  async fetchRawText(params: {
    publicId: string;
    resourceType?: CloudinaryResourceType;
  }): Promise<string> {
    const entry = this.files.get(params.publicId);
    if (!entry) {
      throw new Error(`Missing test asset: ${params.publicId}`);
    }
    return entry.data.toString('utf-8');
  }

  async fetchRawStream(params: {
    publicId: string;
    resourceType?: CloudinaryResourceType;
  }): Promise<Readable> {
    const entry = this.files.get(params.publicId);
    if (!entry) {
      throw new Error(`Missing test asset: ${params.publicId}`);
    }
    return Readable.from(entry.data);
  }

  getSignedUrl(
    publicId: string,
    resourceType: CloudinaryResourceType
  ): string {
    return `https://res.cloudinary.com/test/${resourceType}/authenticated/signed/${publicId}`;
  }

  async deleteAsset(params: {
    publicId: string;
    resourceType?: CloudinaryResourceType;
  }): Promise<void> {
    this.files.delete(params.publicId);
  }

  async deleteCourseFolder(courseId: string): Promise<void> {
    for (const key of Array.from(this.files.keys())) {
      if (key.includes(`/${courseId}/`)) {
        this.files.delete(key);
      }
    }
  }
}

function qr<T extends QueryResultRow>(
  rows: T[],
  rowCount: number = rows.length
): QueryResult<T> {
  return {
    rows,
    rowCount,
    command: 'SELECT',
    oid: 0,
    fields: [],
  };
}

/**
 * Lightweight in-memory PostgreSQL query adapter covering all repository SQL statements
 * so unit and HTTP integration tests verify behavior cleanly without requiring a live Neon DB.
 */
export class InMemoryPgExecutor implements DbExecutor {
  courses = new Map<string, Record<string, unknown>>();
  topics = new Map<string, Record<string, unknown>>();
  lessons = new Map<string, Record<string, unknown>>();
  logs: Array<Record<string, unknown>> = [];
  geminiKeys = new Map<string, Record<string, unknown>>();
  appMeta = new Map<string, string>();
  pdfPages = new Map<string, Record<string, unknown>>();
  private logSeq = 1;

  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params: unknown[] = []
  ): Promise<QueryResult<T>> {
    const sql = text.replace(/\s+/g, ' ').trim();

    if (
      sql === 'SELECT 1' ||
      sql.startsWith('CREATE TABLE') ||
      sql.startsWith('CREATE INDEX') ||
      sql.startsWith('ALTER TABLE') ||
      sql.startsWith('--') ||
      sql.startsWith('DO $$')
    ) {
      return qr([] as T[], 0);
    }

    // Courses
    if (sql.startsWith('INSERT INTO courses ')) {
      const [
        id, name, source_type, original_filename,
        source_public_id, source_resource_type, source_url,
        total_pages, start_page, end_page, total_days,
        daily_send_time, timezone, day_numbering_mode,
        telegram_chat_id, telegram_group_name, created_at, updated_at,
      ] = params;
      this.courses.set(String(id), {
        id, name, source_type, original_filename,
        source_public_id, source_resource_type, source_url,
        extracted_md_public_id: null,
        extracted_md_resource_type: 'raw',
        extracted_md_url: null,
        extracted_images_json: [],
        total_pages, start_page, end_page, total_days,
        daily_send_time, timezone, day_numbering_mode,
        telegram_chat_id, telegram_group_name,
        status: 'draft',
        generation_progress: null,
        next_due_day: null,
        next_delivery_at: null,
        last_error: null,
        pdf_reading_seconds: 0,
        pdf_last_read_at: null,
        created_at,
        updated_at,
      });
      return qr([] as T[], 1);
    }

    if (sql === 'SELECT * FROM courses ORDER BY created_at DESC') {
      const rows = Array.from(this.courses.values()).sort((a, b) =>
        String(b.created_at).localeCompare(String(a.created_at))
      );
      return qr(rows as T[]);
    }

    if (sql === 'SELECT * FROM courses WHERE id = $1') {
      const row = this.courses.get(String(params[0]));
      return qr((row ? [row] : []) as T[]);
    }

    if (sql.startsWith("SELECT * FROM courses WHERE status = 'active'")) {
      const nowIso = String(params[0]);
      const rows = Array.from(this.courses.values())
        .filter(
          (c) =>
            c.status === 'active' &&
            c.next_due_day !== null &&
            c.next_delivery_at !== null &&
            String(c.next_delivery_at) <= nowIso
        )
        .sort((a, b) =>
          String(a.next_delivery_at).localeCompare(String(b.next_delivery_at))
        );
      return qr(rows as T[]);
    }

    if (sql.startsWith('UPDATE courses SET name = $1')) {
      const id = String(params[19]);
      const existing = this.courses.get(id);
      if (!existing) return qr([] as T[], 0);
      Object.assign(existing, {
        name: params[0],
        start_page: params[1],
        end_page: params[2],
        total_days: params[3],
        daily_send_time: params[4],
        timezone: params[5],
        day_numbering_mode: params[6],
        telegram_chat_id: params[7],
        telegram_group_name: params[8],
        extracted_md_public_id: params[9],
        extracted_md_resource_type: params[10],
        extracted_md_url: params[11],
        extracted_images_json: JSON.parse(String(params[12] || '[]')),
        status: params[13],
        generation_progress: params[14],
        next_due_day: params[15],
        next_delivery_at: params[16],
        last_error: params[17],
        updated_at: params[18],
      });
      return qr([] as T[], 1);
    }

    if (
      sql.startsWith(
        'UPDATE courses SET pdf_reading_seconds = 0, pdf_last_read_at = NULL'
      )
    ) {
      const existing = this.courses.get(String(params[1]));
      if (!existing) return qr([] as T[], 0);
      existing.pdf_reading_seconds = 0;
      existing.pdf_last_read_at = null;
      existing.updated_at = params[0];
      return qr([] as T[], 1);
    }

    if (sql.startsWith('UPDATE courses SET pdf_reading_seconds =')) {
      const existing = this.courses.get(String(params[2]));
      if (!existing) return qr([] as T[], 0);
      const delta = Math.max(0, Number(params[0] || 0));
      const nowIso = String(params[1]);
      existing.pdf_reading_seconds = Number(existing.pdf_reading_seconds || 0) + delta;
      if (delta > 0) existing.pdf_last_read_at = nowIso;
      existing.updated_at = nowIso;
      return qr([] as T[], 1);
    }

    if (sql === 'UPDATE courses SET updated_at = $1 WHERE id = $2') {
      const existing = this.courses.get(String(params[1]));
      if (existing) existing.updated_at = params[0];
      return qr([] as T[], existing ? 1 : 0);
    }

    if (sql === 'DELETE FROM courses WHERE id = $1') {
      const id = String(params[0]);
      const existed = this.courses.delete(id);
      for (const [tid, t] of this.topics) {
        if (t.course_id === id) this.topics.delete(tid);
      }
      for (const [lid, l] of this.lessons) {
        if (l.course_id === id) this.lessons.delete(lid);
      }
      this.logs = this.logs.filter((g) => g.course_id !== id);
      return qr([] as T[], existed ? 1 : 0);
    }

    // Course Topics
    if (sql.includes('FROM course_topics WHERE course_id = $1')) {
      const rows = Array.from(this.topics.values())
        .filter((t) => t.course_id === params[0])
        .sort(
          (a, b) =>
            Number(a.sort_order) - Number(b.sort_order) ||
            String(a.course_topic_name).localeCompare(String(b.course_topic_name))
        );
      return qr(rows as T[]);
    }

    if (sql === 'SELECT COUNT(*) AS cnt FROM lessons WHERE topic_id = $1') {
      const cnt = Array.from(this.lessons.values()).filter(
        (l) => l.topic_id === params[0]
      ).length;
      return qr([{ cnt: String(cnt) }] as unknown as T[]);
    }

    if (sql === 'DELETE FROM course_topics WHERE id = $1') {
      const ok = this.topics.delete(String(params[0]));
      return qr([] as T[], ok ? 1 : 0);
    }

    if (sql.startsWith('UPDATE course_topics SET')) {
      const t = this.topics.get(String(params[5]));
      if (t) {
        Object.assign(t, {
          course_topic_name: params[0],
          topic_slug: params[1],
          telegram_topic_name: params[2],
          message_thread_id: params[3],
          sort_order: params[4],
        });
      }
      return qr([] as T[], t ? 1 : 0);
    }

    if (sql.startsWith('INSERT INTO course_topics')) {
      this.topics.set(String(params[0]), {
        id: params[0],
        course_id: params[1],
        course_topic_name: params[2],
        topic_slug: params[3],
        telegram_topic_name: params[4],
        message_thread_id: params[5],
        sort_order: params[6],
      });
      return qr([] as T[], 1);
    }

    // Lessons
    if (sql.startsWith('WITH candidates AS ( SELECT l.id FROM lessons l JOIN courses c')) {
      const now = Date.now();
      const limit = Number(params[0] || 1);
      const maxRetries = Number(params[1] || 5);
      const candidates = Array.from(this.lessons.values())
        .filter((l) => {
          const c = this.courses.get(String(l.course_id));
          if (c?.status !== 'active' || !l.has_content) return false;
          const scheduledDue =
            l.status === 'ready' &&
            Number(c.next_due_day) === Number(l.study_day) &&
            Date.parse(String(c.next_delivery_at || '')) <= now;
          const retryDue =
            l.status === 'failed' &&
            Number(l.retry_count || 0) < maxRetries &&
            Boolean(l.next_retry_at) &&
            Date.parse(String(l.next_retry_at)) <= now;
          const staleSending =
            l.status === 'sending' &&
            Boolean(l.locked_at) &&
            now - Date.parse(String(l.locked_at)) > 5 * 60 * 1000;
          return scheduledDue || retryDue || staleSending;
        })
        .sort((a, b) =>
          Date.parse(String(a.next_retry_at || this.courses.get(String(a.course_id))?.next_delivery_at || a.updated_at)) -
          Date.parse(String(b.next_retry_at || this.courses.get(String(b.course_id))?.next_delivery_at || b.updated_at))
        )
        .slice(0, limit);
      for (const l of candidates) {
        l.status = 'sending';
        l.attempts = Number(l.attempts || 0) + 1;
        l.locked_at = new Date().toISOString();
        l.updated_at = l.locked_at;
      }
      return qr(candidates.map((l) => this.joinLessonTopic(l)) as T[]);
    }

    if (sql.startsWith('SELECT DISTINCT p.course_id FROM pdf_pages')) {
      return qr([] as T[]);
    }
    if (sql.startsWith("SELECT id FROM courses WHERE source_type = 'pdf'")) {
      return qr([] as T[]);
    }

    if (sql.startsWith('SELECT status, COUNT(*)::text AS count FROM lessons')) {
      const counts = new Map<string, number>();
      for (const lesson of this.lessons.values()) {
        const status = String(lesson.status);
        if (['ready', 'sending', 'failed'].includes(status)) {
          counts.set(status, (counts.get(status) || 0) + 1);
        }
      }
      return qr(Array.from(counts, ([status, count]) => ({ status, count: String(count) })) as T[]);
    }
    if (sql.startsWith('SELECT EXTRACT(EPOCH FROM (NOW() - MIN(c.next_delivery_at)))::text AS age_seconds')) {
      return qr([{ age_seconds: null }] as unknown as T[]);
    }

    if (sql.includes('FROM lessons l JOIN course_topics t ON t.id = l.topic_id WHERE l.course_id = $1')) {
      const rows = Array.from(this.lessons.values())
        .filter((l) => l.course_id === params[0])
        .map((l) => this.joinLessonTopic(l))
        .sort(
          (a, b) =>
            Number(a.study_day) - Number(b.study_day) ||
            String(a.filename).localeCompare(String(b.filename))
        );
      return qr(rows as T[]);
    }

    if (sql.includes('FROM lessons l JOIN course_topics t ON t.id = l.topic_id WHERE l.id = $1')) {
      const l = this.lessons.get(String(params[0]));
      return qr((l ? [this.joinLessonTopic(l)] : []) as T[]);
    }

    if (sql === "DELETE FROM lessons WHERE course_id = $1 AND status != 'delivered'") {
      let count = 0;
      for (const [id, l] of this.lessons) {
        if (l.course_id === params[0] && l.status !== 'delivered') {
          this.lessons.delete(id);
          count += 1;
        }
      }
      return qr([] as T[], count);
    }

    if (sql === 'DELETE FROM lessons WHERE id = $1') {
      const targetId = String(params[0]);
      const existed = this.lessons.delete(targetId);
      if (existed) {
        for (const g of this.logs) {
          if (g.lesson_id === targetId) {
            g.lesson_id = null;
          }
        }
      }
      return qr([] as T[], existed ? 1 : 0);
    }

    if (sql === 'DELETE FROM lessons WHERE course_id = $1') {
      let count = 0;
      for (const [id, l] of this.lessons) {
        if (l.course_id === params[0]) {
          this.lessons.delete(id);
          for (const g of this.logs) {
            if (g.lesson_id === id) {
              g.lesson_id = null;
            }
          }
          count += 1;
        }
      }
      return qr([] as T[], count);
    }

    if (sql === 'SELECT filename FROM lessons WHERE course_id = $1') {
      const rows = Array.from(this.lessons.values())
        .filter((l) => l.course_id === params[0])
        .map((l) => ({ filename: l.filename }));
      return qr(rows as T[]);
    }

    if (sql.startsWith('INSERT INTO lessons')) {
      this.lessons.set(String(params[0]), {
        id: params[0],
        course_id: params[1],
        topic_id: params[2],
        study_day: params[3],
        topic_day_number: params[4],
        filename: params[5],
        cloudinary_public_id: null,
        cloudinary_resource_type: 'raw',
        cloudinary_url: null,
        title: params[6],
        source_pages_json: JSON.parse(String(params[7] || '[]')),
        outline_sections_json: JSON.parse(String(params[8] || '[]')),
        learning_objectives: params[9],
        prerequisite_summary: params[10],
        has_content: false,
        read_progress: 0,
        reading_seconds: 0,
        last_read_at: null,
        status: 'planned',
        delivery_mode: null,
        retry_count: 0,
        attempts: 0,
        next_retry_at: null,
        locked_at: null,
        last_error: null,
        telegram_message_id: null,
        generated_at: null,
        delivered_at: null,
        created_at: params[11],
        updated_at: params[12],
      });
      return qr([] as T[], 1);
    }

    if (sql.startsWith('UPDATE lessons SET title = $1')) {
      const l = this.lessons.get(String(params[9]));
      if (!l) return qr([] as T[], 0);
      Object.assign(l, {
        title: params[0],
        cloudinary_public_id: params[1],
        cloudinary_resource_type: params[2],
        cloudinary_url: params[3],
        has_content: params[4],
        status: params[5],
        last_error: params[6],
        generated_at: params[7],
        updated_at: params[8],
      });
      return qr([] as T[], 1);
    }

    if (sql.startsWith("UPDATE lessons SET status = 'sending'")) {
      const l = this.lessons.get(String(params[1]));
      const allowedStatus = sql.includes("status = 'delivered'")
        ? l?.status === 'delivered'
        : l?.status === 'ready' || l?.status === 'failed';
      if (!l || !allowedStatus || !l.has_content) {
        return qr([] as T[], 0);
      }
      l.status = 'sending';
      l.attempts = Number(l.attempts || 0) + 1;
      l.locked_at = params[0];
      l.updated_at = params[0];
      return qr([{ id: l.id }] as unknown as T[], 1);
    }

    if (sql.startsWith("UPDATE lessons SET status = 'delivered', last_error = $1")) {
      const l = this.lessons.get(String(params[2]));
      if (!l) return qr([] as T[], 0);
      Object.assign(l, {
        status: 'delivered',
        locked_at: null,
        last_error: params[0],
        updated_at: params[1],
      });
      return qr([] as T[], 1);
    }

    if (sql.startsWith("UPDATE lessons SET status = 'delivered'")) {
      const l = this.lessons.get(String(params[4]));
      if (!l) return qr([] as T[], 0);
      Object.assign(l, {
        status: 'delivered',
        delivery_mode: params[0],
        telegram_message_id: params[1],
        delivered_at: params[2],
        next_retry_at: null,
        locked_at: null,
        last_error: null,
        updated_at: params[3],
      });
      return qr([] as T[], 1);
    }

    if (sql.startsWith("UPDATE lessons SET status = 'failed', retry_count = retry_count + 1")) {
      const l = this.lessons.get(String(params[3]));
      if (!l) return qr([] as T[], 0);
      Object.assign(l, {
        status: 'failed',
        retry_count: Number(l.retry_count || 0) + 1,
        next_retry_at: params[0],
        last_error: params[1],
        updated_at: params[2],
        locked_at: null,
      });
      return qr([] as T[], 1);
    }

    if (sql.startsWith("UPDATE lessons SET status = 'failed', attempts = GREATEST(0, attempts - 1)")) {
      const l = this.lessons.get(String(params[3]));
      if (!l) return qr([] as T[], 0);
      Object.assign(l, {
        status: 'failed',
        attempts: Math.max(0, Number(l.attempts || 0) - 1),
        next_retry_at: params[0],
        last_error: params[1],
        updated_at: params[2],
        locked_at: null,
      });
      return qr([] as T[], 1);
    }

    if (
      sql.startsWith(
        'UPDATE lessons SET read_progress = 0, reading_seconds = 0, last_read_at = NULL'
      )
    ) {
      const nowIso = String(params[0]);
      const target = String(params[1]);
      if (sql.includes('WHERE id = $2')) {
        const l = this.lessons.get(target);
        if (!l) return qr([] as T[], 0);
        l.read_progress = 0;
        l.reading_seconds = 0;
        l.last_read_at = null;
        l.updated_at = nowIso;
        return qr([] as T[], 1);
      }
      let count = 0;
      for (const l of this.lessons.values()) {
        if (l.course_id === target) {
          l.read_progress = 0;
          l.reading_seconds = 0;
          l.last_read_at = null;
          l.updated_at = nowIso;
          count += 1;
        }
      }
      return qr([] as T[], count);
    }

    if (sql.startsWith('UPDATE lessons SET read_progress = CASE')) {
      const l = this.lessons.get(String(params[4]));
      if (!l) return qr([] as T[], 0);
      const nextProg = params[0] === null || params[0] === undefined ? null : Number(params[0]);
      const allowDecrease = Boolean(params[1]);
      const deltaSeconds = Math.max(0, Number(params[2] || 0));
      const nowIso = String(params[3]);

      const currentProg = Number(l.read_progress || 0);
      if (nextProg !== null) {
        l.read_progress = allowDecrease ? nextProg : Math.max(currentProg, nextProg);
      }
      l.reading_seconds = Number(l.reading_seconds || 0) + deltaSeconds;
      if (deltaSeconds > 0 || (nextProg !== null && nextProg > 0)) {
        l.last_read_at = nowIso;
      }
      l.updated_at = nowIso;
      return qr([] as T[], 1);
    }

    if (sql.includes('SUM(reading_seconds)') && sql.includes('FROM lessons')) {
      const targetCourseId = sql.includes('WHERE course_id = $1')
        ? String(params[0])
        : null;
      const byCourse = new Map<
        string,
        {
          course_id: string;
          lessons_count: number;
          lessons_read_count: number;
          sum_read_progress: number;
          total_reading_seconds: number;
        }
      >();
      for (const l of this.lessons.values()) {
        const cid = String(l.course_id);
        if (targetCourseId && cid !== targetCourseId) continue;
        const curr = byCourse.get(cid) || {
          course_id: cid,
          lessons_count: 0,
          lessons_read_count: 0,
          sum_read_progress: 0,
          total_reading_seconds: 0,
        };
        const prog = Number(l.read_progress || 0);
        curr.lessons_count += 1;
        if (prog >= 100) curr.lessons_read_count += 1;
        curr.sum_read_progress += prog;
        curr.total_reading_seconds += Number(l.reading_seconds || 0);
        byCourse.set(cid, curr);
      }
      return qr(Array.from(byCourse.values()) as unknown as T[]);
    }

    if (sql.startsWith("SELECT MIN(study_day) AS next_day FROM lessons")) {
      const days = Array.from(this.lessons.values())
        .filter((l) => l.course_id === params[0] && l.status !== 'delivered')
        .map((l) => Number(l.study_day));
      const next_day = days.length > 0 ? Math.min(...days) : null;
      return qr([{ next_day }] as unknown as T[]);
    }

    if (sql.includes("WHERE c.status = 'active' AND l.status = 'failed'")) {
      const maxRetries = Number(params[0]);
      const nowIso = String(params[1]);
      const rows = Array.from(this.lessons.values())
        .filter((l) => {
          const c = this.courses.get(String(l.course_id));
          return (
            c?.status === 'active' &&
            l.status === 'failed' &&
            Number(l.retry_count || 0) < maxRetries &&
            l.next_retry_at !== null &&
            String(l.next_retry_at) <= nowIso
          );
        })
        .map((l) => this.joinLessonTopic(l));
      return qr(rows as T[]);
    }

    // Delivery logs
    if (sql.startsWith('INSERT INTO delivery_logs')) {
      this.logs.push({
        id: this.logSeq++,
        course_id: params[0],
        lesson_id: params[1],
        study_day: params[2],
        filename: params[3],
        telegram_chat_id: params[4],
        message_thread_id: params[5],
        trigger_type: params[6],
        status: params[7],
        telegram_message_id: params[8],
        error_message: params[9],
        attempted_at: params[10],
      });
      return qr([] as T[], 1);
    }

    if (sql === 'DELETE FROM delivery_logs WHERE id = $1 AND course_id = $2') {
      const targetId = Number(params[0]);
      const courseId = String(params[1]);
      const before = this.logs.length;
      this.logs = this.logs.filter(
        (g) => !(Number(g.id) === targetId && String(g.course_id) === courseId)
      );
      return qr([] as T[], before - this.logs.length);
    }

    if (sql === 'DELETE FROM delivery_logs WHERE course_id = $1') {
      const courseId = String(params[0]);
      const before = this.logs.length;
      this.logs = this.logs.filter((g) => String(g.course_id) !== courseId);
      return qr([] as T[], before - this.logs.length);
    }

    if (sql.startsWith('SELECT * FROM delivery_logs WHERE course_id = $1')) {
      const limit = Number(params[1] || 100);
      const rows = this.logs
        .filter((g) => g.course_id === params[0])
        .sort((a, b) => Number(b.id) - Number(a.id))
        .slice(0, limit);
      return qr(rows as T[]);
    }

    // App Meta & AI Keys
    if (sql.startsWith('SELECT value FROM app_meta WHERE key =')) {
      const key = sql.includes('seeded_env_key_fps')
        ? 'seeded_env_key_fps'
        : sql.includes('groq_model')
          ? 'groq_model'
          : String(params[0]);
      const val = this.appMeta.get(key);
      return qr((val !== undefined ? [{ value: val }] : []) as unknown as T[]);
    }

    if (sql.startsWith('INSERT INTO app_meta')) {
      if (sql.includes("'last_cron_tick_at'")) {
        this.appMeta.set('last_cron_tick_at', String(params[0]));
      } else if (sql.includes("'seeded_env_key_fps'")) {
        this.appMeta.set('seeded_env_key_fps', String(params[0]));
      } else if (sql.includes("'groq_model'")) {
        this.appMeta.set('groq_model', String(params[0]));
      } else {
        this.appMeta.set(String(params[0]), String(params[1]));
      }
      return qr([] as T[], 1);
    }

    if (sql === 'SELECT * FROM gemini_api_keys ORDER BY created_at ASC') {
      const rows = Array.from(this.geminiKeys.values()).sort((a, b) =>
        String(a.created_at).localeCompare(String(b.created_at))
      );
      return qr(rows as T[]);
    }

    if (
      sql ===
      'SELECT * FROM gemini_api_keys WHERE provider = $1 ORDER BY created_at ASC'
    ) {
      const provider = String(params[0]);
      const rows = Array.from(this.geminiKeys.values())
        .filter((k) => (k.provider || 'gemini') === provider)
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
      return qr(rows as T[]);
    }

    if (sql === 'SELECT * FROM gemini_api_keys WHERE id = $1') {
      const row = this.geminiKeys.get(String(params[0]));
      return qr((row ? [row] : []) as T[]);
    }

    if (sql === 'SELECT id FROM gemini_api_keys WHERE key_fingerprint = $1') {
      const found = Array.from(this.geminiKeys.values()).find(
        (k) => k.key_fingerprint === params[0]
      );
      return qr((found ? [{ id: found.id }] : []) as unknown as T[]);
    }

    if (sql === 'SELECT COUNT(*) AS cnt FROM gemini_api_keys') {
      return qr([{ cnt: String(this.geminiKeys.size) }] as unknown as T[]);
    }

    if (sql === 'SELECT COUNT(*) AS cnt FROM gemini_api_keys WHERE provider = $1') {
      const provider = String(params[0]);
      const cnt = Array.from(this.geminiKeys.values()).filter(
        (k) => (k.provider || 'gemini') === provider
      ).length;
      return qr([{ cnt: String(cnt) }] as unknown as T[]);
    }

    if (sql.startsWith("SELECT COUNT(*) AS cnt FROM gemini_api_keys WHERE status IN")) {
      const cnt = Array.from(this.geminiKeys.values()).filter(
        (k) => k.status === 'active' || k.status === 'rate_limited'
      ).length;
      return qr([{ cnt: String(cnt) }] as unknown as T[]);
    }

    if (sql.startsWith('INSERT INTO gemini_api_keys')) {
      const isEnvSeed = sql.includes("'env'");
      const fp = String(params[5]);
      const exists = Array.from(this.geminiKeys.values()).some(
        (k) => k.key_fingerprint === fp
      );
      if (exists) {
        if (sql.includes('ON CONFLICT')) return qr([] as T[], 0);
        throw new Error('Duplicate key_fingerprint');
      }
      const row: Record<string, unknown> = isEnvSeed
        ? {
            id: params[0],
            provider: params[1],
            label: params[2],
            api_key_encrypted: params[3],
            masked_key: params[4],
            key_fingerprint: params[5],
            source: 'env',
            status: 'active',
            cooldown_until: null,
            consecutive_failures: 0,
            total_requests: 0,
            last_used_at: null,
            last_error: null,
            created_at: params[6],
            updated_at: params[7],
          }
        : {
            id: params[0],
            provider: params[1],
            label: params[2],
            api_key_encrypted: params[3],
            masked_key: params[4],
            key_fingerprint: params[5],
            source: 'ui',
            status: params[6],
            cooldown_until: params[7],
            consecutive_failures: 0,
            total_requests: 0,
            last_used_at: null,
            last_error: params[8],
            created_at: params[9],
            updated_at: params[10],
          };
      this.geminiKeys.set(String(row.id), row);
      return qr([] as T[], 1);
    }

    if (sql === 'DELETE FROM gemini_api_keys WHERE id = $1') {
      const ok = this.geminiKeys.delete(String(params[0]));
      return qr([] as T[], ok ? 1 : 0);
    }

    if (sql.startsWith("UPDATE gemini_api_keys SET status = 'active', cooldown_until = NULL, updated_at")) {
      const provider = String(params[1]);
      const nowIso = String(params[2]);
      for (const k of this.geminiKeys.values()) {
        if (
          (k.provider || 'gemini') === provider &&
          k.status === 'rate_limited' &&
          k.cooldown_until &&
          String(k.cooldown_until) <= nowIso
        ) {
          k.status = 'active';
          k.cooldown_until = null;
          k.updated_at = params[0];
        }
      }
      return qr([] as T[], 0);
    }

    if (sql.startsWith("SELECT * FROM gemini_api_keys WHERE provider = $1 AND status = 'active'")) {
      const provider = String(params[0]);
      const rows = Array.from(this.geminiKeys.values())
        .filter((k) => (k.provider || 'gemini') === provider && k.status === 'active')
        .sort((a, b) =>
          String(a.last_used_at || '').localeCompare(String(b.last_used_at || '')) ||
          Number(a.consecutive_failures) - Number(b.consecutive_failures) ||
          String(a.created_at).localeCompare(String(b.created_at))
        );
      return qr(rows as T[]);
    }

    if (sql.startsWith('SELECT MIN(cooldown_until) AS next_cd')) {
      const provider = String(params[0]);
      const cds = Array.from(this.geminiKeys.values())
        .filter(
          (k) =>
            (k.provider || 'gemini') === provider &&
            k.status === 'rate_limited' &&
            k.cooldown_until
        )
        .map((k) => String(k.cooldown_until))
        .sort();
      return qr([{ next_cd: cds[0] ?? null }] as unknown as T[]);
    }

    if (sql.startsWith("UPDATE gemini_api_keys SET status = 'active', cooldown_until = NULL, consecutive_failures = 0")) {
      const k = this.geminiKeys.get(String(params[2]));
      if (k) {
        Object.assign(k, {
          status: 'active',
          cooldown_until: null,
          consecutive_failures: 0,
          total_requests: Number(k.total_requests || 0) + 1,
          last_used_at: params[0],
          last_error: null,
          updated_at: params[1],
        });
      }
      return qr([] as T[], k ? 1 : 0);
    }

    if (sql.startsWith("UPDATE gemini_api_keys SET status = 'rate_limited'")) {
      const k = this.geminiKeys.get(String(params[4]));
      if (k) {
        Object.assign(k, {
          status: 'rate_limited',
          cooldown_until: params[0],
          consecutive_failures: Number(k.consecutive_failures || 0) + 1,
          last_used_at: params[1],
          last_error: params[2],
          updated_at: params[3],
        });
      }
      return qr([] as T[], k ? 1 : 0);
    }

    if (sql.startsWith("UPDATE gemini_api_keys SET status = 'invalid'")) {
      const k = this.geminiKeys.get(String(params[2]));
      if (k) {
        Object.assign(k, {
          status: 'invalid',
          cooldown_until: null,
          consecutive_failures: Number(k.consecutive_failures || 0) + 1,
          last_error: params[0],
          updated_at: params[1],
        });
      }
      return qr([] as T[], k ? 1 : 0);
    }

    throw new Error(`Unhandled SQL in InMemoryPgExecutor: ${sql}`);
  }

  private joinLessonTopic(l: Record<string, unknown>): Record<string, unknown> {
    const t = this.topics.get(String(l.topic_id));
    return {
      ...l,
      course_topic_name: t?.course_topic_name || '',
      topic_slug: t?.topic_slug || '',
      telegram_topic_name: t?.telegram_topic_name || '',
      message_thread_id: t?.message_thread_id ?? null,
    };
  }
}

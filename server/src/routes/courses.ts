import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Router } from 'express';
import multer from 'multer';
import {
  detectTopicsFromCourseMaterial,
  generateAndStartCourse,
  isCourseGenerating,
} from '../ai/lessonGenerator.js';
import { env } from '../config/env.js';
import {
  createCourse,
  deleteCourse,
  getCourseById,
  listCourses,
  recordCoursePdfReadingActivity,
  replaceCourseTopics,
  resetAllCourseReadingActivity,
  resetCoursePdfReadingActivity,
  updateCourseConfig,
  type TopicMappingInput,
} from '../db/courseRepo.js';
import {
  ensurePdfPageRows,
  getPdfExtractionStatus,
  retryFailedPdfPages,
  setCourseExtractionState,
} from '../db/pdfPageRepo.js';
import {
  clearDeliveryLogsByCourse,
  deleteDeliveryLogById,
  deleteLessonsByCourse,
  deleteNonDeliveredLessons,
  findNextPendingStudyDay,
  listDeliveryLogs,
  listLessonsByCourse,
} from '../db/lessonRepo.js';
import { reconcileCourseAfterLessonDelete } from './lessons.js';
import {
  inspectPdf,
  parseMarkdownPages,
} from '../extractor/pdfExtractor.js';
import { runSchedulerTick } from '../scheduler/deliveryScheduler.js';
import {
  computeInitialScheduleIso,
  getLocalDateParts,
  isValidTimeZone,
  localDateTimeToUtcIso,
  normalizeDailySendTime,
} from '../scheduler/scheduleMath.js';
import {
  getStorage,
  type CloudinaryResourceType,
} from '../storage/cloudinaryStorage.js';
import { assertValidTopicThreadId } from '../telegram/telegramClient.js';
import { parseTelegramIdentifier } from '../telegram/telegramIdentifier.js';

const uploadTmpRoot = path.join(os.tmpdir(), 'course-uploads-tmp');

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      fs.mkdirSync(uploadTmpRoot, { recursive: true });
      cb(null, uploadTmpRoot);
    },
    filename: (_req, file, cb) => {
      const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      cb(null, `${Date.now()}_${crypto.randomUUID().slice(0, 8)}_${safeName}`);
    },
  }),
  limits: {
    fileSize: 50 * 1024 * 1024,
  },
});

function parseValidYmd(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    throw new Error('Scheduled date must be in YYYY-MM-DD format.');
  }
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (
    probe.getUTCFullYear() !== y ||
    probe.getUTCMonth() + 1 !== m ||
    probe.getUTCDate() !== d
  ) {
    throw new Error(`Invalid calendar date: "${trimmed}".`);
  }
  return trimmed;
}

function resolveScheduleOverrideIso(opts: {
  nextDeliveryDate: unknown;
  nextDeliveryTime: unknown;
  nextDeliveryAt: unknown;
  dailySendTime: string;
  timezone: string;
  existingNextDeliveryAt: string | null;
  timeOrZoneChanged: boolean;
}): string | null | undefined {
  if (
    typeof opts.nextDeliveryDate === 'string' &&
    opts.nextDeliveryDate.trim() !== ''
  ) {
    const ymd = parseValidYmd(opts.nextDeliveryDate);
    const timeHm =
      typeof opts.nextDeliveryTime === 'string' &&
      opts.nextDeliveryTime.trim() !== ''
        ? normalizeDailySendTime(opts.nextDeliveryTime)
        : opts.dailySendTime;
    return localDateTimeToUtcIso(ymd, timeHm, opts.timezone);
  }

  if (opts.nextDeliveryAt === null) {
    return null;
  }

  if (
    typeof opts.nextDeliveryAt === 'string' &&
    opts.nextDeliveryAt.trim() !== ''
  ) {
    const parsedMs = Date.parse(opts.nextDeliveryAt);
    if (!Number.isFinite(parsedMs)) {
      throw new Error('Invalid scheduled timestamp.');
    }
    return new Date(parsedMs).toISOString();
  }

  if (opts.timeOrZoneChanged && opts.existingNextDeliveryAt) {
    const existingDate = new Date(opts.existingNextDeliveryAt);
    if (Number.isFinite(existingDate.getTime())) {
      const ymd = getLocalDateParts(existingDate, opts.timezone).ymd;
      return localDateTimeToUtcIso(ymd, opts.dailySendTime, opts.timezone);
    }
  }

  return undefined;
}

export const coursesRouter = Router();

coursesRouter.get('/', async (_req, res, next) => {
  try {
    const courses = await listCourses();
    res.json({ courses });
  } catch (err) {
    next(err);
  }
});

coursesRouter.post('/upload', upload.single('file'), async (req, res) => {
  const uploadedFile = req.file;
  if (!uploadedFile) {
    res.status(400).json({ error: 'Please upload a PDF or Markdown (.md) file.' });
    return;
  }

  const ext = path.extname(uploadedFile.originalname).toLowerCase();
  if (ext !== '.pdf' && ext !== '.md' && ext !== '.markdown') {
    fs.rmSync(uploadedFile.path, { force: true });
    res.status(400).json({
      error: 'Unsupported file format. Only .pdf and .md files are accepted.',
    });
    return;
  }

  if (ext === '.pdf') {
    const magic = Buffer.alloc(5);
    const fd = fs.openSync(uploadedFile.path, 'r');
    try {
      fs.readSync(fd, magic, 0, magic.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (magic.toString('ascii') !== '%PDF-') {
      fs.rmSync(uploadedFile.path, { force: true });
      res.status(400).json({ error: 'The uploaded file is not a valid PDF.' });
      return;
    }
  }

  const courseId = crypto.randomUUID();
  const storage = getStorage();

  try {
    const sourceType = ext === '.pdf' ? 'pdf' : 'md';
    let totalPages = 1;
    let startPage = 1;
    let endPage = 1;

    if (sourceType === 'pdf') {
      const scan = await inspectPdf(uploadedFile.path);
      totalPages = scan.pages;
      startPage = 1;
      endPage = totalPages;
    } else {
      const mdText = fs.readFileSync(uploadedFile.path, 'utf-8');
      const parsed = parseMarkdownPages(mdText);
      totalPages = parsed.totalPages;
      startPage = parsed.hasPageMarkers ? parsed.minPage : 1;
      endPage = parsed.hasPageMarkers ? parsed.maxPage : 1;
    }

    const stored = await storage.uploadRawFromFile({
      filePath: uploadedFile.path,
      folder: `courses/${courseId}`,
      filename: uploadedFile.originalname,
    });

    const defaultName =
      (typeof req.body?.name === 'string' && req.body.name.trim()) ||
      path.basename(uploadedFile.originalname, ext).replace(/[_-]+/g, ' ').trim();

    const course = await createCourse({
      id: courseId,
      name: defaultName || 'Untitled Course',
      source_type: sourceType,
      original_filename: uploadedFile.originalname,
      source_public_id: stored.publicId,
      source_resource_type: stored.resourceType,
      source_url: stored.url,
      total_pages: totalPages,
      start_page: startPage,
      end_page: endPage,
      total_days: Math.min(14, Math.max(1, endPage - startPage + 1)),
      daily_send_time: '09:00',
      timezone: env.defaultTimezone,
      day_numbering_mode: 'topic',
    });

    res.status(201).json({ course });
  } catch (err) {
    await storage.deleteCourseFolder(courseId).catch(() => {});
    const message = err instanceof Error ? err.message : String(err);
    res.status(400).json({ error: `Failed to process upload: ${message}` });
  } finally {
    fs.rmSync(uploadedFile.path, { force: true });
  }
});

coursesRouter.get('/:id/extraction-status', async (req, res) => {
  const course = await getCourseById(req.params.id);
  if (!course) {
    res.status(404).json({ error: 'Course not found.' });
    return;
  }
  if (course.source_type !== 'pdf') {
    res.status(400).json({ error: 'Extraction status is only available for PDF courses.' });
    return;
  }
  const extraction = await getPdfExtractionStatus(
    course.id,
    course.start_page,
    course.end_page
  );
  res.json({
    ...extraction,
    pages: extraction.pages.map((page) => ({
      page_number: page.page_number,
      status: page.status,
      method: page.method,
      quality_score: page.quality_score,
      error: page.error,
    })),
  });
});

coursesRouter.post('/:id/extraction-status/retry-failed', async (req, res) => {
  const course = await getCourseById(req.params.id);
  if (!course) {
    res.status(404).json({ error: 'Course not found.' });
    return;
  }
  if (course.source_type !== 'pdf') {
    res.status(400).json({ error: 'Extraction retry is only available for PDF courses.' });
    return;
  }
  const retriedCount = await retryFailedPdfPages(
    course.id,
    course.start_page,
    course.end_page
  );
  if (retriedCount === 0) {
    res.status(409).json({ error: 'There are no failed PDF pages to retry.' });
    return;
  }
  await ensurePdfPageRows(course.id, course.start_page, course.end_page);
  await setCourseExtractionState(course.id, 'running', `0/${course.end_page - course.start_page + 1} pages extracted`);
  await updateCourseConfig(course.id, {
    status: 'generating',
    generation_progress: 'Retrying failed PDF pages in the background...',
    last_error: null,
  });
  res.status(202).json({ retriedCount, extraction_status: 'running' });
});

coursesRouter.get('/:id/pdf', async (req, res) => {
  try {
    const course = await getCourseById(req.params.id);
    if (!course) {
      res.status(404).json({ error: 'Course not found.' });
      return;
    }
    if (course.source_type !== 'pdf') {
      res.status(400).json({ error: 'PDF preview is only available for PDF courses.' });
      return;
    }

    const stream = await getStorage().fetchRawStream({
      publicId: course.source_public_id,
      resourceType:
        (course.source_resource_type as CloudinaryResourceType) || 'raw',
    });

    const safeAsciiName = course.original_filename.replace(/["\\\r\n]/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${safeAsciiName}"; filename*=UTF-8''${encodeURIComponent(
        course.original_filename
      )}`
    );
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    await pipeline(stream, res);
  } catch (err) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    res.status(502).json({ error: `Failed to load original PDF: ${message}` });
  }
});

coursesRouter.post('/:id/pdf-reading', async (req, res) => {
  const course = await getCourseById(req.params.id);
  if (!course) {
    res.status(404).json({ error: 'Course not found.' });
    return;
  }
  if (course.source_type !== 'pdf') {
    res.status(400).json({ error: 'PDF reading time is only tracked for PDF courses.' });
    return;
  }

  const body = (req.body || {}) as Record<string, unknown>;
  const rawDelta = Number(body.delta_seconds ?? 0);
  if (!Number.isFinite(rawDelta) || rawDelta < 0) {
    res.status(400).json({ error: 'delta_seconds must be a non-negative number.' });
    return;
  }

  const updated = await recordCoursePdfReadingActivity(course.id, rawDelta);
  res.json({ course: updated || course });
});

coursesRouter.get('/:id', async (req, res, next) => {
  try {
    const course = await getCourseById(req.params.id);
    if (!course) {
      res.status(404).json({ error: 'Course not found.' });
      return;
    }
    const [lessons, deliveryLogs] = await Promise.all([
      listLessonsByCourse(course.id),
      listDeliveryLogs(course.id, 100),
    ]);
    res.json({ course, lessons, deliveryLogs });
  } catch (err) {
    next(err);
  }
});

coursesRouter.patch('/:id', async (req, res) => {
  const course = await getCourseById(req.params.id);
  if (!course) {
    res.status(404).json({ error: 'Course not found.' });
    return;
  }

  const body = req.body as Record<string, unknown>;
  try {
    const startPage =
      body.start_page !== undefined ? Number(body.start_page) : course.start_page;
    const endPage =
      body.end_page !== undefined ? Number(body.end_page) : course.end_page;
    const totalDays =
      body.total_days !== undefined ? Number(body.total_days) : course.total_days;

    if (!Number.isInteger(startPage) || startPage < 1) {
      res.status(400).json({ error: 'Starting page must be a positive integer.' });
      return;
    }
    if (
      !Number.isInteger(endPage) ||
      endPage < startPage ||
      endPage > course.total_pages
    ) {
      res.status(400).json({
        error: `Ending page must be between ${startPage} and ${course.total_pages}.`,
      });
      return;
    }
    if (!Number.isInteger(totalDays) || totalDays < 1 || totalDays > 365) {
      res
        .status(400)
        .json({ error: 'Total study days must be an integer between 1 and 365.' });
      return;
    }

    const dailySendTime =
      typeof body.daily_send_time === 'string'
        ? normalizeDailySendTime(body.daily_send_time)
        : course.daily_send_time;

    const timezone =
      typeof body.timezone === 'string' && body.timezone.trim()
        ? body.timezone.trim()
        : course.timezone;
    if (!isValidTimeZone(timezone)) {
      res.status(400).json({ error: `Invalid timezone: "${timezone}".` });
      return;
    }

    const dayNumberingMode =
      body.day_numbering_mode === 'course' || body.day_numbering_mode === 'topic'
        ? body.day_numbering_mode
        : course.day_numbering_mode;

    const rangeChanged =
      startPage !== course.start_page || endPage !== course.end_page;
    const planInputsChanged =
      rangeChanged ||
      totalDays !== course.total_days ||
      dayNumberingMode !== course.day_numbering_mode;

    if (planInputsChanged) {
      await deleteNonDeliveredLessons(course.id);
    }

    let resolvedChatId = course.telegram_chat_id;
    let groupImpliedThreadId: number | null = null;
    if (typeof body.telegram_chat_id === 'string') {
      const rawChat = body.telegram_chat_id.trim();
      if (!rawChat) {
        resolvedChatId = '';
      } else {
        const parsedGroup = parseTelegramIdentifier(rawChat);
        resolvedChatId = parsedGroup.chatId;
        groupImpliedThreadId = parsedGroup.messageThreadId;
      }
    }

    let normalizedTopics: TopicMappingInput[] | null = null;
    if (Array.isArray(body.topics)) {
      const rawTopics = body.topics as Array<
        TopicMappingInput & { telegram_identifier?: unknown }
      >;
      normalizedTopics = rawTopics.map((t) => {
        if (!t.course_topic_name || !t.course_topic_name.trim()) {
          throw new Error('Every mapped topic must have a course topic name.');
        }

        const rawIdent =
          typeof t.telegram_identifier === 'string' &&
          t.telegram_identifier.trim() !== ''
            ? t.telegram_identifier.trim()
            : null;

        let threadId: number | null = null;
        if (rawIdent !== null) {
          if (rawIdent.includes('/') || rawIdent.includes('t.me/')) {
            const parsedTopic = parseTelegramIdentifier(rawIdent);
            if (parsedTopic.messageThreadId === null) {
              throw new Error(
                `Topic "${t.course_topic_name}" identifier "${rawIdent}" must include a topic thread ID (e.g., 6082520260/5).`
              );
            }
            if (!resolvedChatId) {
              resolvedChatId = parsedTopic.chatId;
            } else if (resolvedChatId !== parsedTopic.chatId) {
              throw new Error(
                `Topic "${t.course_topic_name}" belongs to group ${parsedTopic.chatId}, which does not match course group ${resolvedChatId}.`
              );
            }
            threadId = parsedTopic.messageThreadId;
          } else {
            threadId = assertValidTopicThreadId(rawIdent, t.course_topic_name);
          }
        } else if (
          t.message_thread_id !== undefined &&
          t.message_thread_id !== null &&
          String(t.message_thread_id).trim() !== ''
        ) {
          const rawVal = String(t.message_thread_id).trim();
          if (rawVal.includes('/') || rawVal.includes('t.me/')) {
            const parsedTopic = parseTelegramIdentifier(rawVal);
            if (parsedTopic.messageThreadId === null) {
              throw new Error(
                `Topic "${t.course_topic_name}" identifier "${rawVal}" must include a topic thread ID.`
              );
            }
            if (!resolvedChatId) {
              resolvedChatId = parsedTopic.chatId;
            } else if (resolvedChatId !== parsedTopic.chatId) {
              throw new Error(
                `Topic "${t.course_topic_name}" belongs to group ${parsedTopic.chatId}, which does not match course group ${resolvedChatId}.`
              );
            }
            threadId = parsedTopic.messageThreadId;
          } else {
            threadId = assertValidTopicThreadId(rawVal, t.course_topic_name);
          }
        }

        return {
          id: t.id,
          course_topic_name: t.course_topic_name,
          topic_slug: t.topic_slug,
          telegram_topic_name: t.telegram_topic_name,
          message_thread_id: threadId,
        };
      });

      if (groupImpliedThreadId !== null && normalizedTopics.length === 1) {
        if (normalizedTopics[0].message_thread_id === null) {
          normalizedTopics[0].message_thread_id = groupImpliedThreadId;
        }
      }
    }

    const timeOrZoneChanged =
      dailySendTime !== course.daily_send_time || timezone !== course.timezone;
    const resolvedNextDeliveryAt = resolveScheduleOverrideIso({
      nextDeliveryDate: body.next_delivery_date,
      nextDeliveryTime: body.next_delivery_time,
      nextDeliveryAt: body.next_delivery_at,
      dailySendTime,
      timezone,
      existingNextDeliveryAt: course.next_delivery_at,
      timeOrZoneChanged,
    });

    let resolvedNextDueDay = course.next_due_day;
    if (body.next_due_day !== undefined && body.next_due_day !== null) {
      const requestedDay = Number(body.next_due_day);
      if (
        !Number.isInteger(requestedDay) ||
        requestedDay < 1 ||
        requestedDay > totalDays
      ) {
        throw new Error(
          `Next due day must be an integer between 1 and ${totalDays}.`
        );
      }
      resolvedNextDueDay = requestedDay;
    }

    const updated = await updateCourseConfig(course.id, {
      name:
        typeof body.name === 'string' && body.name.trim()
          ? body.name
          : course.name,
      start_page: startPage,
      end_page: endPage,
      total_days: totalDays,
      daily_send_time: dailySendTime,
      timezone,
      day_numbering_mode: dayNumberingMode,
      telegram_chat_id: resolvedChatId,
      telegram_group_name:
        typeof body.telegram_group_name === 'string'
          ? body.telegram_group_name
          : course.telegram_group_name,
      extracted_md_public_id: rangeChanged
        ? null
        : course.extracted_md_public_id,
      extracted_md_resource_type: rangeChanged
        ? null
        : course.extracted_md_resource_type,
      extracted_md_url: rangeChanged ? null : course.extracted_md_url,
      next_due_day: planInputsChanged ? null : resolvedNextDueDay,
      next_delivery_at: planInputsChanged
        ? null
        : resolvedNextDeliveryAt !== undefined
          ? resolvedNextDeliveryAt
          : course.next_delivery_at,
      status:
        planInputsChanged && course.status === 'ready'
          ? 'draft'
          : course.status,
    });

    if (rangeChanged && course.source_type === 'pdf') {
      await setCourseExtractionState(course.id, 'idle', '');
    }

    if (normalizedTopics) {
      await replaceCourseTopics(course.id, normalizedTopics);
    }

    res.json({ course: (await getCourseById(course.id)) || updated });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(400).json({ error: message });
  }
});

coursesRouter.post('/:id/schedule', async (req, res) => {
  const course = await getCourseById(req.params.id);
  if (!course) {
    res.status(404).json({ error: 'Course not found.' });
    return;
  }

  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const dailySendTime =
      typeof body.daily_send_time === 'string' && body.daily_send_time.trim()
        ? normalizeDailySendTime(body.daily_send_time)
        : course.daily_send_time;
    const timezone =
      typeof body.timezone === 'string' && body.timezone.trim()
        ? body.timezone.trim()
        : course.timezone;
    if (!isValidTimeZone(timezone)) {
      throw new Error(`Invalid timezone: "${timezone}".`);
    }

    const nextDeliveryAt = resolveScheduleOverrideIso({
      nextDeliveryDate: body.next_delivery_date,
      nextDeliveryTime: body.next_delivery_time,
      nextDeliveryAt: body.next_delivery_at,
      dailySendTime,
      timezone,
      existingNextDeliveryAt: course.next_delivery_at,
      timeOrZoneChanged:
        dailySendTime !== course.daily_send_time || timezone !== course.timezone,
    });

    let nextDueDay = course.next_due_day;
    if (body.next_due_day !== undefined && body.next_due_day !== null) {
      const parsedDay = Number(body.next_due_day);
      if (
        !Number.isInteger(parsedDay) ||
        parsedDay < 1 ||
        parsedDay > course.total_days
      ) {
        throw new Error(
          `Next due day must be an integer between 1 and ${course.total_days}.`
        );
      }
      const existingLessons = await listLessonsByCourse(course.id);
      if (existingLessons.length > 0) {
        const hasPendingForDay = existingLessons.some(
          (l) => l.study_day === parsedDay && l.status !== 'delivered'
        );
        if (!hasPendingForDay) {
          throw new Error(
            `Day ${parsedDay} has no pending undelivered lessons.`
          );
        }
      }
      nextDueDay = parsedDay;
    } else if (nextDueDay === null) {
      nextDueDay = await findNextPendingStudyDay(course.id);
    }

    const updated = await updateCourseConfig(course.id, {
      daily_send_time: dailySendTime,
      timezone,
      next_due_day: nextDueDay,
      next_delivery_at:
        nextDeliveryAt !== undefined
          ? nextDeliveryAt
          : course.next_delivery_at,
      last_error: null,
    });

    res.json({ course: updated });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(400).json({ error: message });
  }
});

coursesRouter.post('/:id/detect-topics', async (req, res) => {
  const course = await getCourseById(req.params.id);
  if (!course) {
    res.status(404).json({ error: 'Course not found.' });
    return;
  }

  if (
    course.source_type === 'pdf' &&
    course.extraction_status !== 'done' &&
    !course.extracted_md_public_id
  ) {
    await ensurePdfPageRows(course.id, course.start_page, course.end_page);
    if (course.extraction_status !== 'running') {
      if (course.extraction_status === 'failed') {
        await retryFailedPdfPages(course.id, course.start_page, course.end_page);
      }
      await setCourseExtractionState(course.id, 'running', '0 pages extracted');
    }
    res.status(202).json({
      extracting: true,
      progress: course.extraction_progress || 'Queued for background extraction.',
    });
    return;
  }

  try {
    const detected = await detectTopicsFromCourseMaterial(course);
    res.json({ topics: detected });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message });
  }
});

async function validateCourseReadyToStart(
  courseId: string
): Promise<string | null> {
  const course = await getCourseById(courseId);
  if (!course) return 'Course not found.';
  if (!course.telegram_chat_id.trim()) {
    return 'Telegram Group ID is required before generating or starting.';
  }
  if (course.topics.length === 0) {
    return 'Map at least one course topic to a Telegram forum topic ID.';
  }
  for (const topic of course.topics) {
    try {
      assertValidTopicThreadId(
        topic.message_thread_id,
        topic.course_topic_name
      );
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }
  return null;
}

coursesRouter.post('/:id/start', async (req, res) => {
  const course = await getCourseById(req.params.id);
  if (!course) {
    res.status(404).json({ error: 'Course not found.' });
    return;
  }

  const validationError = await validateCourseReadyToStart(course.id);
  if (validationError) {
    res.status(400).json({ error: validationError });
    return;
  }

  const body = (req.body || {}) as {
    sendFirstDayImmediately?: boolean;
    regenerateAll?: boolean;
  };
  const sendFirstDayImmediately = body.sendFirstDayImmediately !== false;

  const existingLessons = await listLessonsByCourse(course.id);
  const allGenerated =
    existingLessons.length > 0 &&
    existingLessons.every(
      (l) => l.status === 'ready' || l.status === 'delivered'
    );

  if (allGenerated && !body.regenerateAll) {
    const nextDue = await findNextPendingStudyDay(course.id);
    if (nextDue === null) {
      const completed = await updateCourseConfig(course.id, {
        status: 'completed',
        next_due_day: null,
        next_delivery_at: null,
      });
      res.json({ course: completed, generating: false });
      return;
    }

    const hasFutureExplicitSchedule =
      !sendFirstDayImmediately &&
      Boolean(course.next_delivery_at) &&
      Date.parse(course.next_delivery_at!) > Date.now() + 5000;
    const nextDeliveryAt = hasFutureExplicitSchedule
      ? course.next_delivery_at!
      : computeInitialScheduleIso(
          course.daily_send_time,
          course.timezone,
          sendFirstDayImmediately
        );
    const active = await updateCourseConfig(course.id, {
      status: 'active',
      next_due_day: nextDue,
      next_delivery_at: nextDeliveryAt,
      last_error: null,
    });

    if (sendFirstDayImmediately) {
      void runSchedulerTick().catch(() => {});
    }

    res.json({ course: active, generating: false });
    return;
  }

  if (isCourseGenerating(course.id)) {
    res.status(409).json({
      error: 'Course lesson generation is already running.',
      course,
    });
    return;
  }

  void generateAndStartCourse(course.id, {
    startCourseAfterGeneration: true,
    sendFirstDayImmediately,
    regenerateAll: Boolean(body.regenerateAll),
  })
    .then(() => {
      if (sendFirstDayImmediately) {
        void runSchedulerTick().catch(() => {});
      }
    })
    .catch((err) => {
      console.error(`[course ${course.id}] Generation failed:`, err);
    });

  const updated = await getCourseById(course.id);
  res.status(202).json({ course: updated, generating: true });
});

coursesRouter.post('/:id/pause', async (req, res) => {
  const course = await getCourseById(req.params.id);
  if (!course) {
    res.status(404).json({ error: 'Course not found.' });
    return;
  }
  if (course.status !== 'active') {
    res.status(400).json({ error: 'Only an active course can be paused.' });
    return;
  }
  const updated = await updateCourseConfig(course.id, { status: 'paused' });
  res.json({ course: updated });
});

coursesRouter.post('/:id/resume', async (req, res) => {
  const course = await getCourseById(req.params.id);
  if (!course) {
    res.status(404).json({ error: 'Course not found.' });
    return;
  }
  if (course.status !== 'paused') {
    res.status(400).json({ error: 'Only a paused course can be resumed.' });
    return;
  }

  const nextDue = await findNextPendingStudyDay(course.id);
  if (nextDue === null) {
    const completed = await updateCourseConfig(course.id, {
      status: 'completed',
      next_due_day: null,
      next_delivery_at: null,
    });
    res.json({ course: completed });
    return;
  }

  let nextDeliveryAt = course.next_delivery_at;
  if (!nextDeliveryAt || Date.parse(nextDeliveryAt) <= Date.now()) {
    nextDeliveryAt = computeInitialScheduleIso(
      course.daily_send_time,
      course.timezone,
      false
    );
  }

  const updated = await updateCourseConfig(course.id, {
    status: 'active',
    next_due_day: nextDue,
    next_delivery_at: nextDeliveryAt,
  });
  res.json({ course: updated });
});

coursesRouter.delete('/:id', async (req, res) => {
  const course = await getCourseById(req.params.id);
  if (!course) {
    res.status(404).json({ error: 'Course not found.' });
    return;
  }
  if (isCourseGenerating(course.id)) {
    res
      .status(409)
      .json({ error: 'Cannot delete course while generation is running.' });
    return;
  }

  await getStorage().deleteCourseFolder(course.id).catch(() => {});
  await deleteCourse(course.id);

  res.json({ deleted: true });
});

coursesRouter.delete('/:id/lessons', async (req, res) => {
  const course = await getCourseById(req.params.id);
  if (!course) {
    res.status(404).json({ error: 'Course not found.' });
    return;
  }
  if (isCourseGenerating(course.id)) {
    res.status(409).json({
      error: 'Cannot delete lessons while course generation is running.',
    });
    return;
  }

  const currentLessons = await listLessonsByCourse(course.id);
  if (
    currentLessons.some(
      (l) => l.status === 'generating' || l.status === 'sending'
    )
  ) {
    res.status(409).json({
      error: 'Cannot delete lessons while a lesson is generating or sending.',
    });
    return;
  }

  const deletedLessons = await deleteLessonsByCourse(course.id);
  const storage = getStorage();
  await Promise.all(
    deletedLessons
      .filter((l) => Boolean(l.cloudinary_public_id))
      .map((l) =>
        storage
          .deleteAsset({
            publicId: l.cloudinary_public_id!,
            resourceType:
              (l.cloudinary_resource_type as CloudinaryResourceType) || 'raw',
          })
          .catch(() => {})
      )
  );

  const updatedCourse = await reconcileCourseAfterLessonDelete(course.id);
  res.json({
    deletedCount: deletedLessons.length,
    course: updatedCourse,
    lessons: [],
  });
});

coursesRouter.delete('/:id/reading', async (req, res) => {
  const scope = req.query.scope === 'pdf' ? 'pdf' : 'all';
  const course =
    scope === 'pdf'
      ? await resetCoursePdfReadingActivity(req.params.id)
      : await resetAllCourseReadingActivity(req.params.id);
  if (!course) {
    res.status(404).json({ error: 'Course not found.' });
    return;
  }
  const lessons = await listLessonsByCourse(course.id);
  res.json({ course, lessons });
});

coursesRouter.delete('/:id/delivery-logs', async (req, res) => {
  const course = await getCourseById(req.params.id);
  if (!course) {
    res.status(404).json({ error: 'Course not found.' });
    return;
  }
  const deletedCount = await clearDeliveryLogsByCourse(course.id);
  res.json({ deletedCount });
});

coursesRouter.delete('/:id/delivery-logs/:logId', async (req, res) => {
  const logId = Number(req.params.logId);
  if (!Number.isInteger(logId) || logId < 1) {
    res.status(400).json({ error: 'Invalid delivery log ID.' });
    return;
  }
  const deleted = await deleteDeliveryLogById(req.params.id, logId);
  if (!deleted) {
    res.status(404).json({ error: 'Delivery log entry not found.' });
    return;
  }
  res.json({ deleted: true });
});

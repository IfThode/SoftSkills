import { getDb, tryWithAdvisoryLock } from '../db/connection.js';
import { env } from '../config/env.js';
import {
  isCourseGenerating,
  generateAndStartCourse,
} from '../ai/lessonGenerator.js';
import {
  listPdfCoursesReadyForGeneration,
} from '../db/pdfPageRepo.js';
import { processPdfExtractionBatch } from '../services/pdfExtractionWorker.js';
import {
  getCourseById,
  updateCourseConfig,
  type CourseWithTopics,
} from '../db/courseRepo.js';
import {
  claimLessonForDelivery,
  claimLessonForResend,
  claimDueLessons,
  findNextPendingStudyDay,
  getLessonById,
  listLessonsByCourse,
  markLessonDelivered,
  markLessonFailed,
  recordDeliveryLog,
  restoreLessonDeliveredState,
  scheduleLessonRetryWithoutPenalty,
  type DeliveryMode,
  type LessonView,
} from '../db/lessonRepo.js';
import { getStorage } from '../storage/cloudinaryStorage.js';
import {
  assertValidTopicThreadId,
  sendLessonDocument,
  TelegramDeliveryError,
} from '../telegram/telegramClient.js';
import {
  computeNextDaySlotIso,
} from './scheduleMath.js';
import { planDeliveryFailure } from './deliveryPolicy.js';

const MAX_RETRIES = 5;
const SCHEDULER_ADVISORY_LOCK_ID = 8842019;

let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let tickRunning = false;
let lastTickAt: string | null = null;

export interface SchedulerTickSummary {
  processedAt: string;
  skippedDueToLock: boolean;
  dueCoursesChecked: number;
  retryLessonsChecked: number;
  deliveredCount: number;
  failedCount: number;
  claimed: number;
  sent: number;
  failed: number;
  retried: number;
  durationMs: number;
}

async function deliverSingleLesson(
  course: CourseWithTopics,
  lesson: LessonView,
  triggerType: DeliveryMode,
  allowResend: boolean = false,
  alreadyClaimed: boolean = false
): Promise<{ ok: boolean; error?: string }> {
  const claimed = alreadyClaimed || (allowResend
    ? await claimLessonForResend(lesson.id)
    : await claimLessonForDelivery(lesson.id));
  if (!claimed) {
    const fresh = await getLessonById(lesson.id);
    if (fresh?.status === 'sending') {
      return {
        ok: false,
        error: `Lesson "${lesson.filename}" delivery is already in progress.`,
      };
    }
    if (!allowResend && fresh?.status === 'delivered') {
      return { ok: false, error: 'Lesson has already been delivered.' };
    }
    return {
      ok: false,
      error: `Lesson "${lesson.filename}" is currently ${fresh?.status || 'unavailable'}.`,
    };
  }

  let threadId: number;
  try {
    threadId = assertValidTopicThreadId(
      lesson.message_thread_id,
      `${lesson.course_topic_name} (${lesson.filename})`
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (allowResend) {
      await restoreLessonDeliveredState(lesson.id, `Resend failed: ${msg}`);
    } else {
      await markLessonFailed(lesson.id, {
        error_message: msg,
        next_retry_at: null,
      });
    }
    await recordDeliveryLog({
      course_id: course.id,
      lesson_id: lesson.id,
      study_day: lesson.study_day,
      filename: lesson.filename,
      telegram_chat_id: course.telegram_chat_id,
      message_thread_id: Number(lesson.message_thread_id || 0),
      trigger_type: triggerType,
      status: 'failed',
      error_message: msg,
    });
    return { ok: false, error: msg };
  }

  try {
    if (!lesson.cloudinary_public_id) {
      throw new Error(`Lesson ${lesson.filename} has no Cloudinary reference.`);
    }

    const markdownContent = await getStorage().fetchRawText({
      publicId: lesson.cloudinary_public_id,
      resourceType: 'raw',
    });

    const sent = await sendLessonDocument({
      chatId: course.telegram_chat_id,
      messageThreadId: threadId,
      filename: lesson.filename,
      markdownContent,
      timeoutMs: alreadyClaimed ? 18000 : 45000,
    });

    const deliveredAt = new Date().toISOString();
    await markLessonDelivered(lesson.id, {
      delivery_mode: triggerType,
      telegram_message_id: sent.messageId,
      delivered_at: deliveredAt,
    });

    await recordDeliveryLog({
      course_id: course.id,
      lesson_id: lesson.id,
      study_day: lesson.study_day,
      filename: lesson.filename,
      telegram_chat_id: course.telegram_chat_id,
      message_thread_id: threadId,
      trigger_type: triggerType,
      status: 'delivered',
      telegram_message_id: sent.messageId,
    });

    return { ok: true };
  } catch (err) {
    const isTgErr = err instanceof TelegramDeliveryError;
    const message = err instanceof Error ? err.message : String(err);
    let reportedMessage = message;

    if (allowResend) {
      await restoreLessonDeliveredState(lesson.id, `Resend failed: ${message}`);
    } else {
      const retryAfter = isTgErr ? err.retryAfterSeconds : null;
      const retryable = isTgErr ? err.retryable : true;
      const failurePlan = planDeliveryFailure({
        statusCode: isTgErr ? err.statusCode : null,
        retryable,
        retryAfterSeconds: retryAfter,
      }, lesson.retry_count, MAX_RETRIES);
      if (failurePlan.permanent) {
        reportedMessage = isTgErr
          ? `Permanent Telegram error; no retry: ${message}`
          : `Permanent delivery error; no retry: ${message}`;
      }
      if (!failurePlan.incrementAttempt && failurePlan.nextRetryAt) {
        await scheduleLessonRetryWithoutPenalty(lesson.id, {
          error_message: message,
          next_retry_at: failurePlan.nextRetryAt,
        });
      } else {
        await markLessonFailed(lesson.id, {
          error_message: reportedMessage,
          next_retry_at: failurePlan.nextRetryAt,
        });
      }
    }

    await recordDeliveryLog({
      course_id: course.id,
      lesson_id: lesson.id,
      study_day: lesson.study_day,
      filename: lesson.filename,
      telegram_chat_id: course.telegram_chat_id,
      message_thread_id: threadId,
      trigger_type: triggerType,
      status: 'failed',
      error_message: reportedMessage,
    });

    return { ok: false, error: reportedMessage };
  }
}

async function advanceCourseScheduleIfDayComplete(
  course: CourseWithTopics,
  sentStudyDay: number,
  sentAt: Date
): Promise<void> {
  const lessons = await listLessonsByCourse(course.id);
  const remainingInDay = lessons.some(
    (l) => l.study_day === sentStudyDay && l.status !== 'delivered'
  );
  if (remainingInDay) {
    return;
  }

  const nextDueDay = await findNextPendingStudyDay(course.id);
  if (nextDueDay === null) {
    await updateCourseConfig(course.id, {
      status: 'completed',
      next_due_day: null,
      next_delivery_at: null,
      last_error: null,
    });
    return;
  }

  const shouldAdvanceSchedule =
    course.next_due_day === null ||
    sentStudyDay >= course.next_due_day ||
    nextDueDay > course.next_due_day;

  if (shouldAdvanceSchedule) {
    const nextDeliveryAt = computeNextDaySlotIso(
      course.daily_send_time,
      course.timezone,
      sentAt
    );
    await updateCourseConfig(course.id, {
      next_due_day: nextDueDay,
      next_delivery_at: nextDeliveryAt,
      last_error: null,
    });
  } else {
    await updateCourseConfig(course.id, {
      next_due_day: nextDueDay,
    });
  }
}

export async function deliverStudyDayNow(
  courseId: string,
  studyDay: number,
  triggerType: DeliveryMode = 'manual_override'
): Promise<{
  deliveredCount: number;
  failedCount: number;
  errors: string[];
}> {
  const course = await getCourseById(courseId);
  if (!course) {
    throw new Error('Course not found.');
  }
  const lessons = (await listLessonsByCourse(courseId)).filter(
    (l) => l.study_day === studyDay && l.status !== 'delivered'
  );
  if (lessons.length === 0) {
    throw new Error(`No undelivered lessons found for Study Day ${studyDay}.`);
  }

  let deliveredCount = 0;
  let failedCount = 0;
  const errors: string[] = [];

  for (const lesson of lessons) {
    if (lesson.status === 'planned' || lesson.status === 'generating') {
      failedCount += 1;
      errors.push(`${lesson.filename} is not generated yet.`);
      continue;
    }
    const result = await deliverSingleLesson(course, lesson, triggerType);
    if (result.ok) {
      deliveredCount += 1;
    } else {
      failedCount += 1;
      if (result.error) errors.push(`${lesson.filename}: ${result.error}`);
    }
  }

  const freshCourse = await getCourseById(courseId);
  if (freshCourse && deliveredCount > 0) {
    await advanceCourseScheduleIfDayComplete(freshCourse, studyDay, new Date());
  }

  return { deliveredCount, failedCount, errors };
}

export async function deliverLessonManually(
  lessonId: string
): Promise<{ ok: boolean; error?: string }> {
  const lesson = await getLessonById(lessonId);
  if (!lesson) {
    throw new Error('Lesson not found.');
  }
  if (lesson.status === 'sending') {
    throw new Error('Lesson delivery is already in progress.');
  }
  if (lesson.status === 'delivered') {
    throw new Error('Lesson was already delivered. Use Resend to deliver it again.');
  }
  if (!lesson.has_content || !lesson.cloudinary_public_id) {
    throw new Error('Lesson content has not been generated yet.');
  }

  const course = await getCourseById(lesson.course_id);
  if (!course) {
    throw new Error('Course not found.');
  }

  const triggerType: DeliveryMode =
    lesson.status === 'failed' ? 'retry' : 'manual_override';
  const result = await deliverSingleLesson(course, lesson, triggerType, false);

  if (result.ok) {
    const freshCourse = await getCourseById(course.id);
    if (freshCourse) {
      await advanceCourseScheduleIfDayComplete(
        freshCourse,
        lesson.study_day,
        new Date()
      );
    }
  }

  return result;
}

/**
 * Intentionally resends an already-delivered lesson to its mapped Telegram forum topic,
 * recording a separate `manual_resend` entry in delivery_logs without disturbing future pending days.
 */
export async function resendDeliveredLessonManually(
  lessonId: string
): Promise<{ ok: boolean; error?: string }> {
  const lesson = await getLessonById(lessonId);
  if (!lesson) {
    throw new Error('Lesson not found.');
  }
  if (lesson.status === 'sending') {
    throw new Error('Lesson delivery is already in progress.');
  }
  if (lesson.status !== 'delivered') {
    throw new Error('Only a previously delivered lesson can be resent.');
  }
  if (!lesson.has_content || !lesson.cloudinary_public_id) {
    throw new Error('Lesson content has not been generated yet.');
  }

  const course = await getCourseById(lesson.course_id);
  if (!course) {
    throw new Error('Course not found.');
  }

  return deliverSingleLesson(course, lesson, 'manual_resend', true);
}

export async function runSchedulerTick(): Promise<SchedulerTickSummary> {
  const startedAt = Date.now();
  const processedAt = new Date(startedAt).toISOString();
  lastTickAt = processedAt;
  const emptySummary = (skippedDueToLock: boolean): SchedulerTickSummary => ({
    processedAt,
    skippedDueToLock,
    dueCoursesChecked: 0,
    retryLessonsChecked: 0,
    deliveredCount: 0,
    failedCount: 0,
    claimed: 0,
    sent: 0,
    failed: 0,
    retried: 0,
    durationMs: Date.now() - startedAt,
  });
  if (tickRunning) {
    return emptySummary(true);
  }
  tickRunning = true;

  try {
    const lockAttempt = await tryWithAdvisoryLock(
      SCHEDULER_ADVISORY_LOCK_ID,
      async () => {
        await getDb().query(
          `INSERT INTO app_meta (key, value) VALUES ('last_cron_tick_at', $1)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [processedAt]
        );
        // cron-job.org's free tier closes HTTP requests after 30 seconds.
        const deadline = startedAt + 25000;
        let claimedCount = 0;
        let sentCount = 0;
        let failedCount = 0;
        let retriedCount = 0;
        const checkedCourses = new Set<string>();

        // Leave one bounded Telegram send window (18 s) plus the per-group gap.
        while (Date.now() < deadline - 22000) {
          const [lesson] = await claimDueLessons(1, MAX_RETRIES);
          if (!lesson) break;
          claimedCount += 1;
          checkedCourses.add(lesson.course_id);

          const course = await getCourseById(lesson.course_id);
          if (!course || course.status !== 'active') {
            await markLessonFailed(lesson.id, {
              error_message: 'Course is not active; scheduled delivery was not sent.',
              next_retry_at: null,
            });
            failedCount += 1;
            continue;
          }

          const wasRetry = lesson.next_retry_at !== null;
          const mode: DeliveryMode = wasRetry ? 'retry' : 'scheduled';
          if (wasRetry) retriedCount += 1;
          const result = await deliverSingleLesson(course, lesson, mode, false, true);
          if (result.ok) {
            sentCount += 1;
            const freshCourse = await getCourseById(course.id);
            if (freshCourse) {
              await advanceCourseScheduleIfDayComplete(
                freshCourse,
                lesson.study_day,
                new Date()
              );
            }
          } else {
            failedCount += 1;
          }
        }

        if (Date.now() < deadline - 15000) {
          await processPdfExtractionBatch(deadline, 5);
        }
        const pdfCoursesReady = await listPdfCoursesReadyForGeneration();
        for (const courseId of pdfCoursesReady) {
          if (!isCourseGenerating(courseId)) {
            const course = await getCourseById(courseId);
            const regenerateAll = Boolean(
              course?.generation_progress?.startsWith('Retrying failed PDF pages')
            );
            void generateAndStartCourse(courseId, {
              startCourseAfterGeneration: true,
              sendFirstDayImmediately: true,
              regenerateAll,
            }).catch((err) => {
              const message = err instanceof Error ? err.message : String(err);
              console.error(`[course ${courseId}] Background generation resume failed: ${message}`);
            });
          }
        }

        return {
          processedAt: new Date().toISOString(),
          skippedDueToLock: false,
          dueCoursesChecked: checkedCourses.size,
          retryLessonsChecked: retriedCount,
          deliveredCount: sentCount,
          failedCount,
          claimed: claimedCount,
          sent: sentCount,
          failed: failedCount,
          retried: retriedCount,
          durationMs: Date.now() - startedAt,
        };
      }
    );

    if (!lockAttempt.acquired || !lockAttempt.result) {
      return emptySummary(true);
    }

    return lockAttempt.result;
  } catch (err) {
    console.error('[scheduler] Tick error:', err);
    throw err;
  } finally {
    tickRunning = false;
  }
}

export async function getSchedulerStatus(): Promise<{
  lastTickAt: string | null;
  pending: number;
  sending: number;
  failed: number;
  oldestOverdueLessonAgeSeconds: number | null;
}> {
  const db = getDb();
  const [counts, overdue, persistedTick] = await Promise.all([
    db.query<{ status: string; count: string }>(
      `SELECT status, COUNT(*)::text AS count
       FROM lessons WHERE status IN ('ready', 'sending', 'failed')
       GROUP BY status`
    ),
    db.query<{ age_seconds: string | null }>(
      `SELECT EXTRACT(EPOCH FROM (NOW() - MIN(c.next_delivery_at)))::text AS age_seconds
       FROM lessons l JOIN courses c ON c.id = l.course_id
       WHERE c.status = 'active' AND c.next_due_day = l.study_day
         AND c.next_delivery_at < NOW() AND l.has_content = TRUE
         AND l.status IN ('ready', 'failed')`
    ),
    db.query<{ value: string }>(
      'SELECT value FROM app_meta WHERE key = $1',
      ['last_cron_tick_at']
    ),
  ]);
  const byStatus = new Map(counts.rows.map((row) => [row.status, Number(row.count)]));
  const age = overdue.rows[0]?.age_seconds;
  return {
    lastTickAt: persistedTick.rows[0]?.value || lastTickAt,
    pending: byStatus.get('ready') || 0,
    sending: byStatus.get('sending') || 0,
    failed: byStatus.get('failed') || 0,
    oldestOverdueLessonAgeSeconds:
      age === null || age === undefined ? null : Math.max(0, Number(age)),
  };
}

export function startScheduler(intervalMs: number = 30000): void {
  if (!env.enableInternalScheduler) return;
  if (schedulerTimer) return;
  void runSchedulerTick().catch(() => {});
  schedulerTimer = setInterval(() => {
    void runSchedulerTick().catch(() => {});
  }, intervalMs);
}

export function stopScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

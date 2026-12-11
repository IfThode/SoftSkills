import assert from 'node:assert/strict';
import test from 'node:test';
import { setDbExecutorForTest } from '../src/db/connection.js';
import {
  insertPlannedLessons,
  claimDueLessons,
  scheduleLessonRetryWithoutPenalty,
} from '../src/db/lessonRepo.js';
import { assessPdfPageQuality, splitTelegramText } from '../src/extractor/pdfQuality.js';
import { planDeliveryFailure } from '../src/scheduler/deliveryPolicy.js';
import { InMemoryPgExecutor } from './testDoubles.js';

function seedDeliveryDb(status: string, lockedAt: string | null = null) {
  const db = new InMemoryPgExecutor();
  const courseId = 'course-reliability';
  const lessonId = 'lesson-reliability';
  db.courses.set(courseId, {
    id: courseId,
    status: 'active',
    next_due_day: 1,
    next_delivery_at: new Date(Date.now() - 60_000).toISOString(),
  });
  db.topics.set('topic-reliability', {
    id: 'topic-reliability',
    course_id: courseId,
    course_topic_name: 'Basics',
    topic_slug: 'basics',
    telegram_topic_name: 'Basics',
    message_thread_id: 12,
    sort_order: 1,
  });
  db.lessons.set(lessonId, {
    id: lessonId,
    course_id: courseId,
    topic_id: 'topic-reliability',
    study_day: 1,
    topic_day_number: 1,
    filename: 'basics1.md',
    title: 'Basics',
    has_content: true,
    status,
    attempts: 0,
    retry_count: 0,
    next_retry_at: null,
    locked_at: lockedAt,
    last_error: null,
    source_pages_json: [1],
    outline_sections_json: [],
    created_at: new Date().toISOString(),
    updated_at: lockedAt || new Date().toISOString(),
  });
  return { db, courseId, lessonId };
}

test('atomic claim prevents two concurrent ticks from claiming the same lesson', async () => {
  const { db } = seedDeliveryDb('ready');
  setDbExecutorForTest(db);
  try {
    const [first, second] = await Promise.all([
      claimDueLessons(1),
      claimDueLessons(1),
    ]);
    assert.equal(first.length + second.length, 1);
    assert.equal(db.lessons.get('lesson-reliability')?.status, 'sending');
  } finally {
    setDbExecutorForTest(null);
  }
});

test('a sending lesson locked more than five minutes ago can be reclaimed', async () => {
  const stale = new Date(Date.now() - 6 * 60_000).toISOString();
  const { db } = seedDeliveryDb('sending', stale);
  setDbExecutorForTest(db);
  try {
    const [claimed] = await claimDueLessons(1);
    assert.equal(claimed?.status, 'sending');
    assert.ok(Date.parse(claimed?.locked_at || '') > Date.parse(stale));
  } finally {
    setDbExecutorForTest(null);
  }
});

test('a Telegram 429 releases the claim attempt count without increasing retries', async () => {
  const { db } = seedDeliveryDb('ready');
  setDbExecutorForTest(db);
  try {
    const [claimed] = await claimDueLessons(1);
    assert.equal(claimed?.attempts, 1);
    const rescheduled = await scheduleLessonRetryWithoutPenalty(claimed!.id, {
      error_message: 'Telegram rate limited this send.',
      next_retry_at: new Date(Date.now() + 60_000).toISOString(),
    });
    assert.equal(rescheduled?.attempts, 0);
    assert.equal(rescheduled?.retry_count, 0);
    assert.equal(rescheduled?.status, 'failed');
  } finally {
    setDbExecutorForTest(null);
  }
});

test('PDF quality check flags empty, garbage, and wrong-script pages', () => {
  assert.equal(assessPdfPageQuality('').needsOcr, true);
  assert.equal(assessPdfPageQuality('�'.repeat(150)).needsOcr, true);
  assert.equal(
    assessPdfPageQuality('A readable English passage. '.repeat(10), 'Amharic course').needsOcr,
    true
  );
  assert.equal(
    assessPdfPageQuality('A readable English passage about course design. '.repeat(12)).needsOcr,
    false
  );
});

test('Telegram text chunks stay within limit and preserve word boundaries', () => {
  const source = 'lessonword '.repeat(900);
  const chunks = splitTelegramText(source);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.length <= 4096));
  assert.deepEqual(chunks.join(' ').split(/\s+/), source.trim().split(/\s+/));
  assert.throws(() => splitTelegramText('x'.repeat(4097)), /single word exceeds/);
});

test('Telegram 429 retries without attempt penalty; 400/403 errors are permanent', () => {
  const now = new Date('2026-12-11T00:00:00.000Z');
  const rateLimited = planDeliveryFailure(
    { statusCode: 429, retryable: true, retryAfterSeconds: 17 },
    3,
    5,
    now
  );
  assert.equal(rateLimited.incrementAttempt, false);
  assert.equal(rateLimited.nextRetryAt, '2026-12-11T00:00:19.000Z');
  for (const statusCode of [400, 403]) {
    const permanent = planDeliveryFailure(
      { statusCode, retryable: false, retryAfterSeconds: null },
      0,
      5,
      now
    );
    assert.equal(permanent.permanent, true);
    assert.equal(permanent.nextRetryAt, null);
  }
});

test('re-inserting the same planned syllabus does not create duplicate lesson rows', async () => {
  const db = new InMemoryPgExecutor();
  db.courses.set('idempotent-course', { id: 'idempotent-course', status: 'draft' });
  db.topics.set('topic-idempotent', {
    id: 'topic-idempotent',
    course_id: 'idempotent-course',
    course_topic_name: 'Basics',
    topic_slug: 'basics',
    telegram_topic_name: 'Basics',
    message_thread_id: 12,
    sort_order: 1,
  });
  setDbExecutorForTest(db);
  const lesson = {
    topic_id: 'topic-idempotent',
    study_day: 1,
    topic_day_number: 1,
    filename: 'basics1.md',
    title: 'Basics',
    source_pages: [1],
    outline_sections: ['Intro'],
    learning_objectives: 'Understand basics',
    prerequisite_summary: '',
  };
  try {
    await insertPlannedLessons('idempotent-course', [lesson]);
    await insertPlannedLessons('idempotent-course', [lesson]);
    assert.equal(db.lessons.size, 1);
  } finally {
    setDbExecutorForTest(null);
  }
});

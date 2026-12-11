import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { setDbExecutorForTest } from '../src/db/connection.js';
import { updateCourseConfig } from '../src/db/courseRepo.js';
import {
  insertPlannedLessons,
  updateLessonContentMeta,
} from '../src/db/lessonRepo.js';
import { setStorageForTest } from '../src/storage/cloudinaryStorage.js';
import { InMemoryPgExecutor, InMemoryStorageBackend } from './testDoubles.js';

const db = new InMemoryPgExecutor();
const storage = new InMemoryStorageBackend();

setDbExecutorForTest(db);
setStorageForTest(storage);

env.cronSecret = 'test-cron-secret-value-123';
env.corsAllowedOrigins = ['https://frontend.example.vercel.app'];
env.nodeEnv = 'production';
env.telegramBotToken = 'test-tg-token';

const app = createApp();
const server = app.listen(0);
const port = (server.address() as AddressInfo).port;
const baseUrl = `http://127.0.0.1:${port}`;

test.after(() => {
  server.closeAllConnections?.();
  server.close();
  setDbExecutorForTest(null);
  setStorageForTest(null);
});

test('HTTP API health, CORS, Cloudinary upload/preview, 6082520260/5 mapping, protected cron tick, and cleanup', async () => {
  // 0. Root GET / returns clean API metadata JSON instead of "Cannot GET /"
  const rootRes = await fetch(`${baseUrl}/`);
  assert.equal(rootRes.status, 200);
  const rootJson = (await rootRes.json()) as Record<string, unknown>;
  assert.equal(rootJson.ok, true);
  assert.equal(rootJson.service, 'course-to-telegram-api');

  // 1. /health returns detailed status; /api/health is a DB-free keep-warm probe
  const healthRes = await fetch(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  const health = (await healthRes.json()) as Record<string, unknown>;
  assert.equal(health.ok, true);
  assert.equal(health.database, 'connected');
  assert.equal(health.cloudinaryConfigured, true);
  assert.equal('geminiApiKey' in health, false);
  assert.equal('telegramBotToken' in health, false);
  const keepWarmRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(keepWarmRes.status, 200);
  assert.deepEqual(await keepWarmRes.json(), {
    ok: true,
    service: 'course-to-telegram-api',
  });

  // 2. CORS allows configured Vercel origin and rejects unknown origins in production
  const okCors = await fetch(`${baseUrl}/health`, {
    headers: { Origin: 'https://frontend.example.vercel.app' },
  });
  assert.equal(
    okCors.headers.get('access-control-allow-origin'),
    'https://frontend.example.vercel.app'
  );

  const badCors = await fetch(`${baseUrl}/health`, {
    headers: { Origin: 'https://evil.example.com' },
  });
  assert.equal(badCors.status, 403);

  // 3. Upload Markdown outline -> stored in Cloudinary courses/ without DB file blob
  const mdOutline = [
    '<!-- page 1 -->',
    '# Intro',
    'Welcome.',
    '<!-- page 2 -->',
    '## CSS Box Model',
    'Margin and padding.',
    '<!-- page 3 -->',
    '## CSS Flexbox',
    'Main axis and cross axis.',
  ].join('\n');

  const form = new FormData();
  form.append('name', 'CSS Foundations');
  form.append(
    'file',
    new Blob([mdOutline], { type: 'text/markdown' }),
    'css_outline.md'
  );

  const uploadRes = await fetch(`${baseUrl}/api/courses/upload`, {
    method: 'POST',
    body: form,
  });
  assert.equal(uploadRes.status, 201);
  const uploaded = (await uploadRes.json()) as {
    course: {
      id: string;
      total_pages: number;
      source_public_id: string;
      source_url: string;
    };
  };
  assert.equal(uploaded.course.total_pages, 3);
  assert.match(uploaded.course.source_public_id, /courses\/.*css_outline\.md/);
  assert.equal(storage.files.has(uploaded.course.source_public_id), true);

  const courseId = uploaded.course.id;

  // 4. Reject General topic thread ID = 1
  const badPatchRes = await fetch(`${baseUrl}/api/courses/${courseId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'CSS Foundations',
      start_page: 2,
      end_page: 3,
      total_days: 2,
      daily_send_time: '09:00',
      timezone: 'UTC',
      day_numbering_mode: 'topic',
      telegram_chat_id: '6082520260',
      telegram_group_name: 'CSS Cohort',
      topics: [
        {
          course_topic_name: 'CSS',
          topic_slug: 'css',
          telegram_topic_name: 'General',
          telegram_identifier: '6082520260/1',
        },
      ],
    }),
  });
  assert.equal(badPatchRes.status, 400);

  // 5. Custom 6082520260/5 format resolves -1006082520260 + thread_id 5
  const goodPatchRes = await fetch(`${baseUrl}/api/courses/${courseId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'CSS Foundations',
      start_page: 2,
      end_page: 3,
      total_days: 2,
      daily_send_time: '09:00',
      timezone: 'UTC',
      day_numbering_mode: 'topic',
      telegram_chat_id: '6082520260',
      telegram_group_name: 'CSS Cohort',
      topics: [
        {
          course_topic_name: 'CSS',
          topic_slug: 'css',
          telegram_topic_name: 'CSS Lessons',
          telegram_identifier: '6082520260/5',
        },
      ],
    }),
  });
  assert.equal(goodPatchRes.status, 200);
  const patched = (await goodPatchRes.json()) as {
    course: {
      telegram_chat_id: string;
      topics: Array<{ id: string; message_thread_id: number }>;
    };
  };
  assert.equal(patched.course.telegram_chat_id, '-1006082520260');
  assert.equal(patched.course.topics[0].message_thread_id, 5);

  // 6. Store generated lesson in Cloudinary & verify preview/download endpoints
  const [lesson] = await insertPlannedLessons(courseId, [
    {
      topic_id: patched.course.topics[0].id,
      study_day: 1,
      topic_day_number: 1,
      filename: 'css1.md',
      title: 'CSS Box Model',
      source_pages: [2],
      outline_sections: ['CSS Box Model'],
      learning_objectives: 'Master box model',
      prerequisite_summary: '',
    },
  ]);

  const storedLesson = await storage.uploadRawBuffer({
    content: '# CSS Box Model\n\nContent box vs border box.\n',
    folder: `lessons/${courseId}`,
    filename: 'css1.md',
  });
  await updateLessonContentMeta(lesson.id, {
    cloudinary_public_id: storedLesson.publicId,
    cloudinary_resource_type: 'raw',
    cloudinary_url: storedLesson.url,
    has_content: true,
    status: 'ready',
  });

  const contentRes = await fetch(`${baseUrl}/api/lessons/${lesson.id}/content`);
  assert.equal(contentRes.status, 200);
  const contentJson = (await contentRes.json()) as { markdown_content: string };
  assert.match(contentJson.markdown_content, /# CSS Box Model/);

  const dlRes = await fetch(`${baseUrl}/api/lessons/${lesson.id}/markdown`);
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get('content-disposition') || '', /css1\.md/);

  // 7. Protected /api/internal/cron/tick validates CRON_SECRET and executes idempotently
  const unauthCron = await fetch(`${baseUrl}/api/internal/cron/tick`, {
    method: 'POST',
  });
  assert.equal(unauthCron.status, 401);

  await updateCourseConfig(courseId, {
    status: 'active',
    next_due_day: 1,
    next_delivery_at: new Date(Date.now() - 60_000).toISOString(),
  });

  const originalFetch = globalThis.fetch;
  let telegramSendCount = 0;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (urlStr.startsWith('https://api.telegram.org/')) {
      telegramSendCount += 1;
      const tgForm = init?.body as FormData;
      assert.equal(tgForm.get('chat_id'), '-1006082520260');
      assert.equal(tgForm.get('message_thread_id'), '5');
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 505 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return originalFetch(url, init);
  }) as typeof fetch;

  try {
    const cronRes1 = await fetch(`${baseUrl}/api/internal/cron/tick`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-cron-secret-value-123' },
    });
    assert.equal(cronRes1.status, 200);
    const cronJson1 = (await cronRes1.json()) as { deliveredCount: number };
    assert.equal(cronJson1.deliveredCount, 1);

    // Repeating cron tick must NOT re-send the already-delivered lesson
    const cronRes2 = await fetch(`${baseUrl}/api/internal/cron/tick`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-cron-secret-value-123' },
    });
    assert.equal(cronRes2.status, 200);
    const cronJson2 = (await cronRes2.json()) as { deliveredCount: number };
    assert.equal(cronJson2.deliveredCount, 0);
    assert.equal(telegramSendCount, 1);

    const cronStatusRes = await fetch(`${baseUrl}/api/internal/cron/status`, {
      headers: { Authorization: 'Bearer test-cron-secret-value-123' },
    });
    assert.equal(cronStatusRes.status, 200);
    const cronStatus = (await cronStatusRes.json()) as {
      lastTickAt: string | null;
      pending: number;
      sending: number;
      failed: number;
      oldestOverdueLessonAgeSeconds: number | null;
    };
    assert.ok(cronStatus.lastTickAt);
    assert.equal(cronStatus.sending, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 8. Delete course removes both DB rows and Cloudinary assets
  const delRes = await fetch(`${baseUrl}/api/courses/${courseId}`, {
    method: 'DELETE',
  });
  assert.equal(delRes.status, 200);
  assert.equal(storage.files.has(uploaded.course.source_public_id), false);
  assert.equal(storage.files.has(storedLesson.publicId), false);
});

test('CORS supports Vercel preview deployments, normalized entries, and safe empty-origin fallback', async () => {
  const prevOrigins = [...env.corsAllowedOrigins];
  const prevNodeEnv = env.nodeEnv;

  try {
    env.nodeEnv = 'production';
    env.corsAllowedOrigins = ['https://my-course-ui.vercel.app/'];

    const previewOk = await fetch(`${baseUrl}/health`, {
      headers: { Origin: 'https://my-course-ui-git-main-team.vercel.app' },
    });
    assert.equal(previewOk.status, 200);
    assert.equal(
      previewOk.headers.get('access-control-allow-origin'),
      'https://my-course-ui-git-main-team.vercel.app'
    );

    const otherAppBlocked = await fetch(`${baseUrl}/health`, {
      headers: { Origin: 'https://other-app.vercel.app' },
    });
    assert.equal(otherAppBlocked.status, 403);

    env.corsAllowedOrigins = [];
    const fallbackVercelOk = await fetch(`${baseUrl}/health`, {
      headers: { Origin: 'https://deployed-frontend.vercel.app' },
    });
    assert.equal(fallbackVercelOk.status, 200);

    const fallbackEvilBlocked = await fetch(`${baseUrl}/health`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(fallbackEvilBlocked.status, 403);
  } finally {
    env.corsAllowedOrigins = prevOrigins;
    env.nodeEnv = prevNodeEnv;
  }
});

test('Schedule date/time override, manual Day 1 advancement without gap, and manual resend preserve history & routing', async () => {
  const mdOutline = [
    '<!-- page 1 -->',
    '# CSS Basics',
    'Selectors and box model.',
    '<!-- page 2 -->',
    '## Flexbox',
    'Main and cross axes.',
  ].join('\n');

  const form = new FormData();
  form.append('name', 'Resend & Schedule Course');
  form.append(
    'file',
    new Blob([mdOutline], { type: 'text/markdown' }),
    'schedule_resend.md'
  );
  const upRes = await fetch(`${baseUrl}/api/courses/upload`, {
    method: 'POST',
    body: form,
  });
  assert.equal(upRes.status, 201);
  const { course } = (await upRes.json()) as { course: { id: string } };

  const patchRes = await fetch(`${baseUrl}/api/courses/${course.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Resend & Schedule Course',
      start_page: 1,
      end_page: 2,
      total_days: 2,
      daily_send_time: '14:30',
      timezone: 'UTC',
      next_delivery_date: '2026-12-05',
      next_delivery_time: '14:30',
      day_numbering_mode: 'topic',
      telegram_chat_id: '6082520260',
      telegram_group_name: 'CSS Group',
      topics: [
        {
          course_topic_name: 'CSS',
          topic_slug: 'css',
          telegram_topic_name: 'CSS Thread',
          telegram_identifier: '6082520260/9',
        },
      ],
    }),
  });
  assert.equal(patchRes.status, 200);
  const patched = (await patchRes.json()) as {
    course: {
      next_delivery_at: string | null;
      topics: Array<{ id: string }>;
    };
  };
  assert.equal(patched.course.next_delivery_at, '2026-12-05T14:30:00.000Z');

  const [day1, day2] = await insertPlannedLessons(course.id, [
    {
      topic_id: patched.course.topics[0].id,
      study_day: 1,
      topic_day_number: 1,
      filename: 'css1.md',
      title: 'CSS Basics',
      source_pages: [1],
      outline_sections: ['Basics'],
      learning_objectives: 'Basics',
      prerequisite_summary: '',
    },
    {
      topic_id: patched.course.topics[0].id,
      study_day: 2,
      topic_day_number: 2,
      filename: 'css2.md',
      title: 'Flexbox',
      source_pages: [2],
      outline_sections: ['Flexbox'],
      learning_objectives: 'Flexbox',
      prerequisite_summary: 'Basics',
    },
  ]);

  for (const [idx, l] of [day1, day2].entries()) {
    const stored = await storage.uploadRawBuffer({
      content: `# Day ${idx + 1}\nLesson content ${idx + 1}.\n`,
      folder: `lessons/${course.id}`,
      filename: l.filename,
    });
    await updateLessonContentMeta(l.id, {
      cloudinary_public_id: stored.publicId,
      cloudinary_resource_type: 'raw',
      cloudinary_url: stored.url,
      has_content: true,
      status: 'ready',
    });
  }

  // Override schedule explicitly via /schedule endpoint
  const ovrRes = await fetch(`${baseUrl}/api/courses/${course.id}/schedule`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      next_delivery_date: '2026-12-06',
      next_delivery_time: '16:15',
      daily_send_time: '16:15',
      timezone: 'UTC',
      next_due_day: 1,
    }),
  });
  assert.equal(ovrRes.status, 200);
  const ovrJson = (await ovrRes.json()) as {
    course: { next_delivery_at: string; next_due_day: number };
  };
  assert.equal(ovrJson.course.next_delivery_at, '2026-12-06T16:15:00.000Z');
  assert.equal(ovrJson.course.next_due_day, 1);

  await updateCourseConfig(course.id, { status: 'active' });

  const originalFetch = globalThis.fetch;
  let nextMsgId = 1000;
  let failNextTelegram = false;
  const sentThreads: Array<{ chatId: unknown; threadId: unknown; file: string }> = [];

  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (urlStr.startsWith('https://api.telegram.org/')) {
      if (failNextTelegram) {
        failNextTelegram = false;
        return new Response(
          JSON.stringify({ ok: false, error_code: 502, description: 'Temporary TG outage' }),
          { status: 502, headers: { 'Content-Type': 'application/json' } }
        );
      }
      const tgForm = init?.body as FormData;
      const doc = tgForm.get('document') as File;
      sentThreads.push({
        chatId: tgForm.get('chat_id'),
        threadId: tgForm.get('message_thread_id'),
        file: doc.name,
      });
      nextMsgId += 1;
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: nextMsgId } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return originalFetch(url, init);
  }) as typeof fetch;

  try {
    // 1. First-time manual send of Day 1 -> advances next_due_day to Day 2
    const send1Res = await fetch(`${baseUrl}/api/lessons/${day1.id}/send-now`, {
      method: 'POST',
    });
    assert.equal(send1Res.status, 200);
    const send1Json = (await send1Res.json()) as {
      course: { next_due_day: number; next_delivery_at: string };
      lesson: { status: string; delivery_mode: string };
      deliveryLogs: Array<{ trigger_type: string; status: string }>;
    };
    assert.equal(send1Json.lesson.status, 'delivered');
    assert.equal(send1Json.lesson.delivery_mode, 'manual_override');
    assert.equal(send1Json.course.next_due_day, 2);
    const scheduleBeforeResend = send1Json.course.next_delivery_at;

    // Repeated /send-now on already-delivered lesson stays blocked; explicit /resend succeeds
    const dupSendNow = await fetch(`${baseUrl}/api/lessons/${day1.id}/send-now`, {
      method: 'POST',
    });
    assert.equal(dupSendNow.status, 400);

    // 2. Intentional manual resend of Day 1 succeeds, logs separate entry, preserves Day 2 schedule
    const resendRes = await fetch(`${baseUrl}/api/lessons/${day1.id}/resend`, {
      method: 'POST',
    });
    assert.equal(resendRes.status, 200);
    const resendJson = (await resendRes.json()) as {
      course: { next_due_day: number; next_delivery_at: string };
      lesson: { status: string; delivery_mode: string };
      deliveryLogs: Array<{ trigger_type: string; status: string }>;
    };
    assert.equal(resendJson.lesson.status, 'delivered');
    assert.equal(resendJson.lesson.delivery_mode, 'manual_resend');
    assert.equal(resendJson.course.next_due_day, 2);
    assert.equal(resendJson.course.next_delivery_at, scheduleBeforeResend);
    assert.equal(resendJson.deliveryLogs.length, 2);
    assert.equal(resendJson.deliveryLogs[0].trigger_type, 'manual_resend');
    assert.equal(resendJson.deliveryLogs[1].trigger_type, 'manual_override');
    assert.deepEqual(sentThreads, [
      { chatId: '-1006082520260', threadId: '9', file: 'css1.md' },
      { chatId: '-1006082520260', threadId: '9', file: 'css1.md' },
    ]);

    // 3. Failed resend keeps previous 'delivered' state intact and logs failed manual_resend
    failNextTelegram = true;
    const failedResend = await fetch(`${baseUrl}/api/lessons/${day1.id}/resend`, {
      method: 'POST',
    });
    assert.equal(failedResend.status, 502);
    const failedJson = (await failedResend.json()) as {
      lesson: { status: string };
      deliveryLogs: Array<{ trigger_type: string; status: string }>;
    };
    assert.equal(failedJson.lesson.status, 'delivered');
    assert.equal(failedJson.deliveryLogs.length, 3);
    assert.equal(failedJson.deliveryLogs[0].trigger_type, 'manual_resend');
    assert.equal(failedJson.deliveryLogs[0].status, 'failed');
  } finally {
    globalThis.fetch = originalFetch;
  }

  await fetch(`${baseUrl}/api/courses/${course.id}`, { method: 'DELETE' });
});

test('PDF preview endpoint streams exact uploaded PDF bytes inline and reading tracker persists progress & hours', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { resolvePythonWithPyMuPdf } = await import(
    '../src/extractor/pdfExtractor.js'
  );
  const execFileAsync = promisify(execFile);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'course-pdf-api-test-'));
  const pdfPath = path.join(tmpDir, 'original_deck.pdf');

  try {
    const py = await resolvePythonWithPyMuPdf();
    await execFileAsync(py.bin, [
      ...py.baseArgs,
      '-c',
      'import sys, pymupdf; d = pymupdf.open(); p = d.new_page(); p.insert_text((72, 72), "Exact PDF Content"); d.save(sys.argv[1])',
      pdfPath,
    ]);
    const originalPdfBytes = fs.readFileSync(pdfPath);

    const form = new FormData();
    form.append('name', 'PDF Preview & Reading Course');
    form.append(
      'file',
      new Blob([originalPdfBytes], { type: 'application/pdf' }),
      'original_deck.pdf'
    );

    const uploadRes = await fetch(`${baseUrl}/api/courses/upload`, {
      method: 'POST',
      body: form,
    });
    assert.equal(uploadRes.status, 201);
    const { course } = (await uploadRes.json()) as {
      course: {
        id: string;
        source_type: string;
        reading_progress: number;
        total_reading_seconds: number;
      };
    };
    assert.equal(course.source_type, 'pdf');
    assert.equal(course.reading_progress, 0);
    assert.equal(course.total_reading_seconds, 0);

    // Original PDF preview endpoint returns exact uploaded bytes with inline disposition
    const pdfRes = await fetch(`${baseUrl}/api/courses/${course.id}/pdf`);
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
    assert.match(pdfRes.headers.get('content-disposition') || '', /^inline;/);
    const streamedBytes = Buffer.from(await pdfRes.arrayBuffer());
    assert.equal(Buffer.compare(streamedBytes, originalPdfBytes), 0);

    // Setup topic and two lessons to test progress + reading hours aggregation
    const patchRes = await fetch(`${baseUrl}/api/courses/${course.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'PDF Preview & Reading Course',
        start_page: 1,
        end_page: 1,
        total_days: 2,
        daily_send_time: '09:00',
        timezone: 'UTC',
        day_numbering_mode: 'topic',
        telegram_chat_id: '6082520260',
        telegram_group_name: 'Reading Cohort',
        topics: [
          {
            course_topic_name: 'Core',
            topic_slug: 'core',
            telegram_topic_name: 'Core Lessons',
            telegram_identifier: '6082520260/7',
          },
        ],
      }),
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as {
      course: { topics: Array<{ id: string }> };
    };

    const [lesson1, lesson2] = await insertPlannedLessons(course.id, [
      {
        topic_id: patched.course.topics[0].id,
        study_day: 1,
        topic_day_number: 1,
        filename: 'core1.md',
        title: 'Part One',
        source_pages: [1],
        outline_sections: ['Part One'],
        learning_objectives: 'Obj 1',
        prerequisite_summary: '',
      },
      {
        topic_id: patched.course.topics[0].id,
        study_day: 2,
        topic_day_number: 2,
        filename: 'core2.md',
        title: 'Part Two',
        source_pages: [1],
        outline_sections: ['Part Two'],
        learning_objectives: 'Obj 2',
        prerequisite_summary: 'Part One',
      },
    ]);

    // First reading update on lesson 1: 50% read, 90 seconds
    const read1 = await fetch(`${baseUrl}/api/lessons/${lesson1.id}/reading`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ read_progress: 50, delta_seconds: 90 }),
    });
    assert.equal(read1.status, 200);
    const r1Json = (await read1.json()) as {
      lesson: { read_progress: number; reading_seconds: number; last_read_at: string | null };
      course: { reading_progress: number; total_reading_seconds: number; lessons_read_count: number };
    };
    assert.equal(r1Json.lesson.read_progress, 50);
    assert.equal(r1Json.lesson.reading_seconds, 90);
    assert.ok(r1Json.lesson.last_read_at);
    assert.equal(r1Json.course.reading_progress, 25); // (50 + 0) / 2
    assert.equal(r1Json.course.total_reading_seconds, 90);
    assert.equal(r1Json.course.lessons_read_count, 0);

    // Lower scroll value without allow_decrease must NOT reduce read_progress, while seconds accumulate
    const read2 = await fetch(`${baseUrl}/api/lessons/${lesson1.id}/reading`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ read_progress: 20, delta_seconds: 30 }),
    });
    assert.equal(read2.status, 200);
    const r2Json = (await read2.json()) as {
      lesson: { read_progress: number; reading_seconds: number };
      course: { reading_progress: number; total_reading_seconds: number };
    };
    assert.equal(r2Json.lesson.read_progress, 50);
    assert.equal(r2Json.lesson.reading_seconds, 120);
    assert.equal(r2Json.course.total_reading_seconds, 120);

    // Complete lesson 1 (100%) + read 3600s on lesson 2 (50%)
    await fetch(`${baseUrl}/api/lessons/${lesson1.id}/reading`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ read_progress: 100, delta_seconds: 60 }),
    });
    await fetch(`${baseUrl}/api/lessons/${lesson2.id}/reading`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ read_progress: 50, delta_seconds: 3600 }),
    });

    const listRes = await fetch(`${baseUrl}/api/courses`);
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as {
      courses: Array<{
        id: string;
        reading_progress: number;
        total_reading_seconds: number;
        lessons_count: number;
        lessons_read_count: number;
      }>;
    };
    const listedCourse = listJson.courses.find((c) => c.id === course.id)!;
    assert.equal(listedCourse.reading_progress, 75); // (100 + 50) / 2
    assert.equal(listedCourse.total_reading_seconds, 3780); // 180 + 3600
    assert.equal(listedCourse.lessons_count, 2);
    assert.equal(listedCourse.lessons_read_count, 1);

    // Track original PDF preview review time and verify it adds into total_reading_seconds
    const pdfReadRes = await fetch(`${baseUrl}/api/courses/${course.id}/pdf-reading`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ delta_seconds: 220 }),
    });
    assert.equal(pdfReadRes.status, 200);
    const pdfReadJson = (await pdfReadRes.json()) as {
      course: {
        pdf_reading_seconds: number;
        pdf_last_read_at: string | null;
        total_reading_seconds: number;
      };
    };
    assert.equal(pdfReadJson.course.pdf_reading_seconds, 220);
    assert.ok(pdfReadJson.course.pdf_last_read_at);
    assert.equal(pdfReadJson.course.total_reading_seconds, 4000); // 3780 + 220

    const detailAfterPdf = await fetch(`${baseUrl}/api/courses/${course.id}`);
    assert.equal(detailAfterPdf.status, 200);
    const detailJson = (await detailAfterPdf.json()) as {
      course: { pdf_reading_seconds: number; total_reading_seconds: number };
    };
    assert.equal(detailJson.course.pdf_reading_seconds, 220);
    assert.equal(detailJson.course.total_reading_seconds, 4000);

    const badPdfRead = await fetch(`${baseUrl}/api/courses/${course.id}/pdf-reading`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ delta_seconds: -10 }),
    });
    assert.equal(badPdfRead.status, 400);

    // Validation & error guards on reading & pdf endpoints
    const badReadingProg = await fetch(`${baseUrl}/api/lessons/${lesson1.id}/reading`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ read_progress: 120 }),
    });
    assert.equal(badReadingProg.status, 400);

    const badReadingSecs = await fetch(`${baseUrl}/api/lessons/${lesson1.id}/reading`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ delta_seconds: -5 }),
    });
    assert.equal(badReadingSecs.status, 400);

    const missingLessonReading = await fetch(`${baseUrl}/api/lessons/non-existent/reading`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ delta_seconds: 10 }),
    });
    assert.equal(missingLessonReading.status, 404);

    // Non-PDF course rejects /pdf preview cleanly
    const mdForm = new FormData();
    mdForm.append('name', 'Markdown Only Course');
    mdForm.append(
      'file',
      new Blob(['# MD Only\nHello'], { type: 'text/markdown' }),
      'only.md'
    );
    const mdUp = await fetch(`${baseUrl}/api/courses/upload`, {
      method: 'POST',
      body: mdForm,
    });
    assert.equal(mdUp.status, 201);
    const { course: mdCourse } = (await mdUp.json()) as { course: { id: string } };
    const mdPdfRes = await fetch(`${baseUrl}/api/courses/${mdCourse.id}/pdf`);
    assert.equal(mdPdfRes.status, 400);
    const mdPdfReadRes = await fetch(`${baseUrl}/api/courses/${mdCourse.id}/pdf-reading`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ delta_seconds: 30 }),
    });
    assert.equal(mdPdfReadRes.status, 400);
    await fetch(`${baseUrl}/api/courses/${mdCourse.id}`, { method: 'DELETE' });

    await fetch(`${baseUrl}/api/courses/${course.id}`, { method: 'DELETE' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Delete endpoints delete specific lessons, all lessons, reading activity (PDF/lesson/course), and delivery history entries', async () => {
  const form = new FormData();
  form.append('name', 'Delete Flow Course');
  form.append(
    'file',
    new Blob(['# Delete Test\n<!-- page 1 -->\nHello world'], {
      type: 'text/markdown',
    }),
    'delete-flow.md'
  );
  const upRes = await fetch(`${baseUrl}/api/courses/upload`, {
    method: 'POST',
    body: form,
  });
  assert.equal(upRes.status, 201);
  const { course } = (await upRes.json()) as { course: { id: string } };

  const patchRes = await fetch(`${baseUrl}/api/courses/${course.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Delete Flow Course',
      start_page: 1,
      end_page: 1,
      total_days: 3,
      daily_send_time: '09:00',
      timezone: 'UTC',
      day_numbering_mode: 'topic',
      telegram_chat_id: '-1001234567890',
      telegram_group_name: 'Delete Group',
      topics: [
        {
          course_topic_name: 'Core',
          topic_slug: 'core',
          telegram_topic_name: 'Core',
          message_thread_id: 11,
        },
      ],
    }),
  });
  assert.equal(patchRes.status, 200);
  const { course: configured } = (await patchRes.json()) as {
    course: { id: string; topics: Array<{ id: string }> };
  };

  const [l1, l2, l3] = await insertPlannedLessons(course.id, [
    {
      topic_id: configured.topics[0].id,
      study_day: 1,
      topic_day_number: 1,
      filename: 'core1.md',
      title: 'Day 1',
      source_pages: [1],
      outline_sections: ['D1'],
      learning_objectives: 'D1',
      prerequisite_summary: '',
    },
    {
      topic_id: configured.topics[0].id,
      study_day: 2,
      topic_day_number: 2,
      filename: 'core2.md',
      title: 'Day 2',
      source_pages: [1],
      outline_sections: ['D2'],
      learning_objectives: 'D2',
      prerequisite_summary: '',
    },
    {
      topic_id: configured.topics[0].id,
      study_day: 3,
      topic_day_number: 3,
      filename: 'core3.md',
      title: 'Day 3',
      source_pages: [1],
      outline_sections: ['D3'],
      learning_objectives: 'D3',
      prerequisite_summary: '',
    },
  ]);

  const storedKeys: string[] = [];
  for (const l of [l1, l2, l3]) {
    const uploaded = await storage.uploadRawBuffer({
      content: `# ${l.title}\nBody\n`,
      folder: `lessons/${course.id}`,
      filename: l.filename,
    });
    storedKeys.push(uploaded.publicId);
    await updateLessonContentMeta(l.id, {
      cloudinary_public_id: uploaded.publicId,
      cloudinary_resource_type: 'raw',
      cloudinary_url: uploaded.url,
      has_content: true,
      status: 'ready',
    });
  }

  // Record reading activity on PDF + l1 + l2
  await updateCourseConfig(course.id, {
    status: 'active',
    next_due_day: 2,
    next_delivery_at: '2026-12-10T09:00:00.000Z',
  });
  await fetch(`${baseUrl}/api/lessons/${l1.id}/reading`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ read_progress: 100, delta_seconds: 120 }),
  });
  await fetch(`${baseUrl}/api/lessons/${l2.id}/reading`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ read_progress: 50, delta_seconds: 60 }),
  });
  // Direct PDF counter test via DB update so both MD and PDF activity exist
  await db.query(
    'UPDATE courses SET pdf_reading_seconds = pdf_reading_seconds + $1, pdf_last_read_at = $2, updated_at = $2 WHERE id = $3',
    [90, new Date().toISOString(), course.id]
  );

  // Clear single lesson reading activity (l1)
  const clrL1Res = await fetch(`${baseUrl}/api/lessons/${l1.id}/reading`, {
    method: 'DELETE',
  });
  assert.equal(clrL1Res.status, 200);
  const clrL1Json = (await clrL1Res.json()) as {
    lesson: { read_progress: number; reading_seconds: number; last_read_at: string | null };
    course: { pdf_reading_seconds: number; total_reading_seconds: number };
  };
  assert.equal(clrL1Json.lesson.read_progress, 0);
  assert.equal(clrL1Json.lesson.reading_seconds, 0);
  assert.equal(clrL1Json.lesson.last_read_at, null);
  assert.equal(clrL1Json.course.total_reading_seconds, 150); // l2 (60) + pdf (90)

  // Clear PDF-only reading activity
  const clrPdfRes = await fetch(`${baseUrl}/api/courses/${course.id}/reading?scope=pdf`, {
    method: 'DELETE',
  });
  assert.equal(clrPdfRes.status, 200);
  const clrPdfJson = (await clrPdfRes.json()) as {
    course: { pdf_reading_seconds: number; total_reading_seconds: number };
  };
  assert.equal(clrPdfJson.course.pdf_reading_seconds, 0);
  assert.equal(clrPdfJson.course.total_reading_seconds, 60); // l2 still preserved

  // Clear ALL reading activity for entire course
  const clrAllReadRes = await fetch(`${baseUrl}/api/courses/${course.id}/reading?scope=all`, {
    method: 'DELETE',
  });
  assert.equal(clrAllReadRes.status, 200);
  const clrAllReadJson = (await clrAllReadRes.json()) as {
    course: { total_reading_seconds: number; reading_progress: number };
    lessons: Array<{ read_progress: number; reading_seconds: number }>;
  };
  assert.equal(clrAllReadJson.course.total_reading_seconds, 0);
  assert.equal(clrAllReadJson.course.reading_progress, 0);
  assert.ok(clrAllReadJson.lessons.every((l) => l.reading_seconds === 0 && l.read_progress === 0));

  // Send two lessons via mocked Telegram to generate two delivery log entries
  const originalFetch = globalThis.fetch;
  let seq = 500;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    if (urlStr.startsWith('https://api.telegram.org/')) {
      seq += 1;
      return new Response(JSON.stringify({ ok: true, result: { message_id: seq } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return originalFetch(url, init);
  }) as typeof fetch;

  try {
    assert.equal((await fetch(`${baseUrl}/api/lessons/${l1.id}/send-now`, { method: 'POST' })).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/lessons/${l2.id}/send-now`, { method: 'POST' })).status, 200);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const detailBeforeDel = await fetch(`${baseUrl}/api/courses/${course.id}`);
  const beforeJson = (await detailBeforeDel.json()) as {
    deliveryLogs: Array<{ id: number; lesson_id: string | null }>;
  };
  assert.equal(beforeJson.deliveryLogs.length, 2);

  // Delete specific lesson l2 -> removes row + storage file, preserves logs (with lesson_id nulled)
  const delL2Res = await fetch(`${baseUrl}/api/lessons/${l2.id}`, {
    method: 'DELETE',
  });
  assert.equal(delL2Res.status, 200);
  const delL2Json = (await delL2Res.json()) as {
    deleted: boolean;
    course: { next_due_day: number | null; status: string };
    lessons: Array<{ id: string }>;
  };
  assert.equal(delL2Json.deleted, true);
  assert.deepEqual(
    delL2Json.lessons.map((l) => l.id),
    [l1.id, l3.id]
  );
  assert.equal(delL2Json.course.next_due_day, 3);
  assert.equal(storage.files.has(storedKeys[1]), false);

  // Delete single delivery log entry
  const firstLogId = beforeJson.deliveryLogs[0].id;
  const delLogRes = await fetch(
    `${baseUrl}/api/courses/${course.id}/delivery-logs/${firstLogId}`,
    { method: 'DELETE' }
  );
  assert.equal(delLogRes.status, 200);

  const afterOneLog = (await (await fetch(`${baseUrl}/api/courses/${course.id}`)).json()) as {
    deliveryLogs: Array<{ id: number }>;
  };
  assert.equal(afterOneLog.deliveryLogs.length, 1);

  // Clear all delivery history for course
  const clrLogsRes = await fetch(`${baseUrl}/api/courses/${course.id}/delivery-logs`, {
    method: 'DELETE',
  });
  assert.equal(clrLogsRes.status, 200);
  const clrLogsJson = (await clrLogsRes.json()) as { deletedCount: number };
  assert.equal(clrLogsJson.deletedCount, 1);

  // Delete all remaining lessons for course -> resets status to draft & clears files
  const delAllLessonsRes = await fetch(`${baseUrl}/api/courses/${course.id}/lessons`, {
    method: 'DELETE',
  });
  assert.equal(delAllLessonsRes.status, 200);
  const delAllJson = (await delAllLessonsRes.json()) as {
    deletedCount: number;
    course: { status: string; next_due_day: number | null };
    lessons: unknown[];
  };
  assert.equal(delAllJson.deletedCount, 2);
  assert.equal(delAllJson.lessons.length, 0);
  assert.equal(delAllJson.course.status, 'draft');
  assert.equal(delAllJson.course.next_due_day, null);
  assert.equal(storage.files.has(storedKeys[0]), false);
  assert.equal(storage.files.has(storedKeys[2]), false);

  await fetch(`${baseUrl}/api/courses/${course.id}`, { method: 'DELETE' });
});

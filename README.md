# AI Course-to-Telegram Delivery System

Converts a prepared PDF or Markdown (`.md`) course outline into structured daily study lessons using **Gemini 3.5 Flash** (`gemini-3.5-flash`) and delivers each lesson automatically as `{topic_slug}{day_number}.md` to its mapped Telegram forum topic (`message_thread_id`).

## Production Architecture

| Component | Platform | Responsibility |
|---|---|---|
| Frontend | **Vercel** | React + Vite web UI (`client/`) |
| Backend | **Render** | Express API, `extract.py` PDF extraction, Gemini, Telegram delivery, scheduler |
| Database | **Neon PostgreSQL** | Courses, topic mappings, encrypted Gemini keys, lesson metadata, delivery history |
| File storage | **Cloudinary** | Uploaded PDFs, `.md` outlines, extracted `book.md`, images, daily `.md` lessons |
| Primary scheduler trigger | **cron-job.org** | Every-minute protected `/api/internal/cron/tick` request |
| Backup / keep-warm | **GitHub Actions** | Every-five-minute wake-up and protected cron tick |

See [deploy.md](deploy.md) for the complete step-by-step cloud deployment manual.

## How scheduling and extraction work

Delivery timing is stored as UTC in `courses.next_delivery_at`. The course timezone is used only when calculating the next daily slot. Lessons keep the existing app statuses (`planned`, `ready`, `sending`, `delivered`, and `failed`); the additive `attempts` column counts actual claims, while the existing `retry_count`, `next_retry_at`, `locked_at`, `delivered_at`, and `last_error` record retries and outcomes. `courses.next_delivery_at` is the schedule column, so it is indexed on `courses`; retry timestamps are indexed on `lessons`.

Each tick uses a single PostgreSQL `UPDATE ... RETURNING` claim with `FOR UPDATE SKIP LOCKED`, sends due work in small batches, and recovers a `sending` lesson whose lock is older than five minutes. Telegram 429 responses respect `retry_after` without increasing the retry count. Other transient failures back off for 1, 5, 15, and 60 minutes. Telegram 400/403 errors are marked permanent. The optional Render in-process tick runs every 30 seconds when `ENABLE_INTERNAL_SCHEDULER=true`; it can be disabled when an external trigger is preferred.

PDF upload checks the file signature and has a 50 MB limit. Generate queues selected pages in `pdf_pages`; the tick extracts a few pages at a time, stores each result, checks text quality, and sends pages that need OCR to the Gemini Flash provider selected by `OCR_MODEL`. Extraction progress and page failures are persisted, so restarts continue from the last saved page. OCR requires the environment `GEMINI_API_KEY`. Failed pages can be retried from the course header. Existing lesson Markdown files continue to arrive as Telegram documents.

### Set up the primary cron trigger

1. In Render, set `CRON_SECRET` to a long random value. Copy the same value into the cron service’s `Authorization` header; do not put it in the URL.
2. In the [cron-job.org console](https://console.cron-job.org/), create a job for `https://<your-render-service>.onrender.com/api/internal/cron/tick`.
3. Set the schedule to every minute, the request method to `POST`, and add these headers:

   ```text
   Authorization: Bearer <your CRON_SECRET>
   Content-Type: application/json
   ```

4. Leave the request body empty. Enable email notifications for failed executions and for automatic deactivation notices.
5. Set the request timeout to 30 seconds if that control is available. The free service FAQ documents a 30-second maximum, so the tick is time-boxed to about 25 seconds to fit it. A paid cron-job.org plan can use its longer configured timeout.
6. Run the job once manually and confirm HTTP 200. The response includes `claimed`, `sent`, `failed`, `retried`, and `durationMs`. For an authenticated live snapshot, request `GET /api/internal/cron/status` with the same bearer header.

The GitHub Actions workflow remains a backup trigger every five minutes. Set the repository secrets `RENDER_BACKEND_URL` and `RENDER_CRON_SECRET`; the latter must match Render’s `CRON_SECRET`.

### Optional keep-warm monitor

Create an HTTP(S) monitor in [UptimeRobot](https://uptimerobot.com/) for `https://<your-render-service>.onrender.com/api/health`, using `GET` and a five-minute interval. This endpoint deliberately does not query Neon. Enable failure notifications. The free plan checks every five minutes; the cron-job.org request remains the primary delivery trigger.

### Manual extraction and delivery checklist

1. Upload a digital PDF, a scanned PDF, and an Amharic or Arabic PDF. Check extraction progress, page-level failures, OCR output, and the retry-failed-pages action.
2. Schedule a lesson about two minutes ahead, close the website, and confirm it arrives in the mapped Telegram forum topic.
3. Check `GET /api/internal/cron/status` for the last tick, pending/sending/failed counts, and oldest overdue lesson age.

## Local Development

1. Install backend and frontend dependencies:

   ```bash
   npm install
   npm --prefix client install
   ```

2. Configure environment variables:
   - Copy [.env.example](.env.example) to `.env` and fill in Neon `DATABASE_URL` / `DATABASE_DIRECT_URL`, `CLOUDINARY_*`, `GEMINI_API_KEY`, `GEMINI_KEY_ENCRYPTION_SECRET`, `TELEGRAM_BOT_TOKEN`, and `CRON_SECRET`.
   - Ensure Python with `pymupdf` (`requirements.txt`) is installed for PDF extraction via [extract.py](extract.py).

3. Run migrations and start dev servers:

   ```bash
   npm run build:server
   npm run db:migrate
   npm run dev
   ```

4. Verification commands:

   ```bash
   npm run typecheck
   npm run build
   npm test
   ```

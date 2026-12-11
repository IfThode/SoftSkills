# Deployment Guide: Vercel + Render + Neon + Cloudinary + GitHub Actions

This guide walks through deploying the **AI Course-to-Telegram Delivery System** for the first time using five separated services:

| Component | Platform | Responsibility |
|---|---|---|
| Frontend | **Vercel** | React + Vite web interface (`client/` directory) |
| Backend | **Render** | Node.js API, `extract.py` PDF extraction, Gemini generation, Telegram delivery, cron endpoint |
| Database | **Neon PostgreSQL** | Persistent courses, topic mappings, encrypted Gemini keys, lesson metadata, Cloudinary references, delivery logs |
| File storage | **Cloudinary** | Uploaded PDFs, Markdown outlines, extracted Markdown, images, generated daily `.md` lessons |
| Wake-up automation | **GitHub Actions** | Scheduled 10-minute wake-up and due-delivery trigger |

> **Important:** Deploy **only** the frontend (`client/`) on Vercel and **only** the backend (`Dockerfile` / `server/`) on Render. Never expose backend secrets (`DATABASE_URL`, `CLOUDINARY_API_SECRET`, `GEMINI_API_KEY`, `TELEGRAM_BOT_TOKEN`, `CRON_SECRET`) to Vercel.

---

## 1. Prerequisites and Required Accounts

Create accounts on:
- **GitHub** (hosting this repository and running GitHub Actions)
- **Neon** (`https://neon.tech`) for managed PostgreSQL
- **Cloudinary** (`https://cloudinary.com`) for persistent raw & image storage
- **Render** (`https://render.com`) for the backend Web Service
- **Vercel** (`https://vercel.com`) for the frontend static SPA
- **Google AI Studio** (`https://aistudio.google.com`) for one or more Gemini API keys
- **Telegram** (`@BotFather`) for your bot token + a Telegram supergroup with **Topics** enabled where the bot is an **Administrator**

---

## 2. Create and Configure the Neon PostgreSQL Database

1. Sign in to Neon and click **Create Project**.
2. Choose a project name (for example `course-to-telegram`), PostgreSQL 16+, and a region close to your Render backend region.
3. Open the project **Dashboard → Connection Details**.

### Obtain Pooled and Direct Connection Strings

Neon provides two distinct connection strings—both are required:

1. **Pooled connection string (`DATABASE_URL`)**
   - Toggle **Connection pooling** **ON** (host contains `-pooler`).
   - Copy the URI (`postgresql://USER:PASSWORD@EP-POOLER.REGION.aws.neon.tech/neondb?sslmode=require`).
   - Used by the Render backend during normal API and scheduler traffic.
2. **Direct connection string (`DATABASE_DIRECT_URL`)**
   - Toggle **Connection pooling** **OFF** (direct endpoint without `-pooler`).
   - Copy the URI (`postgresql://USER:PASSWORD@EP-DIRECT.REGION.aws.neon.tech/neondb?sslmode=require`).
   - Used by `npm run db:migrate` (DDL schema migrations).

---

## 3. Configure Cloudinary File & Media Storage

1. Sign in to Cloudinary and open **Programmable Media → Dashboard**.
2. Note your three credentials:
   - **Cloud Name** (`CLOUDINARY_CLOUD_NAME`)
   - **API Key** (`CLOUDINARY_API_KEY`)
   - **API Secret** (`CLOUDINARY_API_SECRET`)
3. Choose a base folder name (`CLOUDINARY_BASE_FOLDER`, default `course-delivery`). The backend organizes assets automatically under:
   - `<base>/courses/<courseId>/` (`resource_type: raw`, `type: authenticated`) — original uploaded PDFs and `.md` outlines
   - `<base>/extracted/<courseId>/` (`resource_type: raw`, `type: authenticated`) — `extract.py` output `book.md`
   - `<base>/images/<courseId>/` (`resource_type: image`, `type: authenticated`) — extracted PDF figures/rasters
   - `<base>/lessons/<courseId>/` (`resource_type: raw`, `type: authenticated`) — generated daily `{topic_slug}{day_number}.md` files
4. All assets are uploaded server-side with `type: authenticated` and fetched exclusively on the backend using time-limited signed URLs—Cloudinary secrets never reach the browser.

---

## 4. Deploy the Backend to Render

The repository includes a [Dockerfile](Dockerfile), [requirements.txt](requirements.txt), and [render.yaml](render.yaml) so Render runs **Node 24 + Python 3 + PyMuPDF/Pillow** for [extract.py](extract.py) out of the box without storing persistent files on Render's ephemeral disk.

### Option A: Blueprint Deploy (`render.yaml`)
1. Push this repository to GitHub.
2. In Render, click **New → Blueprint**, connect your repository, and select `render.yaml`.
3. Fill in the prompted `sync: false` secret values (see table in Section 5).

### Option B: Manual Docker Web Service
1. In Render, click **New → Web Service** and connect your GitHub repository.
2. Set:
   - **Runtime**: `Docker`
   - **Dockerfile Path**: `./Dockerfile`
   - **Health Check Path**: `/health`
   - **Pre-Deploy Command**: `npm run db:migrate`
3. Add all environment variables listed below, then click **Create Web Service**.
4. Copy your assigned Render backend URL (`https://<your-render-service>.onrender.com`)—never include a trailing slash.

---

## 5. Complete Environment Variable Reference

### Render (Backend Web Service)

| Variable Name | Purpose | Secret? | Example / Placeholder |
|---|---|---|---|
| `NODE_ENV` | Enables production CORS and strict secret checks | No | `production` |
| `PORT` | Port injected by Render (server binds `0.0.0.0`) | No | `10000` (Render sets automatically) |
| `DATABASE_URL` | Neon **pooled** PostgreSQL connection string | **Yes** | `postgresql://user:pass@ep-xxx-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require` |
| `DATABASE_DIRECT_URL` | Neon **direct** PostgreSQL connection string for migrations | **Yes** | `postgresql://user:pass@ep-xxx.us-east-2.aws.neon.tech/neondb?sslmode=require` |
| `GEMINI_KEY_ENCRYPTION_SECRET` | AES-256-GCM master secret encrypting Gemini keys stored in Neon | **Yes** | 64-char random hex string |
| `GEMINI_API_KEY` | Optional initial Gemini key seeded into Neon key pool | **Yes** | `AIza...` |
| `GEMINI_API_KEYS` | Optional comma-separated initial Gemini keys | **Yes** | `AIzaKey1,AIzaKey2` |
| `GEMINI_MODEL` | Gemini model ID used for syllabus/lesson/chat calls | No | `gemini-3.5-flash` |
| `TELEGRAM_BOT_TOKEN` | Telegram Bot API token from `@BotFather` | **Yes** | `123456789:AAH...` |
| `CLOUDINARY_CLOUD_NAME` | Cloudinary cloud name | No | `my_cloud_name` |
| `CLOUDINARY_API_KEY` | Cloudinary API key | **Yes** | `123456789012345` |
| `CLOUDINARY_API_SECRET` | Cloudinary API secret | **Yes** | `your_cloudinary_api_secret` |
| `CLOUDINARY_BASE_FOLDER` | Root Cloudinary folder prefix | No | `course-delivery` |
| `CORS_ALLOWED_ORIGINS` | Comma-separated allowed Vercel frontend origins (no trailing `/`) | No | `https://your-app.vercel.app` |
| `CRON_SECRET` | Shared bearer token required by `POST /api/internal/cron/tick` | **Yes** | 64-char random hex string |
| `DEFAULT_TIMEZONE` | Default IANA timezone for new courses | No | `UTC` |
| `PYTHON_BIN` | Python interpreter path with `pymupdf` (set in Dockerfile to `/opt/venv/bin/python`) | No | `/opt/venv/bin/python` |

### Vercel (Frontend Static App)

| Variable Name | Purpose | Secret? | Example / Placeholder |
|---|---|---|---|
| `VITE_API_BASE_URL` | Public HTTPS URL of your Render backend (no trailing `/`) | No (Public) | `https://your-render-service.onrender.com` |

### GitHub Actions Repository Secrets

| Secret Name | Purpose | Secret? | Example / Placeholder |
|---|---|---|---|
| `RENDER_BACKEND_URL` | Render backend base URL used by `render-wake.yml` | **Yes** (Repository Secret) | `https://your-render-service.onrender.com` |
| `RENDER_CRON_SECRET` | Must match `CRON_SECRET` on Render for `/api/internal/cron/tick` | **Yes** (Repository Secret) | Same value as Render `CRON_SECRET` |

---

## 6. Database Migrations

Migrations are idempotent and defined in `server/src/db/connection.ts` (`runMigrations`) and `server/src/db/migrate.ts`.

- On Render, set **Pre-Deploy Command** to `npm run db:migrate` (configured automatically in `render.yaml`).
- The backend also executes `runMigrations()` via `DATABASE_DIRECT_URL` during startup (`initDatabase()`).
- To run migrations manually from your machine against Neon:
  ```bash
  npm run build:server
  DATABASE_DIRECT_URL="postgresql://..." npm run db:migrate
  ```

---

## 7. Deploy the Frontend to Vercel

1. In Vercel, click **Add New → Project** and import your GitHub repository.
2. Under **Framework Preset**, choose **Vite**.
3. Set **Root Directory** to `client`.
4. Verify build settings (also configured in [client/vercel.json](client/vercel.json)):
   - **Build Command**: `npm run build`
   - **Output Directory**: `dist`
5. Under **Environment Variables**, add:
   - `VITE_API_BASE_URL` = `https://<your-render-service>.onrender.com` (no trailing slash).
6. Click **Deploy**.
7. Copy your assigned Vercel production URL (`https://<your-app>.vercel.app`).

---

## 8. Configure Frontend / Backend Communication and CORS

1. Open your Render Web Service → **Environment**.
2. Set `CORS_ALLOWED_ORIGINS` to your exact Vercel URL (`https://<your-app>.vercel.app`).
   - If you use a custom domain or preview URLs, separate multiple origins with commas (no spaces or trailing slashes):
     `https://courses.example.com,https://your-app.vercel.app`
3. Save environment variables on Render and trigger a redeploy if Render does not auto-restart.
4. Confirm in your browser DevTools Network tab on the Vercel site that API requests go to `https://<your-render-service>.onrender.com/api/...` with `200 OK` and no CORS errors.

---

## 9. Configure GitHub Repository Secrets & Test Wake-up Workflow

The workflow at [.github/workflows/render-wake.yml](.github/workflows/render-wake.yml) runs every 5 minutes as a backup and supports manual dispatch. The primary delivery trigger should be cron-job.org every minute; setup steps are in the README section **How scheduling and extraction work**.

1. Open your GitHub repository → **Settings → Secrets and variables → Actions → New repository secret**.
2. Add:
   - `RENDER_BACKEND_URL`: your Render service URL (`https://<your-render-service>.onrender.com`)
   - `RENDER_CRON_SECRET`: the exact `CRON_SECRET` value configured in Render
3. Go to **Actions → Render Wake-up and Due Lesson Scheduler**.
4. Click **Run workflow** to test immediately:
   - Step **Wake Render backend health endpoint** retries up to 6 times (every 15s) to absorb Render free-tier cold starts.
   - Step **Trigger protected due-lesson cron tick** sends `POST /api/internal/cron/tick` with `Authorization: Bearer <RENDER_CRON_SECRET>`.
   - Verify the job succeeds with HTTP `200` and reports `claimed`, `sent`, `failed`, `retried`, and `durationMs` without revealing secrets.

> **Note:** GitHub Actions cron schedules run on a best-effort basis and can experience slight platform delays. Repeated triggers are protected by PostgreSQL advisory locks and atomic lesson row claims. `/api/health` is a stateless keep-warm check; `/health` remains the detailed Render health check.

---

## 10. End-to-End Verification Checklist

After deploying all services:

1. **Backend Health**: Visit `https://<your-render-service>.onrender.com/health`. Expect HTTP `200` with:
   `"ok": true`, `"database": "connected"`, `"cloudinaryConfigured": true`, `"geminiConfigured": true`, `"telegramConfigured": true`.
2. **Frontend & CORS**: Open your Vercel URL. Confirm courses load without CORS console errors.
3. **API Keys**: Open **API Keys** in the header and add a Gemini key; verify it validates live and appears masked (`AIza••••XXXX`).
4. **PDF Upload & Extraction**: Upload a sample PDF course outline. Verify page count detection succeeds and assets appear in Cloudinary under `<base>/courses/<courseId>/`.
5. **Generation & Lesson Storage**: Map a topic using `6082520260/5` (or group ID + thread ID) and click **Generate & Start**. Verify extracted `book.md`, extracted `images/`, and daily `{topic_slug}{day_number}.md` files are stored in Cloudinary and preview cleanly in the UI.
6. **Telegram Delivery**: Trigger **Send Day 1** (or wait for the next 10-minute GitHub Action tick) and verify the `.md` file arrives as a document inside the mapped Telegram forum topic (not General).

---

## 11. Troubleshooting Common Deployment Errors

| Symptom | Likely Cause | Resolution |
|---|---|---|
| `Origin not allowed by CORS` (`403`) or `Failed to fetch` | `CORS_ALLOWED_ORIGINS` on Render misses Vercel URL, or Render free tier is waking from sleep | Set `https://your-app.vercel.app` in Render `CORS_ALLOWED_ORIGINS` (no trailing `/`), check `VITE_API_BASE_URL` on Vercel and redeploy, or wait ~30-50s for Render cold start. |
| `401 Unauthorized` on GitHub Actions cron step | `RENDER_CRON_SECRET` in GitHub does not match `CRON_SECRET` on Render | Re-save matching random secret values in both GitHub Secrets and Render Env Vars. |
| Health check timeout during GitHub Action | Render free tier took >60s cold starting or crashed on boot | Check Render Logs for missing `DATABASE_URL`, `GEMINI_KEY_ENCRYPTION_SECRET`, or migration errors. Visiting `/` or `/health` on Render returns API status JSON. |
| `extract.py` fails on Render with `No module named pymupdf` | Deployed using Node native build instead of `Dockerfile` | Switch Render service **Runtime** to `Docker` using `./Dockerfile`. |
| Cloudinary fetch `401` / `403` | `CLOUDINARY_API_SECRET` wrong or strict delivery setting | Verify all three `CLOUDINARY_*` env vars on Render and ensure server clock is accurate. |
| Neon SSL or connection error | Missing `?sslmode=require` or wrong pooled vs direct URL | Copy fresh `DATABASE_URL` (pooled) and `DATABASE_DIRECT_URL` (direct) with `?sslmode=require` from Neon. |

---

## 12. Redeploying & Updating Secrets Safely

- **Updating Frontend Vars (`VITE_API_BASE_URL`)**: Vite bakes `VITE_*` variables at build time. After changing any env var in Vercel, trigger a **Redeploy** on Vercel.
- **Updating Backend Secrets (`CRON_SECRET`, `TELEGRAM_BOT_TOKEN`, `CLOUDINARY_*`)**: Update on Render (and GitHub Actions Secrets if changing `CRON_SECRET`), then let Render restart cleanly.
- **Rotating `GEMINI_KEY_ENCRYPTION_SECRET`**: Changing `GEMINI_KEY_ENCRYPTION_SECRET` makes previously encrypted rows in `gemini_api_keys` undecryptable; remove and re-add keys in the **API Keys** modal if you rotate this secret.
- **Never commit `.env` or `client/.env`**: Both are listed in `.gitignore`. Always verify `git status` before pushing.

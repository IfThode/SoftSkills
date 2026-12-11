import fs from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import {
  env,
  getSupportedGeminiModels,
  getSupportedGroqModels,
  normalizeCorsOrigin,
} from './config/env.js';
import { checkDatabaseHealth } from './db/connection.js';
import {
  getAiModelSettings,
  hasAnyConfiguredKey,
  listAiKeys,
} from './db/geminiKeyRepo.js';
import { aiChatRouter } from './routes/aiChat.js';
import { authRouter } from './routes/auth.js';
import { coursesRouter } from './routes/courses.js';
import { geminiKeysRouter } from './routes/geminiKeys.js';
import { internalCronRouter } from './routes/internalCron.js';
import { lessonsRouter } from './routes/lessons.js';
import { telegramRouter } from './routes/telegram.js';
import { getAuthStatusForRequest } from './services/authService.js';
import { getStorage } from './storage/cloudinaryStorage.js';

let loggedDefaultProdCorsWarning = false;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesCorsRule(rawRule: string, incomingUrl: URL): boolean {
  const rule = normalizeCorsOrigin(rawRule);
  if (!rule) return false;
  if (rule === '*') return true;

  if (rule.includes('*.')) {
    const wildcardMatch = rule.match(/^(https?):\/\/\*\.(.+)$/i);
    if (!wildcardMatch) return false;
    const [, ruleProtocol, domainSuffix] = wildcardMatch;
    if (incomingUrl.protocol !== `${ruleProtocol.toLowerCase()}:`) return false;
    return (
      incomingUrl.hostname === domainSuffix ||
      incomingUrl.hostname.endsWith(`.${domainSuffix}`)
    );
  }

  if (rule === incomingUrl.origin) {
    return true;
  }

  // Allow Vercel preview URLs derived from a configured https://<project>.vercel.app domain
  try {
    const ruleUrl = new URL(rule);
    if (
      ruleUrl.protocol === 'https:' &&
      incomingUrl.protocol === 'https:' &&
      ruleUrl.hostname.endsWith('.vercel.app') &&
      incomingUrl.hostname.endsWith('.vercel.app')
    ) {
      const projectSlug = ruleUrl.hostname.slice(0, -'.vercel.app'.length);
      if (projectSlug && !projectSlug.includes('*')) {
        const previewPattern = new RegExp(
          `^${escapeRegex(projectSlug)}-[a-z0-9-]+\\.vercel\\.app$`,
          'i'
        );
        if (previewPattern.test(incomingUrl.hostname)) {
          return true;
        }
      }
    }
  } catch {
    // Ignore malformed configured rule
  }

  return false;
}

export function isOriginAllowed(origin: string | undefined): boolean {
  // Allow server-to-server requests (GitHub Actions, curl, health probes) without Origin header
  if (!origin) return true;

  const normalized = normalizeCorsOrigin(origin);
  if (!normalized) return false;

  let incomingUrl: URL;
  try {
    incomingUrl = new URL(normalized);
  } catch {
    return false;
  }

  if (env.corsAllowedOrigins.length > 0) {
    return env.corsAllowedOrigins.some((rule) =>
      matchesCorsRule(rule, incomingUrl)
    );
  }

  if (env.nodeEnv !== 'production') {
    return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(
      incomingUrl.origin
    );
  }

  // When CORS_ALLOWED_ORIGINS is omitted on a fresh Render deployment, allow Vercel HTTPS origins
  if (!loggedDefaultProdCorsWarning) {
    loggedDefaultProdCorsWarning = true;
    console.warn(
      '[cors] CORS_ALLOWED_ORIGINS is not set; allowing https://*.vercel.app origins by default.'
    );
  }
  return (
    incomingUrl.protocol === 'https:' &&
    incomingUrl.hostname.endsWith('.vercel.app')
  );
}

export function createApp(): express.Express {
  const app = express();
  app.set('trust proxy', 1);

  app.use(
    cors({
      origin(origin, callback) {
        if (isOriginAllowed(origin)) {
          callback(null, true);
        } else {
          callback(new Error(`Origin not allowed by CORS: ${origin}`));
        }
      },
      methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Cron-Secret'],
    })
  );

  app.use(express.json({ limit: '5mb' }));

  const handleHealth = async (
    _req: express.Request,
    res: express.Response
  ) => {
    const [dbOk, aiOk, aiSettings, keys] = await Promise.all([
      checkDatabaseHealth(),
      hasAnyConfiguredKey(),
      getAiModelSettings(),
      listAiKeys().catch(() => []),
    ]);
    const geminiCount = keys.filter(
      (k) => k.provider === 'gemini' && (k.status === 'active' || k.status === 'rate_limited')
    ).length;
    const groqCount = keys.filter(
      (k) => k.provider === 'groq' && (k.status === 'active' || k.status === 'rate_limited')
    ).length;
    const status = dbOk ? 200 : 503;
    res.status(status).json({
      ok: dbOk,
      database: dbOk ? 'connected' : 'unreachable',
      cloudinaryConfigured: getStorage().isConfigured(),
      geminiConfigured: geminiCount > 0 || aiOk,
      geminiModel: aiSettings.geminiModel,
      groqConfigured: groqCount > 0 || env.groqApiKeys.length > 0,
      groqModel: aiSettings.groqModel,
      chatSetting: aiSettings.chat,
      generationSetting: aiSettings.generation,
      supportedGeminiModels: getSupportedGeminiModels(),
      supportedGroqModels: getSupportedGroqModels(),
      telegramConfigured: Boolean(env.telegramBotToken),
      defaultTimezone: env.defaultTimezone,
    });
  };

  app.get('/health', handleHealth);
  // Stateless keep-warm probe for uptime monitors; deliberately avoids Neon.
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'course-to-telegram-api' });
  });
  app.get('/favicon.ico', (_req, res) => {
    res.status(204).end();
  });

  app.use('/api/auth', authRouter);

  const requireUserAuth: express.RequestHandler = async (req, res, next) => {
    try {
      const authStatus = await getAuthStatusForRequest(req);
      if (authStatus.authRequired && !authStatus.authenticated) {
        res.status(401).json({ error: 'Authentication required. Please log in.' });
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  };

  app.use('/api/courses', requireUserAuth, coursesRouter);
  app.use('/api/lessons', requireUserAuth, lessonsRouter);
  app.use('/api/telegram', requireUserAuth, telegramRouter);
  app.use('/api/gemini-keys', requireUserAuth, geminiKeysRouter);
  app.use('/api/ai-keys', requireUserAuth, geminiKeysRouter);
  app.use('/api/ai', requireUserAuth, aiChatRouter);
  app.use('/api/internal/cron', internalCronRouter);

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  // Optional static client serving only when explicitly enabled for single-process local runs
  const clientDist = path.join(env.rootDir, 'client', 'dist');
  if (process.env.SERVE_STATIC_CLIENT === 'true' && fs.existsSync(clientDist)) {
    app.use(
      express.static(clientDist, {
        setHeaders: (res, filePath) => {
          const base = path.basename(filePath);
          if (base === 'sw.js') {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          } else if (base.endsWith('.webmanifest')) {
            res.setHeader(
              'Content-Type',
              'application/manifest+json; charset=utf-8'
            );
          }
        },
      })
    );
    app.get('/{*splat}', (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path === '/health') {
        next();
        return;
      }
      res.sendFile(path.join(clientDist, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => {
      res.json({
        ok: true,
        service: 'course-to-telegram-api',
        message:
          'Course-to-Telegram backend API is running. Open your Vercel frontend URL for the web UI.',
        endpoints: {
          health: '/health',
          apiHealth: '/api/health',
          courses: '/api/courses',
        },
      });
    });
  }

  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      const message = err instanceof Error ? err.message : 'Internal server error';
      const multerCode = (err as { code?: string } | null)?.code;
      const statusCode = message.startsWith('Origin not allowed by CORS')
        ? 403
        : multerCode === 'LIMIT_FILE_SIZE'
          ? 413
          : 500;
      res.status(statusCode).json({ error: message });
    }
  );

  return app;
}

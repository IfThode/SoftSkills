import crypto from 'node:crypto';
import { Router } from 'express';
import { env } from '../config/env.js';
import {
  getSchedulerStatus,
  runSchedulerTick,
} from '../scheduler/deliveryScheduler.js';

export const internalCronRouter = Router();

function timingSafeMatch(provided: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function isAuthorized(req: import('express').Request): boolean {
  return Boolean(
    env.cronSecret &&
      extractCronToken(req) &&
      timingSafeMatch(extractCronToken(req), env.cronSecret)
  );
}

function extractCronToken(req: import('express').Request): string {
  const authHeader = req.header('authorization') || '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  return (req.header('x-cron-secret') || '').trim();
}

internalCronRouter.post('/tick', async (req, res) => {
  if (!env.cronSecret) {
    res.status(503).json({
      error: 'CRON_SECRET is not configured on the backend service.',
    });
    return;
  }

  if (!isAuthorized(req)) {
    res.status(401).json({ error: 'Unauthorized cron request.' });
    return;
  }

  try {
    const summary = await runSchedulerTick();
    res.json({ ok: true, ...summary });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Cron tick failed.';
    res.status(500).json({ ok: false, error: message });
  }
});

internalCronRouter.get('/status', async (req, res) => {
  if (!env.cronSecret) {
    res.status(503).json({ error: 'CRON_SECRET is not configured on the backend service.' });
    return;
  }
  if (!isAuthorized(req)) {
    res.status(401).json({ error: 'Unauthorized cron request.' });
    return;
  }
  try {
    res.json(await getSchedulerStatus());
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Cron status failed.';
    res.status(500).json({ error: message });
  }
});

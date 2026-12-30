import type { Express, Request, Response } from 'express';
import pool from '../db';

const DEFAULT_TIMEOUT_MS = 3000;

export async function pingDatabase(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<boolean> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pool.query('SELECT 1'),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }
}

export function mountDbHealthRoute(app: Express, timeoutMs = DEFAULT_TIMEOUT_MS): void {
  app.get('/health/db', async (_req: Request, res: Response) => {
    const ok = await pingDatabase(timeoutMs);
    if (ok) {
      res.status(200).json({ status: 'ok' });
      return;
    }
    res.status(503).json({ status: 'error' });
  });
}
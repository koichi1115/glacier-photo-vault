import type { Express, Request, Response } from 'express';
import type { PoolClient } from 'pg';
import pool from '../db';

const DEFAULT_TIMEOUT_MS = 3000;

export async function pingDatabase(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<boolean> {
  const statementTimeoutMs = Math.max(1, Math.floor(timeoutMs));
  let timedOut = false;
  let client: PoolClient | undefined;
  let released = false;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  // release(err) makes pg destroy the connection instead of returning it to the pool,
  // which also aborts a query still running on it.
  const releaseClient = (c: PoolClient, err?: Error): void => {
    if (released) return;
    released = true;
    if (err) {
      c.release(err);
    } else {
      c.release();
    }
  };

  const probe = (async () => {
    const acquired = await pool.connect();
    if (timedOut) {
      releaseClient(acquired, new Error('health check timed out'));
      return;
    }
    client = acquired;
    // One simple-query round trip; SET LOCAL scopes the timeout to this transaction
    // so the pooled connection keeps its default statement_timeout.
    await acquired.query(
      `BEGIN; SET LOCAL statement_timeout = ${statementTimeoutMs}; SELECT 1; COMMIT`,
    );
  })();
  probe.catch(() => {});

  try {
    await Promise.race([
      probe,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          timedOut = true;
          reject(new Error('health check timed out'));
        }, timeoutMs);
      }),
    ]);
    if (client) releaseClient(client);
    return true;
  } catch (err) {
    if (client) {
      releaseClient(client, err instanceof Error ? err : new Error('health check failed'));
    }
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

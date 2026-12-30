import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';

const mockQuery = vi.fn();

vi.mock('../db', () => ({
  default: {
    query: (...args: unknown[]) => mockQuery(...args),
  },
}));

import { pingDatabase, mountDbHealthRoute } from './dbHealth';

async function withServer(run: (base: string) => Promise<void>): Promise<void> {
  const app = express();
  mountDbHealthRoute(app);
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

describe('pingDatabase', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns true when SELECT 1 succeeds', async () => {
    mockQuery.mockResolvedValue({ rows: [{ '?column?': 1 }] });
    await expect(pingDatabase(3000)).resolves.toBe(true);
    expect(mockQuery).toHaveBeenCalledWith('SELECT 1');
  });

  it('returns false when query rejects', async () => {
    mockQuery.mockRejectedValue(new Error('connection refused'));
    await expect(pingDatabase(3000)).resolves.toBe(false);
  });

  it('returns false when query exceeds timeout', async () => {
    vi.useFakeTimers();
    mockQuery.mockImplementation(() => new Promise(() => {}));
    const pending = pingDatabase(100);
    await vi.advanceTimersByTimeAsync(150);
    await expect(pending).resolves.toBe(false);
  });
});

describe('GET /health/db', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('returns 200 with status ok when database is reachable', async () => {
    mockQuery.mockResolvedValue({ rows: [{ '?column?': 1 }] });
    await withServer(async (base) => {
      const res = await fetch(`${base}/health/db`);
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ status: 'ok' });
    });
  });

  it('returns 503 with status error when database is unreachable', async () => {
    mockQuery.mockRejectedValue(new Error('ENOTFOUND'));
    await withServer(async (base) => {
      const res = await fetch(`${base}/health/db`);
      expect(res.status).toBe(503);
      await expect(res.json()).resolves.toEqual({ status: 'error' });
    });
  });
});
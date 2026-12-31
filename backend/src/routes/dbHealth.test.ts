import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';

const mockQuery = vi.fn();
const mockRelease = vi.fn();
const mockConnect = vi.fn();

vi.mock('../db', () => ({
  default: {
    connect: (...args: unknown[]) => mockConnect(...args),
  },
}));

import { pingDatabase, mountDbHealthRoute } from './dbHealth';

function resetClientMocks(): void {
  mockQuery.mockReset();
  mockRelease.mockReset();
  mockConnect.mockReset();
  mockConnect.mockImplementation(async () => ({ query: mockQuery, release: mockRelease }));
}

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
    resetClientMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns true when SELECT 1 succeeds and returns the client to the pool', async () => {
    mockQuery.mockResolvedValue({ rows: [{ '?column?': 1 }] });
    await expect(pingDatabase(3000)).resolves.toBe(true);
    const sql = mockQuery.mock.calls.map((c) => String(c[0])).join('\n');
    expect(sql).toContain('SELECT 1');
    expect(mockRelease).toHaveBeenCalledTimes(1);
    expect(mockRelease).toHaveBeenCalledWith();
  });

  it('bounds the query on the server side with SET LOCAL statement_timeout', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    await pingDatabase(1234);
    const sql = mockQuery.mock.calls.map((c) => String(c[0])).join('\n');
    expect(sql).toMatch(/SET LOCAL statement_timeout\s*=\s*1234/);
  });

  it('returns false and destroys the client when query rejects', async () => {
    mockQuery.mockRejectedValue(new Error('connection refused'));
    await expect(pingDatabase(3000)).resolves.toBe(false);
    expect(mockRelease).toHaveBeenCalledTimes(1);
    expect(mockRelease.mock.calls[0][0]).toBeInstanceOf(Error);
  });

  it('returns false when connect rejects', async () => {
    mockConnect.mockRejectedValue(new Error('ENOTFOUND'));
    await expect(pingDatabase(3000)).resolves.toBe(false);
    expect(mockRelease).not.toHaveBeenCalled();
  });

  it('returns false and destroys the client when query exceeds timeout', async () => {
    vi.useFakeTimers();
    mockQuery.mockImplementation(() => new Promise(() => {}));
    const pending = pingDatabase(100);
    await vi.advanceTimersByTimeAsync(150);
    await expect(pending).resolves.toBe(false);
    expect(mockRelease).toHaveBeenCalledTimes(1);
    expect(mockRelease.mock.calls[0][0]).toBeInstanceOf(Error);
  });

  it('destroys a client that is acquired only after the timeout', async () => {
    vi.useFakeTimers();
    let resolveConnect: (client: unknown) => void = () => {};
    mockConnect.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveConnect = resolve;
        }),
    );
    const pending = pingDatabase(100);
    await vi.advanceTimersByTimeAsync(150);
    await expect(pending).resolves.toBe(false);

    resolveConnect({ query: mockQuery, release: mockRelease });
    await vi.advanceTimersByTimeAsync(0);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockRelease).toHaveBeenCalledTimes(1);
    expect(mockRelease.mock.calls[0][0]).toBeInstanceOf(Error);
  });
});

describe('GET /health/db', () => {
  beforeEach(() => {
    resetClientMocks();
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
    mockConnect.mockRejectedValue(new Error('ENOTFOUND'));
    await withServer(async (base) => {
      const res = await fetch(`${base}/health/db`);
      expect(res.status).toBe(503);
      await expect(res.json()).resolves.toEqual({ status: 'error' });
    });
  });

  it('returns the same fixed 503 body when the query fails', async () => {
    mockQuery.mockRejectedValue(new Error('relation "secret_table" does not exist'));
    await withServer(async (base) => {
      const res = await fetch(`${base}/health/db`);
      expect(res.status).toBe(503);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ status: 'error' });
      expect(text).not.toContain('secret_table');
    });
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import { createShutdown } from '../../src/lib/shutdown.js';

const log = { info: vi.fn(), error: vi.fn() } as unknown as FastifyBaseLogger;

afterEach(() => {
  vi.useRealTimers();
});

describe('createShutdown', () => {
  it('closes the app once and exits 0, even if called repeatedly', async () => {
    const close = vi.fn(async () => undefined);
    const exit = vi.fn();
    const shutdown = createShutdown({ app: { close }, log, timeoutMs: 1_000, exit });
    await Promise.all([shutdown('SIGINT'), shutdown('SIGTERM')]);
    await shutdown('SIGINT');
    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('exits 1 when closing fails', async () => {
    const exit = vi.fn();
    const shutdown = createShutdown({ app: { close: async () => Promise.reject(new Error('boom')) }, log, timeoutMs: 1_000, exit });
    await shutdown('SIGTERM');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('forces exit 1 when closing hangs past the timeout', async () => {
    vi.useFakeTimers();
    const exit = vi.fn();
    const shutdown = createShutdown({ app: { close: () => new Promise(() => undefined) }, log, timeoutMs: 5_000, exit });
    void shutdown('SIGINT');
    await vi.advanceTimersByTimeAsync(4_999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledWith(1);
  });
});

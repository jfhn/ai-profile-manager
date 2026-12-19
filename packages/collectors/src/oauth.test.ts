import { describe, expect, it } from 'vitest';
import { refreshOnce, waitForPendingRefreshes } from './oauth.js';

describe('waitForPendingRefreshes', () => {
  it('waits until all in-flight refreshes finish', async () => {
    const inFlight = new Map<string, Promise<string>>();
    let finish!: (value: string) => void;
    const pending = new Promise<string>((resolve) => {
      finish = resolve;
    });

    const run = refreshOnce(inFlight, '/tmp/profile-a', () => pending);
    let drained = false;
    const drain = waitForPendingRefreshes().then(() => {
      drained = true;
    });

    await Promise.resolve();
    expect(drained).toBe(false);

    finish('rotated-token');
    await expect(run).resolves.toBe('rotated-token');
    await drain;
    expect(drained).toBe(true);
  });
});

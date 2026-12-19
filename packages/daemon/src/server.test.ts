import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DaemonHandle } from './server.js';
import { resolveConfig } from './config.js';
import { startDaemon } from './server.js';

describe('daemon product surface', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-server-'));
  const config = resolveConfig({ dataDir, port: 0 });
  let daemon: DaemonHandle;

  beforeAll(async () => {
    daemon = await startDaemon(config);
  });

  afterAll(async () => {
    await daemon.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('returns the profile and session overview shape', async () => {
    const response = await daemon.app.inject({
      method: 'GET',
      url: '/api/overview',
      headers: { authorization: `Bearer ${config.token}` },
    });

    expect(response.statusCode).toBe(200);
    expect(Object.keys(response.json()).sort()).toEqual([
      'defaultProfileIds',
      'profiles',
      'providers',
      'sessions',
      'usage',
    ]);
  });

  it('rejects requests without the token, including encoded and unmatched paths', async () => {
    for (const [method, url] of [
      ['GET', '/api/overview'],
      ['GET', '/%61pi/overview'],
      ['POST', '/nope'], // GET would match the static wildcard once web/dist is built
    ] as const) {
      const response = await daemon.app.inject({ method, url });
      expect(response.statusCode, `${method} ${url}`).toBe(401);
    }
  });

  it('does not register the removed service API', async () => {
    const response = await daemon.app.inject({
      method: 'GET',
      url: '/api/t' + '3',
      headers: { authorization: `Bearer ${config.token}` },
    });

    expect(response.statusCode).toBe(404);
  });

  it('closes promptly while an SSE client is connected to /api/events', async () => {
    const sseDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-server-sse-'));
    const sseConfig = resolveConfig({ dataDir: sseDataDir, port: 0 });
    const sseDaemon = await startDaemon(sseConfig);
    const controller = new AbortController();
    try {
      const address = sseDaemon.app.server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Expected TCP listening address');
      }
      const response = await fetch(
        `http://127.0.0.1:${address.port}/api/events?token=${sseConfig.token}`,
        { signal: controller.signal },
      );
      expect(response.status).toBe(200);
      const reader = response.body?.getReader();
      expect(reader).toBeDefined();
      await reader?.read();

      const startedAt = Date.now();
      await Promise.race([
        sseDaemon.close(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('daemon.close() hung with open SSE client')), 2_000),
        ),
      ]);
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(fs.existsSync(sseConfig.runFile)).toBe(false);
    } finally {
      controller.abort();
      await sseDaemon.close();
      fs.rmSync(sseDataDir, { recursive: true, force: true });
    }
  });
});

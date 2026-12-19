import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CollectContext, ProviderAdapter } from '@apm/collectors';
import type { CollectResult, ProviderId, ProviderIdentity } from '@apm/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureDirs, resolveConfig } from '../config.js';
import { createEventBus } from './events.js';
import { profileCacheDirectory } from './profilePaths.js';
import { createProfileService, type AdapterRegistry } from './profiles.js';
import { createUsageService } from './usage.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('usage service', () => {
  it('isolates adapter failures, persists snapshots, and seeds a fresh service', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-usage-test-'));
    temporaryDirectories.push(directory);
    const config = resolveConfig({ dataDir: directory });
    ensureDirs(config);
    const successfulCollect = vi.fn(async (): Promise<CollectResult> => cannedResult());
    const failingCollect = vi.fn(async (): Promise<CollectResult> => {
      throw new Error('provider failed with access_token=top-secret');
    });
    const adapters: AdapterRegistry = {
      claude: fakeAdapter('claude', failingCollect),
      codex: fakeAdapter('codex', successfulCollect),
      cursor: fakeAdapter('cursor', failingCollect),
    };
    const profiles = createProfileService(config, createEventBus(), adapters);
    const claudeHome = makeCredentialHome(directory, 'claude-home');
    const codexHome = makeCredentialHome(directory, 'codex-home');
    const failedProfile = await profiles.create({
      provider: 'claude',
      label: 'failure',
      home: claudeHome,
    });
    const successfulProfile = await profiles.create({
      provider: 'codex',
      label: 'success',
      home: codexHome,
    });

    const usage = createUsageService(config, createEventBus(), profiles, adapters);
    await usage.refresh();

    expect(failingCollect).toHaveBeenCalledOnce();
    expect(successfulCollect).toHaveBeenCalledOnce();
    expect(usage.latest()[failedProfile.id]).toMatchObject({
      cacheStatus: 'error',
      stale: true,
      windows: [],
      failureKind: 'error',
    });
    expect(usage.latest()[failedProfile.id]?.error).toBe(
      'provider failed with access_token=[redacted]',
    );
    expect(usage.latest()[successfulProfile.id]).toMatchObject({
      source: 'fake live source',
      cacheStatus: 'live',
      windows: [{ id: 'weekly', usedPercent: 25 }],
    });
    expect(
      fs.statSync(profileCacheDirectory(config.cacheDir, successfulProfile.id)).mode & 0o777,
    ).toBe(0o700);

    const fresh = createUsageService(config, createEventBus(), profiles, adapters);
    expect(fresh.latest()).toEqual(usage.latest());
  });

  it('does not refresh disabled or pending profiles during refresh-all', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-usage-filter-test-'));
    temporaryDirectories.push(directory);
    const config = resolveConfig({ dataDir: directory });
    ensureDirs(config);
    const collect = vi.fn(async (): Promise<CollectResult> => cannedResult());
    const adapters: AdapterRegistry = {
      claude: fakeAdapter('claude', collect),
      codex: fakeAdapter('codex', collect),
      cursor: fakeAdapter('cursor', collect),
    };
    const profiles = createProfileService(config, createEventBus(), adapters);
    const active = await profiles.create({
      provider: 'claude',
      label: 'active',
      home: makeCredentialHome(directory, 'active'),
    });
    const disabled = await profiles.create({
      provider: 'codex',
      label: 'disabled',
      home: makeCredentialHome(directory, 'disabled'),
    });
    profiles.update(disabled.id, { enabled: false });
    const pending = await profiles.startWizard('claude');

    const usage = createUsageService(config, createEventBus(), profiles, adapters);
    await usage.refresh();
    expect(collect).toHaveBeenCalledOnce();
    expect(usage.latest()[active.id]).toBeDefined();
    expect(usage.latest()[disabled.id]).toBeUndefined();
    expect(usage.latest()[pending.profile.id]).toBeUndefined();
  });

  it('forwards force to the adapter only when the caller asks for it', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-usage-force-test-'));
    temporaryDirectories.push(directory);
    const config = resolveConfig({ dataDir: directory });
    ensureDirs(config);
    const collect = vi.fn(async (_ctx: CollectContext): Promise<CollectResult> => cannedResult());
    const adapters: AdapterRegistry = {
      claude: fakeAdapter('claude', collect),
      codex: fakeAdapter('codex', collect),
      cursor: fakeAdapter('cursor', collect),
    };
    const profiles = createProfileService(config, createEventBus(), adapters);
    const profile = await profiles.create({
      provider: 'claude',
      label: 'forced',
      home: makeCredentialHome(directory, 'forced'),
    });

    const usage = createUsageService(config, createEventBus(), profiles, adapters);
    await usage.refresh();
    await usage.refresh(profile.id, { force: true });
    await usage.refresh(undefined, { force: true });

    expect(collect.mock.calls.map(([ctx]) => ctx?.force)).toEqual([false, true, true]);

    // The scheduler's own runs must stay unforced so cooldowns keep throttling.
    usage.start();
    try {
      await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(4));
    } finally {
      usage.stop();
    }
    expect(collect.mock.calls.at(-1)?.[0].force).toBe(false);
  });

  it('skips SQLite writes when only volatile per-tick metadata changes, while still emitting updates', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-usage-dedup-test-'));
    temporaryDirectories.push(directory);
    const config = resolveConfig({ dataDir: directory });
    ensureDirs(config);

    let call = 0;
    const collect = vi.fn(async (): Promise<CollectResult> => {
      call += 1;
      if (call === 1) {
        return {
          ...cannedResult(),
          source: 'Codex usage endpoint',
          cacheStatus: 'live',
          dataUpdatedAt: '2026-01-01T00:00:00.000Z',
        };
      }
      if (call === 2) {
        return {
          ...cannedResult(),
          source: 'Codex usage endpoint cache',
          cacheStatus: 'cache',
          dataUpdatedAt: '2026-01-01T00:00:00.000Z',
          retryAfterSeconds: 240,
        };
      }
      return {
        ...cannedResult(),
        source: 'Codex usage endpoint',
        cacheStatus: 'live',
        dataUpdatedAt: '2026-01-01T00:05:00.000Z',
        windows: [
          { id: 'weekly', label: '7d', usedPercent: 30, remainingPercent: 70, resetAt: null },
        ],
      };
    });

    const events = createEventBus();
    const emitted: string[] = [];
    events.subscribe((event) => {
      if (event.type === 'usage-updated') emitted.push(event.snapshot.cacheStatus);
    });
    const adapters: AdapterRegistry = {
      claude: fakeAdapter('claude', collect),
      codex: fakeAdapter('codex', collect),
      cursor: fakeAdapter('cursor', collect),
    };
    const profiles = createProfileService(config, events, adapters);
    const profile = await profiles.create({
      provider: 'codex',
      label: 'dedup',
      home: makeCredentialHome(directory, 'dedup'),
    });

    const usage = createUsageService(config, events, profiles, adapters);
    try {
      await usage.refresh();
      const firstPersisted = usage.latest()[profile.id];
      expect(firstPersisted?.cacheStatus).toBe('live');

      await new Promise((resolve) => setTimeout(resolve, 10));
      await usage.refresh();
      // In-memory latest and SSE events still reflect the cache-hit tick.
      expect(usage.latest()[profile.id]?.cacheStatus).toBe('cache');
      expect(usage.latest()[profile.id]?.fetchedAt).not.toBe(firstPersisted?.fetchedAt);
      expect(emitted).toEqual(['live', 'cache']);

      // On disk, the unchanged cache hit did not rewrite SQLite.
      const reopenedAfterCache = createUsageService(config, createEventBus(), profiles, adapters);
      try {
        expect(reopenedAfterCache.latest()[profile.id]).toEqual(firstPersisted);
      } finally {
        reopenedAfterCache.stop();
      }

      // A meaningful change does persist to SQLite.
      await usage.refresh();
      expect(emitted).toEqual(['live', 'cache', 'live']);
      const reopenedAfterChange = createUsageService(config, createEventBus(), profiles, adapters);
      try {
        expect(reopenedAfterChange.latest()[profile.id]?.windows[0]?.usedPercent).toBe(30);
        expect(reopenedAfterChange.latest()[profile.id]?.dataUpdatedAt).toBe(
          '2026-01-01T00:05:00.000Z',
        );
      } finally {
        reopenedAfterChange.stop();
      }
    } finally {
      usage.stop();
    }
  });
});

function makeCredentialHome(parent: string, name: string): string {
  const home = path.join(parent, name);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'credentials'), 'secret test credential');
  return home;
}

function fakeAdapter(
  provider: ProviderId,
  collectUsage: ProviderAdapter['collectUsage'],
): ProviderAdapter {
  return {
    provider,
    displayName: provider,
    capabilities: { usage: true, usageSources: ['local-files'], identity: true, windows: [] },
    hasCredentials: (home) => fs.existsSync(path.join(home, 'credentials')),
    detectIdentity: (): ProviderIdentity => ({ account: null, organization: null, plan: null }),
    collectUsage,
    env: (home) => ({ session: { HOME_FOR_TEST: home }, appOnly: null }),
    loginCommand: (home) => `login ${home}`,
    loginArgv: () => ['login'],
    defaultHome: () => path.join(os.tmpdir(), `missing-${provider}`),
  };
}

function cannedResult(): CollectResult {
  return {
    windows: [
      {
        id: 'weekly',
        label: '7d',
        usedPercent: 25,
        remainingPercent: 75,
        resetAt: null,
      },
    ],
    source: 'fake live source',
    cacheStatus: 'live',
    dataUpdatedAt: null,
    stale: false,
    staleReason: null,
    failureKind: null,
    error: null,
    planType: 'test',
    retryAfterSeconds: null,
  };
}

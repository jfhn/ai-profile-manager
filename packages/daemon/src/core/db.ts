import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { usageSnapshotSchema, type UsageSnapshot } from '@apm/shared';

interface SnapshotRow {
  profile_id: string;
  snapshot: string;
}

interface LegacySnapshotRow {
  fetched_at: string;
  snapshot: string;
}

export class UsageDatabase {
  readonly database: DatabaseSync;
  private closed = false;

  constructor(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.database = new DatabaseSync(file);
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS latest_snapshots (
        profile_id TEXT PRIMARY KEY,
        fetched_at TEXT NOT NULL,
        snapshot TEXT NOT NULL
      );
    `);
    this.migrateLegacySnapshots();
    fs.chmodSync(file, 0o600);
  }

  latest(): Record<string, UsageSnapshot> {
    const latest: Record<string, UsageSnapshot> = {};
    const rows = this.database
      .prepare('SELECT profile_id, snapshot FROM latest_snapshots')
      .all() as unknown as SnapshotRow[];
    for (const row of rows) {
      const parsed = parseSnapshot(row.profile_id, row.snapshot);
      if (parsed) latest[row.profile_id] = parsed;
    }
    return latest;
  }

  upsert(snapshot: UsageSnapshot): void {
    if (this.closed) return;
    this.database
      .prepare(
        `INSERT INTO latest_snapshots (profile_id, fetched_at, snapshot)
         VALUES (?, ?, ?)
         ON CONFLICT(profile_id) DO UPDATE SET
           fetched_at = excluded.fetched_at,
           snapshot = excluded.snapshot`,
      )
      .run(snapshot.profileId, snapshot.fetchedAt, JSON.stringify(snapshot));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.database.close();
  }

  /**
   * Collapse the legacy append-only `snapshots` table into one row per profile
   * and reclaim the freed pages once.
   */
  private migrateLegacySnapshots(): void {
    const legacy = this.database
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'snapshots'")
      .get();
    if (!legacy) return;

    const profiles = this.database
      .prepare('SELECT DISTINCT profile_id FROM snapshots')
      .all() as unknown as Array<{ profile_id: string }>;
    const selectRows = this.database.prepare(
      'SELECT fetched_at, snapshot FROM snapshots WHERE profile_id = ? ORDER BY fetched_at DESC, id DESC',
    );
    const insertLatest = this.database.prepare(
      `INSERT OR IGNORE INTO latest_snapshots (profile_id, fetched_at, snapshot)
       VALUES (?, ?, ?)`,
    );

    this.database.exec('BEGIN');
    try {
      for (const { profile_id: profileId } of profiles) {
        const rows = selectRows.all(profileId) as unknown as LegacySnapshotRow[];
        for (const row of rows) {
          if (!parseSnapshot(profileId, row.snapshot)) continue;
          insertLatest.run(profileId, row.fetched_at, row.snapshot);
          break;
        }
      }
      this.database.exec('DROP TABLE snapshots');
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
    this.database.exec('VACUUM');
  }
}

function parseSnapshot(profileId: string, raw: string): UsageSnapshot | null {
  try {
    const parsed = usageSnapshotSchema.safeParse(JSON.parse(raw));
    if (!parsed.success || parsed.data.profileId !== profileId) return null;
    return parsed.data;
  } catch {
    // Malformed rows remain in SQLite but never enter API/CLI output.
    return null;
  }
}

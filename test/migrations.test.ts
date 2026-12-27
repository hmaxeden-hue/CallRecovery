import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  MIGRATIONS,
  SqlitePersistence,
} from '../src/interfaces/persistence/sqlite-persistence.js';

describe('migrations', () => {
  let directory: string;
  let databasePath: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'call-recovery-'));
    databasePath = join(directory, 'recovery.sqlite');
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it('upgrades a database from before versioning without losing rows', () => {
    const old = new Database(databasePath);
    old.exec(MIGRATIONS[0]!); // exactly the schema that used to be created
    old.exec(`
      INSERT INTO customers VALUES ('c1', '+41791234567', 'Meier', '2026-08-09T12:33:00.000Z');
      INSERT INTO call_recoveries VALUES
        ('R-7F3K', 'c1', 'call-1', 'missed_call', 'notified', NULL,
         '2026-08-09T12:33:00.000Z', '2026-08-09T12:33:01.000Z');
    `);
    expect(old.pragma('user_version', { simple: true })).toBe(0);
    old.close();

    // Twice: the second start must not try to add the columns again.
    for (let start = 0; start < 2; start += 1) {
      const persistence = new SqlitePersistence({ databasePath });
      expect(persistence.listRecoveries()).toMatchObject([
        { recoveryId: 'R-7F3K', status: 'notified', attempts: 0, failureCode: null, ownerAlert: null },
      ]);
      expect(persistence.listReplies()).toEqual([]);
      persistence.close();
    }
  });

  it('refuses a database written by a newer version', () => {
    const newer = new Database(databasePath);
    newer.pragma(`user_version = ${MIGRATIONS.length + 1}`);
    newer.close();
    expect(() => new SqlitePersistence({ databasePath })).toThrow(/Schema-Version/);
  });
});

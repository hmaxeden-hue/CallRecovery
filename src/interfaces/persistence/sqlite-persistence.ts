/**
 * Local-first persistence on SQLite (better-sqlite3).
 *
 * The DDL lives inline rather than in a .sql file so that `tsc` is the entire
 * build — no asset-copy step that can silently ship a stale schema to dist/.
 *
 * better-sqlite3 is synchronous; the port is async. The methods therefore just
 * wrap synchronous work in promises. That is intentional (see persistence-port).
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

import Database from 'better-sqlite3';
import type { Database as DatabaseHandle } from 'better-sqlite3';

import { applyDeliveryReport } from '../../core/delivery.js';
import type {
  CallRecovery,
  Customer,
  CustomerReply,
  DeliveryStatus,
  OwnerAlertState,
  RecoveryReason,
  RecoveryStatus,
} from '../../core/types.js';
import type { MessagingFailureCode } from '../messaging/messaging-port.js';
import {
  RecoveryIdConflictError,
  type CallRecoveryRepo,
  type CreateRecoveryInput,
  type CreateRecoveryResult,
  type CustomerRepo,
  type PersistencePort,
  type ReplyRepo,
  type UpsertCustomerInput,
} from './persistence-port.js';

/**
 * Migrations, applied in order. `PRAGMA user_version` counts how many a file
 * has seen. Never edit an entry that has shipped — append a new one.
 *
 * The first entry uses IF NOT EXISTS because databases created before this
 * mechanism existed already have these tables but still report version 0.
 */
export const MIGRATIONS: readonly string[] = [
  `
CREATE TABLE IF NOT EXISTS customers (
  id          TEXT PRIMARY KEY,
  phone       TEXT NOT NULL UNIQUE,
  name        TEXT,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS call_recoveries (
  recovery_id    TEXT PRIMARY KEY,
  customer_id    TEXT NOT NULL REFERENCES customers(id),
  call_id        TEXT NOT NULL UNIQUE,
  reason         TEXT NOT NULL CHECK (reason IN ('missed_call', 'incomplete_order')),
  status         TEXT NOT NULL CHECK (status IN ('pending', 'notified', 'resumed', 'closed')),
  partial_order  TEXT,
  created_at     TEXT NOT NULL,
  notified_at    TEXT
);

-- Phase 2 will scan for recoveries that still owe someone a follow-up.
CREATE INDEX IF NOT EXISTS idx_call_recoveries_status ON call_recoveries(status);
CREATE INDEX IF NOT EXISTS idx_call_recoveries_customer ON call_recoveries(customer_id);
`,
  `
ALTER TABLE call_recoveries ADD COLUMN call_ended_at TEXT;
ALTER TABLE call_recoveries ADD COLUMN failure_code TEXT;
ALTER TABLE call_recoveries ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE call_recoveries ADD COLUMN next_attempt_at TEXT;
ALTER TABLE call_recoveries ADD COLUMN locked_until TEXT;
ALTER TABLE call_recoveries ADD COLUMN owner_alert TEXT
  CHECK (owner_alert IN ('due', 'sent', 'failed'));
ALTER TABLE call_recoveries ADD COLUMN delivery_status TEXT
  CHECK (delivery_status IN ('sent', 'delivered', 'read', 'failed'));
ALTER TABLE call_recoveries ADD COLUMN delivery_updated_at TEXT;

CREATE INDEX idx_call_recoveries_owner_alert ON call_recoveries(owner_alert);
`,
  `
CREATE TABLE customer_replies (
  message_id       TEXT PRIMARY KEY,
  phone            TEXT NOT NULL,
  recovery_id      TEXT REFERENCES call_recoveries(recovery_id),
  text             TEXT NOT NULL,
  media_count      INTEGER NOT NULL,
  received_at      TEXT NOT NULL,
  forward_state    TEXT NOT NULL CHECK (forward_state IN ('due', 'sent', 'failed')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  TEXT,
  locked_until     TEXT
);

CREATE INDEX idx_customer_replies_forward_state ON customer_replies(forward_state);
`,
  `
ALTER TABLE call_recoveries ADD COLUMN repeat_of TEXT REFERENCES call_recoveries(recovery_id);
`,
];

function migrate(db: DatabaseHandle): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  if (current > MIGRATIONS.length) {
    throw new Error(
      `Datenbank hat Schema-Version ${current}, dieser Stand kennt nur ${MIGRATIONS.length}. ` +
        'Bitte die neuere Programmversion starten.',
    );
  }

  // All or nothing: a crash halfway must not leave a half-migrated file.
  db.transaction(() => {
    for (let version = current; version < MIGRATIONS.length; version += 1) {
      db.exec(MIGRATIONS[version] as string);
    }
    db.pragma(`user_version = ${MIGRATIONS.length}`);
  }).immediate();
}

/** A recovery that still owes the customer a message or the owner an alert. */
const OWES_MESSAGE = `(status = 'pending' OR owner_alert = 'due')`;
const UNLOCKED = `(locked_until IS NULL OR locked_until <= @now)`;

type CustomerRow = {
  id: string;
  phone: string;
  name: string | null;
  created_at: string;
};

type RecoveryRow = {
  recovery_id: string;
  customer_id: string;
  call_id: string;
  reason: RecoveryReason;
  status: RecoveryStatus;
  partial_order: string | null;
  created_at: string;
  notified_at: string | null;
  call_ended_at: string | null;
  failure_code: MessagingFailureCode | null;
  attempts: number;
  next_attempt_at: string | null;
  locked_until: string | null;
  owner_alert: OwnerAlertState | null;
  delivery_status: DeliveryStatus | null;
  delivery_updated_at: string | null;
  repeat_of: string | null;
};

type ReplyRow = {
  message_id: string;
  phone: string;
  recovery_id: string | null;
  text: string;
  media_count: number;
  received_at: string;
  forward_state: CustomerReply['forwardState'];
  attempts: number;
  next_attempt_at: string | null;
  locked_until: string | null;
};

function toReply(row: ReplyRow): CustomerReply {
  return {
    messageId: row.message_id,
    phone: row.phone,
    recoveryId: row.recovery_id,
    text: row.text,
    mediaCount: row.media_count,
    receivedAt: row.received_at,
    forwardState: row.forward_state,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lockedUntil: row.locked_until,
  };
}

function toCustomer(row: CustomerRow): Customer {
  return { id: row.id, phone: row.phone, name: row.name, createdAt: row.created_at };
}

function toRecovery(row: RecoveryRow): CallRecovery {
  return {
    recoveryId: row.recovery_id,
    customerId: row.customer_id,
    callId: row.call_id,
    reason: row.reason,
    status: row.status,
    partialOrder: row.partial_order,
    createdAt: row.created_at,
    notifiedAt: row.notified_at,
    callEndedAt: row.call_ended_at,
    failureCode: row.failure_code,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lockedUntil: row.locked_until,
    ownerAlert: row.owner_alert,
    deliveryStatus: row.delivery_status,
    deliveryUpdatedAt: row.delivery_updated_at,
    repeatOf: row.repeat_of,
  };
}

/** Which unique constraint did SQLite complain about? */
function constraintTarget(error: unknown): 'call_id' | 'recovery_id' | null {
  if (!(error instanceof Error)) return null;
  const code = (error as { code?: string }).code ?? '';
  if (!code.startsWith('SQLITE_CONSTRAINT')) return null;
  if (error.message.includes('call_recoveries.call_id')) return 'call_id';
  if (error.message.includes('call_recoveries.recovery_id')) return 'recovery_id';
  return null;
}

export type SqlitePersistenceOptions = {
  /** File path, or ":memory:" for an ephemeral database. */
  databasePath: string;
  /** Injected clock, used for customer creation timestamps. */
  now?: () => string;
};

export class SqlitePersistence implements PersistencePort {
  private readonly db: DatabaseHandle;
  private readonly now: () => string;

  constructor(options: SqlitePersistenceOptions) {
    this.now = options.now ?? (() => new Date().toISOString());

    if (options.databasePath !== ':memory:') {
      mkdirSync(dirname(options.databasePath), { recursive: true });
    }

    this.db = new Database(options.databasePath);
    // WAL keeps reads from blocking the webhook's write; foreign_keys is off by
    // default in SQLite and has to be enabled per connection.
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    migrate(this.db);
  }

  readonly customers: CustomerRepo = {
    upsertByPhone: async (input: UpsertCustomerInput): Promise<Customer> => {
      const name = input.name?.trim() ? input.name.trim() : null;

      // Single atomic statement: no read-then-write race between two webhooks
      // for the same caller. A known name is never overwritten with null.
      const row = this.db
        .prepare<[string, string, string | null, string], CustomerRow>(
          `INSERT INTO customers (id, phone, name, created_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(phone) DO UPDATE SET name = COALESCE(excluded.name, customers.name)
           RETURNING id, phone, name, created_at`,
        )
        .get(randomUUID(), input.phone, name, this.now());

      if (!row) throw new Error(`Customer upsert returned no row for ${input.phone}`);
      return toCustomer(row);
    },

    findById: async (id: string): Promise<Customer | null> => {
      const row = this.db
        .prepare<[string], CustomerRow>('SELECT * FROM customers WHERE id = ?')
        .get(id);
      return row ? toCustomer(row) : null;
    },

    findByPhone: async (phone: string): Promise<Customer | null> => {
      const row = this.db
        .prepare<[string], CustomerRow>('SELECT * FROM customers WHERE phone = ?')
        .get(phone);
      return row ? toCustomer(row) : null;
    },
  };

  readonly recoveries: CallRecoveryRepo = {
    findByCallId: async (callId: string): Promise<CallRecovery | null> => {
      const row = this.db
        .prepare<[string], RecoveryRow>('SELECT * FROM call_recoveries WHERE call_id = ?')
        .get(callId);
      return row ? toRecovery(row) : null;
    },

    findLatestByPhone: async (phone) => {
      const row = this.db
        .prepare<[string], RecoveryRow>(
          `SELECT r.* FROM call_recoveries r JOIN customers c ON c.id = r.customer_id
           WHERE c.phone = ? AND r.repeat_of IS NULL
           ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1`,
        )
        .get(phone);
      return row ? toRecovery(row) : null;
    },

    findMessagedSince: async (customerId, since) => {
      const row = this.db
        .prepare<[string, string], RecoveryRow>(
          `SELECT * FROM call_recoveries
           WHERE customer_id = ? AND status IN ('notified', 'resumed') AND notified_at >= ?
           ORDER BY notified_at DESC LIMIT 1`,
        )
        .get(customerId, since);
      return row ? toRecovery(row) : null;
    },

    create: async (input: CreateRecoveryInput): Promise<CreateRecoveryResult> => {
      try {
        const row = this.db
          .prepare<
            [string, string, string, RecoveryReason, string | null, string, string, string],
            RecoveryRow
          >(
            `INSERT INTO call_recoveries
               (recovery_id, customer_id, call_id, reason, status, partial_order, created_at,
                call_ended_at, locked_until)
             VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)
             RETURNING *`,
          )
          .get(
            input.recoveryId,
            input.customerId,
            input.callId,
            input.reason,
            input.partialOrder,
            input.createdAt,
            input.callEndedAt,
            input.lockedUntil,
          );

        if (!row) throw new Error(`Recovery insert returned no row for ${input.recoveryId}`);
        return { created: true, recovery: toRecovery(row) };
      } catch (error) {
        const target = constraintTarget(error);

        // A replayed webhook — expected, and the reason call_id is unique.
        if (target === 'call_id') {
          const existing = await this.recoveries.findByCallId(input.callId);
          if (existing) return { created: false, existing };
        }

        // A one-in-a-million id draw. The caller retries with a fresh id.
        if (target === 'recovery_id') {
          throw new RecoveryIdConflictError(input.recoveryId);
        }

        throw error;
      }
    },

    claim: async (recoveryId, { now, lockedUntil }) => {
      // One conditional UPDATE, so two callers cannot both see the row as free.
      const row = this.db
        .prepare<[{ recoveryId: string; now: string; lockedUntil: string }], RecoveryRow>(
          `UPDATE call_recoveries SET locked_until = @lockedUntil
           WHERE recovery_id = @recoveryId AND ${OWES_MESSAGE} AND ${UNLOCKED}
           RETURNING *`,
        )
        .get({ recoveryId, now, lockedUntil });
      return row ? toRecovery(row) : null;
    },

    listDue: async (now, limit) =>
      this.db
        .prepare<[{ now: string; limit: number }], { recovery_id: string }>(
          `SELECT recovery_id FROM call_recoveries
           WHERE ${OWES_MESSAGE} AND ${UNLOCKED}
             AND (next_attempt_at IS NULL OR next_attempt_at <= @now)
           ORDER BY created_at LIMIT @limit`,
        )
        .all({ now, limit })
        .map((row) => row.recovery_id),

    markNotified: async (recoveryId, notifiedAt) => {
      this.requireRecovery(recoveryId);
      this.db
        .prepare<[string, string]>(
          `UPDATE call_recoveries
           SET status = 'notified', notified_at = ?, attempts = attempts + 1,
               failure_code = NULL, next_attempt_at = NULL, locked_until = NULL
           WHERE recovery_id = ? AND status = 'pending'`,
        )
        .run(notifiedAt, recoveryId);
    },

    markRepeat: async (recoveryId, { repeatOf, lockedUntil }) => {
      this.requireRecovery(recoveryId);
      this.db
        .prepare<[string, string, string]>(
          `UPDATE call_recoveries
           SET status = 'notified', repeat_of = ?, failure_code = NULL, owner_alert = 'due',
               next_attempt_at = NULL, locked_until = ?
           WHERE recovery_id = ?`,
        )
        .run(repeatOf, lockedUntil, recoveryId);
    },

    recordAttemptFailure: async (recoveryId, { failureCode, nextAttemptAt }) => {
      this.requireRecovery(recoveryId);
      this.db
        .prepare<[string, string, string]>(
          `UPDATE call_recoveries
           SET attempts = attempts + 1, failure_code = ?, next_attempt_at = ?, locked_until = NULL
           WHERE recovery_id = ? AND status = 'pending'`,
        )
        .run(failureCode, nextAttemptAt, recoveryId);
    },

    markUndeliverable: async (recoveryId, { failureCode, lockedUntil }) => {
      this.requireRecovery(recoveryId);
      this.db
        .prepare<[string, string, string]>(
          `UPDATE call_recoveries
           SET status = 'closed', failure_code = ?, owner_alert = 'due',
               next_attempt_at = NULL, locked_until = ?
           WHERE recovery_id = ?`,
        )
        .run(failureCode, lockedUntil, recoveryId);
    },

    recordOwnerAlert: async (recoveryId, input) => {
      this.requireRecovery(recoveryId);
      this.db
        .prepare<[string, string | null, string]>(
          `UPDATE call_recoveries
           SET owner_alert = ?, next_attempt_at = ?, locked_until = NULL
           WHERE recovery_id = ?`,
        )
        .run(input.state, input.state === 'due' ? input.nextAttemptAt : null, recoveryId);
    },

    markResumed: async (recoveryId) => {
      this.requireRecovery(recoveryId);
      this.db
        .prepare<[string]>(
          `UPDATE call_recoveries
           SET status = 'resumed', next_attempt_at = NULL, locked_until = NULL
           WHERE recovery_id = ? AND status IN ('pending', 'notified')`,
        )
        .run(recoveryId);
    },

    applyDelivery: async (recoveryId, report) =>
      // The rule itself is a pure function in core; the transaction makes
      // read-decide-write atomic.
      this.db
        .transaction(() => {
          const current = this.findRecovery(recoveryId);
          if (!current) return null;

          const transition = applyDeliveryReport(current, report);
          if (transition) {
            const next = transition.recovery;
            this.db
              .prepare(
                `UPDATE call_recoveries
                 SET status = @status, failure_code = @failureCode, owner_alert = @ownerAlert,
                     next_attempt_at = @nextAttemptAt, locked_until = @lockedUntil,
                     delivery_status = @deliveryStatus, delivery_updated_at = @deliveryUpdatedAt
                 WHERE recovery_id = @recoveryId`,
              )
              .run({
                recoveryId,
                status: next.status,
                failureCode: next.failureCode,
                ownerAlert: next.ownerAlert,
                nextAttemptAt: next.nextAttemptAt,
                lockedUntil: next.lockedUntil,
                deliveryStatus: next.deliveryStatus,
                deliveryUpdatedAt: next.deliveryUpdatedAt,
              });
          }
          return { transition };
        })
        .immediate(),
  };

  readonly replies: ReplyRepo = {
    create: async (reply) =>
      this.db
        .prepare(
          `INSERT INTO customer_replies
             (message_id, phone, recovery_id, text, media_count, received_at,
              forward_state, attempts, next_attempt_at, locked_until)
           VALUES (@messageId, @phone, @recoveryId, @text, @mediaCount, @receivedAt,
                   @forwardState, @attempts, @nextAttemptAt, @lockedUntil)
           ON CONFLICT(message_id) DO NOTHING`,
        )
        .run(reply).changes === 1,

    claim: async (messageId, { now, lockedUntil }) => {
      const row = this.db
        .prepare<[{ messageId: string; now: string; lockedUntil: string }], ReplyRow>(
          `UPDATE customer_replies SET locked_until = @lockedUntil
           WHERE message_id = @messageId AND forward_state = 'due' AND ${UNLOCKED}
           RETURNING *`,
        )
        .get({ messageId, now, lockedUntil });
      return row ? toReply(row) : null;
    },

    listDue: async (now, limit) =>
      this.db
        .prepare<[{ now: string; limit: number }], { message_id: string }>(
          `SELECT message_id FROM customer_replies
           WHERE forward_state = 'due' AND ${UNLOCKED}
             AND (next_attempt_at IS NULL OR next_attempt_at <= @now)
           ORDER BY received_at LIMIT @limit`,
        )
        .all({ now, limit })
        .map((row) => row.message_id),

    recordForward: async (messageId, input) => {
      const result = this.db
        .prepare<[string, string | null, string]>(
          `UPDATE customer_replies
           SET forward_state = ?, next_attempt_at = ?, attempts = attempts + 1, locked_until = NULL
           WHERE message_id = ?`,
        )
        .run(input.state, input.state === 'due' ? input.nextAttemptAt : null, messageId);
      if (result.changes === 0) throw new Error(`Unknown reply: ${messageId}`);
    },
  };

  private findRecovery(recoveryId: string): CallRecovery | null {
    const row = this.db
      .prepare<[string], RecoveryRow>('SELECT * FROM call_recoveries WHERE recovery_id = ?')
      .get(recoveryId);
    return row ? toRecovery(row) : null;
  }

  private requireRecovery(recoveryId: string): void {
    if (!this.findRecovery(recoveryId)) throw new Error(`Unknown recovery id: ${recoveryId}`);
  }

  /** Read model for the report script: recoveries with the number to call. */
  listWithPhone(since: string): Array<CallRecovery & { phone: string; name: string | null }> {
    return this.db
      .prepare<[string], RecoveryRow & { phone: string; name: string | null }>(
        `SELECT r.*, c.phone, c.name FROM call_recoveries r
         JOIN customers c ON c.id = r.customer_id
         WHERE r.created_at >= ? ORDER BY r.created_at`,
      )
      .all(since)
      .map((row) => ({ ...toRecovery(row), phone: row.phone, name: row.name }));
  }

  /** Read model for the simulation script and tests — not part of the port. */
  listRecoveries(): CallRecovery[] {
    const rows = this.db
      .prepare<[], RecoveryRow>('SELECT * FROM call_recoveries ORDER BY created_at')
      .all();
    return rows.map(toRecovery);
  }

  /** Read model for the report script and tests. */
  listReplies(): CustomerReply[] {
    return this.db
      .prepare<[], ReplyRow>('SELECT * FROM customer_replies ORDER BY received_at')
      .all()
      .map(toReply);
  }

  close(): void {
    this.db.close();
  }
}

/**
 * Persistence port.
 *
 * Async by design even though the SQLite default is synchronous underneath:
 * a later Airtable/Postgres adapter is unavoidably async, and changing the
 * signature then would force a change in core/ — exactly what the architecture
 * rule forbids. The cost today is a handful of awaits.
 */

import type { ConsentChange, ContactConsent } from '../../core/consent.js';
import type { DeliveryReport, DeliveryTransition } from '../../core/delivery.js';
import type { CallRecovery, Customer, CustomerReply, FailureCode, RecoveryReason } from '../../core/types.js';

export type UpsertCustomerInput = {
  /** E.164, already normalized by the core. */
  phone: string;
  name?: string | null;
};

export type CreateRecoveryInput = {
  recoveryId: string;
  customerId: string;
  callId: string;
  reason: RecoveryReason;
  /** JSON string of the raw partial order, or null. */
  partialOrder: string | null;
  createdAt: string;
  callEndedAt: string;
  /** The creator starts sending right away, so the row is born leased. */
  lockedUntil: string;
};

/**
 * Insert result.
 *
 * A duplicate `callId` is an expected outcome (provider retries), not an error,
 * so it is modelled as data. Returning the existing row lets the service decide
 * whether the earlier attempt still owes the customer a message.
 */
export type CreateRecoveryResult =
  | { created: true; recovery: CallRecovery }
  | { created: false; existing: CallRecovery };

/**
 * Thrown when the generated `recoveryId` already exists. Distinct from a
 * duplicate callId: the caller should generate a new id and retry.
 */
export class RecoveryIdConflictError extends Error {
  constructor(public readonly recoveryId: string) {
    super(`Recovery id already in use: ${recoveryId}`);
    this.name = 'RecoveryIdConflictError';
  }
}

export interface CustomerRepo {
  /** Creates the customer, or returns the existing one for that phone number. */
  upsertByPhone(input: UpsertCustomerInput): Promise<Customer>;
  findById(id: string): Promise<Customer | null>;
  findByPhone(phone: string): Promise<Customer | null>;
}

export interface CallRecoveryRepo {
  findByCallId(callId: string): Promise<CallRecovery | null>;
  /** Skips repeat calls: the customer only knows the reference we sent them. */
  findLatestByPhone(phone: string): Promise<CallRecovery | null>;
  /**
   * The latest recovery whose message this customer got at or after `since`.
   * One that turned out undeliverable does not count.
   */
  findMessagedSince(customerId: string, since: string): Promise<CallRecovery | null>;
  /** @throws {RecoveryIdConflictError} when recoveryId is taken. */
  create(input: CreateRecoveryInput): Promise<CreateRecoveryResult>;
  /**
   * Takes the lease on a recovery that still owes someone a message. Must be
   * atomic: of two concurrent callers exactly one gets the row, the other null.
   * This is what keeps a webhook replay and the background retry from sending
   * the same message twice.
   */
  claim(recoveryId: string, input: { now: string; lockedUntil: string }): Promise<CallRecovery | null>;
  /** Ids of unleased recoveries whose next attempt is due, oldest first. */
  listDue(now: string, limit: number): Promise<string[]>;
  /**
   * The provider accepted the customer message. No effect on a recovery that is
   * no longer pending: a failure report can overtake the send call itself.
   */
  markNotified(recoveryId: string, notifiedAt: string): Promise<void>;
  /**
   * Settles a pending recovery without messaging the customer and makes the
   * owner alert due, in one step — it is the only trace the call leaves.
   */
  markRepeat(
    recoveryId: string,
    input: { repeatOf: string; lockedUntil: string },
  ): Promise<void>;
  /** Temporary failure: stays pending, releases the lease. */
  recordAttemptFailure(
    recoveryId: string,
    input: { failureCode: FailureCode; nextAttemptAt: string },
  ): Promise<void>;
  /**
   * Ends a recovery without having reached the customer and makes the owner
   * alert due, in one step — a crash in between must not lose the alert.
   * `notifiedAt` is left alone: nobody was notified, and the timestamp must not
   * claim otherwise.
   */
  markUndeliverable(
    recoveryId: string,
    input: { failureCode: FailureCode; lockedUntil: string },
  ): Promise<void>;
  /** Releases the lease. `nextAttemptAt` set means the alert stays due. */
  recordOwnerAlert(
    recoveryId: string,
    input: { state: 'sent' | 'failed' } | { state: 'due'; nextAttemptAt: string },
  ): Promise<void>;
  /** The customer answered. Whatever message was still pending is now moot. */
  markResumed(recoveryId: string): Promise<void>;
  /**
   * Applies `applyDeliveryReport` atomically.
   * Null transition: stale report. Null result: unknown recovery.
   */
  applyDelivery(
    recoveryId: string,
    report: DeliveryReport,
  ): Promise<{ transition: DeliveryTransition | null } | null>;
}

export interface ReplyRepo {
  /** False when a reply with this messageId is already stored. */
  create(reply: CustomerReply): Promise<boolean>;
  /** Atomic, like CallRecoveryRepo.claim. */
  claim(messageId: string, input: { now: string; lockedUntil: string }): Promise<CustomerReply | null>;
  listDue(now: string, limit: number): Promise<string[]>;
  /** Counts the attempt and releases the lease. */
  recordForward(
    messageId: string,
    input: { state: 'sent' | 'failed' } | { state: 'due'; nextAttemptAt: string },
  ): Promise<void>;
}

export interface ConsentRepo {
  find(phone: string): Promise<ContactConsent | null>;
  /** Applies `applyConsentChange` atomically. False when it had no effect. */
  apply(change: ConsentChange): Promise<boolean>;
}

export interface PersistencePort {
  customers: CustomerRepo;
  recoveries: CallRecoveryRepo;
  replies: ReplyRepo;
  consents: ConsentRepo;
  /**
   * Deletes calls, replies, customers and spoken consents from before `cutoff`.
   * Keeps what is still being worked on, every STOP, and consents the owner
   * entered by hand, because those are the only proof of a signed form.
   */
  purge(cutoff: string): Promise<PurgeResult>;
}

export type PurgeResult = {
  recoveries: number;
  replies: number;
  customers: number;
  consents: number;
};

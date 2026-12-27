/**
 * In-memory persistence adapter.
 *
 * Used by the unit tests and by the local simulation script. It implements the
 * same port as the SQLite adapter and mirrors its constraint behaviour (unique
 * phone, unique callId, unique recoveryId) so a test passing here means the
 * service is using the port correctly, not just this fake.
 */

import { randomUUID } from 'node:crypto';

import { applyConsentChange, type ContactConsent } from '../../core/consent.js';
import { applyDeliveryReport } from '../../core/delivery.js';
import type { CallRecovery, Customer, CustomerReply } from '../../core/types.js';
import {
  RecoveryIdConflictError,
  type CallRecoveryRepo,
  type CreateRecoveryInput,
  type CreateRecoveryResult,
  type CustomerRepo,
  type ConsentRepo,
  type PersistencePort,
  type PurgeResult,
  type ReplyRepo,
  type UpsertCustomerInput,
} from './persistence-port.js';

export class InMemoryPersistence implements PersistencePort {
  private readonly customersByPhone = new Map<string, Customer>();
  private readonly recoveriesById = new Map<string, CallRecovery>();
  private readonly repliesById = new Map<string, CustomerReply>();
  private readonly consentsByPhone = new Map<string, ContactConsent>();
  private readonly recoveryIdByCallId = new Map<string, string>();

  constructor(private readonly now: () => string = () => new Date().toISOString()) {}

  readonly customers: CustomerRepo = {
    upsertByPhone: async (input: UpsertCustomerInput): Promise<Customer> => {
      const existing = this.customersByPhone.get(input.phone);
      const name = input.name?.trim() ? input.name.trim() : null;

      if (existing) {
        // Latest known name wins; never overwrite a known name with null.
        const updated: Customer = { ...existing, name: name ?? existing.name };
        this.customersByPhone.set(input.phone, updated);
        return { ...updated };
      }

      const created: Customer = {
        id: randomUUID(),
        phone: input.phone,
        name,
        createdAt: this.now(),
      };
      this.customersByPhone.set(input.phone, created);
      return { ...created };
    },

    findById: async (id: string): Promise<Customer | null> => {
      const customer = [...this.customersByPhone.values()].find((entry) => entry.id === id);
      return customer ? { ...customer } : null;
    },

    findByPhone: async (phone: string): Promise<Customer | null> => {
      const customer = this.customersByPhone.get(phone);
      return customer ? { ...customer } : null;
    },
  };

  readonly recoveries: CallRecoveryRepo = {
    findByCallId: async (callId: string): Promise<CallRecovery | null> => {
      const recoveryId = this.recoveryIdByCallId.get(callId);
      if (!recoveryId) return null;
      const recovery = this.recoveriesById.get(recoveryId);
      return recovery ? { ...recovery } : null;
    },

    findLatestByPhone: async (phone) => {
      const customerId = this.customersByPhone.get(phone)?.id;
      const latest = [...this.recoveriesById.values()]
        .filter((recovery) => recovery.customerId === customerId && recovery.repeatOf === null)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .at(-1);
      return latest ? { ...latest } : null;
    },

    findMessagedSince: async (customerId, since) => {
      const latest = [...this.recoveriesById.values()]
        .filter(
          (recovery) =>
            recovery.customerId === customerId &&
            (recovery.status === 'notified' || recovery.status === 'resumed') &&
            recovery.notifiedAt !== null &&
            recovery.notifiedAt >= since,
        )
        .sort((a, b) => (a.notifiedAt ?? '').localeCompare(b.notifiedAt ?? ''))
        .at(-1);
      return latest ? { ...latest } : null;
    },

    create: async (input: CreateRecoveryInput): Promise<CreateRecoveryResult> => {
      const existingId = this.recoveryIdByCallId.get(input.callId);
      if (existingId) {
        const existing = this.recoveriesById.get(existingId);
        if (existing) return { created: false, existing: { ...existing } };
      }

      if (this.recoveriesById.has(input.recoveryId)) {
        throw new RecoveryIdConflictError(input.recoveryId);
      }

      const recovery: CallRecovery = {
        recoveryId: input.recoveryId,
        customerId: input.customerId,
        callId: input.callId,
        reason: input.reason,
        status: 'pending',
        partialOrder: input.partialOrder,
        createdAt: input.createdAt,
        notifiedAt: null,
        callEndedAt: input.callEndedAt,
        failureCode: null,
        attempts: 0,
        nextAttemptAt: null,
        lockedUntil: input.lockedUntil,
        ownerAlert: null,
        deliveryStatus: null,
        deliveryUpdatedAt: null,
        repeatOf: null,
      };

      this.recoveriesById.set(recovery.recoveryId, recovery);
      this.recoveryIdByCallId.set(recovery.callId, recovery.recoveryId);
      return { created: true, recovery: { ...recovery } };
    },

    claim: async (recoveryId, { now, lockedUntil }) => {
      const recovery = this.recoveriesById.get(recoveryId);
      if (!recovery || !owesMessage(recovery) || isLocked(recovery, now)) return null;
      return { ...this.update(recoveryId, { lockedUntil }) };
    },

    listDue: async (now, limit) =>
      [...this.recoveriesById.values()]
        .filter(
          (recovery) =>
            owesMessage(recovery) &&
            !isLocked(recovery, now) &&
            (recovery.nextAttemptAt === null || recovery.nextAttemptAt <= now),
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .slice(0, limit)
        .map((recovery) => recovery.recoveryId),

    markNotified: async (recoveryId, notifiedAt) => {
      const recovery = this.require(recoveryId);
      if (recovery.status !== 'pending') return;
      this.update(recoveryId, {
        status: 'notified',
        notifiedAt,
        attempts: recovery.attempts + 1,
        failureCode: null,
        nextAttemptAt: null,
        lockedUntil: null,
      });
    },

    markRepeat: async (recoveryId, { repeatOf, lockedUntil }) => {
      this.update(recoveryId, {
        status: 'notified',
        repeatOf,
        failureCode: null,
        ownerAlert: 'due',
        nextAttemptAt: null,
        lockedUntil,
      });
    },

    recordAttemptFailure: async (recoveryId, { failureCode, nextAttemptAt }) => {
      const recovery = this.require(recoveryId);
      if (recovery.status !== 'pending') return;
      this.update(recoveryId, {
        attempts: recovery.attempts + 1,
        failureCode,
        nextAttemptAt,
        lockedUntil: null,
      });
    },

    markUndeliverable: async (recoveryId, { failureCode, lockedUntil }) => {
      this.update(recoveryId, {
        status: 'closed',
        failureCode,
        ownerAlert: 'due',
        nextAttemptAt: null,
        lockedUntil,
      });
    },

    recordOwnerAlert: async (recoveryId, input) => {
      this.update(recoveryId, {
        ownerAlert: input.state,
        nextAttemptAt: input.state === 'due' ? input.nextAttemptAt : null,
        lockedUntil: null,
      });
    },

    markResumed: async (recoveryId) => {
      const { status } = this.require(recoveryId);
      if (status !== 'pending' && status !== 'notified') return;
      this.update(recoveryId, { status: 'resumed', nextAttemptAt: null, lockedUntil: null });
    },

    applyDelivery: async (recoveryId, report) => {
      const recovery = this.recoveriesById.get(recoveryId);
      if (!recovery) return null;
      const transition = applyDeliveryReport(recovery, report);
      if (transition) this.update(recoveryId, transition.recovery);
      return { transition };
    },
  };

  readonly replies: ReplyRepo = {
    create: async (reply) => {
      if (this.repliesById.has(reply.messageId)) return false;
      this.repliesById.set(reply.messageId, { ...reply });
      return true;
    },

    claim: async (messageId, { now, lockedUntil }) => {
      const reply = this.repliesById.get(messageId);
      if (!reply || reply.forwardState !== 'due' || isLocked(reply, now)) return null;
      const claimed = { ...reply, lockedUntil };
      this.repliesById.set(messageId, claimed);
      return { ...claimed };
    },

    listDue: async (now, limit) =>
      [...this.repliesById.values()]
        .filter(
          (reply) =>
            reply.forwardState === 'due' &&
            !isLocked(reply, now) &&
            (reply.nextAttemptAt === null || reply.nextAttemptAt <= now),
        )
        .slice(0, limit)
        .map((reply) => reply.messageId),

    recordForward: async (messageId, input) => {
      const reply = this.repliesById.get(messageId);
      if (!reply) throw new Error(`Unknown reply: ${messageId}`);
      this.repliesById.set(messageId, {
        ...reply,
        forwardState: input.state,
        attempts: reply.attempts + 1,
        nextAttemptAt: input.state === 'due' ? input.nextAttemptAt : null,
        lockedUntil: null,
      });
    },
  };

  readonly consents: ConsentRepo = {
    find: async (phone) => {
      const consent = this.consentsByPhone.get(phone);
      return consent ? { ...consent } : null;
    },

    apply: async (change) => {
      const next = applyConsentChange(this.consentsByPhone.get(change.phone) ?? null, change);
      if (next) this.consentsByPhone.set(change.phone, next);
      return next !== null;
    },
  };

  async purge(cutoff: string): Promise<PurgeResult> {
    const result: PurgeResult = { recoveries: 0, replies: 0, customers: 0, consents: 0 };

    for (const [id, reply] of this.repliesById) {
      if (reply.receivedAt >= cutoff || reply.forwardState === 'due') continue;
      this.repliesById.delete(id);
      result.replies += 1;
    }

    const all = this.listRecoveries();
    for (const recovery of all) {
      const isQuoted = all.some(
        (other) => other.repeatOf === recovery.recoveryId && !isPurgeable(other, cutoff),
      );
      if (!isPurgeable(recovery, cutoff) || isQuoted) continue;
      this.recoveriesById.delete(recovery.recoveryId);
      this.recoveryIdByCallId.delete(recovery.callId);
      for (const [id, reply] of this.repliesById) {
        if (reply.recoveryId === recovery.recoveryId) {
          this.repliesById.set(id, { ...reply, recoveryId: null });
        }
      }
      result.recoveries += 1;
    }

    const remaining = new Set(this.listRecoveries().map((recovery) => recovery.customerId));
    for (const [phone, customer] of this.customersByPhone) {
      if (customer.createdAt >= cutoff || remaining.has(customer.id)) continue;
      this.customersByPhone.delete(phone);
      result.customers += 1;
    }

    for (const [phone, consent] of this.consentsByPhone) {
      if (consent.changedAt >= cutoff || consent.state === 'withdrawn') continue;
      if (consent.source === 'manual') continue;
      this.consentsByPhone.delete(phone);
      result.consents += 1;
    }
    return result;
  }

  private require(recoveryId: string): CallRecovery {
    const recovery = this.recoveriesById.get(recoveryId);
    if (!recovery) throw new Error(`Unknown recovery id: ${recoveryId}`);
    return recovery;
  }

  private update(recoveryId: string, changes: Partial<CallRecovery>): CallRecovery {
    const updated = { ...this.require(recoveryId), ...changes };
    this.recoveriesById.set(recoveryId, updated);
    return updated;
  }

  /** Test/debug helper — not part of the port. */
  listRecoveries(): CallRecovery[] {
    return [...this.recoveriesById.values()].map((recovery) => ({ ...recovery }));
  }

  /** Test/debug helper — not part of the port. */
  listReplies(): CustomerReply[] {
    return [...this.repliesById.values()].map((reply) => ({ ...reply }));
  }

  /** Test/debug helper — not part of the port. */
  listCustomers(): Customer[] {
    return [...this.customersByPhone.values()].map((customer) => ({ ...customer }));
  }
}

function isPurgeable(recovery: CallRecovery, cutoff: string): boolean {
  return recovery.createdAt < cutoff && !owesMessage(recovery);
}

function owesMessage(recovery: CallRecovery): boolean {
  return recovery.status === 'pending' || recovery.ownerAlert === 'due';
}

function isLocked(row: { lockedUntil: string | null }, now: string): boolean {
  return row.lockedUntil !== null && row.lockedUntil > now;
}

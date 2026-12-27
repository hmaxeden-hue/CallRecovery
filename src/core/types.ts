/**
 * Domain types for the missed-call recovery loop.
 *
 * This file is the contract between the core decision logic and every adapter.
 * It must stay free of any transport, storage or vendor concern.
 */

import type { ContactBlock } from './consent.js';
import type { MessagingFailureCode } from '../interfaces/messaging/messaging-port.js';

/** Why a customer got no message: it failed, or it was never allowed. */
export type FailureCode = MessagingFailureCode | ContactBlock;

/**
 * Normalized end-of-call event. Every intake adapter (Vapi webhook today,
 * anything else later) maps its raw payload onto exactly this shape.
 */
export type IncomingCallEvent = {
  /** Provider call id — the idempotency key against webhook retries. */
  callId: string;
  /** Caller number, expected in E.164 (e.g. "+41791234567"). */
  fromPhone: string;
  /** Number that was dialed. */
  toPhone: string;
  /** ISO timestamp. */
  startedAt: string;
  /** ISO timestamp. */
  endedAt: string;
  /** Provider-specific, e.g. "customer-hung-up" | "no-answer" | "voicemail". */
  endedReason: string;
  /** Did the voice agent close a complete order? */
  orderCompleted: boolean;
  /** Caller name, if the agent captured one. */
  callerName?: string;
  /**
   * The caller's answer when the agent asked whether we may write to them.
   * Absent when they were not asked or did not answer.
   */
  whatsappConsent?: 'yes' | 'no';
  /** Partially captured order data. Stored raw, never interpreted in phase 1. */
  partialOrder?: unknown;
};

export type RecoveryReason = 'missed_call' | 'incomplete_order';

export type RecoveryStatus = 'pending' | 'notified' | 'resumed' | 'closed';

/** What the provider last reported about the customer message. */
export type DeliveryStatus = 'sent' | 'delivered' | 'read' | 'failed';

/** Progress of the "please call back" alert. `failed` means we gave up. */
export type OwnerAlertState = 'due' | 'sent' | 'failed';

export type SkipReason = 'order_completed' | 'unusable_phone';

/**
 * Outcome of the pure decision step: does this call need a recovery, and why?
 *
 * The recover branch carries the normalized phone number so that the number we
 * validated is provably the number we persist and message.
 */
export type RecoveryDecision =
  | { action: 'skip'; skipReason: SkipReason }
  | { action: 'recover'; reason: RecoveryReason; phone: string };

export type Customer = {
  id: string;
  /** E.164 */
  phone: string;
  name: string | null;
  createdAt: string;
};

export type CallRecovery = {
  /** Short, human-readable reference, e.g. "R-7F3K". */
  recoveryId: string;
  customerId: string;
  callId: string;
  reason: RecoveryReason;
  status: RecoveryStatus;
  /** JSON string of the raw partial order, or null. */
  partialOrder: string | null;
  createdAt: string;
  /** When the provider accepted the customer message — not when it arrived. */
  notifiedAt: string | null;
  /** ISO timestamp of the call. Null for rows from before this was stored. */
  callEndedAt: string | null;
  /** Why the most recent customer message failed, or null. */
  failureCode: FailureCode | null;
  /** Customer send attempts so far. */
  attempts: number;
  /** Earliest time the background retry may pick this up. Null means now. */
  nextAttemptAt: string | null;
  /** Someone is working on this row until then. */
  lockedUntil: string | null;
  /** Null when the owner never needed a call-back alert. */
  ownerAlert: OwnerAlertState | null;
  /** Null until the first delivery report. */
  deliveryStatus: DeliveryStatus | null;
  deliveryUpdatedAt: string | null;
  /**
   * Set when the caller had just been messaged about an earlier call: the
   * reference that message quoted. The customer hears nothing new, the owner
   * does. `status` is "notified" because nothing is owed to the customer, and
   * `notifiedAt` stays null because this call produced no message.
   */
  repeatOf: string | null;
};

/**
 * Result of handling one incoming call event.
 *
 * `send_failed` is deliberately a returned value and not an exception: the HTTP
 * adapter turns it into a 5xx so the provider retries, while a local simulation
 * script can just print it.
 */
export type HandleResult =
  | { outcome: 'skipped'; decision: RecoveryDecision }
  | { outcome: 'duplicate'; recoveryId: string; status: RecoveryStatus }
  /** Another delivery of the same call is being processed right now. */
  | { outcome: 'in_progress'; recoveryId: string }
  | {
      outcome: 'notified';
      recoveryId: string;
      reason: RecoveryReason;
      /** True when this was a retry of a recovery left in `pending`. */
      retriedPending: boolean;
      /** False when the customer was reached but the owner notification failed. */
      ownerNotified: boolean;
    }
  /** We may not message this customer; the owner was asked to call back. */
  | { outcome: 'owner_only'; recoveryId: string; block: ContactBlock; ownerNotified: boolean }
  /** Called again shortly after our message; only the owner was told. */
  | { outcome: 'repeat_call'; recoveryId: string; repeatOf: string; ownerNotified: boolean }
  /** Temporary failure: the recovery stays `pending` and `retryDue()` finishes it. */
  | { outcome: 'send_failed'; recoveryId: string; error: string }
  /**
   * Permanent failure: this customer cannot be reached on WhatsApp at all.
   * Retrying is pointless, so the recovery is closed and the owner is asked to
   * call back by hand.
   */
  | {
      outcome: 'send_rejected';
      recoveryId: string;
      code: MessagingFailureCode;
      /** False when even the fallback notification to the owner failed. */
      ownerNotified: boolean;
      error: string;
    };

/** A WhatsApp message a customer sent us. */
export type CustomerReply = {
  /** Provider message id — the idempotency key. */
  messageId: string;
  /** E.164 */
  phone: string;
  /** The customer's latest recovery, or null for someone we never wrote to. */
  recoveryId: string | null;
  text: string;
  mediaCount: number;
  receivedAt: string;
  /** Has the owner got it? `failed` means we gave up. */
  forwardState: 'due' | 'sent' | 'failed';
  attempts: number;
  nextAttemptAt: string | null;
  lockedUntil: string | null;
};

/** Result of processing one asynchronous delivery report. */
export type DeliveryReportResult =
  | { outcome: 'recorded'; status: DeliveryStatus }
  /** The message failed after the provider had accepted it. */
  | { outcome: 'undeliverable'; code: FailureCode; ownerNotified: boolean }
  /** A repeat, or older than what we already know. */
  | { outcome: 'stale' }
  | { outcome: 'unknown_recovery' };

/** Injected clock. Returns an ISO timestamp. */
export type Clock = () => string;

/** Injected id factory. Returns a fresh recovery id such as "R-7F3K". */
export type RecoveryIdFactory = () => string;

/** Minimal logging port so core never reaches for console directly. */
export type Logger = {
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>): void;
};

export const silentLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

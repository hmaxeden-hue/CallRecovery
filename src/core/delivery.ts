/**
 * Pure rules for what happens after the first send attempt: how long to wait
 * before trying again, when to give up, and how an asynchronous delivery
 * report changes a recovery.
 */

import type { MessagingFailureCode } from '../interfaces/messaging/messaging-port.js';
import type { CallRecovery, DeliveryStatus } from './types.js';

const MINUTE_MS = 60_000;

/**
 * How long one worker may hold a recovery while it talks to the provider.
 * Longer than the slowest possible send (three 10 s timeouts plus backoff), so
 * a lease only expires when the process holding it died.
 */
export const LEASE_MS = 2 * MINUTE_MS;

/**
 * After this long we stop messaging the customer and ask the owner to call
 * back. "We just missed your call" is helpful within the hour and strange the
 * next morning.
 */
export const MAX_CUSTOMER_MESSAGE_AGE_MS = 120 * MINUTE_MS;

/** The owner alert is the last safety net, so it is retried much longer. */
export const OWNER_ALERT_RETRY_MS = 15 * MINUTE_MS;
export const MAX_OWNER_ALERT_AGE_MS = 24 * 60 * MINUTE_MS;

const MAX_RETRY_DELAY_MS = 15 * MINUTE_MS;

/** 1, 2, 4, 8, 15, 15, … minutes after the n-th failed attempt. */
export function retryDelayMs(failedAttempts: number): number {
  return Math.min(MINUTE_MS * 2 ** Math.max(0, failedAttempts - 1), MAX_RETRY_DELAY_MS);
}

export function addMs(iso: string, ms: number): string {
  return new Date(new Date(iso).getTime() + ms).toISOString();
}

export function isOlderThan(createdAt: string, now: string, ms: number): boolean {
  return new Date(now).getTime() - new Date(createdAt).getTime() >= ms;
}

/**
 * Providers do not guarantee the order of delivery reports, so a report only
 * counts when it outranks what we already know. `failed` ranks below
 * `delivered`: if any copy of the message arrived, the customer was reached.
 */
const DELIVERY_RANK: Record<DeliveryStatus, number> = {
  sent: 1,
  failed: 2,
  delivered: 3,
  read: 4,
};

export type DeliveryReport = {
  status: DeliveryStatus;
  /** Set when status is "failed". */
  failureCode: MessagingFailureCode | null;
  at: string;
};

export type DeliveryTransition = {
  recovery: CallRecovery;
  /** True when this report turned the recovery into one the owner must handle. */
  becameUndeliverable: boolean;
};

/** Applies a report, or returns null when it is a repeat or out of date. */
export function applyDeliveryReport(
  recovery: CallRecovery,
  report: DeliveryReport,
): DeliveryTransition | null {
  const known = recovery.deliveryStatus === null ? 0 : DELIVERY_RANK[recovery.deliveryStatus];
  if (DELIVERY_RANK[report.status] <= known) return null;

  const updated: CallRecovery = {
    ...recovery,
    deliveryStatus: report.status,
    deliveryUpdatedAt: report.at,
  };

  // Only open recoveries can fail: a closed one already has its alert, and a
  // resumed one proves the customer is talking to us.
  const isOpen = recovery.status === 'pending' || recovery.status === 'notified';
  if (report.status !== 'failed' || !isOpen) {
    return { recovery: updated, becameUndeliverable: false };
  }

  return {
    recovery: {
      ...updated,
      status: 'closed',
      failureCode: report.failureCode ?? 'unknown',
      ownerAlert: 'due',
      nextAttemptAt: null,
      lockedUntil: addMs(report.at, LEASE_MS),
    },
    becameUndeliverable: true,
  };
}

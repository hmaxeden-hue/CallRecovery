/**
 * The recovery decision logic and the orchestration around it.
 *
 * Two layers on purpose:
 *
 *  - `decide()` is pure. Given one call event it answers "does this need a
 *    recovery, and why?" — no I/O, no knowledge of what happened before.
 *  - `RecoveryService.handle()` orchestrates decide -> persist -> notify. It
 *    can only be idempotent because it sees repository state, which is exactly
 *    why that concern lives here and not in `decide()`.
 *
 * Only ports are imported. No SQL, no HTTP, no fetch.
 */

import {
  customerMessage,
  customerTemplate,
  ownerMessage,
  ownerTemplate,
  ownerUndeliverableMessage,
  ownerUndeliverableTemplate,
  type MessageTemplate,
  type OwnerMessageContext,
} from './messages.js';
import { contactBlock, type ContactBlock, type ContactRules } from './consent.js';
import {
  LEASE_MS,
  MAX_CUSTOMER_MESSAGE_AGE_MS,
  MAX_OWNER_ALERT_AGE_MS,
  OWNER_ALERT_RETRY_MS,
  addMs,
  isOlderThan,
  retryDelayMs,
} from './delivery.js';
import { normalizePhone } from './phone.js';
import {
  RecoveryIdConflictError,
  type PersistencePort,
} from '../interfaces/persistence/persistence-port.js';
import {
  classifyMessagingError,
  type MessagingAdapter,
} from '../interfaces/messaging/messaging-port.js';
import {
  silentLogger,
  type CallRecovery,
  type Clock,
  type Customer,
  type DeliveryReportResult,
  type DeliveryStatus,
  type FailureCode,
  type HandleResult,
  type IncomingCallEvent,
  type Logger,
  type RecoveryDecision,
  type RecoveryIdFactory,
  type RecoveryReason,
} from './types.js';

/** How many fresh ids we try before giving up on a colliding recovery id. */
const MAX_RECOVERY_ID_ATTEMPTS = 5;

/** Upper bound per retry run, so one run after a long outage stays short. */
const RETRY_BATCH_SIZE = 20;

/**
 * Is there partial order data worth calling "incomplete order"?
 *
 * Empty containers count as absent: an agent that captured nothing hands back
 * `{}` or `[]` just as often as it hands back nothing at all, and telling a
 * customer their order is "not yet complete" when we hold zero items reads as
 * a mistake on our side.
 */
export function hasPartialOrder(partialOrder: unknown): boolean {
  if (partialOrder === undefined || partialOrder === null) return false;
  if (typeof partialOrder === 'string') return partialOrder.trim() !== '';
  if (typeof partialOrder === 'object') return Object.values(partialOrder).some(hasContent);
  return true;
}

/**
 * Inside a container, `false` and `0` count as absent too: an extraction schema
 * fills unmentioned fields with exactly those defaults, so
 * `{ items: [], express: false }` is what "captured nothing" looks like.
 */
function hasContent(value: unknown): boolean {
  return value !== false && value !== 0 && hasPartialOrder(value);
}

/** Named so the heuristic can be changed and tested in one place. */
export function deriveReason(event: IncomingCallEvent): RecoveryReason {
  return hasPartialOrder(event.partialOrder) ? 'incomplete_order' : 'missed_call';
}

/**
 * Pure decision step: recovery-worthy calls are those that ended without a
 * completed order and left us a number we can actually reach.
 */
export function decide(event: IncomingCallEvent): RecoveryDecision {
  if (event.orderCompleted) {
    return { action: 'skip', skipReason: 'order_completed' };
  }

  const phone = normalizePhone(event.fromPhone);
  if (phone === null) {
    return { action: 'skip', skipReason: 'unusable_phone' };
  }

  return { action: 'recover', reason: deriveReason(event), phone };
}

export type RecoveryServiceDeps = {
  persistence: PersistencePort;
  messaging: MessagingAdapter;
  now: Clock;
  generateRecoveryId: RecoveryIdFactory;
  /** Where owner notifications go, in E.164. */
  ownerPhone: string;
  /** IANA time zone used to render times for the owner. */
  timeZone: string;
  /**
   * A caller who was messaged less than this ago gets no second message.
   * 0 turns the cooldown off.
   */
  customerCooldownMs: number;
  /** Introduces us to the customer. */
  businessName: string;
  contactRules: ContactRules;
  logger?: Logger;
};

export class RecoveryService {
  private readonly deps: RecoveryServiceDeps;
  private readonly logger: Logger;

  constructor(deps: RecoveryServiceDeps) {
    this.deps = deps;
    this.logger = deps.logger ?? silentLogger;
  }

  async handle(event: IncomingCallEvent): Promise<HandleResult> {
    await this.recordSpokenConsent(event);
    const decision = decide(event);

    if (decision.action === 'skip') {
      this.logger.info('call skipped', {
        callId: event.callId,
        skipReason: decision.skipReason,
      });
      return { outcome: 'skipped', decision };
    }

    const customer = await this.deps.persistence.customers.upsertByPhone({
      phone: decision.phone,
      name: event.callerName ?? null,
    });

    const { recovery, isNew } = await this.createOrLoadRecovery(event, decision, customer.id);
    if (isNew) return this.notify(recovery, customer, false);

    // Idempotency: a recovery that already reached the customer is done. One
    // still sitting in `pending` means the previous attempt failed before the
    // message went out, so a provider retry is our chance to finish the job.
    if (recovery.status !== 'pending') {
      this.logger.info('duplicate call event ignored', {
        callId: event.callId,
        recoveryId: recovery.recoveryId,
        status: recovery.status,
      });
      return { outcome: 'duplicate', recoveryId: recovery.recoveryId, status: recovery.status };
    }

    // Pending can also mean "being sent this very moment", when the provider
    // repeats a webhook we are slow to answer. Only the lease holder may send.
    const claimed = await this.claim(recovery.recoveryId);
    if (claimed?.status !== 'pending') {
      return { outcome: 'in_progress', recoveryId: recovery.recoveryId };
    }
    return this.notify(claimed, customer, true);
  }

  /** Also for completed orders: whoever agreed today may be cut off tomorrow. */
  private async recordSpokenConsent(event: IncomingCallEvent): Promise<void> {
    const phone = normalizePhone(event.fromPhone);
    if (!event.whatsappConsent || phone === null) return;

    const applied = await this.deps.persistence.consents.apply({
      phone,
      state: event.whatsappConsent === 'yes' ? 'granted' : 'declined',
      source: 'call',
      reference: event.callId,
      changedAt: event.endedAt,
    });
    this.logger.info('spoken consent received', {
      callId: event.callId,
      answer: event.whatsappConsent,
      applied,
    });
  }

  /**
   * Finishes whatever is still owed: customer messages that failed temporarily
   * and owner alerts that did not get through. Meant to be called on a timer.
   *
   * Vapi sends the end-of-call report exactly once unless retries were switched
   * on explicitly, so without this a provider hiccup would lose the call.
   */
  async retryDue(): Promise<number> {
    const { recoveries, customers } = this.deps.persistence;
    const dueIds = await recoveries.listDue(this.deps.now(), RETRY_BATCH_SIZE);
    let processed = 0;

    for (const recoveryId of dueIds) {
      try {
        const recovery = await this.claim(recoveryId);
        if (!recovery) continue; // someone else got there first

        const customer = await customers.findById(recovery.customerId);
        if (!customer) throw new Error(`Customer ${recovery.customerId} not found`);

        if (recovery.status !== 'pending') {
          await this.alertOwner(recovery, customer);
        } else if (isOlderThan(recovery.createdAt, this.deps.now(), MAX_CUSTOMER_MESSAGE_AGE_MS)) {
          await this.closeAndAlertOwner(recovery, customer, recovery.failureCode ?? 'unknown');
        } else {
          await this.notify(recovery, customer, true);
        }
        processed += 1;
      } catch (error) {
        // One broken row must not block the ones behind it.
        this.logger.error('retry of recovery failed', { recoveryId, error: errorMessage(error) });
      }
    }

    return processed;
  }

  /**
   * Processes an asynchronous delivery report. Providers accept a message first
   * and find out later that the number has no WhatsApp, so for real customers
   * this — not the send call — is where most failures surface.
   */
  async recordDelivery(report: {
    recoveryId: string;
    channel: 'customer' | 'owner';
    status: DeliveryStatus;
    failureCode?: FailureCode;
  }): Promise<DeliveryReportResult> {
    const { recoveryId, channel, status } = report;
    const failureCode = status === 'failed' ? (report.failureCode ?? 'unknown') : null;

    if (channel === 'owner') {
      // Nobody is left to tell, and resending what the provider just rejected
      // would loop. The report script still lists the recovery.
      if (status === 'failed') {
        this.logger.error('owner message was not delivered', { recoveryId, code: failureCode });
      }
      return { outcome: 'recorded', status };
    }

    const result = await this.deps.persistence.recoveries.applyDelivery(recoveryId, {
      status,
      failureCode,
      at: this.deps.now(),
    });

    if (!result) return { outcome: 'unknown_recovery' };
    if (!result.transition) return { outcome: 'stale' };

    this.logger.info('delivery status recorded', { recoveryId, status, code: failureCode });

    const { recovery, becameUndeliverable } = result.transition;
    if (!becameUndeliverable) return { outcome: 'recorded', status };

    const customer = await this.deps.persistence.customers.findById(recovery.customerId);
    if (!customer) throw new Error(`Customer ${recovery.customerId} not found`);

    if (failureCode) await this.noteProviderOptOut(customer.phone, failureCode, recoveryId);

    return {
      outcome: 'undeliverable',
      code: recovery.failureCode ?? 'unknown',
      ownerNotified: await this.alertOwner(recovery, customer),
    };
  }

  /** WhatsApp has its own unsubscribe button, which we only learn of this way. */
  private async noteProviderOptOut(
    phone: string,
    code: FailureCode,
    recoveryId: string,
  ): Promise<void> {
    if (code !== 'recipient_opted_out') return;
    await this.deps.persistence.consents.apply({
      phone,
      state: 'withdrawn',
      source: 'provider',
      reference: recoveryId,
      changedAt: this.deps.now(),
    });
  }

  private claim(recoveryId: string): Promise<CallRecovery | null> {
    const now = this.deps.now();
    return this.deps.persistence.recoveries.claim(recoveryId, {
      now,
      lockedUntil: addMs(now, LEASE_MS),
    });
  }

  /** Sends the customer message, then the owner summary. Needs the lease. */
  private async notify(
    recovery: CallRecovery,
    customer: Customer,
    retriedPending: boolean,
  ): Promise<HandleResult> {
    const { recoveryId, callId, reason } = recovery;
    const customerContext = {
      reason,
      recoveryId,
      businessName: this.deps.businessName,
      at: recovery.callEndedAt ?? recovery.createdAt,
      timeZone: this.deps.timeZone,
    };

    // Right before sending, not on arrival: a STOP may come in between retries.
    const block = contactBlock(
      customer.phone,
      await this.deps.persistence.consents.find(customer.phone),
      this.deps.contactRules,
    );
    if (block) return this.settleOwnerOnly(recovery, customer, block);

    // Checked here rather than on arrival, so it also covers several calls that
    // piled up during an outage and are now sent one after the other.
    const earlier = await this.findRecentMessage(customer);
    if (earlier) return this.settleRepeatCall(recovery, customer, earlier.recoveryId);

    try {
      await this.deps.messaging.sendToCustomer({
        toPhone: customer.phone,
        body: customerMessage(customerContext),
        template: customerTemplate(customerContext),
        recoveryId,
      });
    } catch (error) {
      const message = errorMessage(error);
      const { retryable, code } = classifyMessagingError(error);

      this.logger.error('customer notification failed', {
        callId,
        recoveryId,
        code,
        retryable,
        error: message,
      });

      if (retryable) {
        // Stays `pending`; retryDue() or a provider retry picks it up again.
        await this.deps.persistence.recoveries.recordAttemptFailure(recoveryId, {
          failureCode: code,
          nextAttemptAt: addMs(this.deps.now(), retryDelayMs(recovery.attempts + 1)),
        });
        return { outcome: 'send_failed', recoveryId, error: message };
      }

      // Permanently unreachable — most often a number without WhatsApp. Nobody
      // will retry this, so a human has to take over, and can only do that if
      // they hear about it.
      await this.noteProviderOptOut(customer.phone, code, recoveryId);
      const ownerNotified = await this.closeAndAlertOwner(recovery, customer, code);
      return { outcome: 'send_rejected', recoveryId, code, ownerNotified, error: message };
    }

    // Recorded before the owner is told: a crash from here on must not make the
    // retry message the customer a second time.
    await this.deps.persistence.recoveries.markNotified(recoveryId, this.deps.now());

    // The customer message is the revenue-relevant one. A failing owner
    // notification is worth logging, never worth discarding a reached customer.
    const ownerContext = this.ownerContext(recovery, customer);

    let ownerNotified = true;
    try {
      await this.deps.messaging.sendToOwner({
        toPhone: this.deps.ownerPhone,
        body: ownerMessage(ownerContext),
        template: ownerTemplate(ownerContext),
        recoveryId,
      });
    } catch (error) {
      ownerNotified = false;
      this.logger.error('owner notification failed', {
        callId,
        recoveryId,
        error: errorMessage(error),
      });
    }

    this.logger.info('recovery notified', {
      callId,
      recoveryId,
      reason,
      retriedPending,
      ownerNotified,
    });

    return { outcome: 'notified', recoveryId, reason, retriedPending, ownerNotified };
  }

  private async settleOwnerOnly(
    recovery: CallRecovery,
    customer: Customer,
    block: ContactBlock,
  ): Promise<HandleResult> {
    const ownerNotified = await this.closeAndAlertOwner(recovery, customer, block);
    return { outcome: 'owner_only', recoveryId: recovery.recoveryId, block, ownerNotified };
  }

  private async findRecentMessage(customer: Customer): Promise<CallRecovery | null> {
    const { customerCooldownMs, now, persistence } = this.deps;
    if (customerCooldownMs <= 0) return null;
    return persistence.recoveries.findMessagedSince(customer.id, addMs(now(), -customerCooldownMs));
  }

  /**
   * People who reach nobody redial. A second identical WhatsApp annoys them and
   * costs the sender its quality rating, but the owner hears about every call:
   * someone calling twice is the one to call back first.
   */
  private async settleRepeatCall(
    recovery: CallRecovery,
    customer: Customer,
    repeatOf: string,
  ): Promise<HandleResult> {
    const { recoveryId, callId } = recovery;
    await this.deps.persistence.recoveries.markRepeat(recoveryId, {
      repeatOf,
      lockedUntil: addMs(this.deps.now(), LEASE_MS),
    });

    const ownerNotified = await this.alertOwner({ ...recovery, repeatOf }, customer);
    this.logger.info('repeat call, customer not messaged again', {
      callId,
      recoveryId,
      repeatOf,
      ownerNotified,
    });
    return { outcome: 'repeat_call', recoveryId, repeatOf, ownerNotified };
  }

  private ownerContext(recovery: CallRecovery, customer: Customer): OwnerMessageContext {
    return {
      phone: customer.phone,
      name: customer.name,
      reason: recovery.reason,
      // The reference the customer has in front of them.
      recoveryId: recovery.repeatOf ?? recovery.recoveryId,
      isRepeat: recovery.repeatOf !== null,
      at: recovery.callEndedAt ?? recovery.createdAt,
      timeZone: this.deps.timeZone,
    };
  }

  /**
   * Closes a recovery whose customer cannot or must not be messaged and tells
   * the owner to call back by hand.
   *
   * The recovery is closed rather than left pending: `pending` means "still
   * owes the customer a message", and this one never will.
   */
  private async closeAndAlertOwner(
    recovery: CallRecovery,
    customer: Customer,
    code: FailureCode,
  ): Promise<boolean> {
    await this.deps.persistence.recoveries.markUndeliverable(recovery.recoveryId, {
      failureCode: code,
      lockedUntil: addMs(this.deps.now(), LEASE_MS),
    });

    const ownerNotified = await this.alertOwner({ ...recovery, failureCode: code }, customer);

    this.logger.info('recovery closed, owner asked to call back', {
      callId: recovery.callId,
      recoveryId: recovery.recoveryId,
      code,
      ownerNotified,
    });

    return ownerNotified;
  }

  /**
   * Tells the owner about a call the customer got no message for: either it was
   * undeliverable, or they are calling again. An uninformed owner would mean a
   * lost call, the one outcome this system exists to prevent, so a failed alert
   * stays due and is retried — whatever the reason: expired credentials are "permanent"
   * for the provider, but fixed by the owner an hour later.
   */
  private async alertOwner(recovery: CallRecovery, customer: Customer): Promise<boolean> {
    const { recoveryId } = recovery;
    const content = this.alertContent(recovery, customer);

    try {
      await this.deps.messaging.sendToOwner({
        toPhone: this.deps.ownerPhone,
        ...content,
        recoveryId,
      });
    } catch (error) {
      const now = this.deps.now();
      const givingUp = isOlderThan(recovery.createdAt, now, MAX_OWNER_ALERT_AGE_MS);

      this.logger.error('owner alert failed', {
        callId: recovery.callId,
        recoveryId,
        givingUp,
        error: errorMessage(error),
      });

      await this.deps.persistence.recoveries.recordOwnerAlert(
        recoveryId,
        givingUp
          ? { state: 'failed' }
          : { state: 'due', nextAttemptAt: addMs(now, OWNER_ALERT_RETRY_MS) },
      );
      return false;
    }

    await this.deps.persistence.recoveries.recordOwnerAlert(recoveryId, { state: 'sent' });
    return true;
  }

  private alertContent(
    recovery: CallRecovery,
    customer: Customer,
  ): { body: string; template: MessageTemplate } {
    const context = this.ownerContext(recovery, customer);
    if (recovery.repeatOf !== null) {
      return { body: ownerMessage(context), template: ownerTemplate(context) };
    }
    const undeliverable = { ...context, code: recovery.failureCode ?? ('unknown' as const) };
    return {
      body: ownerUndeliverableMessage(undeliverable),
      template: ownerUndeliverableTemplate(undeliverable),
    };
  }

  /**
   * Inserts the recovery, or returns the one a previous delivery of the same
   * call already created. The unique constraint on `callId` — not the lookup —
   * is what makes this safe against two retries arriving at once.
   */
  private async createOrLoadRecovery(
    event: IncomingCallEvent,
    decision: Extract<RecoveryDecision, { action: 'recover' }>,
    customerId: string,
  ): Promise<{ recovery: CallRecovery; isNew: boolean }> {
    const partialOrder = hasPartialOrder(event.partialOrder)
      ? JSON.stringify(event.partialOrder)
      : null;

    let lastConflict: RecoveryIdConflictError | null = null;

    for (let attempt = 0; attempt < MAX_RECOVERY_ID_ATTEMPTS; attempt += 1) {
      const recoveryId = this.deps.generateRecoveryId();
      try {
        const createdAt = this.deps.now();
        const result = await this.deps.persistence.recoveries.create({
          recoveryId,
          customerId,
          callId: event.callId,
          reason: decision.reason,
          partialOrder,
          createdAt,
          callEndedAt: event.endedAt,
          lockedUntil: addMs(createdAt, LEASE_MS),
        });

        return result.created
          ? { recovery: result.recovery, isNew: true }
          : { recovery: result.existing, isNew: false };
      } catch (error) {
        if (!(error instanceof RecoveryIdConflictError)) throw error;
        lastConflict = error;
        this.logger.warn('recovery id collision, retrying', { recoveryId, attempt });
      }
    }

    throw new Error(
      `Could not allocate a free recovery id after ${MAX_RECOVERY_ID_ATTEMPTS} attempts` +
        (lastConflict ? ` (last conflict: ${lastConflict.recoveryId})` : ''),
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Passes customer replies on to the owner.
 *
 * Our messages say "answer here", so the answer has to reach a human: the
 * WhatsApp sender belongs to an API and has no phone on which anyone would see
 * it. Replies are stored first and forwarded second, and an unforwarded one is
 * retried — a reply is the order we set out to save.
 *
 * The text is passed on as is. Only STOP and START are interpreted.
 */

import { consentKeyword } from './consent.js';
import {
  LEASE_MS,
  MAX_OWNER_ALERT_AGE_MS,
  addMs,
  isOlderThan,
  retryDelayMs,
} from './delivery.js';
import { ownerReplyMessage, ownerReplyTemplate } from './messages.js';
import { normalizePhone } from './phone.js';
import { silentLogger, type Clock, type CustomerReply, type Logger } from './types.js';
import type { MessagingAdapter } from '../interfaces/messaging/messaging-port.js';
import type { PersistencePort } from '../interfaces/persistence/persistence-port.js';

const RETRY_BATCH_SIZE = 20;

export type IncomingReply = {
  /** Provider message id — the idempotency key. */
  messageId: string;
  fromPhone: string;
  text: string;
  /** Pictures, voice messages and other files that came along. */
  mediaCount: number;
  /** The provider itself treated this message as an opt-out. */
  providerOptOut?: boolean;
};

export type ReplyResult =
  | { outcome: 'forwarded'; recoveryId: string | null }
  /** Stored, but the owner does not know yet; retryDue() keeps trying. */
  | { outcome: 'forward_failed'; recoveryId: string | null }
  | { outcome: 'duplicate' }
  | { outcome: 'ignored'; reason: 'from_owner' | 'unusable_phone' };

export type ReplyServiceDeps = {
  persistence: PersistencePort;
  messaging: MessagingAdapter;
  now: Clock;
  ownerPhone: string;
  logger?: Logger;
};

export class ReplyService {
  private readonly logger: Logger;

  constructor(private readonly deps: ReplyServiceDeps) {
    this.logger = deps.logger ?? silentLogger;
  }

  async handle(incoming: IncomingReply): Promise<ReplyResult> {
    const phone = normalizePhone(incoming.fromPhone);
    if (phone === null) {
      this.logger.warn('reply from an unusable number', { messageId: incoming.messageId });
      return { outcome: 'ignored', reason: 'unusable_phone' };
    }

    const { persistence, now } = this.deps;
    const receivedAt = now();
    const keyword = incoming.providerOptOut ? 'stop' : consentKeyword(incoming.text);

    // Before anything else can fail or return early.
    if (keyword === 'stop') await this.changeConsent(incoming.messageId, phone, 'withdrawn');

    const recovery = await persistence.recoveries.findLatestByPhone(phone);

    // An owner answering our alert must not get their own words back. During
    // tests the owner is often also the "customer" and then has a recovery.
    if (!recovery && phone === this.deps.ownerPhone) {
      return { outcome: 'ignored', reason: 'from_owner' };
    }

    // Strangers are forwarded too: whoever writes to this number wants something.
    const reply: CustomerReply = {
      messageId: incoming.messageId,
      phone,
      recoveryId: recovery?.recoveryId ?? null,
      text: incoming.text,
      mediaCount: incoming.mediaCount,
      receivedAt,
      forwardState: 'due',
      attempts: 0,
      nextAttemptAt: null,
      lockedUntil: addMs(receivedAt, LEASE_MS),
    };

    if (!(await persistence.replies.create(reply))) return { outcome: 'duplicate' };
    // After the duplicate check: a repeated old START must not undo a new STOP.
    if (keyword === 'start') await this.changeConsent(incoming.messageId, phone, 'granted');

    // A STOP is an answer, but not one that continues the order.
    if (recovery && keyword !== 'stop') await persistence.recoveries.markResumed(recovery.recoveryId);

    const forwarded = await this.forward(reply);
    return { outcome: forwarded ? 'forwarded' : 'forward_failed', recoveryId: reply.recoveryId };
  }

  private async changeConsent(
    messageId: string,
    phone: string,
    state: 'granted' | 'withdrawn',
  ): Promise<void> {
    await this.deps.persistence.consents.apply({
      phone,
      state,
      source: 'whatsapp',
      reference: messageId,
      changedAt: this.deps.now(),
      liftsWithdrawal: state === 'granted',
    });
    this.logger.info('consent changed by message', { messageId, state });
  }

  /** Forwards replies the owner has not received yet. Meant for a timer. */
  async retryDue(): Promise<number> {
    const { replies } = this.deps.persistence;
    let processed = 0;

    for (const messageId of await replies.listDue(this.deps.now(), RETRY_BATCH_SIZE)) {
      const now = this.deps.now();
      const reply = await replies.claim(messageId, { now, lockedUntil: addMs(now, LEASE_MS) });
      if (!reply) continue;
      await this.forward(reply);
      processed += 1;
    }
    return processed;
  }

  private async forward(reply: CustomerReply): Promise<boolean> {
    const { persistence, messaging, ownerPhone } = this.deps;
    const customer = await persistence.customers.findByPhone(reply.phone);
    const consent = await persistence.consents.find(reply.phone);
    const context = {
      phone: reply.phone,
      name: customer?.name ?? null,
      recoveryId: reply.recoveryId,
      text: reply.text,
      mediaCount: reply.mediaCount,
      optedOut: consent?.state === 'withdrawn',
    };

    try {
      await messaging.sendToOwner({
        toPhone: ownerPhone,
        body: ownerReplyMessage(context),
        template: ownerReplyTemplate(context),
        recoveryId: reply.recoveryId ?? 'none',
      });
    } catch (error) {
      const now = this.deps.now();
      const givingUp = isOlderThan(reply.receivedAt, now, MAX_OWNER_ALERT_AGE_MS);
      this.logger.error('customer reply could not be forwarded', {
        messageId: reply.messageId,
        recoveryId: reply.recoveryId,
        givingUp,
        error: error instanceof Error ? error.message : String(error),
      });
      await persistence.replies.recordForward(
        reply.messageId,
        givingUp
          ? { state: 'failed' }
          : { state: 'due', nextAttemptAt: addMs(now, retryDelayMs(reply.attempts + 1)) },
      );
      return false;
    }

    await persistence.replies.recordForward(reply.messageId, { state: 'sent' });
    this.logger.info('customer reply forwarded', {
      messageId: reply.messageId,
      recoveryId: reply.recoveryId,
    });
    return true;
  }
}

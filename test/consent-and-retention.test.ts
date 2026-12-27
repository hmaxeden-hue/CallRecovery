/**
 * Who may be messaged, and what is left of a customer after the deletion
 * period. Runs against both persistence adapters, like the retry tests.
 */

import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';

import { consentKeyword } from '../src/core/consent.js';
import { addMs } from '../src/core/delivery.js';
import { RecoveryService } from '../src/core/recovery-service.js';
import { ReplyService } from '../src/core/reply-service.js';
import type { CallRecovery, CustomerReply, IncomingCallEvent } from '../src/core/types.js';
import { createTwilioReplyRoute } from '../src/interfaces/intake/twilio-reply-webhook.js';
import { twilioSignature } from '../src/interfaces/intake/twilio-signature.js';
import { MessagingError } from '../src/interfaces/messaging/messaging-port.js';
import { TWILIO_REPLY_PATH } from '../src/interfaces/messaging/twilio-messaging.js';
import { InMemoryPersistence } from '../src/interfaces/persistence/in-memory-persistence.js';
import type { PersistencePort } from '../src/interfaces/persistence/persistence-port.js';
import { SqlitePersistence } from '../src/interfaces/persistence/sqlite-persistence.js';
import { RecordingMessaging } from './fakes/recording-messaging.js';

const CUSTOMER = '+41791234567';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

type Persistence = PersistencePort & {
  listRecoveries(): CallRecovery[];
  listReplies(): CustomerReply[];
};

describe('consentKeyword', () => {
  it.each(['STOP', 'stop.', 'Stopp!', 'Bitte stoppen', 'Stop, keine Nachrichten mehr bitte', 'abmelden'])(
    'takes "%s" as an opt-out',
    (text) => expect(consentKeyword(text)).toBe('stop'),
  );
  it.each(['JA', 'Nein danke', '2 Harassen Bier', '', '👍', 'Können Sie die Lieferung bitte stoppen?'])(
    'takes "%s" as an ordinary reply',
    (text) => expect(consentKeyword(text)).toBeNull(),
  );
  it('takes START only on its own', () => {
    expect(consentKeyword('Start')).toBe('start');
    expect(consentKeyword('Start der Lieferung?')).toBeNull();
  });
});

describe.each<[string, (now: () => string) => Persistence]>([
  ['in-memory', (now) => new InMemoryPersistence(now)],
  ['sqlite', (now) => new SqlitePersistence({ databasePath: ':memory:', now })],
])('on %s', (_name, createPersistence) => {
  let now: string;
  let persistence: Persistence;
  let messaging: RecordingMessaging;
  let service: RecoveryService;
  let replies: ReplyService;
  let calls: number;

  const call = (overrides: Partial<IncomingCallEvent> = {}) => {
    calls += 1;
    return service.handle({
      callId: `call-${calls}`,
      fromPhone: CUSTOMER,
      toPhone: '+41445556677',
      startedAt: now,
      endedAt: now,
      endedReason: 'customer-hung-up',
      orderCompleted: false,
      ...overrides,
    });
  };
  const write = (messageId: string, text: string, extra = {}) =>
    replies.handle({ messageId, fromPhone: CUSTOMER, text, mediaCount: 0, ...extra });
  const advance = (ms: number) => {
    now = addMs(now, ms);
  };
  const state = async () => (await persistence.consents.find(CUSTOMER))?.state;

  function buildService(requireConsent: boolean) {
    let id = 0;
    const shared = { persistence, messaging, now: () => now, ownerPhone: '+41790000000' };
    service = new RecoveryService({
      ...shared,
      generateRecoveryId: () => `R-${1000 + (id += 1)}`,
      timeZone: 'Europe/Zurich',
      customerCooldownMs: 60 * MINUTE,
      businessName: 'Getränke Muster',
      contactRules: { requireConsent, allowedPhonePrefixes: ['+41'] },
    });
    replies = new ReplyService(shared);
  }

  beforeEach(() => {
    now = '2026-08-09T12:33:00.000Z';
    calls = 0;
    persistence = createPersistence(() => now);
    messaging = new RecordingMessaging();
    buildService(true);
  });

  describe('consent', () => {
    it('without consent only asks the owner to call back', async () => {
      expect(await call({ callerName: 'Meier' })).toMatchObject({
        outcome: 'owner_only',
        block: 'no_consent',
        ownerNotified: true,
      });
      expect(messaging.customerMessages).toEqual([]);
      expect(messaging.ownerMessages[0]?.body).toContain('Name: Meier');
      expect(messaging.ownerMessages[0]?.body).toContain('Keine Zustimmung für WhatsApp');
    });

    it('repeats the call-back request when it fails, and only that', async () => {
      messaging.failOwner = new MessagingError('503', {
        code: 'provider_unavailable',
        retryable: true,
      });
      expect(await call()).toMatchObject({ outcome: 'owner_only', ownerNotified: false });

      messaging.failOwner = null;
      advance(20 * MINUTE);
      await service.retryDue();
      expect(messaging.sent.map((message) => message.channel)).toEqual(['owner']);
    });

    it('remembers a spoken yes for later calls, even from a completed order', async () => {
      expect(await call({ orderCompleted: true, whatsappConsent: 'yes' })).toMatchObject({
        outcome: 'skipped',
      });
      advance(DAY);
      expect(await call()).toMatchObject({ outcome: 'notified' });
      expect(await persistence.consents.find(CUSTOMER)).toMatchObject({
        source: 'call',
        reference: 'call-1',
      });
    });

    it('lets the latest spoken answer win', async () => {
      await call({ whatsappConsent: 'yes' });
      advance(DAY);
      expect(await call({ whatsappConsent: 'no' })).toMatchObject({ outcome: 'owner_only' });
      advance(DAY);
      expect(await call({ whatsappConsent: 'yes' })).toMatchObject({ outcome: 'notified' });
    });

    it('leaves callers from other countries to the owner', async () => {
      expect(await call({ fromPhone: '+4915112345678', whatsappConsent: 'yes' })).toMatchObject({
        block: 'country_not_allowed',
      });
      expect(messaging.customerMessages).toEqual([]);
    });
  });

  describe('STOP', () => {
    it('blocks the number for good, tells the owner, and outranks a spoken yes', async () => {
      await call({ whatsappConsent: 'yes' });
      await write('SM1', 'Stopp');
      expect(messaging.ownerMessages.at(-1)?.body).toContain('bekommt keine WhatsApp mehr');
      expect(persistence.listRecoveries()[0]?.status).toBe('notified');

      advance(30 * DAY);
      expect(await call({ whatsappConsent: 'yes' })).toMatchObject({
        outcome: 'owner_only',
        block: 'recipient_opted_out',
      });
      expect(messaging.customerMessages).toHaveLength(1);
    });

    it('holds in the sandbox too, where no consent is needed', async () => {
      buildService(false);
      expect(await call()).toMatchObject({ outcome: 'notified' });
      await write('SM1', 'STOP');
      expect(await call()).toMatchObject({ block: 'recipient_opted_out' });
    });

    it('stops a message that was still waiting to be retried', async () => {
      messaging.failCustomer = new MessagingError('503', {
        code: 'provider_unavailable',
        retryable: true,
      });
      await call({ whatsappConsent: 'yes' });
      await write('SM1', 'STOP');
      messaging.failCustomer = null;
      advance(5 * MINUTE);
      await service.retryDue();
      expect(messaging.customerMessages).toEqual([]);
    });

    it('is lifted by START, but not by the same START delivered twice', async () => {
      await write('SM1', 'STOP');
      advance(MINUTE);
      await write('SM2', 'START');
      expect(await state()).toBe('granted');
      advance(MINUTE);
      await write('SM3', 'STOP');
      await write('SM2', 'START');
      expect(await state()).toBe('withdrawn');
    });

    it('is also learned from a rejected send and from a delivery report', async () => {
      messaging.failCustomer = new MessagingError('opted out', {
        code: 'recipient_opted_out',
        retryable: false,
      });
      await call({ whatsappConsent: 'yes' });
      expect(await persistence.consents.find(CUSTOMER)).toMatchObject({
        state: 'withdrawn',
        source: 'provider',
      });

      messaging.failCustomer = null;
      const other = '+41797654321';
      const result = await call({ fromPhone: other, whatsappConsent: 'yes' });
      if (result.outcome !== 'notified') throw new Error(result.outcome);
      await service.recordDelivery({
        recoveryId: result.recoveryId,
        channel: 'customer',
        status: 'failed',
        failureCode: 'recipient_opted_out',
      });
      expect((await persistence.consents.find(other))?.state).toBe('withdrawn');
    });

    it('is taken from Twilio when Twilio recognised the keyword itself', async () => {
      const url = `https://demo.test${TWILIO_REPLY_PATH}`;
      const app = new Hono().route(
        TWILIO_REPLY_PATH,
        createTwilioReplyRoute({ replies, authToken: 'token', publicBaseUrl: 'https://demo.test' }),
      );
      const params = new URLSearchParams({
        MessageSid: 'SM9',
        From: `whatsapp:${CUSTOMER}`,
        Body: 'Schluss damit',
        NumMedia: '0',
        OptOutType: 'STOP',
      });
      const response = await app.request(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'x-twilio-signature': twilioSignature('token', url, params),
        },
        body: params.toString(),
      });
      expect(response.status).toBe(200);
      expect(await state()).toBe('withdrawn');
    });
  });

  describe('purge', () => {
    const cutoff = () => addMs(now, -90 * DAY);

    it('deletes old customer data but keeps the STOP', async () => {
      await call({ whatsappConsent: 'yes' });
      await write('SM1', 'STOP');
      advance(91 * DAY);

      expect(await persistence.purge(cutoff())).toEqual({
        recoveries: 1,
        replies: 1,
        customers: 1,
        consents: 0,
      });
      expect(persistence.listRecoveries()).toEqual([]);
      expect(persistence.listReplies()).toEqual([]);
      expect(await persistence.customers.findByPhone(CUSTOMER)).toBeNull();
      expect(await call({ whatsappConsent: 'yes' })).toMatchObject({ block: 'recipient_opted_out' });
    });

    it('lets a spoken consent expire, not one the owner has on paper', async () => {
      await call({ whatsappConsent: 'yes' });
      const paper = '+41797654321';
      await persistence.consents.apply({
        phone: paper,
        state: 'granted',
        source: 'manual',
        reference: 'Formular',
        changedAt: now,
      });
      advance(91 * DAY);
      expect((await persistence.purge(cutoff())).consents).toBe(1);
      expect(await state()).toBeUndefined();
      expect((await persistence.consents.find(paper))?.state).toBe('granted');
    });

    it('keeps everything within the period, and the customer of a recent call', async () => {
      await call({ whatsappConsent: 'yes' });
      advance(60 * DAY);
      await call();
      expect(await persistence.purge(cutoff())).toMatchObject({ recoveries: 0, customers: 0 });

      advance(31 * DAY);
      expect(await persistence.purge(cutoff())).toMatchObject({ recoveries: 1, customers: 0 });
      expect(persistence.listRecoveries()).toHaveLength(1);
    });

    it('keeps what is still owed to someone', async () => {
      messaging.failOwner = new MessagingError('503', {
        code: 'provider_unavailable',
        retryable: true,
      });
      await call();
      advance(91 * DAY);
      expect(await persistence.purge(cutoff())).toMatchObject({ recoveries: 0, customers: 0 });
    });

    it('keeps a quoted recovery while the repeat call is newer, and a late reply without it', async () => {
      await call({ whatsappConsent: 'yes' });
      advance(30 * MINUTE);
      expect(await call()).toMatchObject({ outcome: 'repeat_call' });
      advance(10 * MINUTE);
      await write('SM1', 'JA');

      now = addMs('2026-08-09T12:33:00.000Z', 90 * DAY + 10 * MINUTE);
      expect(await persistence.purge(cutoff())).toMatchObject({ recoveries: 0, replies: 0 });
      advance(25 * MINUTE);
      expect(await persistence.purge(cutoff())).toMatchObject({ recoveries: 2, replies: 0 });
      expect(persistence.listReplies()).toMatchObject([{ messageId: 'SM1', recoveryId: null }]);
    });
  });
});

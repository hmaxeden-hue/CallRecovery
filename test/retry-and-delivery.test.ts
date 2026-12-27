/**
 * Background retry and delivery reports. Runs against both persistence
 * adapters: leases and transitions are where a fake and SQL drift apart.
 */

import { beforeEach, describe, expect, it } from 'vitest';

import { LEASE_MS, addMs, retryDelayMs } from '../src/core/delivery.js';
import { RecoveryService } from '../src/core/recovery-service.js';
import type { CallRecovery, IncomingCallEvent } from '../src/core/types.js';
import { MessagingError } from '../src/interfaces/messaging/messaging-port.js';
import { InMemoryPersistence } from '../src/interfaces/persistence/in-memory-persistence.js';
import type { PersistencePort } from '../src/interfaces/persistence/persistence-port.js';
import { SqlitePersistence } from '../src/interfaces/persistence/sqlite-persistence.js';
import { RecordingMessaging } from './fakes/recording-messaging.js';

const MINUTE = 60_000;
const START = '2026-08-09T12:33:00.000Z';

const event: IncomingCallEvent = {
  callId: 'call-1',
  fromPhone: '+41791234567',
  toPhone: '+41445556677',
  startedAt: '2026-08-09T12:30:00.000Z',
  endedAt: '2026-08-09T12:32:00.000Z',
  endedReason: 'customer-hung-up',
  orderCompleted: false,
  callerName: 'Meier',
};

const outage = () =>
  new MessagingError('503', { code: 'provider_unavailable', retryable: true });
const noWhatsapp = () =>
  new MessagingError('no user', { code: 'not_on_whatsapp', retryable: false });

type Persistence = PersistencePort & { listRecoveries(): CallRecovery[] };

describe.each<[string, () => Persistence]>([
  ['in-memory', () => new InMemoryPersistence()],
  ['sqlite', () => new SqlitePersistence({ databasePath: ':memory:' })],
])('%s', (_name, createPersistence) => {
  let now: string;
  let persistence: Persistence;
  let messaging: RecordingMessaging;
  let service: RecoveryService;

  const row = () => persistence.listRecoveries()[0]!;
  const advance = (ms: number) => {
    now = addMs(now, ms);
  };
  const report = (status: 'sent' | 'delivered' | 'read' | 'failed', extra = {}) =>
    service.recordDelivery({ recoveryId: 'R-7F3K', channel: 'customer', status, ...extra });

  beforeEach(() => {
    now = START;
    persistence = createPersistence();
    messaging = new RecordingMessaging();
    const ids = ['R-7F3K', 'R-9QB2'];
    service = new RecoveryService({
      persistence,
      messaging,
      now: () => now,
      generateRecoveryId: () => ids.shift() ?? 'R-ZZZZ',
      ownerPhone: '+41790000000',
      timeZone: 'Europe/Zurich',
      customerCooldownMs: 60 * 60_000,
      businessName: 'Getränke Muster',
      contactRules: { requireConsent: false, allowedPhonePrefixes: ['+41'] },
    });
  });

  describe('retryDue', () => {
    it('delivers after an outage without a second webhook', async () => {
      messaging.failCustomer = outage();
      await service.handle(event);
      expect(row()).toMatchObject({
        status: 'pending',
        failureCode: 'provider_unavailable',
        attempts: 1,
        nextAttemptAt: addMs(START, MINUTE),
      });

      messaging.failCustomer = null;
      expect(await service.retryDue()).toBe(0); // not due yet

      advance(MINUTE);
      expect(await service.retryDue()).toBe(1);
      expect(row()).toMatchObject({ status: 'notified', failureCode: null, attempts: 2 });
      expect(messaging.customerMessages).toHaveLength(1);
      // The owner still reads the time and name of the call, not of the retry.
      expect(messaging.ownerMessages[0]?.body).toContain('Zeit: 14:32 Uhr');
      expect(messaging.ownerMessages[0]?.body).toContain('Name: Meier');

      advance(60 * MINUTE);
      expect(await service.retryDue()).toBe(0);
    });

    it('hands over to the owner instead of writing to the customer hours later', async () => {
      messaging.failCustomer = outage();
      await service.handle(event);

      messaging.failCustomer = null;
      advance(120 * MINUTE);
      await service.retryDue();

      expect(messaging.customerMessages).toHaveLength(0);
      expect(messaging.ownerMessages[0]?.template.key).toBe('owner_undeliverable');
      expect(row()).toMatchObject({
        status: 'closed',
        failureCode: 'provider_unavailable',
        ownerAlert: 'sent',
      });
    });

    it('repeats an owner alert until it gets through, once', async () => {
      messaging.failCustomer = noWhatsapp();
      messaging.failOwner = new MessagingError('401', { code: 'authentication', retryable: false });
      await service.handle(event);
      expect(row()).toMatchObject({ status: 'closed', ownerAlert: 'due' });

      messaging.failOwner = null;
      advance(15 * MINUTE);
      await service.retryDue();
      advance(15 * MINUTE);
      await service.retryDue();

      expect(messaging.ownerMessages).toHaveLength(1);
      expect(messaging.ownerMessages[0]?.body).toContain('Nummer nicht bei WhatsApp registriert');
      expect(row().ownerAlert).toBe('sent');
    });

    it('stops repeating the owner alert after a day', async () => {
      messaging.failCustomer = noWhatsapp();
      messaging.failOwner = outage();
      await service.handle(event);
      advance(24 * 60 * MINUTE);
      await service.retryDue();
      expect(row().ownerAlert).toBe('failed');
      advance(24 * 60 * MINUTE);
      expect(await service.retryDue()).toBe(0);
    });

    it('picks up a call whose process died before sending', async () => {
      const customer = await persistence.customers.upsertByPhone({ phone: '+41791234567' });
      await persistence.recoveries.create({
        recoveryId: 'R-7F3K',
        customerId: customer.id,
        callId: 'call-1',
        reason: 'missed_call',
        partialOrder: null,
        createdAt: START,
        callEndedAt: event.endedAt,
        lockedUntil: addMs(START, LEASE_MS),
      });

      expect(await service.retryDue()).toBe(0); // could still be running
      advance(LEASE_MS);
      expect(await service.retryDue()).toBe(1);
      expect(messaging.customerMessages).toHaveLength(1);
    });

    it('continues with the next recovery when one breaks', async () => {
      messaging.failCustomer = outage();
      await service.handle(event);
      await service.handle({ ...event, callId: 'call-2', fromPhone: '+41791112233' });
      messaging.failCustomer = null;
      advance(MINUTE);

      const find = persistence.customers.findById;
      let calls = 0;
      persistence.customers.findById = async (id) => {
        calls += 1;
        if (calls === 1) throw new Error('disk on fire');
        return find(id);
      };

      expect(await service.retryDue()).toBe(1);
      expect(messaging.customerMessages).toHaveLength(1);
    });
  });

  it('sends once when the same webhook arrives twice at the same time', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const send = messaging.sendToCustomer.bind(messaging);
    messaging.sendToCustomer = async (message) => {
      await gate;
      return send(message);
    };

    const first = service.handle(event);
    const second = await service.handle(event);
    expect(second).toEqual({ outcome: 'in_progress', recoveryId: 'R-7F3K' });
    expect(await service.retryDue()).toBe(0);

    release();
    expect(await first).toMatchObject({ outcome: 'notified' });
    expect(messaging.customerMessages).toHaveLength(1);
  });

  describe('a caller who redials', () => {
    const again = (callId: string, extra = {}) => service.handle({ ...event, callId, ...extra });
    const rows = () => persistence.listRecoveries();

    it('gets one message, while the owner hears about every call', async () => {
      await service.handle(event);
      advance(5 * MINUTE);
      const second = await again('call-2', { endedAt: now });

      expect(second).toEqual({
        outcome: 'repeat_call',
        recoveryId: 'R-9QB2',
        repeatOf: 'R-7F3K',
        ownerNotified: true,
      });
      expect(messaging.customerMessages).toHaveLength(1);
      expect(messaging.ownerMessages).toHaveLength(2);
      // Same approved template, and the reference the customer knows.
      expect(messaging.ownerMessages[1]?.template).toMatchObject({
        key: 'owner_lost_order',
        variables: ['+41791234567', 'Meier', 'Verpasster Anruf (ruft erneut an)', 'R-7F3K', '14:38'],
      });
      expect(rows()[1]).toMatchObject({
        status: 'notified',
        notifiedAt: null,
        repeatOf: 'R-7F3K',
        ownerAlert: 'sent',
      });

      expect(await again('call-2')).toMatchObject({ outcome: 'duplicate' });
      advance(30 * MINUTE);
      expect(await service.retryDue()).toBe(0);
      expect(messaging.ownerMessages).toHaveLength(2);
    });

    it('is messaged again an hour after the last message, not the last call', async () => {
      await service.handle(event);
      advance(40 * MINUTE);
      expect(await again('call-2')).toMatchObject({ outcome: 'repeat_call' });
      advance(21 * MINUTE);
      expect(await again('call-3')).toMatchObject({ outcome: 'notified' });
      expect(messaging.customerMessages).toHaveLength(2);
    });

    it('does not lose the call when the owner message fails', async () => {
      await service.handle(event);
      messaging.failOwner = outage();
      expect(await again('call-2')).toMatchObject({ outcome: 'repeat_call', ownerNotified: false });
      expect(rows()[1]?.ownerAlert).toBe('due');

      messaging.failOwner = null;
      messaging.sent.length = 0;
      advance(15 * MINUTE);
      await service.retryDue();
      expect(messaging.sent.map((message) => message.template.key)).toEqual(['owner_lost_order']);
      expect(rows()[1]?.ownerAlert).toBe('sent');
    });

    it('is messaged again when the first message never arrived', async () => {
      await service.handle(event);
      await report('failed', { failureCode: 'unknown' });
      expect(await again('call-2')).toMatchObject({ outcome: 'notified' });
    });

    it('gets one message after an outage that swallowed several', async () => {
      messaging.failCustomer = outage();
      await service.handle(event);
      await again('call-2');
      messaging.failCustomer = null;
      advance(MINUTE);
      await service.retryDue();

      expect(messaging.customerMessages).toHaveLength(1);
      expect(messaging.ownerMessages).toHaveLength(2);
      expect(rows().filter((r) => r.repeatOf !== null)).toHaveLength(1);
    });

    it('does not silence other callers', async () => {
      await service.handle(event);
      expect(await again('call-2', { fromPhone: '+41791112233' })).toMatchObject({
        outcome: 'notified',
      });
    });

    it('is messaged every time with the cooldown off', async () => {
      const ids = ['R-AAAA', 'R-BBBB'];
      const off = new RecoveryService({
        persistence,
        messaging,
        now: () => now,
        generateRecoveryId: () => ids.shift() ?? 'R-ZZZZ',
        ownerPhone: '+41790000000',
        timeZone: 'Europe/Zurich',
        customerCooldownMs: 0,
        businessName: 'Getränke Muster',
        contactRules: { requireConsent: false, allowedPhonePrefixes: ['+41'] },
      });
      await off.handle(event);
      expect(await off.handle({ ...event, callId: 'call-2' })).toMatchObject({ outcome: 'notified' });
      expect(messaging.customerMessages).toHaveLength(2);
    });
  });

  describe('recordDelivery', () => {
    it('tracks progress and ignores reports that arrive late', async () => {
      await service.handle(event);

      expect(await report('delivered')).toEqual({ outcome: 'recorded', status: 'delivered' });
      expect(await report('sent')).toEqual({ outcome: 'stale' });
      expect(await report('failed')).toEqual({ outcome: 'stale' });
      expect(await report('read')).toEqual({ outcome: 'recorded', status: 'read' });
      expect(row()).toMatchObject({ status: 'notified', deliveryStatus: 'read' });
    });

    it('asks the owner to call back when an accepted message fails later', async () => {
      await service.handle(event);
      const result = await report('failed', { failureCode: 'not_on_whatsapp' });

      expect(result).toEqual({
        outcome: 'undeliverable',
        code: 'not_on_whatsapp',
        ownerNotified: true,
      });
      expect(row()).toMatchObject({
        status: 'closed',
        failureCode: 'not_on_whatsapp',
        deliveryStatus: 'failed',
        ownerAlert: 'sent',
      });
      expect(messaging.ownerMessages.map((message) => message.template.key)).toEqual([
        'owner_lost_order',
        'owner_undeliverable',
      ]);

      // A repeated report must not alert again.
      expect(await report('failed')).toEqual({ outcome: 'stale' });
      expect(messaging.ownerMessages).toHaveLength(2);
    });

    it('retries the owner alert when it fails here too', async () => {
      await service.handle(event);
      messaging.failOwner = outage();
      expect(await report('failed')).toMatchObject({ ownerNotified: false });

      messaging.failOwner = null;
      advance(15 * MINUTE);
      await service.retryDue();
      expect(row().ownerAlert).toBe('sent');
    });

    it('survives a failure report that overtakes the send call', async () => {
      const send = messaging.sendToCustomer.bind(messaging);
      messaging.sendToCustomer = async (message) => {
        await send(message);
        await report('failed', { failureCode: 'not_on_whatsapp' });
      };

      await service.handle(event);
      expect(row()).toMatchObject({ status: 'closed', failureCode: 'not_on_whatsapp' });
    });

    it('knows nothing about foreign references and leaves owner reports alone', async () => {
      expect(await report('delivered')).toEqual({ outcome: 'unknown_recovery' });
      await service.handle(event);
      await service.recordDelivery({ recoveryId: 'R-7F3K', channel: 'owner', status: 'failed' });
      expect(row()).toMatchObject({ status: 'notified', deliveryStatus: null });
    });
  });
});

it('waits longer each time, up to a quarter of an hour', () => {
  expect([1, 2, 3, 4, 5, 9].map((n) => retryDelayMs(n) / MINUTE)).toEqual([1, 2, 4, 8, 15, 15]);
});

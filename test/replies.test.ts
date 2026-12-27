import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';

import { addMs } from '../src/core/delivery.js';
import { RecoveryService } from '../src/core/recovery-service.js';
import { ReplyService } from '../src/core/reply-service.js';
import type { CallRecovery, CustomerReply } from '../src/core/types.js';
import { createTwilioReplyRoute } from '../src/interfaces/intake/twilio-reply-webhook.js';
import { twilioSignature } from '../src/interfaces/intake/twilio-signature.js';
import { TWILIO_REPLY_PATH } from '../src/interfaces/messaging/twilio-messaging.js';
import { InMemoryPersistence } from '../src/interfaces/persistence/in-memory-persistence.js';
import type { PersistencePort } from '../src/interfaces/persistence/persistence-port.js';
import { SqlitePersistence } from '../src/interfaces/persistence/sqlite-persistence.js';
import { RecordingMessaging } from './fakes/recording-messaging.js';

const OWNER = '+41790000000';
const CUSTOMER = '+41791234567';
const MINUTE = 60_000;

type Persistence = PersistencePort & {
  listRecoveries(): CallRecovery[];
  listReplies(): CustomerReply[];
};

describe.each<[string, () => Persistence]>([
  ['in-memory', () => new InMemoryPersistence()],
  ['sqlite', () => new SqlitePersistence({ databasePath: ':memory:' })],
])('ReplyService on %s', (_name, createPersistence) => {
  let now: string;
  let persistence: Persistence;
  let messaging: RecordingMessaging;
  let recoveries: RecoveryService;
  let replies: ReplyService;

  const call = (callId: string, fromPhone = CUSTOMER) =>
    recoveries.handle({
      callId,
      fromPhone,
      toPhone: '',
      startedAt: now,
      endedAt: now,
      endedReason: 'no-answer',
      orderCompleted: false,
      callerName: 'Meier',
    });
  const reply = (overrides = {}) =>
    replies.handle({
      messageId: 'SM1',
      fromPhone: CUSTOMER,
      text: '2 Harassen Bier\n1 Kiste Mineral',
      mediaCount: 0,
      ...overrides,
    });

  beforeEach(() => {
    now = '2026-08-09T12:33:00.000Z';
    persistence = createPersistence();
    messaging = new RecordingMessaging();
    const ids = ['R-7F3K', 'R-9QB2'];
    const shared = { persistence, messaging, now: () => now, ownerPhone: OWNER };
    recoveries = new RecoveryService({
      ...shared,
      generateRecoveryId: () => ids.shift() ?? 'R-ZZZZ',
      timeZone: 'Europe/Zurich',
      customerCooldownMs: 60 * 60_000,
      businessName: 'Getränke Muster',
      contactRules: { requireConsent: false, allowedPhonePrefixes: ['+41'] },
    });
    replies = new ReplyService(shared);
  });

  it('forwards the reply with the latest reference and marks it resumed', async () => {
    await call('call-1');
    now = addMs(now, 90 * MINUTE);
    await call('call-2');
    messaging.sent.length = 0;

    expect(await reply()).toEqual({ outcome: 'forwarded', recoveryId: 'R-9QB2' });
    expect(messaging.sent).toHaveLength(1);
    expect(messaging.sent[0]).toMatchObject({ channel: 'owner', toPhone: OWNER });
    expect(messaging.sent[0]?.template.variables).toEqual([
      CUSTOMER,
      'Meier',
      'R-9QB2',
      '2 Harassen Bier / 1 Kiste Mineral',
    ]);
    expect(persistence.listRecoveries().map((r) => r.status)).toEqual(['notified', 'resumed']);
    // The original wording survives, line breaks included.
    expect(persistence.listReplies()[0]?.text).toBe('2 Harassen Bier\n1 Kiste Mineral');
  });

  it('uses the reference the customer was sent, not that of a repeat call', async () => {
    await call('call-1');
    now = addMs(now, MINUTE);
    await call('call-2');
    expect(await reply()).toEqual({ outcome: 'forwarded', recoveryId: 'R-7F3K' });
    expect(persistence.listRecoveries().map((r) => r.status)).toEqual(['resumed', 'notified']);

    // Calling once more while already in conversation is still no new message.
    messaging.sent.length = 0;
    expect(await call('call-3')).toMatchObject({ outcome: 'repeat_call', repeatOf: 'R-7F3K' });
    expect(messaging.customerMessages).toHaveLength(0);
  });

  it('forwards a repeated webhook only once', async () => {
    await call('call-1');
    await reply();
    messaging.sent.length = 0;
    expect(await reply()).toEqual({ outcome: 'duplicate' });
    expect(messaging.sent).toHaveLength(0);
  });

  it('keeps trying until the owner has it', async () => {
    await call('call-1');
    messaging.failOwner = new Error('down');
    expect(await reply()).toMatchObject({ outcome: 'forward_failed' });
    expect(persistence.listReplies()[0]).toMatchObject({ forwardState: 'due', attempts: 1 });

    messaging.failOwner = null;
    messaging.sent.length = 0;
    expect(await replies.retryDue()).toBe(0);
    now = addMs(now, MINUTE);
    expect(await replies.retryDue()).toBe(1);
    expect(messaging.sent).toHaveLength(1);
    now = addMs(now, 60 * MINUTE);
    expect(await replies.retryDue()).toBe(0);
  });

  it('forwards strangers, but not the owner talking to us', async () => {
    expect(await reply()).toEqual({ outcome: 'forwarded', recoveryId: null });
    expect(messaging.sent[0]?.template.variables[2]).toBe('keine');
    expect(await reply({ messageId: 'SM2', fromPhone: OWNER })).toMatchObject({
      outcome: 'ignored',
    });
  });

  it('works when one phone plays owner and customer, as in the sandbox', async () => {
    await call('call-1', OWNER);
    expect(await reply({ fromPhone: OWNER })).toMatchObject({ outcome: 'forwarded' });
  });

  it('does not reopen a closed recovery', async () => {
    await call('call-1');
    await recoveries.recordDelivery({ recoveryId: 'R-7F3K', channel: 'customer', status: 'failed' });
    await reply();
    expect(persistence.listRecoveries()[0]?.status).toBe('closed');
  });
});

describe('POST /webhooks/twilio/reply', () => {
  const BASE = 'https://recovery.example.ch';
  const persistence = new InMemoryPersistence();
  const messaging = new RecordingMessaging();
  const http = new Hono().route(
    TWILIO_REPLY_PATH,
    createTwilioReplyRoute({
      replies: new ReplyService({
        persistence,
        messaging,
        now: () => '2026-08-09T12:33:00.000Z',
        ownerPhone: OWNER,
      }),
      authToken: 'token',
      publicBaseUrl: BASE,
    }),
  );
  const post = (fields: Record<string, string>, signature?: string) => {
    const params = new URLSearchParams(fields);
    return http.request(TWILIO_REPLY_PATH, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-twilio-signature':
          signature ?? twilioSignature('token', BASE + TWILIO_REPLY_PATH, params),
      },
      body: params.toString(),
    });
  };
  const message = {
    MessageSid: 'SM1',
    From: `whatsapp:${CUSTOMER}`,
    Body: '2 Harassen Bier',
    NumMedia: '1',
  };

  it('rejects an unsigned message', async () => {
    expect((await post(message, 'forged')).status).toBe(401);
    expect(persistence.listReplies()).toHaveLength(0);
  });

  it('forwards and answers with empty TwiML, so the customer gets no stray text', async () => {
    const response = await post(message);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/xml');
    expect(await response.text()).toContain('<Response/>');
    expect(messaging.ownerMessages[0]?.body).toContain(
      'Nachricht: 2 Harassen Bier [1 Anhang, siehe Twilio]',
    );
  });

  it('refuses a message without sender or id', async () => {
    expect((await post({ Body: 'hallo' })).status).toBe(400);
  });
});

/**
 * The expected signatures in the first block were computed with Twilio's own
 * SDK (twilio@6.4.1, getExpectedTwilioSignature), not with our code.
 */

import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';

import { RecoveryService } from '../src/core/recovery-service.js';
import {
  twilioSignature,
  verifyTwilioSignature,
} from '../src/interfaces/intake/twilio-signature.js';
import { createTwilioStatusRoute } from '../src/interfaces/intake/twilio-status-webhook.js';
import { TWILIO_STATUS_PATH } from '../src/interfaces/messaging/twilio-messaging.js';
import { InMemoryPersistence } from '../src/interfaces/persistence/in-memory-persistence.js';
import { RecordingMessaging } from './fakes/recording-messaging.js';

const TOKEN = 'token-secret';
const BASE = 'https://recovery.example.ch';
const QUERY = '?ref=R-7F3K&channel=customer';

describe('verifyTwilioSignature', () => {
  const params = new URLSearchParams({
    AccountSid: 'ACtest',
    ErrorCode: '63024',
    From: 'whatsapp:+41445556677',
    MessageSid: 'SM123',
    MessageStatus: 'undelivered',
    To: 'whatsapp:+41791234567',
    ChannelStatusMessage: 'Größe & Co',
  });
  const url = `${BASE}${TWILIO_STATUS_PATH}${QUERY}`;
  const verify = (overrides = {}) =>
    verifyTwilioSignature({
      authToken: TOKEN,
      url,
      params,
      signature: 'xpYTs/eDfyBYa9A3peTegYKKbnA=',
      ...overrides,
    });

  it('accepts signatures from the Twilio SDK, with and without port', () => {
    expect(verify()).toBe(true);
    expect(verify({ signature: 'X7NvDMEh46rvMJryRs4TgutPFJY=' })).toBe(true);
  });

  it('rejects anything altered', () => {
    expect(verify({ signature: undefined })).toBe(false);
    expect(verify({ signature: 'nope' })).toBe(false);
    expect(verify({ authToken: 'other' })).toBe(false);
    expect(verify({ url: url.replace('R-7F3K', 'R-9QB2') })).toBe(false);
    const changed = new URLSearchParams(params);
    changed.set('MessageStatus', 'delivered');
    expect(verify({ params: changed })).toBe(false);
  });
});

describe('POST /webhooks/twilio/status', () => {
  let persistence: InMemoryPersistence;
  let messaging: RecordingMessaging;
  let http: Hono;

  /** Signed for the public address, delivered to the internal one. */
  function post(fields: Record<string, string>, query = QUERY, signature?: string) {
    const params = new URLSearchParams({ MessageSid: 'SM123', ...fields });
    return http.request(`http://localhost:3000${TWILIO_STATUS_PATH}${query}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-twilio-signature':
          signature ?? twilioSignature(TOKEN, `${BASE}${TWILIO_STATUS_PATH}${query}`, params),
      },
      body: params.toString(),
    });
  }

  beforeEach(async () => {
    persistence = new InMemoryPersistence();
    messaging = new RecordingMessaging();
    const service = new RecoveryService({
      persistence,
      messaging,
      now: () => '2026-08-09T12:33:00.000Z',
      generateRecoveryId: () => 'R-7F3K',
      ownerPhone: '+41790000000',
      timeZone: 'Europe/Zurich',
      customerCooldownMs: 60 * 60_000,
      businessName: 'Getränke Muster',
      contactRules: { requireConsent: false, allowedPhonePrefixes: ['+41'] },
    });
    await service.handle({
      callId: 'call-1',
      fromPhone: '+41791234567',
      toPhone: '',
      startedAt: '2026-08-09T12:30:00.000Z',
      endedAt: '2026-08-09T12:32:00.000Z',
      endedReason: 'no-answer',
      orderCompleted: false,
    });
    http = new Hono().route(
      TWILIO_STATUS_PATH,
      createTwilioStatusRoute({ service, authToken: TOKEN, publicBaseUrl: BASE }),
    );
  });

  it('turns an undelivered message into a call-back request', async () => {
    const response = await post({ MessageStatus: 'undelivered', ErrorCode: '63024' });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      outcome: 'undeliverable',
      code: 'not_on_whatsapp',
      ownerNotified: true,
    });
    expect(messaging.ownerMessages[1]?.body).toContain('Bitte den Kunden manuell zurückrufen.');
  });

  it('records a delivery', async () => {
    expect((await post({ MessageStatus: 'delivered' })).status).toBe(200);
    expect(persistence.listRecoveries()[0]?.deliveryStatus).toBe('delivered');
  });

  it('rejects a forged report and changes nothing', async () => {
    const response = await post({ MessageStatus: 'failed' }, QUERY, 'forged');
    expect(response.status).toBe(401);
    expect(persistence.listRecoveries()[0]?.status).toBe('notified');
  });

  it('acknowledges states without news and refuses an incomplete address', async () => {
    const queued = await post({ MessageStatus: 'queued' });
    await expect(queued.json()).resolves.toMatchObject({ outcome: 'ignored' });
    expect((await post({ MessageStatus: 'sent' }, '?ref=R-7F3K')).status).toBe(400);
  });
});

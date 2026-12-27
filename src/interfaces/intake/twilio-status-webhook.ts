/**
 * Receives Twilio's asynchronous delivery reports.
 *
 * Which recovery a report belongs to travels in the callback URL (`ref`,
 * `channel`) instead of being looked up by message SID: the first report can
 * arrive before the send call has returned the SID. The query string is part of
 * what Twilio signs, so it cannot be forged.
 */

import { Hono } from 'hono';

import type { RecoveryService } from '../../core/recovery-service.js';
import { silentLogger, type DeliveryStatus, type Logger } from '../../core/types.js';
import {
  TWILIO_STATUS_PATH,
  twilioFailureCode,
} from '../messaging/twilio-messaging.js';
import { TWILIO_SIGNATURE_HEADER, verifyTwilioSignature } from './twilio-signature.js';

/** accepted, queued, sending and scheduled carry no news and are not listed. */
const STATUS_MAP: Record<string, DeliveryStatus> = {
  sent: 'sent',
  delivered: 'delivered',
  read: 'read',
  failed: 'failed',
  undelivered: 'failed',
  canceled: 'failed',
};

export type TwilioStatusWebhookDeps = {
  service: RecoveryService;
  authToken: string;
  /** Public origin of this server, without trailing slash. */
  publicBaseUrl: string;
  logger?: Logger;
};

export function createTwilioStatusRoute(deps: TwilioStatusWebhookDeps): Hono {
  const logger = deps.logger ?? silentLogger;
  const route = new Hono();

  route.post('/', async (c) => {
    const params = new URLSearchParams(await c.req.text());

    // Behind ngrok or a reverse proxy the request URL shows the internal host,
    // so the signed URL is rebuilt from configuration plus the raw query.
    const queryStart = c.req.url.indexOf('?');
    const query = queryStart === -1 ? '' : c.req.url.slice(queryStart);

    const valid = verifyTwilioSignature({
      authToken: deps.authToken,
      url: `${deps.publicBaseUrl}${TWILIO_STATUS_PATH}${query}`,
      params,
      signature: c.req.header(TWILIO_SIGNATURE_HEADER),
    });
    if (!valid) {
      logger.warn('twilio status callback rejected', {
        hint: 'PUBLIC_BASE_URL or TWILIO_AUTH_TOKEN may not match',
      });
      return c.json({ outcome: 'unauthorized' }, 401);
    }

    const recoveryId = c.req.query('ref');
    const channel = c.req.query('channel');
    const rawStatus = params.get('MessageStatus') ?? '';
    if (!recoveryId || (channel !== 'customer' && channel !== 'owner')) {
      return c.json({ outcome: 'invalid_callback' }, 400);
    }

    const status = Object.hasOwn(STATUS_MAP, rawStatus) ? STATUS_MAP[rawStatus] : undefined;
    if (!status) return c.json({ outcome: 'ignored', messageStatus: rawStatus }, 200);

    if (status === 'failed') {
      // The provider's own code and wording, for diagnosis; core only sees ours.
      logger.warn('twilio reports failed delivery', {
        recoveryId,
        channel,
        messageSid: params.get('MessageSid'),
        providerCode: params.get('ErrorCode'),
        detail: params.get('ChannelStatusMessage'),
      });
    }

    try {
      const result = await deps.service.recordDelivery({
        recoveryId,
        channel,
        status,
        ...(status === 'failed' ? { failureCode: twilioFailureCode(params.get('ErrorCode')) } : {}),
      });
      return c.json(result, 200);
    } catch (error) {
      logger.error('twilio status callback failed', {
        recoveryId,
        error: error instanceof Error ? error.message : String(error),
      });
      return c.json({ outcome: 'internal_error' }, 500);
    }
  });

  return route;
}

/**
 * Receives WhatsApp messages customers send to our number.
 *
 * Answers with an empty TwiML document: Twilio reads the response as
 * instructions, and anything else is logged there as an error or, worse, sent
 * to the customer.
 */

import { Hono } from 'hono';

import type { ReplyService } from '../../core/reply-service.js';
import { silentLogger, type Logger } from '../../core/types.js';
import { TWILIO_REPLY_PATH } from '../messaging/twilio-messaging.js';
import { verifyTwilioRequest } from './twilio-signature.js';

const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response/>';

export type TwilioReplyWebhookDeps = {
  replies: ReplyService;
  authToken: string;
  /** Public origin of this server, without trailing slash. */
  publicBaseUrl: string;
  logger?: Logger;
};

export function createTwilioReplyRoute(deps: TwilioReplyWebhookDeps): Hono {
  const logger = deps.logger ?? silentLogger;
  const route = new Hono();

  route.post('/', async (c) => {
    const params = new URLSearchParams(await c.req.text());
    const valid = verifyTwilioRequest(c.req, {
      authToken: deps.authToken,
      publicUrl: `${deps.publicBaseUrl}${TWILIO_REPLY_PATH}`,
      params,
    });
    if (!valid) {
      logger.warn('twilio reply webhook rejected', {
        hint: 'PUBLIC_BASE_URL or TWILIO_AUTH_TOKEN may not match',
      });
      return c.json({ outcome: 'unauthorized' }, 401);
    }

    const messageId = params.get('MessageSid');
    const from = params.get('From');
    if (!messageId || !from) return c.json({ outcome: 'invalid_message' }, 400);

    try {
      const result = await deps.replies.handle({
        messageId,
        fromPhone: from.replace(/^whatsapp:/, ''),
        text: params.get('Body') ?? '',
        mediaCount: Number(params.get('NumMedia') ?? 0) || 0,
        // Present when Twilio's own opt-out handling recognised a keyword.
        providerOptOut: params.get('OptOutType') === 'STOP',
      });
      logger.info('customer reply processed', { messageId, outcome: result.outcome });
    } catch (error) {
      logger.error('twilio reply webhook failed', {
        messageId,
        error: error instanceof Error ? error.message : String(error),
      });
      return c.json({ outcome: 'internal_error' }, 500);
    }

    return c.body(EMPTY_TWIML, 200, { 'content-type': 'text/xml; charset=utf-8' });
  });

  return route;
}

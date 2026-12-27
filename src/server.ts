/**
 * HTTP bootstrap. Assembles the Hono app from the wired application and starts
 * listening. Everything domain-related already happened in app.ts.
 */

import { pathToFileURL } from 'node:url';

import { serve } from '@hono/node-server';
import { Hono } from 'hono';

import { createApp, type App } from './app.js';
import { createTwilioReplyRoute } from './interfaces/intake/twilio-reply-webhook.js';
import { createTwilioStatusRoute } from './interfaces/intake/twilio-status-webhook.js';
import { VAPI_WEBHOOK_PATH, createVapiWebhookRoute } from './interfaces/intake/vapi-webhook.js';
import { TWILIO_REPLY_PATH, TWILIO_STATUS_PATH } from './interfaces/messaging/twilio-messaging.js';
import { startRetryLoop } from './retry-loop.js';

const RETRY_INTERVAL_MS = 30_000;
const DAY_MS = 24 * 60 * 60 * 1000;

export function createHttpApp(app: App): Hono {
  const http = new Hono();

  http.get('/health', (c) =>
    c.json({ status: 'ok', provider: app.config.whatsappProvider, time: new Date().toISOString() }),
  );

  http.route(
    VAPI_WEBHOOK_PATH,
    createVapiWebhookRoute({ service: app.service, config: app.config, logger: app.logger }),
  );

  const { twilio, publicBaseUrl } = app.config;
  if (twilio && publicBaseUrl) {
    const shared = { authToken: twilio.authToken, publicBaseUrl, logger: app.logger };
    http.route(TWILIO_STATUS_PATH, createTwilioStatusRoute({ service: app.service, ...shared }));
    http.route(TWILIO_REPLY_PATH, createTwilioReplyRoute({ replies: app.replies, ...shared }));
  }

  return http;
}

function main(): void {
  const app = createApp();
  const http = createHttpApp(app);

  const server = serve({ fetch: http.fetch, port: app.config.port }, (info) => {
    app.logger.info('server listening', {
      port: info.port,
      webhook: VAPI_WEBHOOK_PATH,
      signatureMode: app.config.vapiSignatureMode,
    });
  });

  const retryAll = async () => {
    await app.service.retryDue();
    await app.replies.retryDue();
  };
  const retryLoop = startRetryLoop(retryAll, {
    intervalMs: RETRY_INTERVAL_MS,
    onError: (error) =>
      app.logger.error('retry run failed', {
        error: error instanceof Error ? error.message : String(error),
      }),
  });

  const { dataRetentionDays } = app.config;
  const purgeLoop =
    dataRetentionDays === undefined
      ? undefined
      : startRetryLoop(
          async () => {
            const cutoff = new Date(Date.now() - dataRetentionDays * DAY_MS).toISOString();
            const deleted = await app.persistence.purge(cutoff);
            app.logger.info('expired customer data deleted', { dataRetentionDays, ...deleted });
          },
          {
            intervalMs: DAY_MS,
            onError: (error) =>
              app.logger.error('deleting expired customer data failed', {
                error: error instanceof Error ? error.message : String(error),
              }),
          },
        );

  // Close the database explicitly so WAL files are checkpointed on shutdown.
  const shutdown = (signal: string) => {
    app.logger.info('shutting down', { signal });
    server.close(async () => {
      await Promise.all([retryLoop.stop(), purgeLoop?.stop()]);
      app.close();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// Only start a server when executed directly, so tests can import createHttpApp.
// pathToFileURL, because a folder name with a space is escaped in import.meta.url.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}

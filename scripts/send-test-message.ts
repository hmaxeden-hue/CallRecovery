/**
 * Sends one real WhatsApp message through the configured provider.
 *
 * This is the only way to prove the credentials and the approved templates
 * actually work — the unit tests verify the request shape, not the account.
 *
 *   npm run send-test -- --to +41791234567
 *   npm run send-test -- --to +41791234567 --template customer_incomplete_order
 *   npm run send-test -- --to +41791234567 --owner
 *
 * It bypasses the consent check, so use it for your own number only.
 *
 * With WHATSAPP_PROVIDER=stub nothing leaves the machine; the message is only
 * printed, which makes this safe to run before credentials exist.
 */

import { createApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';
import {
  customerMessage,
  customerTemplate,
  ownerMessage,
  ownerReplyMessage,
  ownerReplyTemplate,
  ownerTemplate,
  ownerUndeliverableMessage,
  ownerUndeliverableTemplate,
  type MessageTemplate,
} from '../src/core/messages.js';
import { MessagingError } from '../src/interfaces/messaging/messaging-port.js';

const TEST_RECOVERY_ID = 'R-TEST';

function option(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

type Variant = { body: string; template: MessageTemplate };

function buildVariant(key: string, phone: string, config: AppConfig): Variant {
  const { timeZone, businessName } = config;
  const at = new Date().toISOString();
  const customer = { recoveryId: TEST_RECOVERY_ID, businessName, at, timeZone };
  const owner = {
    phone,
    name: 'Testkunde',
    reason: 'missed_call' as const,
    recoveryId: TEST_RECOVERY_ID,
    at,
    timeZone,
  };

  switch (key) {
    case 'customer_missed_call':
      return {
        body: customerMessage({ reason: 'missed_call', ...customer }),
        template: customerTemplate({ reason: 'missed_call', ...customer }),
      };
    case 'customer_incomplete_order':
      return {
        body: customerMessage({ reason: 'incomplete_order', ...customer }),
        template: customerTemplate({ reason: 'incomplete_order', ...customer }),
      };
    case 'owner_lost_order':
      return { body: ownerMessage(owner), template: ownerTemplate(owner) };
    case 'owner_undeliverable': {
      const context = { ...owner, code: 'no_consent' as const };
      return {
        body: ownerUndeliverableMessage(context),
        template: ownerUndeliverableTemplate(context),
      };
    }
    case 'owner_customer_reply': {
      const context = {
        phone,
        name: 'Testkunde',
        recoveryId: TEST_RECOVERY_ID,
        text: '2 Harassen Bier\n1 Kiste Mineral',
        mediaCount: 0,
      };
      return { body: ownerReplyMessage(context), template: ownerReplyTemplate(context) };
    }
    default:
      throw new Error(
        `Unbekanntes Template "${key}". Erlaubt: customer_missed_call, ` +
          'customer_incomplete_order, owner_lost_order, owner_undeliverable, owner_customer_reply',
      );
  }
}

async function main(): Promise<void> {
  const app = createApp();
  const toOwner = flag('owner');
  const to = option('to') ?? (toOwner ? app.config.ownerPhone : undefined);

  if (!to) {
    console.error('Bitte Zielnummer angeben: npm run send-test -- --to +41791234567');
    process.exit(1);
  }

  const templateKey = option('template') ?? (toOwner ? 'owner_lost_order' : 'customer_missed_call');
  const variant = buildVariant(templateKey, to, app.config);

  console.log(`Provider: ${app.config.whatsappProvider}`);
  console.log(`An:       ${to}`);
  console.log(`Template: ${variant.template.key} (${variant.template.variables.join(' | ')})\n`);

  const message = { toPhone: to, body: variant.body, template: variant.template, recoveryId: TEST_RECOVERY_ID };

  try {
    if (toOwner) await app.messaging.sendToOwner(message);
    else await app.messaging.sendToCustomer(message);

    console.log('\n✓ Übergeben. Bei einem echten Provider heißt das: angenommen, noch nicht');
    console.log('  zugestellt — die Zustellung meldet der Status-Callback im Server-Log.');
  } catch (error) {
    if (error instanceof MessagingError) {
      console.error(`\n✗ Fehlgeschlagen: ${error.message}`);
      console.error(
        `  code=${error.code} retryable=${error.retryable} ` +
          `providerCode=${error.providerCode ?? '-'} status=${error.status ?? '-'}`,
      );
    } else {
      console.error('\n✗ Unerwarteter Fehler:', error);
    }
    app.close();
    process.exit(1);
  }

  app.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

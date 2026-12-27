/**
 * Environment configuration, validated once at startup.
 *
 * A missing or malformed variable must stop the process with a message that
 * names every problem at once — not one restart per typo. Provider credentials
 * are validated conditionally: switching WHATSAPP_PROVIDER to twilio makes the
 * Twilio variables mandatory in the same pass, so the process never starts
 * half-configured.
 */

import { z } from 'zod';

import { normalizePhone } from './core/phone.js';
import type { TemplateKey } from './core/messages.js';
import { TWILIO_SANDBOX_NUMBER, type TwilioConfig } from './interfaces/messaging/twilio-messaging.js';

const phoneSchema = z
  .string()
  .min(1, 'darf nicht leer sein')
  .refine((value) => normalizePhone(value) !== null, 'muss eine gültige E.164-Nummer sein (z. B. +41791234567)')
  .transform((value) => normalizePhone(value) as string);

const timeZoneSchema = z
  .string()
  .min(1)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat('de-CH', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }, 'muss eine gültige IANA-Zeitzone sein (z. B. Europe/Zurich)');

/** `KEY=` in a .env file means "not set", not "set to nothing". */
const emptyAsUnset = (value: unknown) => (value === '' ? undefined : value);

const publicBaseUrlSchema = z.preprocess(
  emptyAsUnset,
  z
    .string()
    .refine((value) => {
      try {
        const url = new URL(value);
        // Only an origin: a path would silently break the signature check.
        return url.protocol === 'https:' && url.pathname === '/' && !url.search && !url.username;
      } catch {
        return false;
      }
    }, 'muss eine https-Adresse ohne Pfad sein (z. B. https://recovery.example.ch)')
    .transform((value) => new URL(value).origin)
    .optional(),
);

const TEST_BUSINESS_NAME = 'Testbetrieb';

const envSchema = z.object({
  VAPI_WEBHOOK_SECRET: z.string().min(1, 'darf nicht leer sein'),
  VAPI_SIGNATURE_MODE: z.enum(['shared_secret', 'hmac_sha256']).default('shared_secret'),
  WHATSAPP_PROVIDER: z.enum(['stub', 'twilio', 'meta_cloud']).default('stub'),
  OWNER_PHONE: phoneSchema,
  DATABASE_PATH: z.string().min(1).default('./data/recovery.sqlite'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  TIMEZONE: timeZoneSchema.default('Europe/Zurich'),
  PUBLIC_BASE_URL: publicBaseUrlSchema,
  BUSINESS_NAME: z.preprocess(emptyAsUnset, z.string().trim().max(60).default(TEST_BUSINESS_NAME)),
  ALLOWED_PHONE_PREFIXES: z.preprocess(
    emptyAsUnset,
    z
      .string()
      .default('+41')
      .transform((value) => value.split(',').map((prefix) => prefix.trim()))
      .refine(
        (prefixes) => prefixes.every((prefix) => /^\+[1-9]\d{0,3}$/.test(prefix)),
        'muss eine Liste von Landesvorwahlen sein (z. B. +41 oder +41,+423)',
      ),
  ),
  DATA_RETENTION_DAYS: z.preprocess(
    emptyAsUnset,
    z.coerce.number().int().min(7).max(3650).optional(),
  ),
  CUSTOMER_COOLDOWN_MINUTES: z.preprocess(
    emptyAsUnset,
    z.coerce.number().int().min(0).max(1440).default(60),
  ),
});

/** Content SIDs are template ids from the Twilio Content Template Builder. */
const contentSidSchema = z
  .string()
  .min(1, 'darf nicht leer sein')
  .refine((value) => value.startsWith('HX'), 'muss eine Twilio Content SID sein (beginnt mit "HX")');

const twilioAccountSchema = z.object({
  TWILIO_ACCOUNT_SID: z
    .string()
    .min(1, 'darf nicht leer sein')
    .refine((value) => value.startsWith('AC'), 'muss mit "AC" beginnen'),
  TWILIO_AUTH_TOKEN: z.string().min(1, 'darf nicht leer sein'),
  TWILIO_WHATSAPP_FROM: phoneSchema,
});

const twilioTemplateSchema = z.object({
  TWILIO_CONTENT_SID_CUSTOMER_MISSED_CALL: contentSidSchema,
  TWILIO_CONTENT_SID_CUSTOMER_INCOMPLETE_ORDER: contentSidSchema,
  TWILIO_CONTENT_SID_OWNER_LOST_ORDER: contentSidSchema,
  TWILIO_CONTENT_SID_OWNER_UNDELIVERABLE: contentSidSchema,
  TWILIO_CONTENT_SID_OWNER_CUSTOMER_REPLY: contentSidSchema,
});

const allowFreeformSchema = z.object({
  TWILIO_ALLOW_FREEFORM: z.preprocess(emptyAsUnset, z.enum(['true', 'false']).default('false')),
});

export type WhatsappProvider = z.infer<typeof envSchema>['WHATSAPP_PROVIDER'];
export type VapiSignatureMode = z.infer<typeof envSchema>['VAPI_SIGNATURE_MODE'];

export type AppConfig = {
  vapiWebhookSecret: string;
  vapiSignatureMode: VapiSignatureMode;
  whatsappProvider: WhatsappProvider;
  /** Normalized E.164. */
  ownerPhone: string;
  databasePath: string;
  port: number;
  timeZone: string;
  /** No second WhatsApp to the same caller within this time. 0 = off. */
  customerCooldownMinutes: number;
  businessName: string;
  /** Customers outside these country codes are left to the owner. */
  allowedPhonePrefixes: string[];
  /** Customer data is deleted after this many days. Unset: never. */
  dataRetentionDays?: number;
  /** Public https origin, no trailing slash. Needed for delivery reports. */
  publicBaseUrl?: string;
  /** Present exactly when whatsappProvider is "twilio". */
  twilio?: TwilioConfig;
};

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Ungültige Konfiguration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

function describeIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const key = issue.path.join('.') || '(unbekannt)';
    const detail = issue.code === 'invalid_type' ? 'fehlt' : issue.message;
    return `${key}: ${detail}`;
  });
}

/**
 * Validates everything Twilio needs. Adds to `problems` instead of throwing, so
 * the caller can report them together with the others.
 */
function loadTwilioConfig(env: NodeJS.ProcessEnv, problems: string[]): TwilioConfig | undefined {
  const account = twilioAccountSchema.safeParse(env);
  if (!account.success) problems.push(...describeIssues(account.error));

  const freeform = allowFreeformSchema.safeParse(env);
  if (!freeform.success) problems.push(...describeIssues(freeform.error));

  if (freeform.success && freeform.data.TWILIO_ALLOW_FREEFORM === 'true') {
    // Two independent locks. The sender check is the one that counts: a real
    // sender can never run in this mode, whatever NODE_ENV says.
    if (env['NODE_ENV'] === 'production') {
      problems.push('TWILIO_ALLOW_FREEFORM: ist nur zum Testen und mit NODE_ENV=production gesperrt');
    }
    if (account.success && account.data.TWILIO_WHATSAPP_FROM !== TWILIO_SANDBOX_NUMBER) {
      problems.push(
        `TWILIO_ALLOW_FREEFORM: geht nur mit der Twilio-Sandbox (TWILIO_WHATSAPP_FROM=${TWILIO_SANDBOX_NUMBER})`,
      );
    }
    if (!account.success) return undefined;
    return { ...toAccount(account.data), contentSids: {}, sandboxFreeform: true };
  }

  // Real customers from here on: nothing that concerns them may be left open.
  if (!env['BUSINESS_NAME']?.trim()) {
    problems.push('BUSINESS_NAME: fehlt (steht in jeder Nachricht an Kunden)');
  }
  if (!env['DATA_RETENTION_DAYS']) {
    problems.push('DATA_RETENTION_DAYS: fehlt (Löschfrist für Kundendaten in Tagen, z. B. 90)');
  }

  const templates = twilioTemplateSchema.safeParse(env);
  if (!templates.success) problems.push(...describeIssues(templates.error));
  if (!account.success || !templates.success) return undefined;

  const contentSids: Record<TemplateKey, string> = {
    customer_missed_call: templates.data.TWILIO_CONTENT_SID_CUSTOMER_MISSED_CALL,
    customer_incomplete_order: templates.data.TWILIO_CONTENT_SID_CUSTOMER_INCOMPLETE_ORDER,
    owner_lost_order: templates.data.TWILIO_CONTENT_SID_OWNER_LOST_ORDER,
    owner_undeliverable: templates.data.TWILIO_CONTENT_SID_OWNER_UNDELIVERABLE,
    owner_customer_reply: templates.data.TWILIO_CONTENT_SID_OWNER_CUSTOMER_REPLY,
  };
  return { ...toAccount(account.data), contentSids };
}

function toAccount(parsed: z.infer<typeof twilioAccountSchema>) {
  return {
    accountSid: parsed.TWILIO_ACCOUNT_SID,
    authToken: parsed.TWILIO_AUTH_TOKEN,
    whatsappFrom: parsed.TWILIO_WHATSAPP_FROM,
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const base = envSchema.safeParse(env);
  const problems = base.success ? [] : describeIssues(base.error);

  // Provider credentials are checked in the same pass, so a fresh install sees
  // every missing variable at once instead of discovering them one restart at
  // a time. `env` is read directly because base parsing may have failed.
  const wantsTwilio = (env['WHATSAPP_PROVIDER'] ?? 'stub') === 'twilio';
  const twilio = wantsTwilio ? loadTwilioConfig(env, problems) : undefined;

  if (problems.length > 0) throw new ConfigError(problems);
  if (!base.success) throw new ConfigError(['unbekannter Konfigurationsfehler']);

  const parsed = base.data;
  return {
    vapiWebhookSecret: parsed.VAPI_WEBHOOK_SECRET,
    vapiSignatureMode: parsed.VAPI_SIGNATURE_MODE,
    whatsappProvider: parsed.WHATSAPP_PROVIDER,
    ownerPhone: parsed.OWNER_PHONE,
    databasePath: parsed.DATABASE_PATH,
    port: parsed.PORT,
    timeZone: parsed.TIMEZONE,
    customerCooldownMinutes: parsed.CUSTOMER_COOLDOWN_MINUTES,
    businessName: parsed.BUSINESS_NAME,
    allowedPhonePrefixes: parsed.ALLOWED_PHONE_PREFIXES,
    ...(parsed.DATA_RETENTION_DAYS ? { dataRetentionDays: parsed.DATA_RETENTION_DAYS } : {}),
    ...(parsed.PUBLIC_BASE_URL ? { publicBaseUrl: parsed.PUBLIC_BASE_URL } : {}),
    ...(twilio ? { twilio } : {}),
  };
}

/** Entry-point helper: print the problems plainly and stop. */
export function loadConfigOrExit(env: NodeJS.ProcessEnv = process.env): AppConfig {
  try {
    return loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      console.error('\nVorlage: .env.example nach .env kopieren und ausfüllen.');
      process.exit(1);
    }
    throw error;
  }
}

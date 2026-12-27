/**
 * German message templates. Pure functions of the form (ctx) => string, so
 * every wording change can be tested without a running server or provider.
 *
 * Two representations of the same message, deliberately kept side by side:
 *
 *  - the rendered text, used by the stub, the logs, and later by phase 3 when
 *    the customer has replied and free-form text is allowed;
 *  - a MessageTemplate descriptor, because WhatsApp only accepts pre-approved
 *    templates for business-initiated messages and a phone call does not open
 *    the 24-hour free-form window.
 *
 * The descriptor names a domain-level key, never a provider template id — the
 * adapter resolves the key to a Twilio Content SID or a Meta template name.
 * A test asserts that every template variable also appears in the rendered
 * text, so the two representations cannot drift apart.
 *
 * Style rules for customer-facing text: Sie-Form, Swiss-compatible, no emoji,
 * no name (the caller name from a voice agent is unreliable — it lands in the
 * owner notification instead, where a wrong guess costs nothing).
 */

import type { FailureCode, RecoveryReason } from './types.js';

/** Domain-level identity of an approved WhatsApp template. */
export type TemplateKey =
  | 'customer_missed_call'
  | 'customer_incomplete_order'
  | 'owner_lost_order'
  | 'owner_undeliverable'
  | 'owner_customer_reply';

export type MessageTemplate = {
  key: TemplateKey;
  /** BCP-47-ish language tag as WhatsApp expects it. */
  language: string;
  /** Positional values for {{1}}, {{2}}, … in the approved body. */
  variables: string[];
};

export const TEMPLATE_LANGUAGE = 'de';

export type CustomerMessageContext = {
  reason: RecoveryReason;
  recoveryId: string;
  /** WhatsApp shows only a number to people who have not saved the contact. */
  businessName: string;
  /** ISO timestamp of the call. */
  at: string;
  timeZone: string;
};

export type OwnerMessageContext = {
  /** E.164 number of the customer. */
  phone: string;
  name?: string | null;
  reason: RecoveryReason;
  recoveryId: string;
  /** The caller was messaged moments ago and is calling again. */
  isRepeat?: boolean;
  /** ISO timestamp of the call. */
  at: string;
  /** IANA time zone the owner reads times in, e.g. "Europe/Zurich". */
  timeZone: string;
};

export type UndeliverableMessageContext = OwnerMessageContext & {
  /** Why the customer got no WhatsApp. */
  code: FailureCode;
};

export type ReplyMessageContext = {
  phone: string;
  name?: string | null;
  recoveryId: string | null;
  text: string;
  mediaCount: number;
  /** The number is blocked from now on. */
  optedOut?: boolean;
};

const REASON_LABELS: Record<RecoveryReason, string> = {
  missed_call: 'Verpasster Anruf',
  incomplete_order: 'Unvollständige Bestellung',
};

/**
 * Short German labels for delivery failures. They are shown to the owner, so
 * they say what to do about it rather than quoting a provider error code.
 */
const FAILURE_LABELS: Record<FailureCode, string> = {
  invalid_number: 'Ungültige Rufnummer',
  not_on_whatsapp: 'Nummer nicht bei WhatsApp registriert',
  recipient_opted_out: 'Kunde möchte keine WhatsApp (STOP)',
  no_consent: 'Keine Zustimmung für WhatsApp',
  country_not_allowed: 'Land nicht freigeschaltet',
  recipient_not_opted_in: 'Empfänger hat dem WhatsApp-Empfang nicht zugestimmt',
  template_rejected: 'Nachrichtenvorlage nicht freigegeben',
  authentication: 'Zugangsdaten abgelehnt',
  rate_limited: 'Versandlimit erreicht',
  provider_unavailable: 'Anbieter nicht erreichbar',
  network: 'Netzwerkfehler',
  unknown: 'Unbekannter Fehler',
};

export function reasonLabel(reason: RecoveryReason): string {
  return REASON_LABELS[reason];
}

export function failureLabel(code: FailureCode): string {
  return FAILURE_LABELS[code];
}

/**
 * Renders the ISO timestamp as local wall-clock time for the owner.
 * Vapi reports UTC; "14:32" is the only value an owner can act on.
 */
export function formatLocalTime(at: string, timeZone: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return 'unbekannt';

  return new Intl.DateTimeFormat('de-CH', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

/** Reuses the approved owner template: only the value of "Grund" changes. */
function ownerReason(ctx: OwnerMessageContext): string {
  return ctx.isRepeat ? `${reasonLabel(ctx.reason)} (ruft erneut an)` : reasonLabel(ctx.reason);
}

function displayName(name: string | null | undefined): string {
  return name?.trim() ? name.trim() : 'unbekannt';
}

// ─── Customer ────────────────────────────────────────────────────────────────

/**
 * Deliberately no invitation to order: it says what happened and offers a call
 * back. That keeps it a service message rather than advertising, both for
 * WhatsApp's pricing category and for the law on unsolicited advertising.
 */
export function customerMessage(ctx: CustomerMessageContext): string {
  const time = formatLocalTime(ctx.at, ctx.timeZone);
  const event =
    ctx.reason === 'missed_call'
      ? `Ihr Anruf um ${time} Uhr wurde unterbrochen. Sollen wir Sie zurückrufen?`
      : `Ihre Bestellung im Anruf um ${time} Uhr ist nicht vollständig bei uns angekommen. ` +
        'Sollen wir Sie dazu zurückrufen?';

  return (
    `Guten Tag, hier ist ${ctx.businessName}. ${event} Antworten Sie mit JA. ` +
    `Referenz: ${ctx.recoveryId}. ` +
    'Mit STOP erhalten Sie keine Nachrichten mehr von uns.'
  );
}

export function customerTemplate(ctx: CustomerMessageContext): MessageTemplate {
  return {
    key: ctx.reason === 'missed_call' ? 'customer_missed_call' : 'customer_incomplete_order',
    language: TEMPLATE_LANGUAGE,
    variables: [ctx.businessName, formatLocalTime(ctx.at, ctx.timeZone), ctx.recoveryId],
  };
}

// ─── Owner: possible lost order ──────────────────────────────────────────────

export function ownerMessage(ctx: OwnerMessageContext): string {
  return [
    '⚠️ Mögliche verlorene Bestellung',
    `Nummer: ${ctx.phone}`,
    `Name: ${displayName(ctx.name)}`,
    `Grund: ${ownerReason(ctx)}`,
    `Referenz: ${ctx.recoveryId}`,
    `Zeit: ${formatLocalTime(ctx.at, ctx.timeZone)} Uhr`,
  ].join('\n');
}

export function ownerTemplate(ctx: OwnerMessageContext): MessageTemplate {
  return {
    key: 'owner_lost_order',
    language: TEMPLATE_LANGUAGE,
    variables: [
      ctx.phone,
      displayName(ctx.name),
      ownerReason(ctx),
      ctx.recoveryId,
      formatLocalTime(ctx.at, ctx.timeZone),
    ],
  };
}

// ─── Owner: the customer got no message ──────────────────────────────────────

/**
 * Sent when the customer could not or must not be messaged. Without it the call
 * would disappear in silence. For callers who never agreed to WhatsApp this is
 * the only message, so it carries everything needed to call back.
 */
export function ownerUndeliverableMessage(ctx: UndeliverableMessageContext): string {
  return [
    '⚠️ Rückruf nötig',
    `Nummer: ${ctx.phone}`,
    `Name: ${displayName(ctx.name)}`,
    `Grund: ${ownerReason(ctx)}`,
    `Referenz: ${ctx.recoveryId}`,
    `Zeit: ${formatLocalTime(ctx.at, ctx.timeZone)} Uhr`,
    `Keine WhatsApp an den Kunden: ${failureLabel(ctx.code)}`,
    'Bitte den Kunden manuell zurückrufen.',
  ].join('\n');
}

export function ownerUndeliverableTemplate(ctx: UndeliverableMessageContext): MessageTemplate {
  return {
    ...ownerTemplate(ctx),
    key: 'owner_undeliverable',
    variables: [...ownerTemplate(ctx).variables, failureLabel(ctx.code)],
  };
}

// ─── Owner: the customer answered ────────────────────────────────────────────

/** An approved WhatsApp body may hold 1024 characters in total. */
const MAX_REPLY_LENGTH = 700;

/**
 * The reply as a single template variable: line breaks are not allowed there,
 * but in an order they separate items, so they become " / ". Never empty,
 * because WhatsApp rejects empty variables.
 */
export function replyExcerpt(text: string, mediaCount: number): string {
  const lines = text
    .split(/[\r\n]+/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line !== '');
  const joined = lines.join(' / ');
  const shortened =
    joined.length > MAX_REPLY_LENGTH ? `${joined.slice(0, MAX_REPLY_LENGTH)}… (gekürzt)` : joined;

  const media =
    mediaCount > 0 ? `[${mediaCount} ${mediaCount === 1 ? 'Anhang' : 'Anhänge'}, siehe Twilio]` : '';
  return [shortened, media].filter((part) => part !== '').join(' ') || '(ohne Text)';
}

function replyText(ctx: ReplyMessageContext): string {
  const excerpt = replyExcerpt(ctx.text, ctx.mediaCount);
  return ctx.optedOut ? `${excerpt} (bekommt keine WhatsApp mehr)` : excerpt;
}

export function ownerReplyMessage(ctx: ReplyMessageContext): string {
  return [
    '💬 Kunde hat geantwortet',
    `Nummer: ${ctx.phone}`,
    `Name: ${displayName(ctx.name)}`,
    `Referenz: ${ctx.recoveryId ?? 'keine'}`,
    `Nachricht: ${replyText(ctx)}`,
    'Bitte beim Kunden melden.',
  ].join('\n');
}

export function ownerReplyTemplate(ctx: ReplyMessageContext): MessageTemplate {
  return {
    key: 'owner_customer_reply',
    language: TEMPLATE_LANGUAGE,
    variables: [
      ctx.phone,
      displayName(ctx.name),
      ctx.recoveryId ?? 'keine',
      replyText(ctx),
    ],
  };
}

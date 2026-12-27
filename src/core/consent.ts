/**
 * Who may be messaged. Pure rules, no I/O.
 *
 * WhatsApp requires that a person agreed to hear from the business; having
 * called is not enough. Consent is kept per phone number and apart from the
 * customer record, because a STOP has to outlive every deletion.
 */

/**
 * `declined` is a "no" to one question and can turn into a "yes" next time.
 * `withdrawn` is a STOP and stays until the person takes it back in writing.
 */
export type ConsentState = 'granted' | 'declined' | 'withdrawn';

/**
 * call: answer to the voice agent. whatsapp: STOP or START sent to us.
 * provider: WhatsApp or Twilio reports a block. manual: entered by the owner.
 */
export type ConsentSource = 'call' | 'whatsapp' | 'provider' | 'manual';

export type ContactConsent = {
  /** E.164 */
  phone: string;
  state: ConsentState;
  source: ConsentSource;
  /** Where the proof is: a call id, message id, or a note from the owner. */
  reference: string | null;
  changedAt: string;
};

export type ConsentChange = ContactConsent & {
  /** Set only when the person themselves, or the owner knowingly, lifts a STOP. */
  liftsWithdrawal?: boolean;
};

/** Returns the new state, or null when the change must not take effect. */
export function applyConsentChange(
  current: ContactConsent | null,
  change: ConsentChange,
): ContactConsent | null {
  const { liftsWithdrawal = false, ...next } = change;
  if (!current) return next;

  // A voice agent mishearing a "yes" must never undo a STOP.
  if (current.state === 'withdrawn' && !liftsWithdrawal) return null;
  // A STOP counts whenever it arrives; anything else only if it is news.
  if (next.state !== 'withdrawn' && next.changedAt < current.changedAt) return null;
  return next;
}

/** Why a customer must not be messaged. */
export type ContactBlock = 'no_consent' | 'recipient_opted_out' | 'country_not_allowed';

export type ContactRules = {
  /** False only in the sandbox, where joining it is the consent. */
  requireConsent: boolean;
  /** Country codes such as "+41". */
  allowedPhonePrefixes: string[];
};

export function contactBlock(
  phone: string,
  consent: ContactConsent | null,
  rules: ContactRules,
): ContactBlock | null {
  if (consent?.state === 'withdrawn') return 'recipient_opted_out';
  if (!rules.allowedPhonePrefixes.some((prefix) => phone.startsWith(prefix))) {
    return 'country_not_allowed';
  }
  if (rules.requireConsent && consent?.state !== 'granted') return 'no_consent';
  return null;
}

const STOP_WORDS = new Set([
  'stop',
  'stopp',
  'stoppen',
  'stopall',
  'unsubscribe',
  'abmelden',
  'abbestellen',
  'austragen',
]);

/**
 * Recognises an opt-out or its reversal in a message.
 *
 * Generous towards STOP: the message still reaches the owner, so a false hit
 * costs one WhatsApp, a miss breaks a promise. Strict towards START.
 */
export function consentKeyword(text: string): 'stop' | 'start' | null {
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  const [first] = words;
  if (first === undefined) return null;

  if (words.length === 1 && first === 'start') return 'start';
  if (first === 'stop' || first === 'stopp') return 'stop';
  return words.length <= 3 && words.some((word) => STOP_WORDS.has(word)) ? 'stop' : null;
}

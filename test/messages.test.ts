import { describe, expect, it } from 'vitest';

import {
  customerMessage,
  customerTemplate,
  failureLabel,
  formatLocalTime,
  ownerMessage,
  ownerReplyMessage,
  ownerReplyTemplate,
  ownerTemplate,
  replyExcerpt,
  ownerUndeliverableMessage,
  ownerUndeliverableTemplate,
  reasonLabel,
  type MessageTemplate,
} from '../src/core/messages.js';
import type { FailureCode } from '../src/core/types.js';

const TZ = 'Europe/Zurich';

const customer = {
  recoveryId: 'R-7F3K',
  businessName: 'Getränke Muster',
  at: '2026-08-09T12:32:00.000Z',
  timeZone: TZ,
};

const undeliverable = {
  phone: '+41791234567',
  name: 'Meier',
  reason: 'missed_call' as const,
  recoveryId: 'R-7F3K',
  at: '2026-08-09T12:32:00.000Z',
  timeZone: TZ,
};

describe('customerMessage', () => {
  it('renders the missed-call text with the reference', () => {
    expect(customerMessage({ reason: 'missed_call', ...customer })).toBe(
      'Guten Tag, hier ist Getränke Muster. Ihr Anruf um 14:32 Uhr wurde unterbrochen. ' +
        'Sollen wir Sie zurückrufen? Antworten Sie mit JA. Referenz: R-7F3K. ' +
        'Mit STOP erhalten Sie keine Nachrichten mehr von uns.',
    );
  });

  it('renders the incomplete-order text with the reference', () => {
    expect(customerMessage({ reason: 'incomplete_order', ...customer })).toBe(
      'Guten Tag, hier ist Getränke Muster. Ihre Bestellung im Anruf um 14:32 Uhr ist nicht ' +
        'vollständig bei uns angekommen. Sollen wir Sie dazu zurückrufen? Antworten Sie mit JA. ' +
        'Referenz: R-7F3K. Mit STOP erhalten Sie keine Nachrichten mehr von uns.',
    );
  });

  it('uses the Sie form and no emoji, for both reasons', () => {
    for (const reason of ['missed_call', 'incomplete_order'] as const) {
      const text = customerMessage({ reason, ...customer });
      expect(text).toMatch(/\bSie\b/);
      expect(text).not.toMatch(/\bdu\b|\bDu\b|\bdein/i);
      expect(text).not.toMatch(/\p{Extended_Pictographic}/u);
    }
  });

  it('never addresses the customer by name', () => {
    const text = customerMessage({ reason: 'incomplete_order', ...customer });
    expect(text).not.toMatch(/Herr|Frau/);
    expect(text.startsWith('Guten Tag,')).toBe(true);
  });

  it('never ends on a variable — WhatsApp rejects such templates', () => {
    for (const reason of ['missed_call', 'incomplete_order'] as const) {
      expect(customerMessage({ reason, ...customer }).endsWith('R-7F3K')).toBe(false);
    }
  });
});

describe('ownerMessage', () => {
  const base = {
    phone: '+41791234567',
    reason: 'missed_call' as const,
    recoveryId: 'R-7F3K',
    at: '2026-08-09T12:32:00.000Z',
    timeZone: TZ,
  };

  it('lists number, name, reason, reference and local time', () => {
    expect(ownerMessage({ ...base, name: 'Meier' })).toBe(
      '⚠️ Mögliche verlorene Bestellung\n' +
        'Nummer: +41791234567\n' +
        'Name: Meier\n' +
        'Grund: Verpasster Anruf\n' +
        'Referenz: R-7F3K\n' +
        'Zeit: 14:32 Uhr',
    );
  });

  it('falls back to "unbekannt" when no name was captured', () => {
    expect(ownerMessage({ ...base, name: null })).toContain('Name: unbekannt');
    expect(ownerMessage({ ...base, name: '   ' })).toContain('Name: unbekannt');
    expect(ownerMessage(base)).toContain('Name: unbekannt');
  });

  it('labels an incomplete order', () => {
    expect(ownerMessage({ ...base, reason: 'incomplete_order' })).toContain(
      'Grund: Unvollständige Bestellung',
    );
  });
});

describe('ownerUndeliverableMessage', () => {
  it('says what failed and what to do about it', () => {
    expect(
      ownerUndeliverableMessage({ ...undeliverable, code: 'not_on_whatsapp' }),
    ).toBe(
      '⚠️ Rückruf nötig\n' +
        'Nummer: +41791234567\n' +
        'Name: Meier\n' +
        'Grund: Verpasster Anruf\n' +
        'Referenz: R-7F3K\n' +
        'Zeit: 14:32 Uhr\n' +
        'Keine WhatsApp an den Kunden: Nummer nicht bei WhatsApp registriert\n' +
        'Bitte den Kunden manuell zurückrufen.',
    );
  });

  it('has a German label for every failure code', () => {
    const codes: FailureCode[] = [
      'no_consent',
      'recipient_opted_out',
      'country_not_allowed',
      'invalid_number',
      'not_on_whatsapp',
      'template_rejected',
      'authentication',
      'rate_limited',
      'provider_unavailable',
      'network',
      'unknown',
    ];

    for (const code of codes) {
      expect(failureLabel(code)).toMatch(/\S/);
      expect(failureLabel(code)).not.toMatch(/undefined/);
    }
  });
});

describe('templates', () => {
  const ownerContext = {
    phone: '+41791234567',
    name: 'Meier',
    reason: 'missed_call' as const,
    recoveryId: 'R-7F3K',
    at: '2026-08-09T12:32:00.000Z',
    timeZone: TZ,
  };

  it('picks the template that matches the reason', () => {
    expect(customerTemplate({ reason: 'missed_call', ...customer })).toEqual({
      key: 'customer_missed_call',
      language: 'de',
      variables: ['Getränke Muster', '14:32', 'R-7F3K'],
    });
    expect(customerTemplate({ reason: 'incomplete_order', ...customer }).key).toBe(
      'customer_incomplete_order',
    );
  });

  it('fills the owner template in the approved variable order', () => {
    expect(ownerTemplate(ownerContext)).toEqual({
      key: 'owner_lost_order',
      language: 'de',
      variables: ['+41791234567', 'Meier', 'Verpasster Anruf', 'R-7F3K', '14:32'],
    });
  });

  it('fills the undeliverable template', () => {
    expect(
      ownerUndeliverableTemplate({ ...undeliverable, code: 'invalid_number' }),
    ).toEqual({
      key: 'owner_undeliverable',
      language: 'de',
      variables: [
        '+41791234567',
        'Meier',
        'Verpasster Anruf',
        'R-7F3K',
        '14:32',
        'Ungültige Rufnummer',
      ],
    });
  });

  /**
   * The rendered text and the template variables are two views of the same
   * message. If a wording change drops a value from one of them, the real
   * WhatsApp and the stub output would disagree — this catches that.
   */
  it('keeps every template variable present in the rendered text', () => {
    const pairs: Array<[MessageTemplate, string]> = [
      [
        customerTemplate({ reason: 'missed_call', ...customer }),
        customerMessage({ reason: 'missed_call', ...customer }),
      ],
      [
        customerTemplate({ reason: 'incomplete_order', ...customer }),
        customerMessage({ reason: 'incomplete_order', ...customer }),
      ],
      [ownerTemplate(ownerContext), ownerMessage(ownerContext)],
      [
        ownerUndeliverableTemplate({ ...undeliverable, code: 'not_on_whatsapp' }),
        ownerUndeliverableMessage({ ...undeliverable, code: 'not_on_whatsapp' }),
      ],
    ];

    const reply = {
      phone: '+41791234567',
      name: 'Meier',
      recoveryId: 'R-7F3K',
      text: '2 Harassen Bier\r\n\n1 Kiste Mineral',
      mediaCount: 1,
    };
    pairs.push([ownerReplyTemplate(reply), ownerReplyMessage(reply)]);

    for (const [template, text] of pairs) {
      for (const variable of template.variables) {
        expect(text).toContain(variable);
      }
    }
  });

  it('never puts a newline into a variable — WhatsApp rejects those', () => {
    const templates = [
      customerTemplate({ reason: 'missed_call', ...customer }),
      ownerTemplate(ownerContext),
      ownerUndeliverableTemplate({ ...undeliverable, code: 'unknown' }),
    ];

    for (const template of templates) {
      for (const variable of template.variables) {
        expect(variable).not.toMatch(/[\n\r\t]/);
      }
    }
  });
});

describe('ownerReplyMessage', () => {
  it('tells the owner when the number is blocked from now on', () => {
    const reply = { phone: '+41791234567', name: null, recoveryId: null, text: 'STOP', mediaCount: 0 };
    expect(ownerReplyMessage({ ...reply, optedOut: true })).toContain(
      'Nachricht: STOP (bekommt keine WhatsApp mehr)',
    );
    expect(ownerReplyMessage(reply)).toContain('Nachricht: STOP\n');
  });
});

describe('replyExcerpt', () => {
  it('keeps order lines apart on one line', () => {
    expect(replyExcerpt('2 Harassen Bier\r\n\n 1 Kiste\tMineral\n', 0)).toBe(
      '2 Harassen Bier / 1 Kiste Mineral',
    );
  });

  it('is never empty, and says when something is missing', () => {
    expect(replyExcerpt('  ', 0)).toBe('(ohne Text)');
    expect(replyExcerpt('', 1)).toBe('[1 Anhang, siehe Twilio]');
    expect(replyExcerpt('Foto', 2)).toBe('Foto [2 Anhänge, siehe Twilio]');
    expect(replyExcerpt('x'.repeat(2_000), 0)).toMatch(/^x{700}… \(gekürzt\)$/);
  });
});

describe('formatLocalTime', () => {
  it('converts UTC to the local wall-clock time the owner reads', () => {
    expect(formatLocalTime('2026-08-09T12:32:00.000Z', TZ)).toBe('14:32'); // CEST
    expect(formatLocalTime('2026-01-09T12:32:00.000Z', TZ)).toBe('13:32'); // CET
  });

  it('degrades gracefully on an unparsable timestamp', () => {
    expect(formatLocalTime('not-a-date', TZ)).toBe('unbekannt');
  });
});

describe('reasonLabel', () => {
  it('maps both reasons to German labels', () => {
    expect(reasonLabel('missed_call')).toBe('Verpasster Anruf');
    expect(reasonLabel('incomplete_order')).toBe('Unvollständige Bestellung');
  });
});

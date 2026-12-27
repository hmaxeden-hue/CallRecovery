/**
 * Shows and records who may be messaged on WhatsApp.
 *
 *   npm run consent -- show  +41791234567
 *   npm run consent -- grant +41791234567 --note "Formular vom 3.2.2027"
 *   npm run consent -- block +41791234567
 *
 * `grant` is for customers who agreed on paper or on a website. It refuses a
 * number that sent STOP, unless --after-stop confirms they agreed again since.
 */

import { loadConfigOrExit } from '../src/config.js';
import { normalizePhone } from '../src/core/phone.js';
import { SqlitePersistence } from '../src/interfaces/persistence/sqlite-persistence.js';

const STATE_LABELS = {
  granted: 'hat zugestimmt',
  declined: 'hat abgelehnt',
  withdrawn: 'gesperrt (STOP)',
} as const;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const [action, rawPhone] = process.argv.slice(2);
const phone = normalizePhone(rawPhone);
if (!action || !['show', 'grant', 'block'].includes(action) || !phone) {
  fail('Aufruf: npm run consent -- show|grant|block +41791234567 [--note "…"] [--after-stop]');
}

const noteIndex = process.argv.indexOf('--note');
const note = noteIndex === -1 ? null : (process.argv[noteIndex + 1] ?? null);
if (action === 'grant' && !note) {
  fail('Bitte mit --note angeben, wo die Zustimmung belegt ist, z. B. --note "Formular vom 3.2.2027"');
}

const persistence = new SqlitePersistence({ databasePath: loadConfigOrExit().databasePath });
try {
  if (action !== 'show') {
    const applied = await persistence.consents.apply({
      phone,
      state: action === 'grant' ? 'granted' : 'withdrawn',
      source: 'manual',
      reference: note,
      changedAt: new Date().toISOString(),
      liftsWithdrawal: process.argv.includes('--after-stop'),
    });
    if (!applied && action === 'grant') {
      console.error(
        'Nicht geändert: Diese Nummer hat STOP geschickt. Hat die Person danach erneut zugestimmt, ' +
          'den Befehl mit --after-stop wiederholen.',
      );
      process.exitCode = 1;
    }
  }

  const consent = await persistence.consents.find(phone);
  console.log(
    consent
      ? `${phone}: ${STATE_LABELS[consent.state]}, seit ${consent.changedAt}, ` +
          `Quelle ${consent.source}${consent.reference ? ` (${consent.reference})` : ''}`
      : `${phone}: keine Zustimmung gespeichert`,
  );
} finally {
  persistence.close();
}

/**
 * What happened to the missed calls, and whom to call back by hand.
 *
 *   npm run report                # last 30 days
 *   npm run report -- --days 7
 *
 * Reads the local database only and sends nothing.
 */

import { loadConfigOrExit } from '../src/config.js';
import { failureLabel, replyExcerpt } from '../src/core/messages.js';
import { SqlitePersistence } from '../src/interfaces/persistence/sqlite-persistence.js';

const index = process.argv.indexOf('--days');
const days = index === -1 ? 30 : Number(process.argv[index + 1]);
if (!Number.isFinite(days) || days <= 0) {
  console.error('--days braucht eine positive Zahl, z. B. --days 7');
  process.exit(1);
}

const config = loadConfigOrExit();
const persistence = new SqlitePersistence({ databasePath: config.databasePath });
const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
const recoveries = persistence.listWithPhone(since);
const replies = persistence.listReplies().filter((reply) => reply.receivedAt >= since);
persistence.close();

const count = (test: (recovery: (typeof recoveries)[number]) => boolean) =>
  String(recoveries.filter(test).length).padStart(5);

console.log(`\nVerpasste Bestellungen, letzte ${days} Tage\n`);
console.log(`${count(() => true)}  Anrufe ohne abgeschlossene Bestellung`);
console.log(`${count((r) => r.repeatOf !== null)}  davon erneute Anrufe, ohne zweite WhatsApp`);
console.log(`${count((r) => r.notifiedAt !== null)}  WhatsApp vom Anbieter angenommen`);
console.log(
  `${count((r) => r.deliveryStatus === 'delivered' || r.deliveryStatus === 'read')}  davon nachweislich zugestellt`,
);
console.log(`${count((r) => r.deliveryStatus === 'read')}  davon gelesen`);
console.log(`${count((r) => r.status === 'resumed')}  Kunde hat geantwortet`);
console.log(`${count((r) => r.status === 'pending')}  Versand noch offen`);
console.log(`${count((r) => r.failureCode === 'no_consent')}  keine Zustimmung, direkt an den Betrieb`);
console.log(
  `${count((r) => r.status === 'closed' && r.failureCode !== 'no_consent')}  aus anderem Grund nicht erreicht`,
);

// Undeliverable ones, plus repeat callers the owner has not been told about.
const callBack = recoveries.filter(
  (r) =>
    (r.failureCode !== null && r.status === 'closed') ||
    (r.repeatOf !== null && r.ownerAlert !== 'sent'),
);
const time = new Intl.DateTimeFormat('de-CH', {
  timeZone: config.timeZone,
  dateStyle: 'short',
  timeStyle: 'short',
});

if (callBack.length > 0) {
  console.log('\nVon Hand zurückrufen:\n');
  for (const r of callBack) {
    console.log(
      `  ${r.recoveryId}  ${r.phone}  ${r.name ?? 'unbekannt'}  ` +
        `${time.format(new Date(r.callEndedAt ?? r.createdAt))}  ${r.repeatOf === null ? failureLabel(r.failureCode ?? 'unknown') : 'Ruft erneut an'}` +
        (r.ownerAlert === 'sent' ? '' : '  (Owner-Meldung noch nicht angekommen)'),
    );
  }
}

if (replies.length > 0) {
  console.log('\nAntworten:\n');
  for (const reply of replies) {
    const missed = reply.forwardState === 'sent' ? '' : '  (noch nicht an Owner weitergeleitet)';
    console.log(`  ${reply.recoveryId ?? '------'}  ${reply.phone}  ${time.format(new Date(reply.receivedAt))}${missed}`);
    console.log(`          ${replyExcerpt(reply.text, reply.mediaCount)}`);
  }
}
console.log('');

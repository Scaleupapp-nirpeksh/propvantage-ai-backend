// File: services/tally/tallyCompare.js
// Puts PropVantage's buyer payments next to the receipts in a file exported
// from Tally and says, per buyer, in plain words, what differs. Pure.
//
// A Tally receipt is paired with a PropVantage payment, in this order:
//   1. the same PropVantage reference (the file PropVantage made carries it);
//   2. the same UTR / cheque number, or PropVantage's receipt number in the
//      narration;
//   3. the same buyer and the same amount within a week;
//   4. the same buyer and the same amount at any date in the period;
//   5. (buyer unknown in Tally) the same amount on the same day, when only one
//      payment fits.
// Whatever is left on either side is "only in PropVantage" / "only in Tally".

import { rupeesText } from './tallyXml.js';

export const normLedger = (name) => String(name || '').toLowerCase().replace(/\s+/g, ' ').trim();
export const normRef = (ref) => String(ref || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

const DAY = 86400000;
const dayNumber = (iso) => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY);
const daysApart = (a, b) => (a && b ? Math.abs(dayNumber(a) - dayNumber(b)) : Infinity);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const dayWords = (iso) => {
  if (!iso) return 'no date';
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
};

const refWords = (ref) => (ref ? ` (${ref})` : '');

/**
 * @param {object} input
 * @param {object[]} input.pvPayments  [{ id, saleId, buyerName, ledgerName, amountPaise, date, reference, remoteId, number }]
 * @param {object[]} input.tallyRows   receipts read from the Tally file
 * @param {Map<string, {saleId, name}>} input.ledgerToBooking  normalised Tally ledger name -> booking
 * @param {string} [input.fileLedgerName]  when the file is one ledger's report
 */
export const comparePayments = ({ pvPayments = [], tallyRows = [], ledgerToBooking = new Map(), fileLedgerName = '' }) => {
  const fileBooking = fileLedgerName ? ledgerToBooking.get(normLedger(fileLedgerName)) : null;

  const tally = tallyRows.map((row, index) => {
    const own = ledgerToBooking.get(normLedger(row.party));
    const booking = own || fileBooking || null;
    return { ...row, index, saleId: booking ? String(booking.saleId) : null, bookingName: booking?.name || null, used: false };
  });
  const pv = pvPayments.map((p) => ({ ...p, saleId: p.saleId ? String(p.saleId) : null, used: false }));

  const pairs = [];
  const pair = (p, t, how) => {
    p.used = true;
    t.used = true;
    pairs.push({ p, t, how });
  };

  // 1. PropVantage's own reference.
  const byRemote = new Map(pv.filter((p) => p.remoteId).map((p) => [p.remoteId, p]));
  tally.forEach((t) => {
    const p = t.remoteId ? byRemote.get(t.remoteId) : null;
    if (p && !p.used) pair(p, t, 'reference');
  });

  // 2. UTR / cheque number, or our receipt number written in the narration.
  tally.filter((t) => !t.used).forEach((t) => {
    const ref = normRef(t.reference);
    const narration = normRef(t.narration);
    const p = pv.find((c) => !c.used && (
      (ref.length >= 4 && normRef(c.reference) === ref) ||
      (c.number && normRef(c.number).length >= 6 && narration.includes(normRef(c.number))) ||
      (c.reference && normRef(c.reference).length >= 6 && narration.includes(normRef(c.reference)))
    ));
    if (p) pair(p, t, 'utr');
  });

  // 3 and 4. Same buyer, same amount; nearest date first.
  [7, Infinity].forEach((window) => {
    tally.filter((t) => !t.used && t.saleId).forEach((t) => {
      const candidates = pv
        .filter((c) => !c.used && c.saleId === t.saleId && c.amountPaise === t.amountPaise && daysApart(c.date, t.date) <= window)
        .sort((a, b) => daysApart(a.date, t.date) - daysApart(b.date, t.date));
      if (candidates[0]) pair(candidates[0], t, 'buyer_amount');
    });
  });

  // 5. Buyer not known in Tally: same amount, same day, and only one fits.
  tally.filter((t) => !t.used && !t.saleId).forEach((t) => {
    const candidates = pv.filter((c) => !c.used && c.amountPaise === t.amountPaise && c.date === t.date);
    if (candidates.length === 1) pair(candidates[0], t, 'amount_day');
  });

  // ─── Group by buyer ───
  const groups = new Map();
  const groupFor = (saleId, name) => {
    const key = saleId ? `sale:${saleId}` : `tally:${normLedger(name) || 'unknown'}`;
    if (!groups.has(key)) {
      groups.set(key, { key, saleId: saleId || null, name: name || 'Not matched to a booking', pvTotalPaise: 0, tallyTotalPaise: 0, items: [], problems: 0 });
    }
    return groups.get(key);
  };

  const summary = { matched: 0, onlyInPropVantage: 0, onlyInTally: 0, amountDiffers: 0, dateDiffers: 0, pvTotalPaise: 0, tallyTotalPaise: 0 };

  pairs.forEach(({ p, t, how }) => {
    const g = groupFor(p.saleId, p.ledgerName || p.buyerName);
    g.pvTotalPaise += p.amountPaise;
    g.tallyTotalPaise += t.amountPaise;
    summary.pvTotalPaise += p.amountPaise;
    summary.tallyTotalPaise += t.amountPaise;
    const pvSide = { id: p.id, date: p.date, amountPaise: p.amountPaise, reference: p.reference, number: p.number };
    const tallySide = { date: t.date, amountPaise: t.amountPaise, reference: t.reference, number: t.number, party: t.party };
    if (p.amountPaise !== t.amountPaise) {
      summary.amountDiffers += 1;
      g.problems += 1;
      g.items.push({
        status: 'amount_differs',
        words: `Payment${refWords(p.reference || t.reference)} on ${dayWords(p.date)}: PropVantage has ${rupeesText(p.amountPaise)}, Tally has ${rupeesText(t.amountPaise)}.`,
        pv: pvSide, tally: tallySide, how,
      });
    } else if (p.date !== t.date) {
      summary.dateDiffers += 1;
      g.items.push({
        status: 'date_differs',
        words: `${rupeesText(p.amountPaise)}${refWords(p.reference)} is in both, but dated ${dayWords(p.date)} in PropVantage and ${dayWords(t.date)} in Tally.`,
        pv: pvSide, tally: tallySide, how,
      });
    } else {
      summary.matched += 1;
      g.items.push({ status: 'matched', words: `${rupeesText(p.amountPaise)} on ${dayWords(p.date)} matches.`, pv: pvSide, tally: tallySide, how });
    }
  });

  pv.filter((p) => !p.used).forEach((p) => {
    const g = groupFor(p.saleId, p.ledgerName || p.buyerName);
    g.pvTotalPaise += p.amountPaise;
    summary.pvTotalPaise += p.amountPaise;
    summary.onlyInPropVantage += 1;
    g.problems += 1;
    g.items.push({
      status: 'only_pv',
      words: `${rupeesText(p.amountPaise)} received on ${dayWords(p.date)}${refWords(p.reference)} is in PropVantage but not in Tally.`,
      pv: { id: p.id, date: p.date, amountPaise: p.amountPaise, reference: p.reference, number: p.number },
    });
  });

  tally.filter((t) => !t.used).forEach((t) => {
    const g = groupFor(t.saleId, t.saleId ? t.bookingName : t.party);
    g.tallyTotalPaise += t.amountPaise;
    summary.tallyTotalPaise += t.amountPaise;
    summary.onlyInTally += 1;
    g.problems += 1;
    g.items.push({
      status: 'only_tally',
      words: `${rupeesText(t.amountPaise)} on ${dayWords(t.date)}${refWords(t.reference)} is in Tally${t.saleId ? '' : ` (${t.party || 'no buyer named'})`} but not in PropVantage.`,
      tally: { date: t.date, amountPaise: t.amountPaise, reference: t.reference, number: t.number, party: t.party },
    });
  });

  const order = { amount_differs: 0, only_pv: 1, only_tally: 2, date_differs: 3, matched: 4 };
  const buyers = [...groups.values()]
    .map((g) => ({
      ...g,
      differencePaise: g.pvTotalPaise - g.tallyTotalPaise,
      items: g.items.sort((a, b) => order[a.status] - order[b.status] || String(a.pv?.date || a.tally?.date).localeCompare(String(b.pv?.date || b.tally?.date))),
    }))
    .sort((a, b) => (b.problems > 0) - (a.problems > 0) || Math.abs(b.differencePaise) - Math.abs(a.differencePaise) || a.name.localeCompare(b.name));

  const problems = summary.onlyInPropVantage + summary.onlyInTally + summary.amountDiffers;
  let headline;
  if (!pv.length && !tally.length) headline = 'No buyer payments were found in this period, in PropVantage or in the file.';
  else if (problems === 0) headline = `Everything matches: ${summary.matched + summary.dateDiffers} payment${summary.matched + summary.dateDiffers === 1 ? '' : 's'} are the same in PropVantage and Tally.`;
  else headline = `${problems} difference${problems === 1 ? '' : 's'} found across ${buyers.filter((b) => b.problems > 0).length} buyer${buyers.filter((b) => b.problems > 0).length === 1 ? '' : 's'}.`;

  return { headline, summary, buyers };
};

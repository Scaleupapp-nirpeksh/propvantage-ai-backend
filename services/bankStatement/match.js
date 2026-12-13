// File: services/bankStatement/match.js
// For each money-in line of a bank statement, which booking is it most likely
// for, how sure are we, and why — in plain words. Pure: everything it needs is
// passed in, nothing is read or written.
//
// Signals, strongest first:
//   - the same reference (UTR / IMPS / cheque number) is already recorded → "already recorded"
//   - the narration names the unit ("B602") or the booking number
//   - the payer's name looks like the buyer's (or a co-applicant's)
//   - a person matched this payer to this buyer before
//   - the amount equals an instalment still to be paid (or several together, or the booking amount)
//   - the money came in near the instalment's due date
//   - the account is this project's collection account

import { nameLikeness, soundKey, nameWords } from './names.js';
import { compact, normRef } from './narration.js';

const DAY_MS = 86400000;
const TOLERANCE = 1; // rupees

export const rupees = (n) => `₹${(Math.round((Number(n) || 0) * 100) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
export const prettyDay = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' }) : '');
const near = (a, b, tol = TOLERANCE) => Math.abs(a - b) <= tol;
const lowerFirst = (s) => (s ? s[0].toLowerCase() + s.slice(1) : s);
const listNumbers = (nums) => (nums.length <= 1 ? String(nums[0]) : `${nums.slice(0, -1).join(', ')} and ${nums[nums.length - 1]}`);

// ─── Index of bookings, so each line only looks at likely ones ─────────────

const addTo = (map, key, i) => {
  if (key === null || key === undefined || key === '') return;
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(i);
};

/** Ways a unit may be written in a narration, letters and digits only. */
export function unitForms({ unitNumber, towerCode, towerName }) {
  const forms = new Set();
  const u = compact(unitNumber);
  if (!u) return forms;
  const hasLetter = /[A-Z]/.test(u);
  if (hasLetter && /\d/.test(u) && u.length >= 3) forms.add(u);
  for (const t of [compact(towerCode), compact(towerName)]) {
    if (!t) continue;
    if (!u.startsWith(t)) { forms.add(t + u); forms.add(u + t); }
    const wing = t.replace(/^(TOWER|WING|BLOCK|BLDG|BUILDING)/, '').replace(/(TOWER|WING|BLOCK)$/, '');
    if (wing && wing !== t && !u.startsWith(wing)) { forms.add(wing + u); forms.add(u + wing); }
  }
  if (!hasLetter) for (const p of ['FLAT', 'FLATNO', 'UNIT', 'UNITNO', 'APT', 'APTNO', 'SHOP', 'SHOPNO', 'OFFICE']) forms.add(p + u);
  return new Set([...forms].filter((f) => f.length >= 3 && /[A-Z]/.test(f) && /\d/.test(f)));
}

export function buildIndex(bookings) {
  const byWord = new Map();
  const byPrefix = new Map();
  const byAmount = new Map();
  const byUnit = new Map();
  const byLead = new Map();
  bookings.forEach((b, i) => {
    for (const name of [b.buyerName, ...(b.coApplicants || [])]) {
      for (const w of nameWords(name)) {
        if (w.length >= 3) addTo(byWord, soundKey(w), i);
        if (w.length >= 4) addTo(byPrefix, w.slice(0, 4), i);
      }
    }
    let running = 0;
    for (const inst of b.installments) {
      if (!(inst.pending > TOLERANCE)) continue;
      addTo(byAmount, Math.round(inst.pending), i);
      addTo(byAmount, Math.round(inst.pending * 0.99), i);
      running += inst.pending;
      addTo(byAmount, Math.round(running), i);
    }
    if (b.tokenAmount > 0) addTo(byAmount, Math.round(b.tokenAmount), i);
    for (const f of b.unitForms || []) addTo(byUnit, f, i);
    if (b.saleNumber) addTo(byUnit, compact(b.saleNumber), i);
    addTo(byLead, String(b.leadId), i);
  });
  return { byWord, byPrefix, byAmount, byUnit, byLead };
}

/** Narration pieces that could be a unit number: single words and 2-3 neighbours joined ("B 602" → "B602"). */
const unitTokens = (narration) => {
  const words = String(narration || '').toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  const out = new Set();
  for (let i = 0; i < words.length; i += 1) {
    out.add(words[i]);
    if (i + 1 < words.length) out.add(words[i] + words[i + 1]);
    if (i + 2 < words.length) out.add(words[i] + words[i + 1] + words[i + 2]);
  }
  return out;
};

const shortlist = (credit, index, ctx) => {
  const picked = new Set();
  const take = (set) => { if (set) for (const i of set) picked.add(i); };
  for (const seg of credit.segments || []) {
    for (const w of seg.flatMap(nameWords)) {
      if (w.length >= 3) take(index.byWord.get(soundKey(w)));
      if (w.length >= 4) take(index.byPrefix.get(w.slice(0, 4)));
    }
  }
  const a = Math.round(credit.amount);
  for (const k of [a - 1, a, a + 1]) take(index.byAmount.get(k));
  for (const t of credit.unitTokens) take(index.byUnit.get(t));
  const learned = ctx.learned?.get(credit.payerKey);
  if (learned) take(index.byLead.get(String(learned)));
  return [...picked];
};

// ─── Scoring one booking against one line ──────────────────────────────────

function scoreBooking(credit, b, ctx) {
  let score = 0;
  let identity = false;
  let money = false;
  let serious = false; // a warning that rules out "Sure"
  const reasons = { amount: [], name: [], other: [] };
  const warnings = [];
  let allocation = null;
  const amt = credit.amount;
  const unit = b.unit || 'this booking';

  // Who
  let bestName = { score: 0 };
  let who = b.buyerName;
  for (const [name, label] of [[b.buyerName, b.buyerName], ...(b.coApplicants || []).map((n) => [n, `co-applicant ${n}`])]) {
    const like = nameLikeness(name, credit.segments);
    if (like.score > bestName.score) { bestName = like; who = label; }
  }
  if (bestName.score >= 0.8) {
    score += 45 * bestName.score;
    identity = true;
    reasons.name.push(`Name '${bestName.text}' looks like ${who}`);
  } else if (bestName.score >= 0.2) {
    score += 30 * bestName.score;
    reasons.name.push(bestName.kind === 'first'
      ? `First name in '${bestName.text}' is the same as ${who}'s`
      : `Surname in '${bestName.text}' is the same as ${who}'s`);
  }
  const learned = ctx.learned?.get(credit.payerKey);
  if (learned && String(learned) === String(b.leadId)) {
    score += 40;
    identity = true;
    reasons.other.push(`You matched '${credit.payerName}' to ${b.buyerName} before`);
  }
  const mentioned = [...(b.unitForms || [])].find((f) => credit.unitTokens.has(f));
  if (mentioned) {
    score += 45;
    identity = true;
    reasons.name.unshift(`Narration mentions ${unit}`);
  } else if (b.saleNumber && credit.unitTokens.has(compact(b.saleNumber))) {
    score += 45;
    identity = true;
    reasons.name.unshift(`Narration mentions booking ${b.saleNumber}`);
  }

  // How much
  const taken = ctx.taken || new Map();
  const open = b.installments
    .map((i) => ({ ...i, left: Math.max(0, i.pending - (taken.get(String(i.id)) || 0)) }))
    .filter((i) => i.left > TOLERANCE);
  const outstanding = open.reduce((s, i) => s + i.left, 0);
  const due = (i) => (i.dueDate ? `, due ${prettyDay(i.dueDate)}` : '');
  const valueAt = new Date(credit.valueDate || credit.date).getTime();
  const closeness = (i) => (i.dueDate ? Math.abs(new Date(i.dueDate).getTime() - valueAt) : Infinity);

  const exact = open.filter((i) => near(i.left, amt)).sort((x, y) => closeness(x) - closeness(y));
  let matchedInst = null;
  if (exact.length) {
    matchedInst = exact[0];
    score += 30;
    money = true;
    allocation = [{ installment: matchedInst.id, installmentNumber: matchedInst.number, description: matchedInst.description, amount: amt }];
    reasons.amount.push(`Amount matches instalment ${matchedInst.number} of ${unit} (${rupees(matchedInst.left)}${due(matchedInst)})`);
  } else {
    let running = 0;
    const parts = [];
    for (const i of open) {
      running += i.left;
      parts.push(i);
      if (parts.length >= 2 && near(running, amt)) break;
      if (running > amt + TOLERANCE || parts.length >= 8) { parts.length = 0; break; }
    }
    if (parts.length >= 2 && near(running, amt)) {
      score += 28;
      money = true;
      allocation = parts.map((i) => ({ installment: i.id, installmentNumber: i.number, description: i.description, amount: i.left }));
      const diff = Math.round((amt - running) * 100) / 100;
      if (diff) allocation[allocation.length - 1].amount = Math.round((allocation[allocation.length - 1].amount + diff) * 100) / 100;
      reasons.amount.push(`Amount matches instalments ${listNumbers(parts.map((i) => i.number))} of ${unit} together`);
    } else if (b.tokenAmount > 0 && near(b.tokenAmount, amt) && !(b.paidSoFar > 0)) {
      score += 28;
      money = true;
      reasons.amount.push(`Amount matches the booking amount of ${unit} (${rupees(b.tokenAmount)})`);
    } else {
      const tds = open.find((i) => Math.abs(i.left * 0.99 - amt) <= Math.max(TOLERANCE, i.left * 0.0005));
      if (tds) {
        matchedInst = tds;
        score += 18;
        allocation = [{ installment: tds.id, installmentNumber: tds.number, description: tds.description, amount: amt }];
        reasons.amount.push(`Amount is 1% less than instalment ${tds.number} of ${unit} (${rupees(tds.left)}) — often TDS kept back by the buyer`);
      } else if (outstanding + TOLERANCE >= amt && identity) {
        score += 4;
        reasons.amount.push(`Part payment: ${rupees(outstanding)} is still to be paid on ${unit}`);
      }
    }
  }
  if (outstanding <= TOLERANCE) {
    score -= 20;
    serious = true;
    warnings.push(`Nothing is left to pay on ${unit}.`);
  } else if (amt > outstanding + TOLERANCE) {
    score -= 15;
    serious = true;
    warnings.push(`This is more than the ${rupees(outstanding)} still to be paid on ${unit}.`);
  }

  // When
  if (matchedInst?.dueDate) {
    const days = Math.round((valueAt - new Date(matchedInst.dueDate).getTime()) / DAY_MS);
    if (days >= -20 && days <= 30) {
      score += 8;
      reasons.other.push(days === 0 ? 'Paid on the due date' : `Paid ${Math.abs(days)} day${Math.abs(days) === 1 ? '' : 's'} ${days > 0 ? 'after' : 'before'} the due date`);
    } else if (days > 30) {
      score += 4;
      reasons.other.push(`Instalment ${matchedInst.number} was overdue`);
    }
  }

  // Where the money came in
  if (ctx.statementProjectId) {
    if (String(b.projectId) === String(ctx.statementProjectId)) {
      score += 8;
      reasons.other.push(`Paid into ${b.projectName}'s collection account`);
    } else {
      score -= 25;
      serious = true;
      warnings.push(`This statement is ${ctx.statementProjectName}'s collection account, but ${unit} is in ${b.projectName}.`);
    }
  }

  // Money PropVantage already has that looks the same
  const lookalike = (b.payments || []).find((p) => !ctx.claimed?.has(String(p.id)) && near(p.amount, amt)
    && Math.abs(new Date(p.date).getTime() - valueAt) <= 3 * DAY_MS);
  if (lookalike) {
    warnings.push(`${b.buyerName} already has a payment of ${rupees(lookalike.amount)} on ${prettyDay(lookalike.date)} — check this is not the same money.`);
  }

  return {
    booking: b,
    score: Math.round(score * 10) / 10,
    identity,
    money,
    serious,
    reasons: [...reasons.amount, ...reasons.name, ...reasons.other],
    warnings,
    allocation,
    outstanding,
    lookalike,
  };
}

const summaryOf = (s) => ({
  saleId: s.booking.saleId,
  paymentPlanId: s.booking.paymentPlanId,
  leadId: s.booking.leadId,
  projectId: s.booking.projectId,
  buyerName: s.booking.buyerName,
  unit: s.booking.unit,
  projectName: s.booking.projectName,
  score: s.score,
  reasons: s.reasons,
  warnings: s.warnings,
  allocation: s.allocation,
  outstanding: Math.round(s.outstanding * 100) / 100,
});

/** How sure, from a score and what backs it. */
export function confidenceOf(top, second) {
  if (!top || top.score < 20) return 'none';
  const clearLead = !second || second.score <= top.score - 25;
  if (top.score >= 70 && top.identity && top.money && !top.serious && clearLead) return 'sure';
  if (top.score >= 45) return 'likely';
  return 'possible';
}

/**
 * Match one money-in line.
 * @param {object} credit  { amount, date, valueDate, narration, references, cheques, segments, payerName, payerKey }
 * @param {object[]} bookings
 * @param {object} index   from buildIndex(bookings)
 * @param {object} ctx     { paymentsByRef: Map, claimed: Set, taken: Map, learned: Map, statementProjectId, statementProjectName }
 * @returns {{ state, confidence, match, alternatives, alreadyRecorded, message }}
 */
export function matchCredit(credit, bookings, index, ctx) {
  const line = { ...credit, unitTokens: credit.unitTokens || unitTokens(credit.narration) };

  // 1. The same reference is already recorded in PropVantage.
  for (const ref of line.references || []) {
    const n = normRef(ref);
    const shortRef = /^\d{6}$/.test(n); // cheque numbers repeat across banks: the amount must agree too
    const hit = (ctx.paymentsByRef?.get(n) || []).find((p) => !ctx.claimed?.has(String(p.id)) && (!shortRef || near(p.amount, line.amount)));
    if (hit) {
      ctx.claimed?.add(String(hit.id));
      const sameAmount = near(hit.amount, line.amount);
      return {
        state: 'already_recorded',
        confidence: 'none',
        match: null,
        alternatives: [],
        alreadyRecorded: {
          transaction: hit.id,
          transactionNumber: hit.transactionNumber,
          paymentDate: hit.date,
          amount: hit.amount,
          buyerName: hit.buyerName || '',
          why: `Same ${shortRef ? 'cheque number' : 'reference'} ${ref}${sameAmount ? '' : ` (recorded as ${rupees(hit.amount)})`}`,
        },
        message: `Already recorded: ${rupees(hit.amount)}${hit.buyerName ? ` from ${hit.buyerName}` : ''} on ${prettyDay(hit.date)} (receipt ${hit.transactionNumber}).`,
      };
    }
  }

  // 2. Score the likely bookings.
  const scored = shortlist(line, index, ctx)
    .map((i) => scoreBooking(line, bookings[i], ctx))
    .filter((s) => s.score >= 20)
    .sort((a, b) => b.score - a.score);
  const [top, second] = scored;
  const confidence = confidenceOf(top, second);

  if (confidence === 'none') {
    return {
      state: 'to_review',
      confidence,
      match: null,
      alternatives: [],
      alreadyRecorded: null,
      message: 'No buyer found. Choose one with Change, or mark it as not a buyer payment.',
    };
  }

  // 3. The best match already has this money (same amount, within a couple of days).
  if (top.identity && top.lookalike && Math.abs(new Date(top.lookalike.date).getTime() - new Date(line.valueDate || line.date).getTime()) <= 2 * DAY_MS) {
    const p = top.lookalike;
    ctx.claimed?.add(String(p.id));
    return {
      state: 'already_recorded',
      confidence: 'none',
      match: null,
      alternatives: [],
      alreadyRecorded: {
        transaction: p.id,
        transactionNumber: p.transactionNumber,
        paymentDate: p.date,
        amount: p.amount,
        buyerName: top.booking.buyerName,
        why: `Same amount and date as the payment already recorded for ${top.booking.buyerName} (${top.booking.unit})`,
      },
      message: `Already recorded: ${rupees(p.amount)} from ${top.booking.buyerName} on ${prettyDay(p.date)} (receipt ${p.transactionNumber}).`,
    };
  }

  const match = summaryOf(top);
  if (second && second.score >= top.score - 10) match.reasons.push(`Could also be ${second.booking.buyerName} (${second.booking.unit})`);
  // Instalments this line would pay are not offered again to the next identical line.
  if (ctx.taken && match.allocation) {
    for (const a of match.allocation) ctx.taken.set(String(a.installment), (ctx.taken.get(String(a.installment)) || 0) + a.amount);
  }
  const lead = match.reasons.slice(0, 2);
  return {
    state: 'to_review',
    confidence,
    match,
    alternatives: scored.slice(1, 4).map((s) => {
      const alt = summaryOf(s);
      return { ...alt, confidence: confidenceOf(s, null) === 'sure' ? 'likely' : confidenceOf(s, null) };
    }),
    alreadyRecorded: null,
    message: `${lead.map((r, i) => (i ? lowerFirst(r) : r)).join('; ')}.`,
  };
}

/**
 * Match every money-in line of a statement, in order.
 * @param {object[]} credits
 * @param {object[]} bookings
 * @param {object} ctx  see matchCredit (claimed/taken are created when absent)
 */
export function matchCredits(credits, bookings, ctx = {}) {
  const index = buildIndex(bookings);
  const shared = { claimed: new Set(), taken: new Map(), ...ctx };
  return credits.map((c) => matchCredit(c, bookings, index, shared));
}

/** Score one chosen booking against a line (when a person picks the booking). */
export function explainChoice(credit, booking, ctx = {}) {
  const line = { ...credit, unitTokens: credit.unitTokens || unitTokens(credit.narration) };
  const s = scoreBooking(line, booking, { ...ctx, claimed: new Set(), taken: new Map() });
  return summaryOf(s);
}

export { unitTokens };

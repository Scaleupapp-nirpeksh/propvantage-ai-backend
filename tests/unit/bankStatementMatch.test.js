// tests/unit/bankStatementMatch.test.js
// Which buyer is each deposit from? Names, amounts, dates, units, references
// and the project's collection account — with the reasons in plain words.
// All buyers and numbers are made up.
import { nameLikeness, sameWord } from '../../services/bankStatement/names.js';
import { matchCredits, unitForms, confidenceOf } from '../../services/bankStatement/match.js';
import { referencesOf, nameSegmentsOf, payerKeyOf } from '../../services/bankStatement/narration.js';

const seg = (narration) => nameSegmentsOf(narration).segments;
const D = (s) => new Date(`${s}T00:00:00.000Z`);

const credit = (narration, amount, valueDate = '2026-12-03', reference = '') => {
  const { references, cheques } = referencesOf(narration, reference);
  const { segments, payerName } = nameSegmentsOf(narration);
  return { amount, date: D(valueDate), valueDate: D(valueDate), narration, references, cheques, segments, payerName, payerKey: payerKeyOf(payerName) };
};

const booking = (over) => ({
  saleId: `sale-${over.unit}`, paymentPlanId: `plan-${over.unit}`, leadId: `lead-${over.unit}`, projectId: 'p1', projectName: 'Skyline Towers',
  coApplicants: [], tokenAmount: 0, paidSoFar: 0, payments: [],
  unitForms: unitForms({ unitNumber: over.unit.split('-')[1], towerCode: over.unit.split('-')[0] }),
  ...over,
});
const inst = (n, pending, due) => ({ id: `${n}-${pending}-${due}`, number: n, description: `Instalment ${n}`, pending, dueDate: D(due), status: 'due' });

const rohan = booking({ buyerName: 'Rohan Shah', unit: 'B-602', installments: [inst(3, 500000, '2026-12-01'), inst(4, 500000, '2027-01-01')] });
const ritu = booking({ buyerName: 'Ritu Shah', unit: 'A-101', installments: [inst(2, 400000, '2026-12-05')] });
const priya = booking({ buyerName: 'Priya Nair', unit: 'A-1203', installments: [inst(2, 750000, '2026-11-20'), inst(3, 250000, '2026-12-20')] });
const rafiq = booking({ buyerName: 'Mohammed Rafiq Shaikh', unit: 'C-101', installments: [inst(1, 100000, '2026-12-08')] });
const rajesh = booking({ buyerName: 'Rajesh Kumar Sharma', unit: 'B-1104', installments: [inst(5, 297000, '2026-12-10'), inst(6, 300000, '2027-01-10')], projectId: 'p2', projectName: 'Lakeview' });
const ALL = [rohan, ritu, priya, rafiq, rajesh];

describe('names written the Indian way', () => {
  it.each([
    ['Rohan Shah', 'NEFT CR-ICIC0000123-ROHAN SHAH-HDFC', 1],
    ['Rohan Shah', 'NEFT CR-ICIC0000123-SHAH ROHAN-HDFC', 1],
    ['Rohan Shah', 'UPI/P2A/634512345678/ROHANSHAH/HDFC', 0.95],
    ['Rohan Kumar Shah', 'IMPS-634512345678-R K SHAH-ICIC', 0.85],
    ['Rohan Shah', 'NEFT CR-ICIC0000123-R SHAH-HDFC', 0.8],
    ['Rohan Sharma', 'NEFT CR-ICIC0000123-MR ROHAN SHARM-HDFC', 1],
    ['Mohammed Rafiq Shaikh', 'CLG/MOHD RAFIQ SK/654321', 1],
    ['Lakshmi Agarwal', 'NEFT/LAXMI AGGARWAL/HDFC', 1],
    ['Sunil Choudhary', 'NEFT/SUNIL CHAUDHARI/HDFC', 1],
  ])('%s ← "%s"', (name, narration, want) => {
    expect(nameLikeness(name, seg(narration)).score).toBe(want);
  });

  it('counts a common surname alone for little, and different names not at all', () => {
    expect(nameLikeness('Rohan Shah', seg('NEFT/AMIT SHAH/HDFC')).score).toBeLessThanOrEqual(0.2);
    expect(nameLikeness('Rohan Shah', seg('NEFT/PRIYA NAIR/HDFC')).score).toBe(0);
    expect(sameWord('SHARMA', 'VERMA')).toBe(false);
  });
});

describe('matching deposits to bookings', () => {
  it('Sure: amount equals an instalment and the name looks like the buyer — with the reasons in plain words', () => {
    const [r] = matchCredits([credit('NEFT CR-ICIC0000123-R SHAH-HDFC BANK LTD-ICICN52026120112345', 500000, '2026-12-01')], ALL);
    expect(r.confidence).toBe('sure');
    expect(r.match.unit).toBe('B-602');
    expect(r.match.allocation).toEqual([expect.objectContaining({ installmentNumber: 3, amount: 500000 })]);
    expect(r.message).toBe("Amount matches instalment 3 of B-602 (₹5,00,000, due 1 Dec 2026); name 'R SHAH' looks like Rohan Shah.");
  });

  it('Sure: the narration names the unit', () => {
    const [r] = matchCredits([credit('IMPS/P2A/634500001111/ROHANSHAH/ICICI/B602', 500000)], ALL);
    expect(r.confidence).toBe('sure');
    expect(r.match.reasons).toContain('Narration mentions B-602');
  });

  it('Likely: the name is certain but the amount is a part payment', () => {
    const [r] = matchCredits([credit('NEFT/PRIYA NAIR/SBI', 200000)], ALL);
    expect(r.confidence).toBe('likely');
    expect(r.match.buyerName).toBe('Priya Nair');
    expect(r.match.allocation).toBeNull();
  });

  it('Possible: only the amount fits, and two bookings could be it', () => {
    const extra = booking({ buyerName: 'Kiran Rao', unit: 'D-202', installments: [inst(1, 500000, '2026-12-02')] });
    const [r] = matchCredits([credit('CASH DEPOSIT BY SELF', 500000, '2026-12-02')], [rohan, extra]);
    expect(r.confidence).toBe('possible');
    expect(r.match.reasons.join(' ')).toMatch(/Could also be/);
    expect(r.alternatives).toHaveLength(1);
  });

  it('No match: nothing points to any buyer', () => {
    const [r] = matchCredits([credit('INTEREST CREDIT', 1234.5)], ALL);
    expect(r.confidence).toBe('none');
    expect(r.match).toBeNull();
    expect(r.message).toMatch(/No buyer found/);
  });

  it('several instalments paid together, and a co-applicant’s name', () => {
    const withCo = { ...priya, coApplicants: ['Arun Nair'] };
    const [r] = matchCredits([credit('NEFT/ARUN NAIR/HDFC', 1000000, '2026-12-10')], [withCo]);
    expect(r.match.reasons[0]).toBe('Amount matches instalments 2 and 3 of A-1203 together');
    expect(r.match.reasons).toContain("Name 'ARUN NAIR' looks like co-applicant Arun Nair");
    expect(r.match.allocation.map((a) => a.amount)).toEqual([750000, 250000]);
    expect(r.confidence).toBe('sure');
  });

  it('1% less than an instalment is pointed out (TDS) but never called Sure on that alone', () => {
    const [r] = matchCredits([credit('NEFT/R K SHARMA/HDFC', 297000 * 0.99, '2026-12-10')], [rajesh]);
    expect(r.match.reasons[0]).toMatch(/1% less than instalment 5 of B-1104 .* TDS kept back by the buyer/);
    expect(r.confidence).toBe('likely');
  });

  it('a statement of one project’s collection account counts against other projects’ bookings', () => {
    const [r] = matchCredits([credit('NEFT/R K SHARMA/HDFC', 297000, '2026-12-10')], [rajesh], { statementProjectId: 'p1', statementProjectName: 'Skyline Towers' });
    expect(r.confidence).not.toBe('sure');
    expect(r.match.warnings[0]).toBe("This statement is Skyline Towers's collection account, but B-1104 is in Lakeview.");
    const [own] = matchCredits([credit('NEFT/R K SHARMA/HDFC', 297000, '2026-12-10')], [rajesh], { statementProjectId: 'p2', statementProjectName: 'Lakeview' });
    expect(own.confidence).toBe('sure');
    expect(own.match.reasons).toContain("Paid into Lakeview's collection account");
  });

  it('two identical deposits do not both claim the same instalment', () => {
    const c = credit('NEFT/ROHAN SHAH/ICICI', 500000, '2026-12-01');
    const [a, b] = matchCredits([c, { ...c }], [rohan]);
    expect(a.match.allocation[0].installmentNumber).toBe(3);
    expect(b.match.allocation[0].installmentNumber).toBe(4);
  });

  it('a payer a person matched before is remembered', () => {
    const c = credit('IMPS/634500003333/RS ENTERPRISES/HDFC', 400000, '2026-12-05');
    const [r] = matchCredits([c], ALL, { learned: new Map([[c.payerKey, ritu.leadId]]) });
    expect(r.match.buyerName).toBe('Ritu Shah');
    expect(r.match.reasons).toContain("You matched 'RS ENTERPRISES' to Ritu Shah before");
    expect(r.confidence).toBe('sure');
  });

  it('says when more money came in than is still to be paid', () => {
    const [r] = matchCredits([credit('NEFT/MOHAMMED RAFIQ SHAIKH/HDFC', 900000)], ALL);
    expect(r.match.warnings).toContain('This is more than the ₹1,00,000 still to be paid on C-101.');
    expect(r.confidence).not.toBe('sure');
  });
});

describe('already recorded', () => {
  it('the same UTR already on a payment', () => {
    const paymentsByRef = new Map([['ICICN52026120112345', [{ id: 't1', amount: 500000, date: D('2026-12-01'), transactionNumber: 'TXN-1', buyerName: 'Rohan Shah' }]]]);
    const [r] = matchCredits([credit('NEFT CR-ICIC0000123-R SHAH-HDFC BANK LTD-ICICN52026120112345', 500000, '2026-12-01')], ALL, { paymentsByRef });
    expect(r.state).toBe('already_recorded');
    expect(r.alreadyRecorded.why).toBe('Same reference ICICN52026120112345');
    expect(r.message).toBe('Already recorded: ₹5,00,000 from Rohan Shah on 1 Dec 2026 (receipt TXN-1).');
  });

  it('a cheque number only counts when the amount agrees too (cheque numbers repeat across banks)', () => {
    const paymentsByRef = new Map([['123456', [{ id: 't2', amount: 999, date: D('2026-12-01'), transactionNumber: 'TXN-2', buyerName: 'X' }]]]);
    const [r] = matchCredits([credit('CHQ DEP - CHQ NO 123456 - RAJESH KUMAR SHARMA', 297000, '2026-12-06', '123456')], ALL, { paymentsByRef });
    expect(r.state).toBe('to_review');
  });

  it('the same amount for the same buyer within two days', () => {
    const withPayment = { ...rohan, payments: [{ id: 't3', amount: 500000, date: D('2026-12-02'), transactionNumber: 'TXN-3' }] };
    const [r] = matchCredits([credit('NEFT/ROHAN SHAH/ICICI', 500000, '2026-12-01')], [withPayment]);
    expect(r.state).toBe('already_recorded');
    expect(r.alreadyRecorded.transactionNumber).toBe('TXN-3');
  });

  it('one recorded payment explains only one deposit', () => {
    const paymentsByRef = new Map([['634500009999', [{ id: 't4', amount: 100000, date: D('2026-12-08'), transactionNumber: 'TXN-4', buyerName: '' }]]]);
    const c = credit('UPI/634500009999/MOHDRAFIQ/AXIS', 100000, '2026-12-08');
    const [a, b] = matchCredits([c, { ...c }], ALL, { paymentsByRef });
    expect(a.state).toBe('already_recorded');
    expect(b.state).toBe('to_review');
  });
});

describe('confidence', () => {
  it('needs who + how much + a clear lead for Sure', () => {
    const top = { score: 80, identity: true, money: true, serious: false };
    expect(confidenceOf(top, null)).toBe('sure');
    expect(confidenceOf(top, { score: 70 })).toBe('likely');
    expect(confidenceOf({ ...top, money: false }, null)).toBe('likely');
    expect(confidenceOf({ score: 30 }, null)).toBe('possible');
    expect(confidenceOf({ score: 10 }, null)).toBe('none');
  });
});

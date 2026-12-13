// tests/unit/kycFreeChecks.test.js
// Free identity checks: GST number check character, state codes and the PAN
// inside; PAN shape, holder type and 5th letter; name and date-of-birth matching.
import { gstinCheckChar, checkGstin, maskGstinValue, GST_STATE_CODES } from '../../services/kyc/gstin.js';
import { checkPan, maskPanValue, EXPECTED_HOLDER_TYPES } from '../../services/kyc/pan.js';
import { matchNames, matchDob, bestNameMatch, parseOfficialDob } from '../../services/kyc/nameMatch.js';

describe('GSTIN check character', () => {
  // Published GSTINs (GST portal / tax guides). Their 15th character must agree.
  const PUBLISHED = ['27AAPFU0939F1ZV', '29AAGCB7383J1Z4', '07AAGFF2194N1Z1', '33AAACH7409R1Z8', '24AAACC1206D1ZM'];

  test.each(PUBLISHED)('%s adds up', (g) => {
    expect(gstinCheckChar(g.slice(0, 14))).toBe(g[14]);
    expect(checkGstin(g).valid).toBe(true);
  });

  test('a number built with our own function passes, and any one-character change fails', () => {
    const first14 = '27ABCPM1234K1Z';
    const g = first14 + gstinCheckChar(first14);
    expect(checkGstin(g).valid).toBe(true);
    for (const wrong of '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').filter((c) => c !== g[14])) {
      expect(checkGstin(first14 + wrong).valid).toBe(false);
    }
    // a mistyped digit in the middle is caught
    const typo = g.slice(0, 9) + (g[9] === '1' ? '2' : '1') + g.slice(10);
    const r = checkGstin(typo);
    expect(r.valid).toBe(false);
    expect(r.problems.join(' ')).toMatch(/last character/);
  });

  test('the made-up example many forms use (29ABCDE1234F1Z5) does not add up', () => {
    expect(checkGstin('29ABCDE1234F1Z5').valid).toBe(false);
  });

  test('state code, PAN inside, registration number and masking', () => {
    const first14 = '27AAPFU0939F1Z';
    const g = first14 + gstinCheckChar(first14);
    const r = checkGstin(g, { panOnFile: 'AAPFU0939F' });
    expect(r.stateName).toBe('Maharashtra');
    expect(r.pan).toBe('AAPFU0939F');
    expect(r.holderType).toBe('F');
    expect(r.registrationNumber).toBe('1');
    expect(r.panMatchesFile).toBe(true);
    expect(maskGstinValue(g)).toBe('27XXXXXXXXXX1ZV');
    expect(GST_STATE_CODES['36']).toBe('Telangana');
  });

  test('unknown state code, bad PAN part, wrong length are each explained', () => {
    const bad = '64AAPFU0939F1Z';
    expect(checkGstin(bad + gstinCheckChar(bad)).problems.join(' ')).toMatch(/not a GST state code/);
    const badPan = '27AAPF10939F1Z';
    expect(checkGstin(badPan + gstinCheckChar(badPan)).problems.join(' ')).toMatch(/shape|PAN/);
    expect(checkGstin('27AAPFU0939F1').problems[0]).toMatch(/15 characters/);
    expect(checkGstin('').valid).toBe(false);
  });

  test('a PAN inside that is not the PAN on file is a warning, not a failure', () => {
    const r = checkGstin('27AAPFU0939F1ZV', { panOnFile: 'ABCPM1234K', panOnFileLabel: "the buyer's PAN" });
    expect(r.valid).toBe(true);
    expect(r.panMatchesFile).toBe(false);
    expect(r.warnings.join(' ')).toMatch(/not the same as the buyer's PAN/);
  });

  test('lower case and spaces are accepted', () => {
    expect(checkGstin(' 27aapfu0939f1zv ').valid).toBe(true);
  });
});

describe('PAN', () => {
  test('shape: 5 letters, 4 numbers, 1 letter', () => {
    expect(checkPan('ABCPM1234K').valid).toBe(true);
    expect(checkPan('ABCPM1234').valid).toBe(false);
    expect(checkPan('ABCP11234K').valid).toBe(false);
    expect(checkPan('abcpm 1234k').valid).toBe(true);
  });

  test('the 4th letter is read in words', () => {
    expect(checkPan('ABCPM1234K').holderTypeLabel).toBe('Person');
    expect(checkPan('ABCCM1234K').holderTypeLabel).toBe('Company');
    expect(checkPan('ABCHM1234K').holderTypeLabel).toMatch(/HUF/);
    expect(checkPan('ABCFM1234K').holderTypeLabel).toMatch(/Firm/);
    expect(checkPan('ABCTM1234K').holderTypeLabel).toBe('Trust');
  });

  test('an unknown 4th letter is not valid', () => {
    const r = checkPan('ABCZM1234K');
    expect(r.valid).toBe(false);
    expect(r.problems[0]).toMatch(/4th letter/);
  });

  test('a company PAN on a buyer is a warning only', () => {
    const r = checkPan('ABCCM1234K', { expected: EXPECTED_HOLDER_TYPES.buyer, expectedLabel: 'a buyer' });
    expect(r.valid).toBe(true);
    expect(r.warnings.join(' ')).toMatch(/company/);
  });

  test('5th letter: first letter of the surname for a person, of the name for a firm', () => {
    expect(checkPan('ABCPS1234K', { name: 'Rajesh Kumar Sharma' }).warnings).toEqual([]);
    const off = checkPan('ABCPM1234K', { name: 'Rajesh Kumar Sharma' });
    expect(off.valid).toBe(true);
    expect(off.warnings[0]).toMatch(/surname \(S for Sharma\)/);
    expect(checkPan('ABCFR1234K', { name: 'M/s Rao Realty LLP' }).warnings).toEqual([]);
    expect(checkPan('ABCPS1234K', { name: 'Smt. Sunita Sharma' }).warnings).toEqual([]);
  });

  test('masking keeps only the last 4', () => {
    expect(maskPanValue('ABCPM1234K')).toBe('XXXXXX234K');
  });
});

describe('name matching', () => {
  const cases = [
    ['RAJESH KUMAR SHARMA', 'Rajesh Kumar Sharma', 'match'],
    ['Sharma Rajesh Kumar', 'Rajesh Kumar Sharma', 'match'],
    ['RAJESH SHARMA', 'Rajesh Kumar Sharma', 'match'],
    ['Shri Anil Desai', 'Anil Desai', 'match'],
    ['Rajeshkumar Sharma', 'Rajesh Kumar Sharma', 'match'],
    ['R K SHARMA', 'Rajesh Kumar Sharma', 'close'],
    ['Mohammed Irfan Khan', 'Mohammad Irfan Khan', 'close'],
    ['Priya Aggarwal', 'Priya Agarwal', 'close'],
    ['Kavitha Reddy', 'Kavita Reddy', 'close'],
    ['Neha', 'Neha Gupta', 'close'],
    ['Priya Agarwal', 'Suresh Mehta', 'differs'],
    ['Priya Agarwal', 'Priya Mehta', 'differs'],
    ['Anil Desai', 'Sunil Desai', 'differs'],
  ];
  test.each(cases)('%s vs %s → %s', (a, b, want) => {
    expect(matchNames(a, b).result).toBe(want);
  });

  test('firm names ignore Pvt Ltd / LLP / M/s', () => {
    expect(matchNames('RAO REALTY LLP', 'M/s Rao Realty', { business: true }).result).toBe('match');
    expect(matchNames('SKYLINE HOMES PRIVATE LIMITED', 'Skyline Homes Pvt Ltd', { business: true }).result).toBe('match');
  });

  test('best of several names', () => {
    expect(bestNameMatch('SKYLINE HOMES', ['Unrelated Name', 'Skyline Homes'], { business: true }).result).toBe('match');
  });
});

describe('date of birth matching', () => {
  test('reads Aadhaar date forms', () => {
    expect(parseOfficialDob('12-04-1985')).toEqual({ day: '1985-04-12', year: '1985' });
    expect(parseOfficialDob('12/04/1985')).toEqual({ day: '1985-04-12', year: '1985' });
    expect(parseOfficialDob('1985-04-12')).toEqual({ day: '1985-04-12', year: '1985' });
    expect(parseOfficialDob('1985')).toEqual({ day: null, year: '1985' });
  });

  test('a date saved at midnight in India or in UTC both match', () => {
    expect(matchDob('12-04-1985', new Date('1985-04-12T00:00:00Z'))).toBe('match');
    expect(matchDob('12-04-1985', new Date('1985-04-11T18:30:00Z'))).toBe('match');
  });

  test('year only, differs, nothing on file', () => {
    expect(matchDob('1985', new Date('1985-04-12'))).toBe('year_matches');
    expect(matchDob('13-05-1985', new Date('1985-04-12'))).toBe('differs');
    expect(matchDob('12-04-1985', null)).toBe('not_on_file');
    expect(matchDob('', new Date())).toBe('not_given');
  });
});

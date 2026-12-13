// tests/unit/whatsappText.test.js
// Pure helpers behind WhatsApp click-to-chat: Indian numbers, fill-in words,
// WhatsApp addresses, money and dates.
import { describe, test, expect } from '@jest/globals';
import {
  normalizePhone,
  displayPhone,
  buildWaUrl,
  buildAppUrl,
  fillTemplate,
  unknownPlaceholders,
  placeholdersIn,
  plainText,
  formatRupees,
  formatVisitTime,
  formatVisitDate,
  istDateParts,
  startOfTodayIST,
  suggestedMapLink,
  BLANK,
} from '../../services/whatsapp/text.js';

describe('normalizePhone (Indian numbers to 91XXXXXXXXXX)', () => {
  test.each([
    ['9876543210', '919876543210'],
    ['98765 43210', '919876543210'],
    ['098765-43210', '919876543210'],
    ['+91 98765 43210', '919876543210'],
    ['+91-98765-43210', '919876543210'],
    ['91 9876543210', '919876543210'],
    ['0091 98765 43210', '919876543210'],
    ['(+91) 7012345678', '917012345678'],
  ])('%s → %s', (raw, expected) => {
    expect(normalizePhone(raw)).toBe(expected);
  });

  test('keeps a foreign number written with +', () => {
    expect(normalizePhone('+1 (415) 555-2671')).toBe('14155552671');
    expect(normalizePhone('+44 20 7946 0958')).toBe('442079460958');
  });

  test.each([[''], [null], [undefined], ['12345'], ['1234567890'], ['022 2345 6789'], ['abc']])(
    'refuses %p',
    (raw) => {
      expect(normalizePhone(raw)).toBeNull();
    }
  );

  test('display form', () => {
    expect(displayPhone('919876543210')).toBe('+91 98765 43210');
    expect(displayPhone('14155552671')).toBe('+14155552671');
    expect(displayPhone(null)).toBeNull();
  });
});

describe('WhatsApp addresses', () => {
  const text = 'नमस्ते Rahul जी,\nRs 5 & more? 100% sure #1';

  test('wa.me carries the number and the whole text, encoded', () => {
    const url = buildWaUrl('919876543210', text);
    expect(url.startsWith('https://wa.me/919876543210?text=')).toBe(true);
    expect(decodeURIComponent(url.split('?text=')[1])).toBe(text);
    // No raw space, new line, "&" or "#" may break the address.
    expect(url.split('?text=')[1]).not.toMatch(/[\s&#]/);
  });

  test('without a number WhatsApp asks whom to send to', () => {
    expect(buildWaUrl(null, 'Hi')).toBe('https://wa.me/?text=Hi');
    expect(buildAppUrl(null, 'Hi there')).toBe('whatsapp://send?text=Hi%20there');
  });

  test('app address opens WhatsApp directly', () => {
    const url = buildAppUrl('919876543210', text);
    expect(url.startsWith('whatsapp://send?phone=919876543210&text=')).toBe(true);
    expect(decodeURIComponent(url.split('&text=')[1])).toBe(text);
  });
});

describe('fill-in words', () => {
  test('fills known words and blanks the missing ones', () => {
    const { text, missing } = fillTemplate('Dear {buyer_name}, visit on {visit_date} at {visit_time}.', {
      buyer_name: 'Rahul Sharma',
      visit_date: 'Sat, 20 Dec 2026',
    });
    expect(text).toBe(`Dear Rahul Sharma, visit on Sat, 20 Dec 2026 at ${BLANK}.`);
    expect(missing).toEqual(['visit_time']);
  });

  test('an empty value counts as missing; a word used twice is listed once', () => {
    const { missing } = fillTemplate('{link} {link} {unit}', { link: '  ', unit: 'A-1203' });
    expect(missing).toEqual(['link']);
  });

  test('unknown words are left alone and reported by unknownPlaceholders', () => {
    const { text } = fillTemplate('Hi {nickname}', {});
    expect(text).toBe('Hi {nickname}');
    expect(unknownPlaceholders('Hi {nickname}, {buyer_name}')).toEqual(['nickname']);
    expect(placeholdersIn('{a_b} {project} {a_b}')).toEqual(['a_b', 'project']);
  });

  test('plainText undoes the input cleaner for "<"', () => {
    expect(plainText('Price &lt; 1 Cr\r\nThanks')).toBe('Price < 1 Cr\nThanks');
  });
});

describe('money and dates', () => {
  test('rupees in the Indian style', () => {
    expect(formatRupees(250000)).toBe('₹2,50,000');
    expect(formatRupees(12345678.5)).toBe('₹1,23,45,678.50');
    expect(formatRupees('abc')).toBe('');
  });

  test('visit time and date', () => {
    expect(formatVisitTime('11:00')).toBe('11:00 am');
    expect(formatVisitTime('14:30')).toBe('2:30 pm');
    expect(formatVisitTime('00:15')).toBe('12:15 am');
    expect(formatVisitTime('after lunch')).toBe('after lunch');
    expect(formatVisitDate('2026-12-20')).toBe('Sun, 20 Dec 2026');
  });

  test('India-time helpers', () => {
    // 2026-12-13 20:00 UTC = 2026-12-14 01:30 IST
    const now = new Date('2026-12-13T20:00:00Z');
    expect(startOfTodayIST(now).toISOString()).toBe('2026-12-13T18:30:00.000Z');
    expect(istDateParts('2026-12-20T05:30:00Z')).toEqual({ date: '2026-12-20', time: '11:00' });
  });

  test('suggested map link uses the project name and place', () => {
    const link = suggestedMapLink({ name: 'Skyline Heights', location: { area: 'Baner', city: 'Pune' } });
    expect(link).toBe('https://www.google.com/maps/search/?api=1&query=Skyline%20Heights%2C%20Baner%2C%20Pune');
  });
});

// tests/unit/calendarIcs.test.js
// The iCalendar writer, the personal-detail scrubber and the "add to calendar"
// links for "Your PropVantage diary in your own calendar". All pure.
import {
  escapeText,
  foldLine,
  buildCalendar,
  formatIstDateTime,
  istDay,
  nextDay,
  isIstMidnight,
  sequenceFrom,
  makeUid,
} from '../../services/calendar/ics.js';
import { scrubPersonalDetails, cleanForCalendar } from '../../services/calendar/scrub.js';
import { googleAddLink, outlookAddLink, office365AddLink, subscribeLinksFor } from '../../services/calendar/addLinks.js';

const unfold = (text) => text.replace(/\r\n /g, '');

describe('iCalendar text', () => {
  it('escapes commas, semicolons, backslashes and line breaks', () => {
    expect(escapeText('a,b;c\\d\ne')).toBe('a\\,b\\;c\\\\d\\ne');
    expect(escapeText('line1\r\nline2')).toBe('line1\\nline2');
  });

  it('drops control characters', () => {
    expect(escapeText('ok\u0007bell')).toBe('okbell');
  });

  it('folds long lines at 75 octets with a leading space, never splitting a character', () => {
    const long = `SUMMARY:${'साइट विज़िट '.repeat(20)}`;
    const folded = foldLine(long);
    const lines = folded.split('\r\n');
    expect(lines.length).toBeGreaterThan(1);
    for (const l of lines) expect(Buffer.byteLength(l, 'utf8')).toBeLessThanOrEqual(75);
    lines.slice(1).forEach((l) => expect(l.startsWith(' ')).toBe(true));
    expect(unfold(folded)).toBe(long);
  });

  it('leaves short lines alone', () => {
    expect(foldLine('UID:x@y')).toBe('UID:x@y');
  });
});

describe('India time', () => {
  it('writes the wall-clock time in India', () => {
    // 05:30 UTC is 11:00 in India
    expect(formatIstDateTime(new Date('2026-12-14T05:30:00Z'))).toBe('20261214T110000');
  });

  it('knows the India day across midnight UTC', () => {
    expect(istDay(new Date('2026-12-14T20:00:00Z'))).toBe('2026-12-15');
    expect(nextDay('2026-12-31')).toBe('2027-01-01');
  });

  it('spots a date picked with no time (midnight in India)', () => {
    expect(isIstMidnight(new Date('2026-12-13T18:30:00Z'))).toBe(true);
    expect(isIstMidnight(new Date('2026-12-14T05:30:00Z'))).toBe(false);
  });

  it('SEQUENCE only goes up as an item changes', () => {
    const a = sequenceFrom(new Date('2026-01-01T00:00:00Z'));
    const b = sequenceFrom(new Date('2026-01-01T00:00:05Z'));
    expect(b).toBeGreaterThan(a);
    expect(sequenceFrom(null)).toBe(0);
  });
});

describe('buildCalendar', () => {
  const timed = {
    uid: makeUid('lead', 'abc', 'next'),
    title: 'Site visit: Asha Rao (Skyline, Tower A)',
    description: 'Site visit with Asha Rao.\nOpen in PropVantage: https://app.example.com/leads/abc',
    location: 'Skyline',
    url: 'https://app.example.com/leads/abc',
    categories: 'Site visit',
    allDay: false,
    start: new Date('2026-12-14T05:30:00Z'),
    end: new Date('2026-12-14T06:30:00Z'),
    updatedAt: new Date('2026-12-01T10:00:00Z'),
    reminderMinutes: 30,
  };
  const allDay = {
    uid: makeUid('instalment', 'i1'),
    title: 'Payment due: Asha Rao',
    allDay: true,
    startDay: '2026-12-20',
    endDay: '2026-12-21',
    updatedAt: new Date('2026-12-01T10:00:00Z'),
    reminderMinutes: 30,
  };
  const text = buildCalendar({ name: "PropVantage — Asha's diary", events: [timed, allDay] });
  const flat = unfold(text);

  it('uses CRLF line endings and the calendar wrapper', () => {
    expect(text.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n')).toBe(true);
    expect(text.endsWith('END:VCALENDAR\r\n')).toBe(true);
    expect(text.replace(/\r\n/g, '')).not.toMatch(/\n/);
  });

  it('carries the India time zone block and names it', () => {
    expect(flat).toContain('BEGIN:VTIMEZONE\r\nTZID:Asia/Kolkata');
    expect(flat).toContain('TZOFFSETTO:+0530');
    expect(flat).toContain('X-WR-TIMEZONE:Asia/Kolkata');
    expect(flat).toContain('METHOD:PUBLISH');
  });

  it('writes timed events in India time with a reminder before', () => {
    expect(flat).toContain('DTSTART;TZID=Asia/Kolkata:20261214T110000');
    expect(flat).toContain('DTEND;TZID=Asia/Kolkata:20261214T120000');
    expect(flat).toContain('TRIGGER:-PT30M');
    expect(flat).toContain('SUMMARY:Site visit: Asha Rao (Skyline\\, Tower A)');
    expect(flat).toContain('URL;VALUE=URI:https://app.example.com/leads/abc');
  });

  it('writes all-day events as dates, reminding at 9 in the morning', () => {
    expect(flat).toContain('DTSTART;VALUE=DATE:20261220');
    expect(flat).toContain('DTEND;VALUE=DATE:20261221');
    expect(flat).toContain('TRIGGER:PT9H');
  });

  it('gives each item a stable UID, so a change replaces the event instead of adding one', () => {
    expect(flat).toContain('UID:lead-abc-next@prop-vantage.com');
    expect(buildCalendar({ events: [timed] })).toBe(buildCalendar({ events: [timed] }));
  });

  it('marks events private', () => {
    expect(flat).toContain('CLASS:PRIVATE');
  });
});

describe('scrubPersonalDetails', () => {
  it('hides Indian mobile numbers in any common format', () => {
    for (const n of ['9876543210', '+91 98765 43210', '+91-98765-43210', '098765 43210', '(022) 2345 6789']) {
      expect(scrubPersonalDetails(`Call ${n} tomorrow`)).toBe('Call [number hidden] tomorrow');
    }
  });

  it('hides Aadhaar-like numbers, PAN and email', () => {
    expect(scrubPersonalDetails('Aadhaar 1234 5678 9012')).toBe('Aadhaar [number hidden]');
    expect(scrubPersonalDetails('PAN ABCDE1234F ok')).toBe('PAN [PAN hidden] ok');
    expect(scrubPersonalDetails('mail asha.rao@example.co.in')).toBe('mail [email hidden]');
  });

  it('keeps dates, times, unit numbers and short numbers', () => {
    expect(scrubPersonalDetails('Visit on 2026-12-14 11:00 for A-1203, 3 BHK')).toBe('Visit on 2026-12-14 11:00 for A-1203, 3 BHK');
    expect(scrubPersonalDetails('on 14/12/2026')).toBe('on 14/12/2026');
  });

  it('still hides a number written right after a date', () => {
    expect(scrubPersonalDetails('2026-12-14 9876543210')).toBe('2026-12-14 [number hidden]');
  });

  it('cleanForCalendar trims and shortens', () => {
    expect(cleanForCalendar('  a   b  ', 10)).toBe('a b');
    expect(cleanForCalendar('x'.repeat(20), 10)).toHaveLength(10);
  });
});

describe('add-to-calendar links', () => {
  const timed = {
    title: 'Site visit: Asha Rao',
    notes: 'Site visit with Asha Rao.',
    location: 'Skyline',
    allDay: false,
    start: '2026-12-14T05:30:00.000Z',
    end: '2026-12-14T06:30:00.000Z',
  };
  const allDay = { title: 'Payment due', notes: '', location: '', allDay: true, startDay: '2026-12-20', endDay: '2026-12-21' };

  it('Google: the public render page with India time', () => {
    const u = new URL(googleAddLink(timed));
    expect(u.origin + u.pathname).toBe('https://calendar.google.com/calendar/render');
    expect(u.searchParams.get('action')).toBe('TEMPLATE');
    expect(u.searchParams.get('dates')).toBe('20261214T110000/20261214T120000');
    expect(u.searchParams.get('ctz')).toBe('Asia/Kolkata');
    expect(u.searchParams.get('text')).toBe('Site visit: Asha Rao');
    expect(new URL(googleAddLink(allDay)).searchParams.get('dates')).toBe('20261220/20261221');
  });

  it('Outlook: the public compose page with the +05:30 offset kept', () => {
    const u = new URL(outlookAddLink(timed));
    expect(u.host).toBe('outlook.live.com');
    expect(u.searchParams.get('rru')).toBe('addevent');
    expect(u.searchParams.get('startdt')).toBe('2026-12-14T11:00:00+05:30');
    expect(u.searchParams.get('allday')).toBe('false');
    expect(new URL(office365AddLink(allDay)).searchParams.get('startdt')).toBe('2026-12-20');
    expect(new URL(office365AddLink(allDay)).host).toBe('outlook.office.com');
  });

  it('subscribe links: webcal, Google and Outlook', () => {
    const s = subscribeLinksFor('https://api.example.com/api/calendar/feed/abc.ics', 'PropVantage');
    expect(s.webcal).toBe('webcal://api.example.com/api/calendar/feed/abc.ics');
    expect(s.google).toContain(encodeURIComponent('webcal://api.example.com'));
    expect(s.outlook).toContain('rru=addsubscription');
    expect(s.outlook).toContain(encodeURIComponent('https://api.example.com/api/calendar/feed/abc.ics'));
  });
});

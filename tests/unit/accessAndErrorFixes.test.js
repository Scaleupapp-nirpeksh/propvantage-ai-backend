// tests/unit/accessAndErrorFixes.test.js
// DB-free tests for: error status pass-through, time-zone aware report
// schedules, unsent weekly-note privacy, role permission validation,
// deactivated accounts, and the lead payload strip.
import { describe, test, expect } from '@jest/globals';

import { resolveErrorResponse, clientStatusFromError, SERVER_FAULT_MESSAGE } from '../../middleware/errorMiddleware.js';
import { computeNextRunAt, zonedTimeToUtc, zonedParts, isValidTimeZone } from '../../services/reports/scheduleHelper.js';
import { hideUnsentAnswers, reflectionsForViewer } from '../../services/people/reflectionVisibility.js';
import { ALL_PERMISSIONS, PERMISSIONS, PERMISSION_GROUPS, findInvalidPermissions } from '../../config/permissions.js';
import { DEFAULT_ROLES } from '../../data/defaultRoles.js';
import { isDeactivatedUser, DEACTIVATED_MESSAGE } from '../../utils/accountStatus.js';
import User from '../../models/userModel.js';
import {
  stripServerOwnedLeadFields,
  sanitizeChannelPartnerAttribution,
  SERVER_OWNED_LEAD_FIELDS,
} from '../../utils/leadInput.js';

// ─── 1. Error handler ─────────────────────────────────────────────────────────
describe('resolveErrorResponse', () => {
  const refusal = (status, message) => Object.assign(new Error(message), { statusCode: status });

  test('a service refusal (plain Error + 4xx statusCode) keeps its status and message in production', () => {
    expect(resolveErrorResponse(refusal(400, 'Reflection for 2026-W24 is locked — the week has ended'), 200, true))
      .toEqual({ statusCode: 400, message: 'Reflection for 2026-W24 is locked — the week has ended' });
    expect(resolveErrorResponse(refusal(403, 'Not your team member'), 200, true).statusCode).toBe(403);
    expect(resolveErrorResponse(refusal(422, 'Too short'), 200, true).statusCode).toBe(422);
    expect(resolveErrorResponse(refusal(404, 'Reflection not found'), 200, true).message).toBe('Reflection not found');
  });

  test('an error with no status is a 500 and its message is hidden in production only', () => {
    const err = new Error('connect ECONNREFUSED 10.0.0.4:27017');
    expect(resolveErrorResponse(err, 200, true)).toEqual({ statusCode: 500, message: SERVER_FAULT_MESSAGE });
    expect(resolveErrorResponse(err, 200, false)).toEqual({ statusCode: 500, message: err.message });
  });

  test('a 5xx statusCode on the error is not passed through', () => {
    expect(resolveErrorResponse(refusal(502, 'Audio transcription failed'), 200, true))
      .toEqual({ statusCode: 500, message: SERVER_FAULT_MESSAGE });
  });

  test('a status the controller already set wins over the error', () => {
    expect(resolveErrorResponse(refusal(404, 'x'), 409, true)).toEqual({ statusCode: 409, message: 'x' });
    expect(resolveErrorResponse(new Error('Not allowed'), 403, true)).toEqual({ statusCode: 403, message: 'Not allowed' });
  });

  test('vendor / HTTP-client errors never surface as a 4xx (no upstream 401 signing our user out)', () => {
    class APIError extends Error {}
    const sdk = Object.assign(new APIError('Incorrect API key provided: sk-abc'), { status: 401, statusCode: 401 });
    expect(clientStatusFromError(sdk)).toBeNull();
    expect(resolveErrorResponse(sdk, 200, true)).toEqual({ statusCode: 500, message: SERVER_FAULT_MESSAGE });

    // A plain Error that only carries `status` (how vapiClient reports an upstream failure).
    const upstream = Object.assign(new Error('Vapi POST /call → 401: bad key'), { status: 401 });
    expect(resolveErrorResponse(upstream, 200, true)).toEqual({ statusCode: 500, message: SERVER_FAULT_MESSAGE });
  });

  test('errors explicitly marked expose (body-parser / http-errors) keep their 4xx', () => {
    class BadRequestError extends Error {}
    const parse = Object.assign(new BadRequestError('Unexpected token } in JSON'), { status: 400, statusCode: 400, expose: true });
    expect(resolveErrorResponse(parse, 200, true).statusCode).toBe(400);
    const tooBig = Object.assign(new BadRequestError('request entity too large'), { status: 413, expose: true });
    expect(resolveErrorResponse(tooBig, 200, true).statusCode).toBe(413);
  });

  test('Mongoose cast and validation errors behave as before', () => {
    expect(resolveErrorResponse({ name: 'CastError', kind: 'ObjectId', message: 'Cast to ObjectId failed' }, 200, true))
      .toEqual({ statusCode: 404, message: 'Resource not found' });
    const v = { name: 'ValidationError', message: 'raw', errors: { a: { message: 'Phone is required' }, b: { message: 'Name is required' } } };
    expect(resolveErrorResponse(v, 200, true)).toEqual({ statusCode: 400, message: 'Phone is required; Name is required' });
  });

  test('odd status values are ignored', () => {
    expect(clientStatusFromError(Object.assign(new Error('x'), { statusCode: '400' }))).toBeNull();
    expect(clientStatusFromError(Object.assign(new Error('x'), { statusCode: 200 }))).toBeNull();
    expect(clientStatusFromError(null)).toBeNull();
  });
});

// ─── 2. Report schedules in the stored time zone ──────────────────────────────
describe('computeNextRunAt with schedule.timezone', () => {
  const iso = (d) => d.toISOString();
  const IST = 'Asia/Kolkata';

  test('Every Monday 09:00 Asia/Kolkata → Monday 03:30 UTC', () => {
    const from = new Date('2026-06-10T12:00:00Z'); // Wednesday
    const next = computeNextRunAt({ frequency: 'weekly', dayOfWeek: 1, time: '09:00', timezone: IST }, from);
    expect(iso(next)).toBe('2026-06-15T03:30:00.000Z');
  });

  test('weekly: the day is the day in the zone, not in UTC', () => {
    // Sunday 20:00 UTC is already Monday 01:30 in India → this Monday 09:00 IST is still ahead.
    const next = computeNextRunAt({ frequency: 'weekly', dayOfWeek: 1, time: '09:00', timezone: IST }, new Date('2026-06-14T20:00:00Z'));
    expect(iso(next)).toBe('2026-06-15T03:30:00.000Z');
  });

  test('weekly: strictly after `from` — at the run instant it moves a week on', () => {
    const sched = { frequency: 'weekly', dayOfWeek: 1, time: '09:00', timezone: IST };
    expect(iso(computeNextRunAt(sched, new Date('2026-06-15T03:30:00Z')))).toBe('2026-06-22T03:30:00.000Z');
    expect(iso(computeNextRunAt(sched, new Date('2026-06-15T03:29:59Z')))).toBe('2026-06-15T03:30:00.000Z');
  });

  test('weekly: early-morning time lands on the previous UTC day', () => {
    // Monday 02:00 IST = Sunday 20:30 UTC
    const next = computeNextRunAt({ frequency: 'weekly', dayOfWeek: 1, time: '02:00', timezone: IST }, new Date('2026-06-10T12:00:00Z'));
    expect(iso(next)).toBe('2026-06-14T20:30:00.000Z');
  });

  test('monthly: date and time in the zone, rolling to next month when past', () => {
    const sched = { frequency: 'monthly', dayOfMonth: 1, time: '07:30', timezone: IST };
    expect(iso(computeNextRunAt(sched, new Date('2026-06-20T09:00:00Z')))).toBe('2026-07-01T02:00:00.000Z');
    // 30 June 19:30 UTC is 1 July 01:00 IST; 1 July 00:30 IST has passed → 1 August.
    const early = { frequency: 'monthly', dayOfMonth: 1, time: '00:30', timezone: IST };
    expect(iso(computeNextRunAt(early, new Date('2026-06-30T19:30:00Z')))).toBe('2026-07-31T19:00:00.000Z');
  });

  test('monthly: December rolls into January; day is capped at 28', () => {
    const sched = { frequency: 'monthly', dayOfMonth: 31, time: '09:00', timezone: IST };
    expect(iso(computeNextRunAt(sched, new Date('2026-12-29T00:00:00Z')))).toBe('2027-01-28T03:30:00.000Z');
  });

  test('quarterly: first day of the next quarter in the zone', () => {
    const sched = { frequency: 'quarterly', time: '09:00', timezone: IST };
    expect(iso(computeNextRunAt(sched, new Date('2026-05-05T09:00:00Z')))).toBe('2026-07-01T03:30:00.000Z');
    // 31 Dec 20:00 UTC is already 1 Jan in India (Q1) → next quarter starts 1 April.
    expect(iso(computeNextRunAt(sched, new Date('2026-12-31T20:00:00Z')))).toBe('2027-04-01T03:30:00.000Z');
    expect(iso(computeNextRunAt(sched, new Date('2026-11-15T00:00:00Z')))).toBe('2027-01-01T03:30:00.000Z');
  });

  test('zones with daylight saving: 09:00 New York is 14:00 UTC in winter, 13:00 UTC in summer', () => {
    const sched = { frequency: 'weekly', dayOfWeek: 1, time: '09:00', timezone: 'America/New_York' };
    expect(iso(computeNextRunAt(sched, new Date('2026-01-05T12:00:00Z')))).toBe('2026-01-05T14:00:00.000Z');
    expect(iso(computeNextRunAt(sched, new Date('2026-03-05T12:00:00Z')))).toBe('2026-03-09T13:00:00.000Z');
  });

  test('a time skipped by the clocks going forward runs just after the gap', () => {
    // 02:30 does not exist in New York on 8 March 2026 → 03:30 EDT = 07:30 UTC.
    const sched = { frequency: 'weekly', dayOfWeek: 0, time: '02:30', timezone: 'America/New_York' };
    expect(iso(computeNextRunAt(sched, new Date('2026-03-05T12:00:00Z')))).toBe('2026-03-08T07:30:00.000Z');
  });

  test('the result always reads as the asked day and time in the zone', () => {
    for (const timezone of [IST, 'America/New_York', 'Australia/Sydney', 'UTC']) {
      for (let i = 0; i < 60; i += 1) {
        const from = new Date(Date.UTC(2026, 0, 1) + i * 6.5 * 24 * 3600 * 1000);
        const next = computeNextRunAt({ frequency: 'weekly', dayOfWeek: 4, time: '18:45', timezone }, from);
        const z = zonedParts(next, timezone);
        expect(next.getTime()).toBeGreaterThan(from.getTime());
        expect(next.getTime() - from.getTime()).toBeLessThanOrEqual(7 * 24 * 3600 * 1000 + 3600 * 1000);
        expect([z.weekday, z.hour, z.minute]).toEqual([4, 18, 45]);
      }
    }
  });

  test('no zone, or an unknown one: the server clock is used, as before', () => {
    const from = new Date(2026, 5, 10, 9, 0, 0);
    const legacy = computeNextRunAt({ frequency: 'weekly', dayOfWeek: 1, time: '08:00' }, from);
    expect([legacy.getFullYear(), legacy.getMonth(), legacy.getDate(), legacy.getHours(), legacy.getMinutes()])
      .toEqual([2026, 5, 15, 8, 0]);
    for (const timezone of ['Not/AZone', '', null, 42]) {
      const next = computeNextRunAt({ frequency: 'weekly', dayOfWeek: 1, time: '08:00', timezone }, from);
      expect(next.getTime()).toBe(legacy.getTime());
    }
  });

  test('still no daily schedules or other new periods', () => {
    expect(computeNextRunAt({ frequency: 'daily', timezone: IST }, new Date('2026-01-01T00:00:00Z'))).toBeNull();
    expect(computeNextRunAt({ timezone: IST }, new Date('2026-01-01T00:00:00Z'))).toBeNull();
  });

  test('the hourly job comparison: due exactly from the run instant onwards', () => {
    const sched = { frequency: 'weekly', dayOfWeek: 1, time: '09:00', timezone: IST };
    const nextRunAt = computeNextRunAt(sched, new Date('2026-06-10T12:00:00Z'));
    const isDue = (now) => nextRunAt <= now; // the job's { 'schedule.nextRunAt': { $lte: now } }
    expect(isDue(new Date('2026-06-15T02:30:00Z'))).toBe(false); // 08:00 IST tick
    expect(isDue(new Date('2026-06-15T03:30:00Z'))).toBe(true);  // 09:00 IST tick
    // After running, the job recomputes from `now` and gets the following Monday.
    expect(iso(computeNextRunAt(sched, new Date('2026-06-15T03:30:04Z')))).toBe('2026-06-22T03:30:00.000Z');
  });

  test('helpers', () => {
    expect(isValidTimeZone(IST)).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(zonedTimeToUtc(2026, 5, 15, 9, 0, IST).toISOString()).toBe('2026-06-15T03:30:00.000Z');
    expect(zonedParts(new Date('2026-06-14T20:00:00Z'), IST)).toMatchObject({ year: 2026, month: 5, day: 15, hour: 1, minute: 30, weekday: 1 });
  });
});

// ─── 3. Unsent weekly notes ───────────────────────────────────────────────────
describe('hideUnsentAnswers', () => {
  const AUTHOR = '64b000000000000000000001';
  const MANAGER = '64b000000000000000000002';
  const draft = () => ({
    _id: 'r1', user: AUTHOR, isoWeek: '2026-W24', status: 'draft',
    answers: { wins: 'half a thought', dislikes: 'my manager', other: '' },
    voiceMeta: [{ field: 'wins', durationSec: 12 }],
    sentiment: { label: 'negative' },
  });
  const sent = () => ({ ...draft(), status: 'submitted', submittedAt: new Date('2026-06-12') });

  test('a manager sees that a draft exists but none of its text', () => {
    const out = hideUnsentAnswers(draft(), MANAGER);
    expect(out).toMatchObject({ _id: 'r1', isoWeek: '2026-W24', status: 'draft', answersHidden: true });
    expect(out.answers).toEqual({ wins: '', dislikes: '', other: '' });
    expect(out.voiceMeta).toEqual([]);
    expect(out.sentiment).toBeNull();
    expect(JSON.stringify(out)).not.toContain('my manager');
  });

  test('the author still sees their own draft', () => {
    const d = draft();
    expect(hideUnsentAnswers(d, AUTHOR)).toBe(d);
    expect(hideUnsentAnswers({ ...d, user: { _id: AUTHOR } }, { toString: () => AUTHOR }).answers.wins).toBe('half a thought');
  });

  test('a sent note is returned whole to a manager', () => {
    const s = sent();
    expect(hideUnsentAnswers(s, MANAGER)).toBe(s);
  });

  test('a note with no status counts as unsent; the input is not changed', () => {
    const d = draft();
    delete d.status;
    expect(hideUnsentAnswers(d, MANAGER).answers.wins).toBe('');
    expect(d.answers.wins).toBe('half a thought');
  });

  test('list form', () => {
    const out = reflectionsForViewer([draft(), sent()], MANAGER);
    expect(out.map((r) => r.answers.wins)).toEqual(['', 'half a thought']);
    expect(reflectionsForViewer(null, MANAGER)).toEqual([]);
  });
});

// ─── 4. Role permissions ──────────────────────────────────────────────────────
describe('findInvalidPermissions', () => {
  test('create: anything outside the catalog is refused', () => {
    expect(findInvalidPermissions(['leads:view', 'legacy:thing'])).toEqual(['legacy:thing']);
    expect(findInvalidPermissions(['leads:view', 'sales:view'])).toEqual([]);
  });

  test('update: a permission the role already holds may stay, a new unknown one may not', () => {
    const held = ['leads:view', 'legacy:thing', 'cp_team:view'];
    expect(findInvalidPermissions(['leads:view', 'legacy:thing', 'cp_team:view', 'sales:view'], held)).toEqual([]);
    expect(findInvalidPermissions(['legacy:thing', 'made:up'], held)).toEqual(['made:up']);
  });

  test('tolerates missing lists', () => {
    expect(findInvalidPermissions(undefined, undefined)).toEqual([]);
    expect(findInvalidPermissions(['x:y'], null)).toEqual(['x:y']);
  });
});

describe('support:configure is in the catalog', () => {
  test('listed, grouped, and held by the roles that get everything', () => {
    expect(PERMISSIONS.SUPPORT.CONFIGURE).toBe('support:configure');
    expect(ALL_PERMISSIONS).toContain('support:configure');
    expect(new Set(ALL_PERMISSIONS).size).toBe(ALL_PERMISSIONS.length);
    const group = PERMISSION_GROUPS.find((g) => g.module === 'support');
    expect(group.permissions.map((x) => x.key)).toEqual(['support:configure']);
    const byName = (name) => DEFAULT_ROLES.find((r) => r.name === name);
    expect(byName('Organization Owner').permissions).toContain('support:configure');
    expect(byName('Business Head').permissions).toContain('support:configure');
    expect(byName('Sales Executive').permissions).not.toContain('support:configure');
  });
});

// ─── 5. Deactivated accounts ──────────────────────────────────────────────────
describe('isDeactivatedUser', () => {
  test('only a stored false counts', () => {
    expect(isDeactivatedUser({ isActive: false })).toBe(true);
    expect(isDeactivatedUser({ isActive: true })).toBe(false);
    expect(isDeactivatedUser({})).toBe(false);               // legacy record, lean
    expect(isDeactivatedUser({ isActive: null })).toBe(false);
    expect(isDeactivatedUser(null)).toBe(false);
  });

  test('a Mongoose user loaded from a record with no isActive field is active', () => {
    const id = '64b000000000000000000009';
    const legacy = User.hydrate({ _id: id, email: 'old@example.com' });
    expect(legacy.isActive).toBe(false);          // the schema default shows through…
    expect(isDeactivatedUser(legacy)).toBe(false); // …but it was never switched off
    expect(isDeactivatedUser(User.hydrate({ _id: id, email: 'a@example.com', isActive: false }))).toBe(true);
    expect(isDeactivatedUser(User.hydrate({ _id: id, email: 'a@example.com', isActive: true }))).toBe(false);
  });

  test('message is plain', () => {
    expect(DEACTIVATED_MESSAGE).toBe('This account has been deactivated. Ask your administrator.');
  });
});

// ─── 6. Lead payload strip ────────────────────────────────────────────────────
describe('stripServerOwnedLeadFields', () => {
  // What LeadForm.buildPayload sends for a new lead.
  const formPayload = () => ({
    project: 'p1', firstName: 'Asha', lastName: 'Rao', phone: '9876543210', email: 'a@example.com',
    source: 'Channel Partner', sourceDetail: { text: 'x' },
    budget: { min: 1, max: 2, budgetSource: 'bank_loan' },
    requirements: { timeline: '1-3_months', unitType: '2BHK', floor: { preference: 'high' }, facing: 'East', amenities: ['Gym'] },
    notes: 'n', qualificationStatus: 'Qualified', assignedTo: 'u1',
    channelPartnerAttribution: { viaChannelPartner: true, partners: [{ channelPartner: 'cp1', agent: null, sharePct: 100 }] },
    followUpSchedule: { nextFollowUpDate: '2026-07-01', followUpType: 'call', isOverdue: false, overdueBy: 0, remindersSent: 0 },
    enrichment: { sources: { linkedinUrl: 'https://x', companyWebsite: '', articleUrls: [] } },
  });

  test('everything the form sends on create passes through unchanged', () => {
    const body = formPayload();
    expect(stripServerOwnedLeadFields(body, { mode: 'create' })).toEqual(formPayload());
  });

  test('allowDuplicate is a request flag, not a lead field', () => {
    expect(stripServerOwnedLeadFields({ ...formPayload(), allowDuplicate: true })).toEqual(formPayload());
  });

  test('server-owned fields are dropped on create', () => {
    const forged = {
      ...formPayload(),
      _id: 'x', organization: 'other-org', importKey: 'k', importBatch: 'b', sourceProspect: 'sp',
      proposedStatusChange: { status: 'Booked' }, score: 99, scoreGrade: 'A+', scoreBreakdown: {}, confidence: 100,
      lastScoreUpdate: '2020-01-01', statusHistory: [{ status: 'Booked' }], statusChangedAt: '2020-01-01', revivedCount: 9,
      engagementMetrics: { totalInteractions: 50 }, activitySummary: { callsCount: 9 }, createdAt: '2019-01-01', updatedAt: '2019-01-01', __v: 7,
    };
    const out = stripServerOwnedLeadFields(forged);
    expect(out).toEqual(formPayload());
    for (const f of SERVER_OWNED_LEAD_FIELDS) expect(out).not.toHaveProperty(f);
  });

  test('channel-partner attribution keeps only the form fields', () => {
    const out = stripServerOwnedLeadFields({
      channelPartnerAttribution: {
        viaChannelPartner: true,
        status: 'approved', taggedBy: 'u9', taggedAt: '2020-01-01', history: [{ action: 'approved' }],
        partners: [{ channelPartner: 'cp1', agent: 'a1', agentUser: 'cp-user', sharePct: '60' }, { channelPartner: 'cp2', sharePct: 40 }, 'junk'],
      },
    });
    expect(out.channelPartnerAttribution).toEqual({
      viaChannelPartner: true,
      partners: [
        { channelPartner: 'cp1', agent: 'a1', sharePct: 60 },
        { channelPartner: 'cp2', agent: null, sharePct: 40 },
      ],
    });
    expect(sanitizeChannelPartnerAttribution('approved')).toBeUndefined();
    expect(stripServerOwnedLeadFields({ channelPartnerAttribution: 'approved', firstName: 'A' })).toEqual({ firstName: 'A' });
  });

  test('update: also refuses enrichment, priority, dotted paths into owned fields and Mongo operators', () => {
    const out = stripServerOwnedLeadFields({
      firstName: 'Asha', status: 'Qualified', project: 'p2',
      followUpSchedule: { nextFollowUpDate: '2026-07-01', followUpType: 'call', notes: 'n' },
      'requirements.timeline': 'immediate',
      enrichment: { status: 'completed', summary: 'forged' }, 'enrichment.status': 'completed',
      priority: 'Critical', organization: 'other-org', 'scoreBreakdown.budgetAlignment.rawScore': 100,
      'channelPartnerAttribution.status': 'approved', 'channelPartnerAttribution.partners.0.agentUser': 'u',
      $set: { organization: 'other-org' }, $unset: { assignedTo: 1 }, $inc: { score: 50 },
    }, { mode: 'update' });
    expect(out).toEqual({
      firstName: 'Asha', status: 'Qualified', project: 'p2',
      followUpSchedule: { nextFollowUpDate: '2026-07-01', followUpType: 'call', notes: 'n' },
      'requirements.timeline': 'immediate',
    });
  });

  test('does not change the input; tolerates junk', () => {
    const body = { firstName: 'A', score: 5 };
    stripServerOwnedLeadFields(body);
    expect(body).toEqual({ firstName: 'A', score: 5 });
    expect(stripServerOwnedLeadFields(undefined)).toEqual({});
    expect(stripServerOwnedLeadFields(['x'])).toEqual({});
  });
});

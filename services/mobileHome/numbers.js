// File: services/mobileHome/numbers.js
// Description: The headline numbers at the top of the phone's home (none to
//   three). Which numbers a person gets follows the kind of work their
//   permissions point to (./access.js focusOf); every number also checks its
//   own permission before it reads anything, and every figure comes from a
//   small count or sum — nothing is estimated.

import { PERMISSIONS, CP_PERMISSIONS } from '../../config/permissions.js';
import { FOCUS, focusOf } from './access.js';
import {
  endOfDayIst,
  plural,
  rupeesShort,
  startOfDayIst,
  startOfMonthIst,
  startOfWeekIst,
  startOfYearIst,
} from './format.js';

const P = PERMISSIONS;
const CP = CP_PERMISSIONS;

export const MAX_NUMBERS = 3;

const todayRange = (now) => ({ now, startOfToday: startOfDayIst(now), endOfToday: endOfDayIst(now) });
const number = (id, label, value, note = null, tone = 'neutral') => ({ id, label, value: String(value), note, tone });

// Each number: who may see it, and how it is worked out.
export const NUMBERS = Object.freeze({
  bookings_today: {
    allowed: (viewer) => viewer.can(P.SALES.VIEW),
    load: async (viewer, { queries, now }) => {
      const [today, week] = await Promise.all([
        queries.bookingsCount(viewer, { from: startOfDayIst(now) }),
        queries.bookingsCount(viewer, { from: startOfWeekIst(now) }),
      ]);
      return number('bookings_today', 'Bookings today', today, `${week} this week`, today > 0 ? 'good' : 'neutral');
    },
  },
  bookings_month: {
    allowed: (viewer) => viewer.can(P.SALES.VIEW),
    load: async (viewer, { queries, now }) => {
      const month = await queries.bookingsCount(viewer, { from: startOfMonthIst(now) });
      return number('bookings_month', 'Bookings this month', month, null, month > 0 ? 'good' : 'neutral');
    },
  },
  my_bookings_month: {
    // For people who make bookings themselves.
    allowed: (viewer) => viewer.canAll(P.SALES.VIEW, P.SALES.CREATE),
    load: async (viewer, { queries, now }) => {
      const month = await queries.bookingsCount(viewer, { from: startOfMonthIst(now), own: true });
      return number('my_bookings_month', 'Your bookings this month', month, null, month > 0 ? 'good' : 'neutral');
    },
  },
  site_visits_today: {
    allowed: (viewer) => viewer.can(P.LEADS.VIEW),
    load: async (viewer, { queries, now }) => {
      // A person who sells sees their own visits; everyone else the visits across
      // the leads they may see.
      const own = viewer.ownLeadsOnly || (focusOf(viewer) === FOCUS.SELLER && viewer.can(P.SALES.CREATE));
      const visits = await queries.siteVisitsToday(viewer, { ...todayRange(now), own });
      return number('site_visits_today', own ? 'Your site visits today' : 'Site visits today', visits);
    },
  },
  money_in_today: {
    allowed: (viewer) => viewer.can(P.PAYMENTS.REPORTS),
    load: async (viewer, { queries, now }) => {
      const { amount, count } = await queries.moneyInToday(viewer, todayRange(now));
      return number('money_in_today', 'Money in today', rupeesShort(amount), plural(count, 'payment'), amount > 0 ? 'good' : 'neutral');
    },
  },
  money_due_today: {
    allowed: (viewer) => viewer.can(P.PAYMENTS.VIEW),
    load: async (viewer, { queries, now }) => {
      const { amount, count } = await queries.dueTodayTotals(viewer, todayRange(now));
      return number('money_due_today', 'Due today', rupeesShort(amount), plural(count, 'payment'));
    },
  },
  money_overdue: {
    allowed: (viewer) => viewer.can(P.PAYMENTS.REPORTS),
    load: async (viewer, { queries, now }) => {
      const { amount, count } = await queries.overdueTotals(viewer, todayRange(now));
      return number('money_overdue', 'Overdue', rupeesShort(amount), plural(count, 'payment'), amount > 0 ? 'warn' : 'good');
    },
  },
  // Channel partner side. Both come from one read of the firm's clients.
  brokerage_due: {
    allowed: (viewer) => viewer.isChannelPartner && viewer.can(CP.ANALYTICS.VIEW),
    load: async (viewer, ctx) => {
      const totals = await brokerageTotalsOnce(viewer, ctx);
      return number('brokerage_due', 'Due to you', rupeesShort(totals.due), plural(totals.dueClients, 'client'));
    },
  },
  brokerage_paid_year: {
    allowed: (viewer) => viewer.isChannelPartner && viewer.can(CP.ANALYTICS.VIEW),
    load: async (viewer, ctx) => {
      const totals = await brokerageTotalsOnce(viewer, ctx);
      return number(
        'brokerage_paid_year', 'Paid this year', rupeesShort(totals.paidThisYear), null,
        totals.paidThisYear > 0 ? 'good' : 'neutral',
      );
    },
  },
});

// The two brokerage numbers share one query per request.
const brokerageTotalsOnce = (viewer, ctx) => {
  if (!ctx.shared.brokerageTotals) {
    ctx.shared.brokerageTotals = ctx.queries.brokerageTotals(viewer, { startOfYear: startOfYearIst(ctx.now) });
  }
  return ctx.shared.brokerageTotals;
};

// Which numbers are tried, in order, for each kind of work.
const PLAN = Object.freeze({
  [FOCUS.CHANNEL_PARTNER]: ['brokerage_due', 'brokerage_paid_year'],
  [FOCUS.LEADERSHIP]: ['bookings_today', 'money_in_today', 'money_overdue'],
  [FOCUS.FINANCE]: ['money_due_today', 'money_overdue', 'money_in_today'],
  [FOCUS.SALES_TEAM]: ['bookings_today', 'bookings_month', 'site_visits_today'],
  [FOCUS.SELLER]: ['my_bookings_month', 'site_visits_today'],
  [FOCUS.SITE]: [],
  [FOCUS.GENERAL]: [],
});

/** The ids of the numbers this person gets (allowed ones only, at most three). */
export const numberPlanFor = (viewer) =>
  (PLAN[focusOf(viewer)] || []).filter((id) => NUMBERS[id].allowed(viewer)).slice(0, MAX_NUMBERS);

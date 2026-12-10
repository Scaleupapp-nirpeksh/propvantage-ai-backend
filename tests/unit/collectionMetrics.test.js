// tests/unit/collectionMetrics.test.js
// Collection-efficiency maths behind /api/payments/reports/collection-performance.
import {
  computeCollectionMetrics,
  computeCollectionMetricsBy,
  buildCollectionInsights,
} from '../../services/payments/collectionMetrics.js';

const d = (s) => new Date(s);

describe('computeCollectionMetrics', () => {
  it('returns nulls (not zeros) when there is nothing due', () => {
    const m = computeCollectionMetrics([]);
    expect(m.collection_rate).toBeNull();
    expect(m.overdue_ratio).toBeNull();
    expect(m.avg_collection_time).toBeNull();
    expect(m.installmentsDue).toBe(0);
  });

  it('computes rate, overdue ratio and average delay', () => {
    const m = computeCollectionMetrics([
      // paid on time
      { currentAmount: 100, paidAmount: 100, status: 'paid', currentDueDate: d('2026-11-10'), lastPaymentDate: d('2026-11-09') },
      // paid 10 days late
      { currentAmount: 100, paidAmount: 100, status: 'paid', currentDueDate: d('2026-11-10'), lastPaymentDate: d('2026-11-20') },
      // half paid, still open
      { currentAmount: 200, paidAmount: 100, status: 'partially_paid', currentDueDate: d('2026-11-15') },
      // unpaid
      { currentAmount: 100, paidAmount: 0, status: 'overdue', currentDueDate: d('2026-11-01') },
    ]);
    expect(m.dueAmount).toBe(500);
    expect(m.collectedAmount).toBe(300);
    expect(m.outstandingAmount).toBe(200);
    expect(m.collection_rate).toBe(60);
    expect(m.overdue_ratio).toBe(75); // 3 of 4 late or unpaid
    expect(m.avg_collection_time).toBe(5); // (0 + 10) / 2
  });

  it('does not let an overpayment push the rate above 100%', () => {
    const m = computeCollectionMetrics([
      { currentAmount: 100, paidAmount: 150, status: 'paid', currentDueDate: d('2026-11-10'), lastPaymentDate: d('2026-11-10') },
    ]);
    expect(m.collection_rate).toBe(100);
    expect(m.outstandingAmount).toBe(0);
  });

  it('tolerates missing amounts', () => {
    const m = computeCollectionMetrics([{ status: 'pending', currentDueDate: d('2026-11-10') }]);
    expect(m.collection_rate).toBeNull();
    expect(m.overdue_ratio).toBe(100);
  });
});

describe('computeCollectionMetricsBy', () => {
  it('groups by key and skips rows without one', () => {
    const rows = [
      { k: 'a', currentAmount: 100, paidAmount: 100, status: 'paid', currentDueDate: d('2026-11-10'), lastPaymentDate: d('2026-11-10') },
      { k: 'b', currentAmount: 100, paidAmount: 0, status: 'overdue', currentDueDate: d('2026-11-10') },
      { k: null, currentAmount: 999, paidAmount: 0, status: 'overdue', currentDueDate: d('2026-11-10') },
    ];
    const by = computeCollectionMetricsBy(rows, (r) => r.k);
    expect([...by.keys()].sort()).toEqual(['a', 'b']);
    expect(by.get('a').collection_rate).toBe(100);
    expect(by.get('b').collection_rate).toBe(0);
  });
});

describe('buildCollectionInsights', () => {
  it('returns nothing when no instalments fell due', () => {
    expect(buildCollectionInsights({ metrics: computeCollectionMetrics([]), periodDays: 30 })).toEqual([]);
  });

  it('flags outstanding money and the worst project', () => {
    const metrics = computeCollectionMetrics([
      { currentAmount: 100, paidAmount: 0, status: 'overdue', currentDueDate: d('2026-11-10') },
    ]);
    const insights = buildCollectionInsights({
      metrics,
      previousMetrics: computeCollectionMetrics([]),
      projects: [{ name: 'Skyline', overdueAmount: 100 }, { name: 'Harbour', overdueAmount: 900 }],
      periodDays: 30,
    });
    expect(insights[0].type).toBe('error');
    expect(insights[0].title).toContain('outstanding');
    expect(insights.some((i) => i.title.startsWith('Harbour'))).toBe(true);
  });

  it('reports a clean period as success', () => {
    const metrics = computeCollectionMetrics([
      { currentAmount: 100, paidAmount: 100, status: 'paid', currentDueDate: d('2026-11-10'), lastPaymentDate: d('2026-11-10') },
    ]);
    const insights = buildCollectionInsights({ metrics, periodDays: 30 });
    expect(insights).toHaveLength(1);
    expect(insights[0].type).toBe('success');
  });
});

// tests/unit/whatsappDocuments.test.js
// The payment schedule PDF a WhatsApp message can carry.
import { describe, test, expect } from '@jest/globals';

const { scheduleRows, renderScheduleBuffer, pdfFileName } = await import('../../services/whatsapp/documents.js');

const sale = {
  _id: '64c000000000000000000001',
  saleNumber: 'SAL-000001',
  salePrice: 8500000,
  project: { name: 'Skyline Heights' },
  unit: { unitNumber: 'A-1203' },
  lead: { firstName: 'Rahul', lastName: 'Verma' },
  paymentPlanSnapshot: { schedule: [{ description: 'On booking', amount: 850000 }, { milestone: 'Plinth', amount: 1700000, dueDate: '2027-02-01' }] },
};

describe('payment schedule', () => {
  test('uses the instalments when they exist, in order, without cancelled ones', () => {
    const rows = scheduleRows(sale, [
      { installmentNumber: 2, description: 'Plinth', currentAmount: 100, paidAmount: 0, status: 'pending', currentDueDate: new Date() },
      { installmentNumber: 1, description: 'Booking', currentAmount: 50, paidAmount: 50, status: 'paid' },
      { installmentNumber: 3, description: 'Old', currentAmount: 10, status: 'cancelled' },
    ]);
    expect(rows.map((r) => r.number)).toEqual([1, 2]);
    expect(rows[0]).toMatchObject({ description: 'Booking', paid: 50, status: 'Paid' });
    expect(rows[1].status).toBe('Upcoming');
  });

  test('falls back to the schedule saved with the booking', () => {
    const rows = scheduleRows(sale, []);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ number: 2, description: 'Plinth', amount: 1700000 });
  });

  test('renders a real PDF', async () => {
    const buf = await renderScheduleBuffer(sale, scheduleRows(sale, []), { name: 'Skyline Developers' });
    expect(buf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdfFileName('payment_schedule', 'SAL-000001')).toBe('Payment-Schedule-SAL-000001.pdf');
  });
});

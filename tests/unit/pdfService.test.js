// tests/unit/pdfService.test.js
// The PDF generator must return real PDF bytes (it used to return HTML labelled
// as PDF). DB-free: renderers take plain objects.
import {
  renderInvoicePdf,
  renderCostSheetPdf,
  renderReceiptPdf,
  renderTemplatePdf,
  formatINR,
  costSheetRows,
} from '../../services/pdf/pdfService.js';

const org = { name: 'Acme Developers', city: 'Mumbai', country: 'India', contactInfo: { phone: '022-000000' } };

const expectPdf = (buffer) => {
  expect(Buffer.isBuffer(buffer)).toBe(true);
  expect(buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  expect(buffer.subarray(-32).toString('latin1')).toContain('%%EOF');
  expect(buffer.toString('latin1')).not.toContain('<html');
  expect(buffer.length).toBeGreaterThan(1000);
};

describe('formatINR', () => {
  it('uses Indian digit grouping and two decimals', () => {
    expect(formatINR(12345678.5)).toBe('Rs. 1,23,45,678.50');
  });
  it('handles negatives and junk', () => {
    expect(formatINR(-500)).toBe('-Rs. 500.00');
    expect(formatINR(undefined)).toBe('Rs. 0.00');
  });
});

describe('costSheetRows', () => {
  it('uses the components array when present and derives GST from the rate', () => {
    const rows = costSheetRows({
      costSheetSnapshot: { components: [{ name: 'Base', amount: 1000, gstRate: 5 }, { name: 'Parking', amount: 200 }] },
    });
    expect(rows).toEqual([
      { description: 'Base', amount: 1000, gstRate: 5, gstAmount: 50 },
      { description: 'Parking', amount: 200, gstRate: 0, gstAmount: 0 },
    ]);
  });
  it('falls back to flat price fields', () => {
    const rows = costSheetRows({ costSheetSnapshot: { basePrice: 5000, additionalCharges: 300 } });
    expect(rows.map((r) => [r.description, r.amount])).toEqual([
      ['Base price', 5000],
      ['Additional charges', 300],
    ]);
  });
  it('falls back to the sale price when the snapshot is empty', () => {
    const rows = costSheetRows({ salePrice: 9000, costSheetSnapshot: {} });
    expect(rows).toEqual([{ description: 'Agreed sale price', amount: 9000, gstRate: 0, gstAmount: 0 }]);
  });
});

describe('PDF renderers', () => {
  it('renders an invoice', async () => {
    const buffer = await renderInvoicePdf(
      {
        invoiceNumber: 'INV-2026-0001',
        status: 'sent',
        type: 'booking_invoice',
        invoiceDate: new Date('2026-12-01'),
        dueDate: new Date('2026-12-15'),
        financialYear: '2026-27',
        customer: { firstName: 'Asha', lastName: 'Rao', phone: '9000000000', email: 'asha@example.com' },
        project: { name: 'Skyline', gstNumber: '27AAAAA0000A1Z5' },
        unit: { unitNumber: 'A-1201', floor: 12 },
        lineItems: [
          { description: 'Base price ₹ component', totalPrice: 10000000, gstRate: 5, gstAmount: 500000 },
          { description: 'Parking', totalPrice: 500000, gstRate: 0, gstAmount: 0 },
        ],
        financialSummary: {
          subtotal: 10500000, taxableAmount: 10000000, cgstAmount: 250000, sgstAmount: 250000,
          totalGstAmount: 500000, totalAmount: 11000000, amountInWords: 'One Crore Ten Lakh Only',
        },
        paymentDetails: { totalPaid: 1000000, pendingAmount: 10000000 },
      },
      org
    );
    expectPdf(buffer);
  });

  it('renders an invoice with many line items across pages', async () => {
    const lineItems = Array.from({ length: 120 }, (_, i) => ({
      description: `Charge line ${i + 1} with a reasonably long description to force wrapping`,
      totalPrice: 1000 + i, gstRate: 18, gstAmount: 180,
    }));
    const buffer = await renderInvoicePdf(
      { invoiceNumber: 'INV-LONG', status: 'draft', lineItems, financialSummary: { subtotal: 1, taxableAmount: 1, totalAmount: 1 } },
      org
    );
    expectPdf(buffer);
    expect((buffer.toString('latin1').match(/\/Type \/Page\b/g) || []).length).toBeGreaterThan(1);
  });

  it('renders an invoice with almost no data without throwing', async () => {
    expectPdf(await renderInvoicePdf({}, {}));
  });

  it('renders a cost sheet with a payment schedule', async () => {
    const buffer = await renderCostSheetPdf(
      {
        _id: '64b000000000000000000abc',
        bookingDate: new Date('2026-11-20'),
        status: 'Booked',
        salePrice: 12000000,
        discountAmount: 100000,
        lead: { firstName: 'Ravi', lastName: 'Shah' },
        project: { name: 'Skyline' },
        unit: { unitNumber: 'B-702', floor: 7, area: 1250, bedrooms: 3 },
        salesPerson: { firstName: 'Neha', lastName: 'K' },
        costSheetSnapshot: { components: [{ name: 'Base price', amount: 11000000, gstRate: 5 }, { name: 'Club', amount: 300000 }] },
        paymentPlanSnapshot: {
          templateName: 'CLP',
          schedule: [{ description: 'On booking', percentage: 10, amount: 1200000 }, { description: 'On plinth', percentage: 20, amount: 2400000 }],
        },
      },
      org
    );
    expectPdf(buffer);
  });

  it('renders a receipt', async () => {
    const buffer = await renderReceiptPdf(
      {
        _id: 't1',
        transactionNumber: 'TXN-001',
        receiptNumber: 'RCP-001',
        amount: 250000,
        paymentDate: new Date('2026-12-05'),
        paymentMethod: 'bank_transfer',
        status: 'cleared',
        paymentMethodDetails: { referenceNumber: 'UTR123', bankName: 'HDFC' },
        customer: { firstName: 'Asha', lastName: 'Rao' },
        project: { name: 'Skyline' },
        paymentAllocations: [{ installment: { installmentNumber: 2, description: 'On plinth' }, allocatedAmount: 250000, allocationType: 'principal' }],
      },
      org,
      { unit: { unitNumber: 'A-1201' } }
    );
    expectPdf(buffer);
  });

  it('renders a generic template document', async () => {
    const buffer = await renderTemplatePdf({
      title: 'Allotment Letter',
      metaLines: ['Generated on 10/12/2026'],
      sections: [{ label: 'Buyer', fields: [['Name', 'Asha Rao'], ['Amount', 'Rs. 1,00,000.00']] }, { label: 'Empty', fields: [] }],
    });
    expectPdf(buffer);
  });
});

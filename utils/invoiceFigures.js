// File: utils/invoiceFigures.js
// Description: Pure money maths for turning a booking's cost sheet into invoice
// lines (no DB access). Lines are stored at their price BEFORE discount and are
// never negative; the discount lives in the summary (discountAmount), so:
//   subtotal (sum of lines) - discountAmount + totalGstAmount = totalAmount.
// GST is charged on the value AFTER discount, the same way the cost sheet
// charges it:
//   - if the cost sheet stored a GST amount per line (the booking screen does,
//     with the discount already spread over the lines), that amount is used;
//   - otherwise the discount is spread over the taxable lines in proportion and
//     GST is worked out on what is left.

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * @param {Array<object>} components  costSheetSnapshot.components
 * @param {number} discountAmount     sale.discountAmount
 * @returns {{ lineItems: object[], subtotal: number, discountAmount: number, taxableAmount: number, totalGstAmount: number, totalAmount: number }}
 */
export const buildInvoiceFigures = (components, discountAmount = 0) => {
  const list = Array.isArray(components) ? components : [];
  const discount = Math.max(0, num(discountAmount));

  // Lines the discount is spread over: everything not explicitly non-taxable.
  const taxableBase = list.reduce(
    (sum, c) => (c?.taxable !== false ? sum + num(c?.amount) : sum),
    0
  );
  const share = taxableBase > 0
    ? Math.min(1, Math.max(0, (taxableBase - discount) / taxableBase))
    : 0;

  const lineItems = [];
  let subtotal = 0;
  let totalGstAmount = 0;

  list.forEach((component) => {
    const itemTotal = num(component.amount);
    const gstRate = num(component.gstRate);
    const taxable = component.taxable !== false;
    const hasStoredGst = component.gstAmount != null && Number.isFinite(Number(component.gstAmount));
    let gstAmount;
    if (hasStoredGst) gstAmount = Number(component.gstAmount);
    else if (taxable && discount > 0) gstAmount = (itemTotal * share * gstRate) / 100;
    else gstAmount = (itemTotal * gstRate) / 100;

    lineItems.push({
      itemCode: component.code || '',
      description: component.name || component.description,
      category: component.category || 'other_charges',
      quantity: 1,
      unitPrice: itemTotal,
      totalPrice: itemTotal,
      taxable,
      gstRate,
      gstAmount,
    });

    subtotal += itemTotal;
    totalGstAmount += gstAmount;
  });

  const taxableAmount = Math.max(0, taxableBase - discount);

  return {
    lineItems,
    subtotal,
    discountAmount: discount,
    taxableAmount,
    totalGstAmount,
    totalAmount: subtotal - discount + totalGstAmount,
  };
};

// ─── Reading the cost sheet a booking actually stores ───────────────────────

const isSubTotalRow = (row) => row?.isBold === true || /^sub-?total$/i.test(String(row?.item || '').trim());
const isDiscountRow = (row) => /^discount\b/i.test(String(row?.item || '').trim());
const GST_ROW = /^gst\b\s*(?:\(\s*([\d.]+)\s*%\s*\))?/i;

/**
 * Turn a booking's stored cost sheet into the input buildInvoiceFigures needs.
 * Two shapes are itemised enough to invoice:
 *   - `components` [{ name, amount, category, taxable, gstRate, gstAmount }]
 *     — saved by the booking screen. The discount is the booking's own
 *     (sale.discountAmount); the lines hold the price before discount.
 *   - `costBreakdown` [{ item, amount, isBold? }] — the server's own sheet
 *     (pricingService.generateCostSheetForUnit): charge rows, a "Sub-Total"
 *     row, an optional negative "Discount (x%)" row and an optional
 *     "GST (x%)" row. Here the discount is read from the sheet itself, because
 *     that is what the booking price was worked out from.
 * Anything else (imported bookings, plain price fields) has no lines to bill:
 * `components` comes back empty and the caller must refuse.
 *
 * @param {object} costSheet           sale.costSheetSnapshot
 * @param {number} saleDiscountAmount  sale.discountAmount
 * @returns {{ source: 'components'|'costBreakdown'|'none', components: object[], discountAmount: number }}
 */
export const readCostSheetForInvoice = (costSheet, saleDiscountAmount = 0) => {
  const cs = costSheet && typeof costSheet === 'object' ? costSheet : {};

  if (Array.isArray(cs.components) && cs.components.length > 0) {
    return {
      source: 'components',
      components: cs.components,
      discountAmount: Math.max(0, num(saleDiscountAmount)),
    };
  }

  if (Array.isArray(cs.costBreakdown) && cs.costBreakdown.length > 0) {
    const charges = [];
    let discount = 0;
    let gstRate = 0;
    cs.costBreakdown.forEach((row) => {
      const item = String(row?.item || '').trim();
      const amount = num(row?.amount);
      if (!item || isSubTotalRow(row)) return;
      if (isDiscountRow(row)) { discount += Math.abs(amount); return; }
      const gst = GST_ROW.exec(item);
      if (gst) { if (gst[1] != null) gstRate = num(gst[1]); return; }
      if (amount > 0) charges.push({ item, amount });
    });
    return {
      source: 'costBreakdown',
      components: charges.map(({ item, amount }) => ({
        name: item,
        amount,
        category: /^base price$/i.test(item) ? 'base_price' : 'other_charges',
        taxable: true,
        gstRate,
      })),
      discountAmount: discount,
    };
  }

  return { source: 'none', components: [], discountAmount: 0 };
};

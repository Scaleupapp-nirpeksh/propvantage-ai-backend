// File: utils/invoiceFigures.js
// Description: Pure money maths for turning a booking's cost sheet into invoice
// lines (no DB access). GST is charged on the value AFTER discount, the same
// way the cost sheet charges it:
//   - if the cost sheet stored a GST amount per line (the booking screen does,
//     with the discount already spread over the lines), that amount is used;
//   - otherwise the discount is spread over the taxable lines in proportion and
//     GST is worked out on what is left.

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * @param {Array<object>} components  costSheetSnapshot.components
 * @param {number} discountAmount     sale.discountAmount
 * @returns {{ lineItems: object[], subtotal: number, taxableAmount: number, totalGstAmount: number, totalAmount: number }}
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

  if (discount > 0) {
    lineItems.push({
      itemCode: 'DISC',
      description: 'Discount Applied',
      category: 'discounts',
      quantity: 1,
      unitPrice: -discount,
      totalPrice: -discount,
      taxable: false,
      gstRate: 0,
      gstAmount: 0,
    });
    subtotal -= discount;
  }

  const taxableAmount = Math.max(0, taxableBase - discount);

  return {
    lineItems,
    subtotal,
    taxableAmount,
    totalGstAmount,
    totalAmount: subtotal + totalGstAmount,
  };
};

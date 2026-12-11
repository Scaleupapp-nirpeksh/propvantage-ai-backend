// File: utils/saleCancellation.js
// Description: Pure helpers for the booking-cancellation flow (no DB access).

/**
 * Title for a booking-cancellation approval request. Uses the unit number and
 * buyer name — never a raw database id.
 *
 * @param {{ unitNumber?: string, buyerName?: string }} parts
 * @returns {string}
 */
export const buildCancellationApprovalTitle = ({ unitNumber, buyerName } = {}) => {
  const unit = String(unitNumber ?? '').trim();
  const buyer = String(buyerName ?? '').trim().replace(/\s+/g, ' ');
  let title = unit ? `Cancel booking for unit ${unit}` : 'Cancel booking';
  if (buyer) title += ` (${buyer})`;
  return title;
};

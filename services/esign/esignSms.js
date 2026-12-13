// File: services/esign/esignSms.js
// The hook for sending signing codes by SMS.
//
// PropVantage has no SMS account of its own, so codes go by email. When a
// company connects its own SMS gateway later, that integration registers a
// sender here and signing codes can also go to the signer's phone — nothing
// in the signing flow needs to change.
//
//   registerSmsSender(async ({ organization, phone, text }) => ({ sent: true, reference }))
//
// The sender must be per-organisation aware: return { sent:false } for an
// organisation that has not connected a gateway.

let sender = null;

export const registerSmsSender = (fn) => {
  sender = typeof fn === 'function' ? fn : null;
};

export const smsAvailable = () => Boolean(sender);

/**
 * Tries to send a signing code by SMS. Never throws.
 * @returns {Promise<{ sent: boolean, reason?: string }>}
 */
export const sendSigningCodeBySms = async ({ organization, phone, code, title, orgName }) => {
  if (!sender) return { sent: false, reason: 'no_sms_gateway' };
  const digits = String(phone || '').replace(/[^\d+]/g, '');
  if (digits.replace(/\D/g, '').length < 10) return { sent: false, reason: 'no_phone' };
  try {
    const text = `${code} is your code to sign "${String(title).slice(0, 60)}" from ${String(orgName || 'PropVantage').slice(0, 40)}. Valid 10 minutes. Do not share it.`;
    const result = await sender({ organization, phone: digits, text });
    return { sent: Boolean(result?.sent), reason: result?.reason };
  } catch (err) {
    return { sent: false, reason: 'sms_failed' };
  }
};

export default { registerSmsSender, smsAvailable, sendSigningCodeBySms };

// File: services/esign/providers/index.js
// Registry of Aadhaar e-sign / e-stamp providers. Each company brings its own
// account. Adding another provider (eMudhra, Signzy, …) means adding one
// adapter here; the connection screen, the request flow, the private update
// address and the update log are shared.
//
// Every adapter exports:
//   id, name, verified (false until tried with a real account), description,
//   credentialFields [{ key, label, help, secret, required }], signMethods,
//   supportsStamp, callbackHelp
//   testConnection(ctx) -> { message }                              (throws ProviderError)
//   createRequest(ctx, { fileName, pdfBase64, title, reference, signers, sequential, expiresInDays, stamp })
//       -> { providerRequestId, status, signers: [{ email, signUrl, providerSignerId }] }
//   verifyCallback(ctx, { rawBody, headers, body }) -> { ok, checked, reason? }
//   parseCallback(body) -> { eventKey, providerRequestId, status, rawStatus, signerUpdates, summary }
//   fetchStatus(ctx, providerRequestId) -> { status, signers, files }
//   downloadSigned(ctx, providerRequestId, knownStatus?) -> Buffer
//
// ctx = { mode: 'sandbox'|'live', credentials (decrypted), settings, http? }

import leegality from './leegality.js';
import digio from './digio.js';

const providers = { [leegality.id]: leegality, [digio.id]: digio };

export const getProvider = (id) => providers[id] || null;

export const listProviders = () =>
  Object.values(providers).map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    verified: Boolean(p.verified),
    credentialFields: p.credentialFields,
    signMethods: p.signMethods,
    supportsStamp: Boolean(p.supportsStamp),
    callbackHelp: p.callbackHelp,
  }));

export default { getProvider, listProviders };

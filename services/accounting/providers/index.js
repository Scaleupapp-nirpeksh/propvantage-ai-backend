// File: services/accounting/providers/index.js
// Registry of accounting systems. Adding Tally, Zoho Books or SAP means adding
// one provider here; the connection screen, the matching wizard, the sync
// engine and the sync log are shared.
//
// Every provider exports:
//   id, name, credentialFields
//   normaliseAccountId(raw) -> string            (throws AccountingError if invalid)
//   testConnection(ctx) -> { message }           (throws AccountingError)
//   fetchReferenceData(ctx) -> { [listKey]: [{ id, name, ... }] }
//   mappingSchema({ projects }) -> sections      (drives the wizard)
//   suggestMapping(referenceData, { projects }) -> mapping
//   validateMapping(mapping, referenceData, { flows, projects }) -> string[] problems
//   pushCustomer(ctx, { lead }) -> { remoteId }
//   pushInvoice(ctx, { invoice, customerRemoteId }) -> { remoteId, warning? }
//   pushPayment(ctx, { transaction, customerRemoteId }) -> { remoteId, warning? }
//
// ctx = { connection, credentials (decrypted), mapping, baseUrl }

import netsuite from './netsuite/index.js';

const providers = { [netsuite.id]: netsuite };

export const getProvider = (id) => {
  const provider = providers[id];
  if (!provider) throw new Error(`Unknown accounting provider: ${id}`);
  return provider;
};

export const listProviders = () =>
  Object.values(providers).map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    accountIdLabel: p.accountIdLabel,
    accountIdHelp: p.accountIdHelp,
    credentialFields: p.credentialFields,
    setupGuide: p.setupGuide,
    supportsDemo: Boolean(p.supportsDemo),
  }));

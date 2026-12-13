// File: services/kyc/providers/index.js
// Identity-check providers the company can connect with its OWN account
// (PropVantage holds no account of its own). Adding another provider means
// adding one file here; the settings screen, the check log and the usage
// count are shared.
//
// Every provider exports:
//   id, name, website, verified (false until tried with a real account),
//   credentialFields, environments, supports: { pan, gstin, panAadhaarLink }
//   testConnection(ctx)        → { message }                       (throws KycError)
//   verifyPan(ctx, pan)        → { found, name, category, status, aadhaarLinked }
//   verifyGstin(ctx, gstin)    → { found, legalName, tradeName, status, address, registeredOn, constitution }
//   panAadhaarLink(ctx, pan)   → { found, linked }                 (only if supports.panAadhaarLink)
//
// ctx = { credentials: { key }, environment: 'live'|'test', providerName, http? }

import surepass from './surepass.js';
import signzy from './signzy.js';
import karza from './karza.js';

const providers = { [surepass.id]: surepass, [signzy.id]: signzy, [karza.id]: karza };

export const PROVIDER_IDS = Object.keys(providers);

export const getKycProvider = (id) => providers[id] || null;

/** What the settings screen may know about each provider (no secrets). */
export const listKycProviders = () =>
  Object.values(providers).map((p) => ({
    id: p.id,
    name: p.name,
    website: p.website,
    tried: Boolean(p.verified),
    credentialFields: p.credentialFields.map(({ key, label, help }) => ({ key, label, help })),
    environments: p.environments,
    supports: { ...p.supports },
  }));

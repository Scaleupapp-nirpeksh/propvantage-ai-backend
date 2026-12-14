// File: utils/providerSecrets.js
// Description: Competitor-data provider settings never send a stored key or
// secret back to the website or the app. They answer only "set or not set"
// and the last 4 characters, so a person can recognise which key is saved.

const SECRET_FIELDS = ['apiKey', 'apiSecret'];

/** { set, last4 } for a stored secret. last4 only when the secret is long enough to keep the rest hidden. */
export const maskSecret = (value) => {
  const s = typeof value === 'string' ? value : (value == null ? '' : String(value));
  if (!s) return { set: false, last4: null };
  return { set: true, last4: s.length >= 8 ? s.slice(-4) : null };
};

/**
 * A provider config ready to send: credentials.apiKey / apiSecret are removed
 * and replaced by apiKeySet / apiKeyLast4 / apiSecretSet / apiSecretLast4.
 * baseUrl and webhookUrl are not secret and stay.
 */
export const presentProviderConfig = (config) => {
  if (!config) return config;
  const obj = typeof config.toObject === 'function' ? config.toObject() : { ...config };
  const creds = obj.credentials || {};
  const safe = {};
  if (creds.baseUrl !== undefined) safe.baseUrl = creds.baseUrl;
  if (creds.webhookUrl !== undefined) safe.webhookUrl = creds.webhookUrl;
  for (const field of SECRET_FIELDS) {
    const { set, last4 } = maskSecret(creds[field]);
    safe[`${field}Set`] = set;
    safe[`${field}Last4`] = last4;
  }
  obj.credentials = safe;
  return obj;
};

/**
 * Turn a PUT body into a safe $set / $unset. Only known fields are taken
 * (organization, providerName and the like can never be changed this way).
 * Credentials are set one by one, so sending only baseUrl keeps the saved key.
 *   apiKey / apiSecret: a string sets it; null or '' clears it; missing leaves it.
 */
export const buildProviderUpdate = (body = {}) => {
  const $set = {};
  const $unset = {};
  if (typeof body.isEnabled === 'boolean') $set.isEnabled = body.isEnabled;

  const creds = { ...(body.credentials && typeof body.credentials === 'object' ? body.credentials : {}) };
  // The iPhone app sends flat keys ("credentials.apiKey": "…"); accept those too.
  for (const field of [...SECRET_FIELDS, 'baseUrl', 'webhookUrl']) {
    if (`credentials.${field}` in body) creds[field] = body[`credentials.${field}`];
  }
  for (const field of [...SECRET_FIELDS, 'baseUrl', 'webhookUrl']) {
    if (!(field in creds)) continue;
    const v = creds[field];
    if (v === null || v === '') $unset[`credentials.${field}`] = '';
    else if (typeof v === 'string') $set[`credentials.${field}`] = v.trim();
  }

  const sync = body.syncConfig && typeof body.syncConfig === 'object' ? body.syncConfig : {};
  if (typeof sync.autoSyncEnabled === 'boolean') $set['syncConfig.autoSyncEnabled'] = sync.autoSyncEnabled;
  if (typeof sync.syncFrequency === 'string') $set['syncConfig.syncFrequency'] = sync.syncFrequency;

  const filters = body.syncFilters && typeof body.syncFilters === 'object' ? body.syncFilters : {};
  for (const key of ['cities', 'areas', 'projectTypes']) {
    if (Array.isArray(filters[key])) $set[`syncFilters.${key}`] = filters[key].filter((x) => typeof x === 'string');
  }

  if (body.csvColumnMapping && typeof body.csvColumnMapping === 'object' && !Array.isArray(body.csvColumnMapping)) {
    const mapping = {};
    for (const [k, v] of Object.entries(body.csvColumnMapping)) {
      if (typeof v === 'string' && !k.startsWith('$') && !k.includes('.')) mapping[k] = v;
    }
    $set.csvColumnMapping = mapping;
  }
  return { $set, $unset };
};

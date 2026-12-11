// File: utils/leadInput.js
// Description: Clean a lead payload that came from a browser. Pure — no I/O.
//
//   The lead form sends many optional fields, so the lead endpoints accept the
//   body as a whole. These fields, though, are written only by the server
//   (importer, scoring jobs, channel-partner push, status machine) and must
//   never be taken from a request.

// Never accepted from a client, on create or update.
export const SERVER_OWNED_LEAD_FIELDS = Object.freeze([
  '_id', 'id', '__v', 'createdAt', 'updatedAt',
  'organization',
  // Channel-partner push / proposal workflow
  'sourceProspect', 'proposedStatusChange',
  // Excel importer bookkeeping
  'importKey', 'importBatch',
  // Status machine bookkeeping (status itself is validated by the controller)
  'statusHistory', 'statusChangedAt', 'revivedCount',
  // Scoring engine output
  'score', 'scoreGrade', 'scoreBreakdown', 'lastScoreUpdate', 'confidence',
  // Counters kept by interaction/engagement jobs
  'engagementMetrics', 'activitySummary',
  // Request flag, not a lead field
  'allowDuplicate',
]);

// Also refused on update: AI-owned research, and priority (derived from the timeline).
export const SERVER_OWNED_ON_UPDATE = Object.freeze(['enrichment', 'priority']);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Keep only what the lead form may set about brokers: whether the lead came via
 * a channel partner, and each partner's id, agent and share. Approval status,
 * who tagged it, history and the CP-side user link are server-owned.
 * @returns {object|undefined} undefined when the value is not usable
 */
export const sanitizeChannelPartnerAttribution = (value) => {
  if (!isPlainObject(value)) return undefined;
  const partners = Array.isArray(value.partners) ? value.partners : [];
  return {
    viaChannelPartner: value.viaChannelPartner === true || value.viaChannelPartner === 'true',
    partners: partners.filter(isPlainObject).map((p) => ({
      channelPartner: p.channelPartner,
      agent: p.agent || null,
      sharePct: Number(p.sharePct) || 0,
    })),
  };
};

/**
 * Return a copy of `body` without server-owned lead fields.
 * - drops the fields above, including dotted forms ("scoreBreakdown.x")
 * - drops Mongo operators ("$set", "$unset", …)
 * - narrows channelPartnerAttribution to the form's shape
 * Everything else the form sends passes through untouched.
 * @param {object} body
 * @param {{ mode?: 'create'|'update' }} [opts]
 * @returns {object}
 */
export const stripServerOwnedLeadFields = (body, { mode = 'create' } = {}) => {
  if (!isPlainObject(body)) return {};
  const denied = new Set(SERVER_OWNED_LEAD_FIELDS);
  if (mode === 'update') SERVER_OWNED_ON_UPDATE.forEach((f) => denied.add(f));

  const clean = {};
  for (const [key, value] of Object.entries(body)) {
    if (key.startsWith('$')) continue;
    const root = key.split('.')[0];
    if (denied.has(root)) continue;
    if (root === 'channelPartnerAttribution') {
      if (key !== root) continue; // no dotted writes into the attribution record
      const cpa = sanitizeChannelPartnerAttribution(value);
      if (cpa) clean[key] = cpa;
      continue;
    }
    clean[key] = value;
  }
  return clean;
};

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

const idStr = (v) => (v == null ? '' : String(v._id ?? v));
const partnerKey = (p) => `${idStr(p.channelPartner)}|${idStr(p.agent)}|${Number(p.sharePct) || 0}`;
const partnersKey = (list) => list.map(partnerKey).sort().join(',');
const plain = (v) => (v && typeof v.toObject === 'function' ? v.toObject() : v);

/**
 * Work out what to write when the lead form changes a lead's channel partner
 * details, without losing what is already saved. Pure — no I/O.
 *
 * The form only knows the channel partner, agent and share. Writing its object
 * over the saved one would erase the approval status, who tagged the lead and
 * when, the history, and each partner's link to the channel partner's own user
 * (agentUser). So this returns field-by-field changes instead:
 *   - status, taggedBy, taggedAt and history are never written over;
 *   - a partner that stays keeps its saved _id and agentUser;
 *   - parts the request left out (no `partners` list, no `viaChannelPartner`)
 *     stay as saved;
 *   - when the channel partner details really change, one history entry is
 *     added, carrying the partners as they were before.
 *
 * @param {object|null|undefined} existing  lead.channelPartnerAttribution as saved
 * @param {*} incoming  req.body.channelPartnerAttribution as sent
 * @param {{ userId?: *, now?: Date }} [ctx]
 * @returns {{ set: object, historyEntry: object } | null}  null = nothing to write
 */
export const buildChannelPartnerAttributionUpdate = (existing, incoming, { userId = null, now = new Date() } = {}) => {
  if (!isPlainObject(incoming)) return null;
  const saved = plain(existing) || {};
  const savedPartners = (Array.isArray(saved.partners) ? saved.partners : []).map(plain).filter((p) => p && p.channelPartner);
  const savedVia = saved.viaChannelPartner === true;

  const clean = sanitizeChannelPartnerAttribution(incoming);
  const viaSent = Object.prototype.hasOwnProperty.call(incoming, 'viaChannelPartner');
  const partnersSent = Array.isArray(incoming.partners);
  const nextVia = viaSent ? clean.viaChannelPartner : savedVia;

  let nextPartners = savedPartners;
  if (partnersSent) {
    const unused = [...savedPartners];
    nextPartners = clean.partners.filter((p) => p.channelPartner).map((p) => {
      // Same channel partner as before (same agent first) → keep its saved links.
      let at = unused.findIndex((o) => idStr(o.channelPartner) === idStr(p.channelPartner) && idStr(o.agent) === idStr(p.agent));
      if (at === -1) at = unused.findIndex((o) => idStr(o.channelPartner) === idStr(p.channelPartner));
      if (at === -1) return { ...p, agentUser: null };
      const [old] = unused.splice(at, 1);
      const kept = { ...p, agentUser: old.agentUser ?? null };
      if (old._id) kept._id = old._id;
      return kept;
    });
  }

  if (nextVia === savedVia && partnersKey(nextPartners) === partnersKey(savedPartners)) return null;

  const set = { 'channelPartnerAttribution.viaChannelPartner': nextVia };
  if (partnersSent) set['channelPartnerAttribution.partners'] = nextPartners;
  if (nextVia && !saved.taggedAt) {
    set['channelPartnerAttribution.taggedBy'] = userId;
    set['channelPartnerAttribution.taggedAt'] = now;
  }

  const hadPartner = savedVia && savedPartners.length > 0;
  const hasPartner = nextVia && nextPartners.length > 0;
  let action = 'attribution_edited';
  let note = 'Channel partner details changed on the lead.';
  if (!hadPartner && hasPartner) { action = 'tagged'; note = 'Channel partner added to the lead.'; }
  else if (hadPartner && !hasPartner) { action = 'attribution_removed'; note = 'Channel partner removed from the lead.'; }

  return {
    set,
    historyEntry: {
      at: now,
      by: userId,
      action,
      note,
      previousViaChannelPartner: savedVia,
      previousPartners: savedPartners.map((p) => ({
        channelPartner: p.channelPartner,
        agent: p.agent ?? null,
        agentUser: p.agentUser ?? null,
        sharePct: Number(p.sharePct) || 0,
      })),
    },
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

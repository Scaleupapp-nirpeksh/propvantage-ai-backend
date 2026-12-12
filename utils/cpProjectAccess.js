// File: utils/cpProjectAccess.js
// Description: Which of a developer's projects a channel partner may pick, see
//   on its own prospects, and read in the developer's portfolio. Pure — no
//   database access — so every rule here is unit-tested directly.
//
//   The rules:
//   - A channel partner may only work with projects of a developer it has an
//     ACTIVE partnership with.
//   - A partnership with no project list covers the developer's published
//     projects. A partnership with a project list covers only those projects.
//   - A developer's portfolio is open in full to its own team and to channel
//     partners with an active partnership (only the projects they may sell).
//     Other channel partners get a short summary with no unit counts. Nobody
//     else may read it.

const idOf = (v) => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object' && v._id !== undefined && v._id !== null) return String(v._id);
  return String(v);
};

const sameId = (a, b) => {
  const x = idOf(a);
  return x !== '' && x === idOf(b);
};

/** The project ids a partnership is limited to. Empty = no limit. */
export const partnershipProjectIds = (partnership) =>
  (Array.isArray(partnership?.projects) ? partnership.projects : []).map(idOf).filter(Boolean);

/**
 * May a channel partner use this project under this partnership?
 * Does not look at the partnership's status — see projectChoiceDecision.
 */
export const partnershipCoversProject = (partnership, project) => {
  if (!partnership || !project) return false;
  if (!sameId(project.organization, partnership.developerOrg)) return false;
  const limited = partnershipProjectIds(partnership);
  if (limited.length > 0) return limited.includes(idOf(project));
  return project.portfolio?.isPublished === true;
};

export const PROJECT_CHOICE_MESSAGES = {
  noPartnership: 'Choose the developer first. You can only pick projects of a developer you have a partnership with.',
  notYours: 'This partnership belongs to another channel partner firm.',
  notActive: 'Your partnership with this developer is not active, so you cannot pick its projects right now.',
  notAllowed: 'You cannot pick this project. Choose one of the projects this developer has opened to you.',
};

/**
 * Decide whether a channel partner may attach a client to a project.
 * One message covers "no such project", "another developer's project", "not
 * published" and "not in your list", so the answer never confirms that a
 * project the channel partner may not see exists.
 *
 * @returns {{ ok: true } | { ok: false, status: number, message: string }}
 */
export const projectChoiceDecision = ({ partnership, project, cpOrgId }) => {
  if (!partnership) return { ok: false, status: 400, message: PROJECT_CHOICE_MESSAGES.noPartnership };
  if (!sameId(partnership.channelPartnerOrg, cpOrgId)) {
    return { ok: false, status: 403, message: PROJECT_CHOICE_MESSAGES.notYours };
  }
  if (partnership.status !== 'active') {
    return { ok: false, status: 409, message: PROJECT_CHOICE_MESSAGES.notActive };
  }
  if (!partnershipCoversProject(partnership, project)) {
    return { ok: false, status: 403, message: PROJECT_CHOICE_MESSAGES.notAllowed };
  }
  return { ok: true };
};

/**
 * The project details a channel partner may see on its own prospect: id, name,
 * location and type — and only when the project belongs to the developer the
 * prospect is with. Anything else comes back as the bare project id the
 * channel partner itself saved, with no details.
 *
 * `prospect` is a plain object whose `project.platform` was filled with
 * { _id, name, location, type, organization } and whose
 * `developerContext.partnership` was filled with { developerOrg }.
 * Returns a new prospect object; the input is not changed.
 */
export const hideForeignProjectDetails = (prospect) => {
  if (!prospect || typeof prospect !== 'object') return prospect;
  const platform = prospect.project?.platform;
  if (!platform || typeof platform !== 'object' || platform._id === undefined) return prospect;

  const developerOrg = prospect.developerContext?.partnership?.developerOrg;
  const belongs = sameId(platform.organization, developerOrg);
  const shown = belongs
    ? { _id: platform._id, name: platform.name, location: platform.location, type: platform.type }
    : platform._id;
  return { ...prospect, project: { ...prospect.project, platform: shown } };
};

// ─── Tagging by the developer's own team ─────────────────────────────────────

export const CP_PROJECT_NOT_APPROVED = 'CP_PROJECT_NOT_APPROVED';

const SAVED_THING = { lead: 'lead', booking: 'booking' };

/**
 * The projects a channel partner firm is approved for, as the developer's team
 * sees it. An active partnership's "only these projects" list comes first;
 * otherwise the approved projects saved on the firm itself. Empty = no limit.
 */
export const approvedProjectIdsFor = ({ firm, partnership } = {}) => {
  if (partnership && partnership.status === 'active') {
    const limited = partnershipProjectIds(partnership);
    if (limited.length > 0) return limited;
  }
  return (Array.isArray(firm?.approvedProjects) ? firm.approvedProjects : []).map(idOf).filter(Boolean);
};

/**
 * Warnings for a developer user who tags a lead or a booking to a channel
 * partner for a project outside that firm's approved projects. Tagging is
 * never refused for this — the lead or booking is saved and the user is told.
 *
 * @param {object}  args
 * @param {*}       args.projectId the project of the lead or booking
 * @param {Array}   args.partners  [{ firm: { firmName, approvedProjects }, partnership }] — one per tagged firm
 * @param {'lead'|'booking'} [args.subject]
 * @returns {Array<{ code: string, message: string, channelPartner: *, project: * }>}
 */
export const cpProjectApprovalWarnings = ({ projectId, partners = [], subject = 'lead' } = {}) => {
  const project = idOf(projectId);
  if (!project) return [];
  const thing = SAVED_THING[subject] || SAVED_THING.lead;
  const seen = new Set();
  const warnings = [];
  for (const entry of Array.isArray(partners) ? partners : []) {
    const firm = entry?.firm;
    const firmId = idOf(firm);
    if (!firm || seen.has(firmId)) continue;
    seen.add(firmId);
    const approved = approvedProjectIdsFor(entry);
    if (approved.length === 0 || approved.includes(project)) continue;
    const name = String(firm.firmName || '').trim() || 'This channel partner';
    warnings.push({
      code: CP_PROJECT_NOT_APPROVED,
      message: `${name} is not approved for this project. The ${thing} is saved; check with your channel partner team.`,
      channelPartner: firm._id ?? null,
      project: projectId?._id ?? projectId,
    });
  }
  return warnings;
};

// ─── Developer portfolio ─────────────────────────────────────────────────────

export const PORTFOLIO_REFUSAL =
  'This developer\'s projects are open only to its own team and to channel partners.';

/**
 * How much of a developer's portfolio the caller may read.
 * @returns {'full' | 'partner' | 'summary' | 'none'}
 */
export const portfolioAccessLevel = ({ callerOrgId, callerOrgType, developerOrgId, partnership }) => {
  if (sameId(callerOrgId, developerOrgId)) return 'full';
  if (callerOrgType !== 'channel_partner') return 'none';
  const isPartner =
    partnership &&
    partnership.status === 'active' &&
    sameId(partnership.channelPartnerOrg, callerOrgId) &&
    sameId(partnership.developerOrg, developerOrgId);
  return isPartner ? 'partner' : 'summary';
};

// The short public summary of one project: name, city/area, type, the list of
// configurations and the price range. Built field by field — nothing else on
// the project can pass through.
const summariseProject = (p) => {
  const out = {
    id: p.id,
    name: p.name,
    type: p.type,
    location: { city: p.location?.city, area: p.location?.area },
  };
  if (Array.isArray(p.configurationSummary)) {
    out.configurations = [...new Set(p.configurationSummary.map((c) => c?.type).filter(Boolean))];
  }
  if (p.priceRange) {
    out.priceRange = { min: p.priceRange.min ?? null, max: p.priceRange.max ?? null };
  }
  return out;
};

/**
 * Shape a developer's curated portfolio (as built by portfolioService) for the
 * caller. Returns null when the caller may not read it at all.
 */
export const portfolioForViewer = (portfolio, level, partnership = null) => {
  if (!portfolio || level === 'none') return null;
  if (level === 'full') return { ...portfolio, access: 'full' };

  if (level === 'partner') {
    const limited = partnershipProjectIds(partnership);
    const projects = limited.length > 0
      ? (portfolio.projects || []).filter((p) => limited.includes(idOf(p.id)))
      : portfolio.projects || [];
    return { ...portfolio, projects, access: 'partner' };
  }

  // 'summary' — a channel partner with no active partnership.
  return {
    access: 'summary',
    profile: {
      name: portfolio.profile?.name,
      logoUrl: portfolio.profile?.logoUrl ?? null,
      about: portfolio.profile?.about || '',
      city: portfolio.profile?.city,
    },
    projects: (portfolio.projects || []).map(summariseProject),
  };
};

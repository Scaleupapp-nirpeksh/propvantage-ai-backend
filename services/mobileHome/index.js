// File: services/mobileHome/index.js
// Description: Builds the phone's home for whoever is signed in.
//
//   GET /api/mobile/home → buildMobileHome(viewer)
//
//   The home is put together from what the person's role is allowed to do, not
//   from the role's name: ./access.js works out the menu and tabs, ./sections.js
//   the things that need the person now, ./numbers.js the headline numbers.
//   Everything runs side by side. A part that fails is logged and left out; it
//   never takes the whole home down with it.

import * as liveQueries from './queries.js';
import { menuFor, tabsFor } from './access.js';
import { summarySentence } from './format.js';
import { NUMBERS, numberPlanFor } from './numbers.js';
import { SECTIONS } from './sections.js';

export const MAX_ITEMS = 30;

const settle = async (label, work, logger) => {
  try {
    return await work();
  } catch (error) {
    logger.error(`[mobileHome] ${label} could not be loaded, left out:`, error?.message || error);
    return null;
  }
};

// A lead with a follow-up due is shown once, as the follow-up.
const dropRepeatedLeads = (items) => {
  const withFollowUp = new Set(items.filter((i) => i.kind === 'follow_up').map((i) => i.target.id));
  return items.filter((i) => !(i.kind === 'new_lead' && withFollowUp.has(i.target.id)));
};

const mostUrgentFirst = (a, b) => a._rank - b._rank || a._at - b._at;

const publicItem = ({ _rank, _at, ...item }) => item;

/**
 * @param {object} viewer  from ./access.js buildViewer
 * @param {object} [options]
 * @param {object} [options.queries]   the database reads (./queries.js); tests pass fakes
 * @param {Date}   [options.now]
 * @param {object} [options.logger]
 * @param {Array}  [options.sections]
 */
export const buildMobileHome = async (viewer, options = {}) => {
  const ctx = {
    queries: options.queries || liveQueries,
    now: options.now || new Date(),
    shared: {},
  };
  const logger = options.logger || console;
  const sections = (options.sections || SECTIONS).filter((section) => section.allowed(viewer));
  const numberIds = numberPlanFor(viewer);

  const [sectionResults, numberResults] = await Promise.all([
    Promise.all(sections.map((section) => settle(`section "${section.id}"`, () => section.load(viewer, ctx), logger))),
    Promise.all(numberIds.map((id) => settle(`number "${id}"`, () => NUMBERS[id].load(viewer, ctx), logger))),
  ]);

  const items = dropRepeatedLeads(sectionResults.filter(Array.isArray).flat())
    .sort(mostUrgentFirst)
    .slice(0, MAX_ITEMS)
    .map(publicItem);

  return {
    greetingName: viewer.firstName,
    roleName: viewer.roleName,
    organizationName: viewer.organizationName,
    isChannelPartner: viewer.isChannelPartner,
    summary: summarySentence(items.length),
    numbers: numberResults.filter(Boolean),
    items,
    tabs: tabsFor(viewer),
    menu: menuFor(viewer),
  };
};

export default buildMobileHome;

// tests/unit/cpStage1Final.test.js
// DB-free tests for the last joining pass of channel partner stage one:
//   1. the client's own page carries how the client stands with the developer,
//      for every CP role that may open the client
//   2. the developer's reason when a registration was not accepted reaches the
//      channel partner — and nothing else from the lead's history does
//   3. the statuses a channel partner may ask for are the lead's real statuses
//   4. a GSTIN is hidden with the PAN on the developer's view of an invoice
//   5. recovery notices open the "to recover" list; the developer's list
//      carries the customer's name and the channel partner's does not
//   6. the answer to a status request goes to the firm that asked
//   7. handing a client to someone else also updates the developer's lead
//   8. messages a channel partner reads are in plain words
// Models are used for their schemas, with their query methods replaced; nothing
// here opens a database connection.
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';

jest.unstable_mockModule('../../services/notificationService.js', () => ({
  createNotification: jest.fn(async () => ({})),
  notifyUsersWithPermission: jest.fn(async () => ({ sent: 1 })),
}));
jest.unstable_mockModule('../../services/backgroundJobService.js', () => ({
  addLeadScoreUpdateJob: jest.fn(),
}));
jest.unstable_mockModule('../../services/prospectScoringService.js', () => ({
  updateProspectScore: jest.fn(async () => ({})),
}));
jest.unstable_mockModule('../../services/partnershipService.js', () => ({
  reconcileChannelPartnerRecord: jest.fn(),
}));

const {
  cpLeadView, registrationDecisionFor, proposalNotifyTargets,
  CP_LEAD_VIEW_FIELDS, CP_LEAD_SELECT, REGISTRATION_DECISION_ACTIONS,
} = await import('../../utils/cpLeadView.js');
const { developerInvoiceView } = await import('../../utils/commissionInvoiceView.js');
const { buildRecoveryNotification } = await import('../../utils/commissionRecovery.js');
const { default: Lead } = await import('../../models/leadModel.js');
const { default: Prospect } = await import('../../models/prospectModel.js');
const { default: Interaction } = await import('../../models/interactionModel.js');
const { default: Sale } = await import('../../models/salesModel.js');
const { default: Organization } = await import('../../models/organizationModel.js');
const { default: Partnership } = await import('../../models/partnershipModel.js');
const { default: ChannelPartner } = await import('../../models/channelPartnerModel.js');
const { default: User } = await import('../../models/userModel.js');
const { default: CommissionRecovery } = await import('../../models/commissionRecoveryModel.js');
const { buildCpLeadViews, cpLeadViewForProspect } = await import('../../services/cpLeadViewService.js');
const prospectService = await import('../../services/prospectService.js');
const recoveryService = await import('../../services/commissionRecoveryService.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const oid = () => new mongoose.Types.ObjectId();
// A query that records what was asked of it and resolves to `value`.
const chain = (value, calls = {}) => {
  const q = {
    select: (v) => { calls.select = v; return q; },
    sort: () => q,
    limit: () => q,
    populate: (...a) => { (calls.populate ||= []).push(a.length === 1 ? a[0] : a); return q; },
    lean: async () => value,
    then: (res, rej) => Promise.resolve(value).then(res, rej),
  };
  return q;
};

const cpOrg = oid();
const devOrg = oid();
const cpRecord = { _id: oid(), organization: devOrg, channelPartnerOrg: cpOrg };
const owner = { _id: oid(), organization: cpOrg, roleRef: { name: 'CP Owner', slug: 'cp-owner' } };
const manager = { _id: oid(), organization: cpOrg, roleRef: { name: 'CP Manager', slug: 'cp-manager' } };
const agent = { _id: oid(), organization: cpOrg, roleRef: { name: 'CP Agent', slug: 'cp-agent' } };
const otherAgent = { _id: oid(), organization: cpOrg, roleRef: { name: 'CP Agent', slug: 'cp-agent' } };

const aLead = (over = {}) => ({
  _id: oid(),
  firstName: 'Dev-side', lastName: 'Copy', phone: '9000000000',
  project: { _id: oid(), name: 'Sky Towers' },
  status: 'New',
  statusChangedAt: new Date('2026-12-02'),
  statusHistory: [{ status: 'pending', changedAt: new Date('2026-12-01'), changedBy: oid() }],
  channelPartnerAttribution: { status: 'approved', history: [] },
  createdAt: new Date('2026-12-01'),
  // Things a channel partner must never receive.
  notes: 'leak-me private note', score: 91, assignedTo: oid(), budget: { min: 1, max: 2 },
  ...over,
});

// The channel partner's own client, shaped like a loaded document.
const storedProspect = (over = {}) => {
  const data = {
    _id: oid(), organization: cpOrg, firstName: 'Asha', lastName: 'Rao', phone: '9812345678',
    status: 'New', activities: [], assignedAgent: agent._id,
    developerContext: { type: 'platform', partnership: oid() },
    project: { platform: null },
    pushedToLead: null,
    ...over,
  };
  const doc = {
    ...data,
    save: jest.fn(async () => doc),
    populate: jest.fn(async () => doc),
    deleteOne: jest.fn(async () => ({})),
    toObject: () => {
      const { save, populate, deleteOne, toObject, ...plain } = doc;
      return plain;
    },
  };
  return doc;
};

// What the lead-view service reads besides the lead itself.
const quietExtras = () => {
  Prospect.find = jest.fn(() => chain([]));
  Interaction.find = jest.fn(() => chain([]));
  Sale.find = jest.fn(() => chain([]));
};
// An active partnership and the developer's entry for this firm.
const activePartnership = () => {
  Organization.findById = jest.fn(() => chain({ _id: cpOrg, type: 'channel_partner' }));
  Partnership.find = jest.fn(() => chain([{ developerOrg: devOrg }]));
  ChannelPartner.find = jest.fn(() => chain([{ _id: cpRecord._id }]));
};

beforeEach(() => {
  jest.restoreAllMocks();
  quietExtras();
  activePartnership();
});

// ─── 1. The client's page carries the developer's side ───────────────────────
describe('1. the client page carries how the client stands with the developer', () => {
  test('every CP role that may open the client gets leadView — and only the allow-listed view', async () => {
    const lead = aLead({ proposedStatusChange: { status: 'Negotiating', proposedAt: new Date('2026-12-05'), note: 'Met twice', proposedBy: agent._id } });
    for (const user of [owner, manager, agent]) {
      const prospect = storedProspect({ pushedToLead: lead._id });
      Prospect.findOne = jest.fn(async () => prospect);
      const calls = {};
      Lead.findOne = jest.fn(() => chain(lead, calls));

      const out = await prospectService.getProspect(String(prospect._id), user);

      expect(Object.keys(out.leadView).sort()).toEqual([...CP_LEAD_VIEW_FIELDS].sort());
      expect(out.leadView).toMatchObject({
        status: 'New',
        registrationStatus: 'approved',
        proposedStatusChange: { status: 'Negotiating', note: 'Met twice' },
      });
      expect(JSON.stringify(out.leadView)).not.toMatch(/leak-me|"score"|assignedTo|budget|proposedBy|changedBy/);
      // Only the short list of lead fields is read from the database.
      expect(calls.select).toBe(CP_LEAD_SELECT);
      // The client's own details are still there.
      expect(out.firstName).toBe('Asha');
    }
  });

  test('a CP Agent is kept to their own clients before the lead is ever read', async () => {
    // The client lookup itself carries the "own clients only" rule.
    Prospect.findOne = jest.fn(async () => null);
    Lead.findOne = jest.fn();
    await expect(prospectService.getProspect(String(oid()), otherAgent))
      .rejects.toMatchObject({ statusCode: 404 });
    expect(Prospect.findOne.mock.calls[0][0]).toMatchObject({ organization: cpOrg, assignedAgent: otherAgent._id });
    expect(Lead.findOne).not.toHaveBeenCalled();
    // An owner or manager is not narrowed.
    await expect(prospectService.getProspect(String(oid()), manager)).rejects.toMatchObject({ statusCode: 404 });
    expect(Prospect.findOne.mock.calls[1][0]).not.toHaveProperty('assignedAgent');
  });

  test('the lead must still be one this firm may see: active partnership, firm still named on it', async () => {
    const lead = aLead();
    const prospect = storedProspect({ pushedToLead: lead._id });
    Lead.findOne = jest.fn(() => chain(lead));

    await cpLeadViewForProspect(prospect, agent);
    const filter = Lead.findOne.mock.calls[0][0];
    expect(filter._id).toBe(lead._id);
    expect(filter['channelPartnerAttribution.partners.channelPartner']).toEqual({ $in: [cpRecord._id] });
    // Who looks after the client is decided by the client, not asked again of the lead.
    expect(filter).not.toHaveProperty('channelPartnerAttribution.partners.agentUser');

    // No active partnership: nothing matches, so nothing is shown.
    Partnership.find = jest.fn(() => chain([]));
    Lead.findOne = jest.fn(() => chain(null));
    expect(await cpLeadViewForProspect(prospect, owner)).toBeNull();
    expect(Lead.findOne.mock.calls[0][0]._id).toEqual({ $in: [] });
  });

  test('a developer user, or a client that is not registered, gets no lead view', async () => {
    Lead.findOne = jest.fn(() => chain(aLead()));
    Organization.findById = jest.fn(() => chain({ _id: devOrg, type: 'developer' }));
    expect(await cpLeadViewForProspect(storedProspect({ pushedToLead: oid() }), { _id: oid(), organization: devOrg })).toBeNull();
    expect(await cpLeadViewForProspect(storedProspect(), owner)).toBeNull();
    expect(Lead.findOne).not.toHaveBeenCalled();
  });

  test('the client page still opens when the developer side cannot be read', async () => {
    const prospect = storedProspect({ pushedToLead: oid() });
    Prospect.findOne = jest.fn(async () => prospect);
    Lead.findOne = jest.fn(() => { throw new Error('boom'); });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const out = await prospectService.getProspect(String(prospect._id), owner);
    expect(out.leadView).toBeNull();
    expect(out.firstName).toBe('Asha');
  });

  test('the developer lead routes stay closed to CP Manager and CP Agent', () => {
    const routes = read('routes/leadRoutes.js');
    expect(routes).not.toMatch(/cp_prospects|CP_PERMISSIONS/);
    // The client page is reached with the channel partner's own permission.
    expect(read('routes/prospectRoutes.js')).toMatch(/'\/:id',\s*hasPermission\(CP_PERMISSIONS\.PROSPECTS\.VIEW\),\s*getProspect/);
  });
});

// ─── 2. The developer's reason ────────────────────────────────────────────────
describe('2. the reason a registration was not accepted reaches the channel partner', () => {
  const decidedAt = new Date('2026-12-03T09:00:00Z');

  test('not accepted: status, date and the reason the developer wrote', () => {
    const lead = aLead({
      status: 'Lost',
      channelPartnerAttribution: {
        status: 'rejected',
        history: [
          { at: new Date('2026-12-02'), by: oid(), action: 'attribution_changed', note: 'leak-me internal' },
          { at: decidedAt, by: oid(), action: REGISTRATION_DECISION_ACTIONS.rejected, note: ' Already our walk-in from October ' },
        ],
      },
    });
    const view = cpLeadView(lead);
    expect(view.registrationDecision).toEqual({ status: 'rejected', at: decidedAt, reason: 'Already our walk-in from October' });
    expect(JSON.stringify(view)).not.toMatch(/leak-me|attribution_changed|"by"/);
  });

  test('accepted: no reason is sent, even when the developer wrote a note', () => {
    const lead = aLead({
      channelPartnerAttribution: {
        status: 'approved',
        history: [{ at: decidedAt, by: oid(), action: REGISTRATION_DECISION_ACTIONS.approved, note: 'internal remark' }],
      },
    });
    expect(cpLeadView(lead).registrationDecision).toEqual({ status: 'approved', at: decidedAt, reason: '' });
  });

  test('still waiting, or only tagged by the developer: no decision', () => {
    expect(registrationDecisionFor(aLead({ channelPartnerAttribution: { status: 'pending', history: [] } }))).toBeNull();
    expect(registrationDecisionFor(aLead({ channelPartnerAttribution: { status: 'tagged', history: [{ action: 'x', note: 'leak-me' }] } }))).toBeNull();
    expect(registrationDecisionFor({})).toBeNull();
  });

  test('a note from another kind of history entry is never used as the reason', () => {
    const lead = aLead({
      channelPartnerAttribution: { status: 'rejected', history: [{ at: decidedAt, action: 'removed', note: 'leak-me' }] },
    });
    expect(cpLeadView(lead).registrationDecision).toEqual({ status: 'rejected', at: null, reason: '' });
  });

  test('registrations decided before the reason was kept on the lead read it from the old note', async () => {
    const lead = aLead({ status: 'Lost', channelPartnerAttribution: { status: 'rejected', history: [] } });
    const noteAt = new Date('2026-11-20');
    Interaction.find = jest.fn((filter) => chain(
      filter.type === 'Note'
        ? [{ lead: lead._id, content: 'Registration rejected: Client is already with us', createdAt: noteAt }]
        : []
    ));
    const [view] = await buildCpLeadViews([lead], cpOrg);
    expect(view.registrationDecision).toEqual({ status: 'rejected', at: noteAt, reason: 'Client is already with us' });
    // Only that one kind of note is asked for.
    const noteQuery = Interaction.find.mock.calls.map((c) => c[0]).find((f) => f.type === 'Note');
    expect(noteQuery.content).toBeInstanceOf(RegExp);
    expect(noteQuery.content.test('Registration rejected: x')).toBe(true);
    expect(noteQuery.content.test('Called the buyer, very keen')).toBe(false);

    // A lead that has the reason on it does not look at notes at all.
    Interaction.find.mockClear();
    const kept = aLead({ channelPartnerAttribution: { status: 'rejected', history: [{ action: REGISTRATION_DECISION_ACTIONS.rejected, note: 'Kept', at: noteAt }] } });
    const [keptView] = await buildCpLeadViews([kept], cpOrg);
    expect(keptView.registrationDecision.reason).toBe('Kept');
    expect(Interaction.find.mock.calls.map((c) => c[0]).some((f) => f.type === 'Note')).toBe(false);
  });

  test('the developer\'s decision is written on the lead when it is made', () => {
    const ctrl = read('controllers/leadController.js');
    expect(ctrl).toMatch(/recordDecision\('approved'\)/);
    expect(ctrl).toMatch(/recordDecision\('rejected'\)/);
    expect(ctrl).toMatch(/action: REGISTRATION_DECISION_ACTIONS\[status\]/);
    // The lead model can hold it.
    expect(Lead.schema.path('channelPartnerAttribution.history')).toBeTruthy();
  });

  test('the view\'s field list is pinned', () => {
    expect(Object.keys(cpLeadView(aLead())).sort()).toEqual([...CP_LEAD_VIEW_FIELDS].sort());
    expect(CP_LEAD_VIEW_FIELDS).toContain('registrationDecision');
  });
});

// ─── 3. Statuses a channel partner may ask for ────────────────────────────────
describe('3. the statuses a channel partner may ask for are the lead\'s real statuses', () => {
  test('the list is the lead model\'s statuses without the registration queue', () => {
    const real = Lead.schema.path('status').enumValues.filter((s) => s !== 'pending');
    expect([...prospectService.VALID_PROPOSED_STATUSES].sort()).toEqual([...real].sort());
    // What the request itself may hold on the lead.
    const holdable = Lead.schema.path('proposedStatusChange.status').enumValues;
    for (const s of prospectService.VALID_PROPOSED_STATUSES) expect(holdable).toContain(s);
  });

  test('a status the lead no longer has is refused in plain words', async () => {
    const prospect = storedProspect({ pushedToLead: oid() });
    Prospect.findOne = jest.fn(async () => prospect);
    Lead.findById = jest.fn();
    for (const gone of ['Contacted', 'Site Visit Scheduled', 'Unqualified', 'pending']) {
      const err = await prospectService.proposeStatusChange(String(prospect._id), gone, '', owner).then(() => null, (e) => e);
      expect(err).toMatchObject({ statusCode: 400 });
      expect(err.message).toMatch(/^Choose a status from the list: New, Qualified,/);
    }
    expect(Lead.findById).not.toHaveBeenCalled();
  });
});

// ─── 4. GSTIN on the developer's view of an invoice ───────────────────────────
describe('4. a GSTIN is hidden with the PAN', () => {
  const inv = { _id: oid(), cpParty: { legalName: 'Shah Realty LLP', gstin: '27ABCDE1234F1Z5', pan: 'ABCDE1234F', bankAccountNumber: '123456789012' } };

  test('someone who does not pay commission sees the GSTIN with its middle hidden', () => {
    const hidden = developerInvoiceView(inv);
    expect(hidden.cpParty.gstin).toBe('27XXXXXXXXXX1Z5');
    expect(hidden.payoutDetailsHidden).toBe(true);
    expect(JSON.stringify(hidden)).not.toMatch(/ABCDE1234F/);
    // The stored invoice is not changed.
    expect(inv.cpParty.gstin).toBe('27ABCDE1234F1Z5');
  });

  test('someone who pays commission sees it in full; an empty GSTIN stays empty', () => {
    const full = developerInvoiceView(inv, { full: true });
    expect(full.cpParty.gstin).toBe('27ABCDE1234F1Z5');
    expect(full.payoutDetailsHidden).toBe(false);
    expect(developerInvoiceView({ cpParty: { gstin: '' } }).cpParty.gstin).toBe('');
  });
});

// ─── 5. Commission to recover ─────────────────────────────────────────────────
describe('5. commission to recover', () => {
  const entry = { organization: 'dev-org', cpOrg: 'cp-org', sale: oid(), amount: 50000, cause: 'attribution_removed' };

  test('each side\'s notice opens its own "to recover" list', () => {
    for (const event of ['created', 'recovered', 'written_off']) {
      expect(buildRecoveryNotification({ entry, forCp: false, event }).actionUrl)
        .toBe('/channel-partners/commission-records?tab=recover');
      expect(buildRecoveryNotification({ entry, forCp: true, event }).actionUrl)
        .toBe('/partner/commission#to-return');
    }
  });

  test('the developer\'s list carries the customer\'s name; the channel partner\'s does not read the lead', async () => {
    const devCalls = {};
    CommissionRecovery.find = jest.fn(() => chain([
      { _id: oid(), status: 'to_recover', amount: 1000, recoveries: [], sale: { _id: oid(), lead: { _id: oid(), firstName: 'Meera', lastName: 'Iyer' } } },
    ], devCalls));
    const dev = await recoveryService.listForDeveloper({}, { _id: oid(), organization: devOrg });
    const salePopulate = devCalls.populate.find((p) => p && p.path === 'sale');
    expect(salePopulate.populate).toContainEqual({ path: 'lead', select: 'firstName lastName' });
    expect(dev.data[0].sale.lead).toMatchObject({ firstName: 'Meera', lastName: 'Iyer' });

    const cpCalls = {};
    CommissionRecovery.find = jest.fn(() => chain([], cpCalls));
    await recoveryService.listForChannelPartner({}, owner);
    expect(JSON.stringify(cpCalls.populate)).not.toMatch(/"lead"/);
  });
});

// ─── 6. Who hears the answer to a status request ──────────────────────────────
describe('6. the answer to a status request goes to the firm that asked', () => {
  const firmA = { cpOrgId: oid(), agentUserIds: [oid()] };
  const firmB = { cpOrgId: oid(), agentUserIds: [oid()] };

  test('on a shared lead the second firm\'s request is answered to the second firm', () => {
    const proposer = oid();
    const out = proposalNotifyTargets([firmA, firmB], proposer, firmB.cpOrgId);
    expect(out).toHaveLength(1);
    expect(out[0].cpOrgId).toBe(firmB.cpOrgId);
    // The person who asked first, then whoever looks after the client there.
    expect(out[0].agentUserIds).toEqual([proposer, firmB.agentUserIds[0]]);
  });

  test('the person who asked is not told twice when they also look after the client', () => {
    const out = proposalNotifyTargets([firmA, firmB], firmA.agentUserIds[0], String(firmA.cpOrgId));
    expect(out).toEqual([{ cpOrgId: firmA.cpOrgId, agentUserIds: [firmA.agentUserIds[0]] }]);
  });

  test('when the firm that asked can no longer be found, every firm on the lead is told', () => {
    expect(proposalNotifyTargets([firmA, firmB], oid(), oid())).toEqual([firmA, firmB]);
    expect(proposalNotifyTargets([firmA], oid(), null)).toEqual([firmA]);
    expect(proposalNotifyTargets(null, oid(), oid())).toEqual([]);
  });

  test('the handler no longer answers to the first firm on the list', () => {
    const ctrl = read('controllers/leadController.js');
    const body = ctrl.slice(ctrl.indexOf('const decideLeadProposal'), ctrl.indexOf('// FIXED EXPORTS'));
    expect(body).not.toMatch(/partners\?\.\[0\]/);
    expect(body).toMatch(/proposalNotifyTargets\(targets, proposedBy, proposer\?\.organization\)/);
  });
});

// ─── 7. Handing a client to someone else ──────────────────────────────────────
describe('7. handing a registered client to someone else in the firm', () => {
  const setUp = (over = {}) => {
    const prospect = storedProspect(over);
    Prospect.findOne = jest.fn(async () => prospect);
    Prospect.findById = jest.fn(() => chain(prospect.toObject()));
    User.findOne = jest.fn(() => chain({ _id: otherAgent._id }));
    ChannelPartner.find = jest.fn(() => chain([{ _id: cpRecord._id }]));
    Lead.updateOne = jest.fn(async () => ({ modifiedCount: 1 }));
    return prospect;
  };

  test('the developer\'s lead names the new person — only on this firm\'s own entry', async () => {
    const leadId = oid();
    const prospect = setUp({ pushedToLead: leadId, developerContext: { type: 'external' } });
    await prospectService.updateProspect(String(prospect._id), { assignedAgent: String(otherAgent._id) }, manager);

    expect(prospect.save).toHaveBeenCalled();
    expect(Lead.updateOne).toHaveBeenCalledTimes(1);
    const [filter, update, options] = Lead.updateOne.mock.calls[0];
    expect(filter).toEqual({ _id: leadId, sourceProspect: prospect._id });
    expect(update).toEqual({ $set: { 'channelPartnerAttribution.partners.$[own].agentUser': String(otherAgent._id) } });
    expect(options.arrayFilters).toEqual([{ 'own.channelPartner': { $in: [cpRecord._id] } }]);
    // The firm's own entries are found by the firm, not taken from the request.
    expect(ChannelPartner.find.mock.calls[0][0]).toEqual({ channelPartnerOrg: cpOrg });
  });

  test('the same field decides what a CP Agent may open on the lead side', () => {
    // Client side: assignedAgent. Lead side: agentUser. Handing over moves both.
    expect(read('utils/partnerAccessHelper.js')).toMatch(/filter\['channelPartnerAttribution\.partners\.agentUser'\] = user\._id/);
  });

  test('a client that is not registered, or a save that does not change the person, leaves the lead alone', async () => {
    let prospect = setUp({ pushedToLead: null, developerContext: { type: 'external' } });
    await prospectService.updateProspect(String(prospect._id), { assignedAgent: String(otherAgent._id) }, manager);
    expect(Lead.updateOne).not.toHaveBeenCalled();

    prospect = setUp({ pushedToLead: oid(), developerContext: { type: 'external' }, assignedAgent: otherAgent._id });
    await prospectService.updateProspect(String(prospect._id), { assignedAgent: String(otherAgent._id), notes: 'x' }, manager);
    expect(Lead.updateOne).not.toHaveBeenCalled();
  });

  test('a failure on the lead does not undo the handover; it is logged', async () => {
    const prospect = setUp({ pushedToLead: oid(), developerContext: { type: 'external' } });
    Lead.updateOne = jest.fn(async () => { throw new Error('down'); });
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(prospectService.updateProspect(String(prospect._id), { assignedAgent: String(otherAgent._id) }, owner))
      .resolves.toBeTruthy();
    expect(log).toHaveBeenCalled();
  });

  test('a CP Agent cannot hand a client to someone else, and is told who can', async () => {
    const prospect = setUp({ pushedToLead: oid() });
    await expect(prospectService.updateProspect(String(prospect._id), { assignedAgent: String(otherAgent._id) }, agent))
      .rejects.toMatchObject({ statusCode: 403, message: "Only the firm's owner or a manager can hand a client to someone else." });
    expect(prospect.save).not.toHaveBeenCalled();
    expect(Lead.updateOne).not.toHaveBeenCalled();
  });
});

// ─── 8. Plain words ───────────────────────────────────────────────────────────
describe('8. messages a channel partner reads are in plain words', () => {
  test('a registered client cannot be deleted, and the message says why', async () => {
    const prospect = storedProspect({ pushedToLead: oid() });
    Prospect.findOne = jest.fn(async () => prospect);
    await expect(prospectService.deleteProspect(String(prospect._id), owner)).rejects.toMatchObject({
      statusCode: 409,
      message: 'This client is already registered with a developer, so it cannot be deleted.',
    });
    expect(prospect.deleteOne).not.toHaveBeenCalled();
  });

  // Every message thrown to the user in these files.
  const messagesIn = (rel) => {
    const src = read(rel);
    const out = [];
    const re = /(?:httpError\(\s*\d+,\s*|throw new Error\(\s*)(['"`])((?:\\.|(?!\1).)*)\1/gs;
    let m;
    while ((m = re.exec(src))) out.push(m[2]);
    return out;
  };

  test('no engineered words in what the client, team and invoice screens are told', () => {
    const files = ['services/prospectService.js', 'controllers/cpPortalController.js'];
    const engineered = /\b(pushed|push|payload|reassign|invalid|prospectId|assignedAgent|baseAmount|platform-context|server-derived|id)\b|\bCP (Agent|Owner|Manager)s?\b/i;
    for (const file of files) {
      const messages = messagesIn(file);
      expect(messages.length).toBeGreaterThan(8);
      for (const message of messages) expect(`${file}: ${message}`).not.toMatch(engineered);
    }
    // The invoice service: the messages a channel partner meets when raising or sending an invoice.
    const invoice = messagesIn('services/commissionInvoiceService.js').join('\n');
    expect(invoice).not.toMatch(/pushed|payload|prospectId|baseAmount|platform-context|Prospect not found|CP Agents/);
  });
});

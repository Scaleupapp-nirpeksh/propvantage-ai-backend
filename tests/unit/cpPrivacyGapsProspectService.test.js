// tests/unit/cpPrivacyGapsProspectService.test.js
// Companion to cpPrivacyGaps.test.js. Runs the real prospect service with the
// database models swapped for stand-ins, to show the P1 gap is closed where it
// was: a channel partner attaching a client to a project it may not sell, and
// reading that project's details back. (Kept in its own file because swapping
// modules must happen before anything else loads them.)
import { jest } from '@jest/globals';
import mongoose from 'mongoose';

const oid = () => new mongoose.Types.ObjectId();
const chain = (value) => {
  const q = {
    select: () => q,
    populate: () => q,
    sort: () => q,
    lean: () => Promise.resolve(value),
    then: (ok, fail) => Promise.resolve(value).then(ok, fail),
  };
  return q;
};

const Prospect = { create: jest.fn(), findOne: jest.fn(), findById: jest.fn(), find: jest.fn() };
const User = { findOne: jest.fn() };
const Lead = { create: jest.fn(), findById: jest.fn() };
const Partnership = { findById: jest.fn() };
const ChannelPartner = { findOne: jest.fn() };
const Project = { findById: jest.fn() };

jest.unstable_mockModule('../../models/prospectModel.js', () => ({ default: Prospect }));
jest.unstable_mockModule('../../models/userModel.js', () => ({ default: User }));
jest.unstable_mockModule('../../models/leadModel.js', () => ({ default: Lead }));
jest.unstable_mockModule('../../models/partnershipModel.js', () => ({ default: Partnership }));
jest.unstable_mockModule('../../models/channelPartnerModel.js', () => ({ default: ChannelPartner }));
jest.unstable_mockModule('../../models/projectModel.js', () => ({ default: Project }));
jest.unstable_mockModule('../../services/partnershipService.js', () => ({
  reconcileChannelPartnerRecord: jest.fn(),
}));
jest.unstable_mockModule('../../services/notificationService.js', () => ({
  createNotification: jest.fn(),
  notifyUsersWithPermission: jest.fn(),
}));
jest.unstable_mockModule('../../services/backgroundJobService.js', () => ({
  addLeadScoreUpdateJob: jest.fn(),
}));
jest.unstable_mockModule('../../services/prospectScoringService.js', () => ({
  updateProspectScore: jest.fn(),
}));

const service = await import('../../services/prospectService.js');
const { PROJECT_CHOICE_MESSAGES } = await import('../../utils/cpProjectAccess.js');

// ─── A small world ────────────────────────────────────────────────────────────
const cpOrg = oid();
const devOrg = oid();
const rivalDev = oid();
const user = { _id: oid(), organization: cpOrg, roleRef: { name: 'CP Owner' } };

const projects = {
  published: { _id: oid(), organization: devOrg, portfolio: { isPublished: true }, name: 'Sky Towers', location: { city: 'Pune' }, type: 'apartment' },
  other: { _id: oid(), organization: devOrg, portfolio: { isPublished: true }, name: 'Green Villas', location: { city: 'Pune' }, type: 'villa' },
  rival: { _id: oid(), organization: rivalDev, portfolio: { isPublished: false }, name: 'Secret Launch', location: { city: 'Goa' }, type: 'villa' },
};
const partnerships = {
  open: { _id: oid(), developerOrg: devOrg, channelPartnerOrg: cpOrg, status: 'active', projects: [] },
  ended: { _id: oid(), developerOrg: devOrg, channelPartnerOrg: cpOrg, status: 'terminated', projects: [] },
};
partnerships.limited = { _id: oid(), developerOrg: devOrg, channelPartnerOrg: cpOrg, status: 'active', projects: [projects.other._id] };

const byId = (table) => (id) => chain(Object.values(table).find((x) => String(x._id) === String(id)) || null);

// A stored prospect, shaped like a loaded document.
const storedProspect = (over = {}) => {
  const data = {
    _id: oid(), organization: cpOrg, firstName: 'Asha', lastName: 'Rao', phone: '9812345678',
    status: 'New', activities: [], assignedAgent: user._id,
    developerContext: { type: 'platform', partnership: partnerships.open._id },
    project: { platform: projects.published._id },
    ...over,
  };
  const doc = {
    ...data,
    save: jest.fn(async () => doc),
    populate: jest.fn(async () => doc),
    toObject: () => {
      const { save, populate, toObject, ...plain } = doc;
      return plain;
    },
  };
  return doc;
};

const newProspect = (partnership, project) => ({
  firstName: 'Asha', phone: '9812345678', assignedAgent: String(user._id),
  developerContext: { type: 'platform', partnership: String(partnership._id) },
  project: { platform: String(project._id) },
});

beforeEach(() => {
  for (const model of [Prospect, User, Lead, Partnership, ChannelPartner, Project]) {
    for (const fn of Object.values(model)) fn.mockReset();
  }
  Partnership.findById.mockImplementation(byId(partnerships));
  Project.findById.mockImplementation(byId(projects));
  User.findOne.mockReturnValue(chain({ _id: user._id }));
});

describe('P1: adding a client', () => {
  test('another developer\'s project is refused and nothing is saved', async () => {
    await expect(service.createProspect(newProspect(partnerships.open, projects.rival), user))
      .rejects.toMatchObject({ statusCode: 403, message: PROJECT_CHOICE_MESSAGES.notAllowed });
    expect(Prospect.create).not.toHaveBeenCalled();
  });

  test('a project id that does not exist gets the same refusal', async () => {
    const ghost = { _id: oid() };
    await expect(service.createProspect(newProspect(partnerships.open, ghost), user))
      .rejects.toMatchObject({ statusCode: 403, message: PROJECT_CHOICE_MESSAGES.notAllowed });
  });

  test('"only these projects": a project outside the list is refused', async () => {
    await expect(service.createProspect(newProspect(partnerships.limited, projects.published), user))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(Prospect.create).not.toHaveBeenCalled();
  });

  test('a partnership that has ended cannot be used', async () => {
    await expect(service.createProspect(newProspect(partnerships.ended, projects.published), user))
      .rejects.toMatchObject({ statusCode: 409, message: PROJECT_CHOICE_MESSAGES.notActive });
  });

  test('an allowed project is saved', async () => {
    const saved = storedProspect();
    Prospect.create.mockResolvedValue(saved);
    Prospect.findById.mockReturnValue(chain(saved.toObject()));
    const out = await service.createProspect(newProspect(partnerships.open, projects.published), user);
    expect(Prospect.create).toHaveBeenCalledTimes(1);
    expect(out.firstName).toBe('Asha');
  });

  test('a client with an off-platform developer cannot carry a link to a platform project', async () => {
    const saved = storedProspect({ developerContext: { type: 'external', externalDeveloper: oid() }, project: { external: { name: 'Lake View' } } });
    Prospect.create.mockResolvedValue(saved);
    Prospect.findById.mockReturnValue(chain(saved.toObject()));
    await service.createProspect({
      firstName: 'Asha', assignedAgent: String(user._id),
      developerContext: { type: 'external', externalDeveloper: String(oid()) },
      project: { external: { name: 'Lake View' }, platform: String(projects.rival._id) },
    }, user);
    const written = Prospect.create.mock.calls[0][0];
    expect(written.project).toEqual({ external: { name: 'Lake View' } });
  });
});

describe('P1: changing a client', () => {
  test('moving it to a project the channel partner may not sell is refused', async () => {
    const doc = storedProspect();
    Prospect.findOne.mockResolvedValue(doc);
    await expect(service.updateProspect(String(doc._id), { project: { platform: String(projects.rival._id) } }, user))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(doc.save).not.toHaveBeenCalled();
  });

  test('other edits still work after the partnership has ended', async () => {
    const doc = storedProspect({ developerContext: { type: 'platform', partnership: partnerships.ended._id } });
    Prospect.findOne.mockResolvedValue(doc);
    Prospect.findById.mockReturnValue(chain(doc.toObject()));
    await expect(service.updateProspect(String(doc._id), { notes: 'called back' }, user)).resolves.toBeTruthy();
    expect(doc.save).toHaveBeenCalledTimes(1);
  });
});

describe('P1: registering a client with the developer', () => {
  test('an old client pointing at another developer\'s project creates no lead', async () => {
    const doc = storedProspect({ project: { platform: projects.rival._id } });
    Prospect.findOne.mockResolvedValue(doc);
    await expect(service.pushProspectToDeveloper(String(doc._id), user)).rejects.toMatchObject({ statusCode: 403 });
    expect(Lead.create).not.toHaveBeenCalled();
  });

  test('a project outside "only these projects" creates no lead', async () => {
    const doc = storedProspect({ developerContext: { type: 'platform', partnership: partnerships.limited._id } });
    Prospect.findOne.mockResolvedValue(doc);
    await expect(service.pushProspectToDeveloper(String(doc._id), user)).rejects.toMatchObject({ statusCode: 403 });
    expect(Lead.create).not.toHaveBeenCalled();
  });

  test('an allowed project creates the lead in the developer\'s books', async () => {
    const doc = storedProspect();
    Prospect.findOne.mockResolvedValue(doc);
    ChannelPartner.findOne.mockReturnValue(chain({ _id: oid() }));
    Lead.create.mockResolvedValue({ _id: oid() });
    const out = await service.pushProspectToDeveloper(String(doc._id), user);
    expect(Lead.create).toHaveBeenCalledTimes(1);
    expect(String(Lead.create.mock.calls[0][0].organization)).toBe(String(devOrg));
    expect(out.leadId).toBeDefined();
  });
});

describe('P1: reading clients back', () => {
  const filled = (project) => ({
    ...storedProspect().toObject(),
    developerContext: { type: 'platform', partnership: { _id: partnerships.open._id, developerOrg: { _id: devOrg, name: 'Dev Realty' }, status: 'active' } },
    project: { platform: { _id: project._id, name: project.name, location: project.location, type: project.type, organization: project.organization } },
  });

  test('the list never carries details of a project of another developer', async () => {
    Prospect.find.mockReturnValue(chain([filled(projects.published), filled(projects.rival)]));
    const list = await service.listProspects({}, user);
    expect(list[0].project.platform).toEqual({ _id: projects.published._id, name: 'Sky Towers', location: { city: 'Pune' }, type: 'apartment' });
    expect(JSON.stringify(list[1])).not.toMatch(/Secret Launch|Goa/);
    expect(JSON.stringify(list)).not.toContain(String(rivalDev));
  });

  test('a status request sends back the short lead view, not the developer\'s lead', async () => {
    const leadId = oid();
    const doc = storedProspect({ pushedToLead: leadId });
    Prospect.findOne.mockResolvedValue(doc);
    const lead = {
      _id: leadId, organization: devOrg, status: 'New', notes: 'developer private note', score: 91,
      assignedTo: oid(), firstName: 'Edited', phone: '9000000000',
      save: jest.fn(async () => {}),
      toObject() { return { ...this }; },
    };
    Lead.findById.mockResolvedValue(lead);
    const out = await service.proposeStatusChange(String(doc._id), 'Qualified', 'keen', user);
    expect(out.lead.proposedStatusChange).toMatchObject({ status: 'Qualified', note: 'keen' });
    expect(out.lead.firstName).toBe('Asha');
    expect(JSON.stringify(out.lead)).not.toMatch(/private note|"score"|assignedTo|Edited|9000000000/);
  });
});

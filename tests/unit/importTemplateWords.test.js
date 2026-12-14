// The intake template, filled in the way people really write it ("Residential", "Under
// construction", "Walk-in", "Website"): the words are mapped to what the platform stores, the
// check (dry run) refuses exactly what bringing the data in would refuse, and every refused row
// carries a note in plain words — never a raw database message. Fictional people only.
import { jest } from '@jest/globals';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || crypto.randomBytes(32).toString('hex');

const { default: Organization } = await import('../../models/organizationModel.js');
const { default: User } = await import('../../models/userModel.js');
const { default: Project } = await import('../../models/projectModel.js');
const { default: Unit } = await import('../../models/unitModel.js');
const { default: Lead } = await import('../../models/leadModel.js');
const { default: Sale } = await import('../../models/salesModel.js');
const { default: Interaction } = await import('../../models/interactionModel.js');
const { seedDefaultRoles } = await import('../../data/defaultRoles.js');
const { parseFiles } = await import('../../services/import/parse.js');
const { runImport } = await import('../../services/import/importService.js');
const { commitCanonical } = await import('../../services/import/commit.js');
const { emptyCanonical } = await import('../../services/import/canonical.js');
const { templateWorkbook } = await import('./helpers/importWorkbooks.js');
const V = await import('../../services/import/vocab.js');

jest.setTimeout(120000);

// What a raw database / validation message looks like — none of this may reach a person.
const RAW = /validation failed|is not a valid enum|Path `|`[a-zA-Z.]+`|Cast to|E11000|[a-z][A-Z][a-z]+\b.*:/;
const byEntity = (counts) => Object.fromEntries(counts.map((x) => [x.entity, x]));

describe('import · the template\'s everyday words are mapped to what the platform stores', () => {
  test('case, spaces, hyphens and common synonyms do not matter', () => {
    for (const w of ['Walk-in', 'walk in', 'WALKIN', 'Walk In', 'walk-ins']) expect([w, V.leadSource(w).value]).toEqual([w, 'Direct']);
    for (const w of ['Under construction', 'under-construction', 'UNDER CONSTRUCTION', 'UC', 'Construction in progress']) expect([w, V.projectStatus(w).value]).toEqual([w, 'under-construction']);
    expect(V.projectStatus('Ready to move').value).toBe('completed'); expect(V.projectStatus('Pre-launch').value).toBe('pre-launch'); expect(V.projectStatus('On Hold').value).toBe('on-hold');
    expect(V.projectType('Residential').value).toBe('apartment'); expect(V.projectType('Row houses').value).toBe('villa'); expect(V.projectType('Plotted development').value).toBe('plot');
    expect(V.leadSource('99acres').value).toBe('Marketing'); expect(V.leadSource('Sub-broker').value).toBe('Channel Partner'); expect(V.leadSource('Existing client').value).toBe('Referral');
    expect(V.saleStatus('Sold - Registered').value).toBe('Registered'); expect(V.unitStatus('Unsold').value).toBe('available');
    expect(V.facing('north east').value).toBe('North-East'); expect(V.facing('SW').value).toBe('South-West');
    expect(V.projectType('Mixed use')).toEqual({ value: 'apartment', mapped: false });
    expect(V.unitStatus('Maybe').value).toBe('');
  });

  let c;
  beforeAll(async () => { ({ canonical: c } = await parseFiles([{ name: 'intake.xlsx', buffer: await templateWorkbook() }])); });

  test('project type and status', () => {
    expect(c.project.type).toBe('apartment');
    expect(c.project.status).toBe('under-construction');
  });

  test('lead sources: Walk-in is Direct, Website is Marketing, CP is Channel Partner; the word is kept', () => {
    const src = Object.fromEntries(c.leads.map((l) => [l.firstName, l.source]));
    expect(src).toEqual({ Gopal: 'Direct', Meena: 'Marketing', Ravi: 'Channel Partner', Tara: 'Direct' });
    expect(c.leads.find((l) => l.firstName === 'Meena').sourceDetail).toBe('Website');
    expect(c.leads.find((l) => l.firstName === 'Tara').sourceDetail).toBe('met at a stall · Zebra crossing');
  });

  test('a word that cannot be mapped gets a default and a plain note', () => {
    const notes = c.issues.map((i) => i.message);
    expect(notes).toContainEqual(expect.stringMatching(/"Zebra crossing".*Direct/));
    expect(notes).toContainEqual(expect.stringMatching(/"Fax".*Note/));
    expect(notes).toContainEqual(expect.stringMatching(/"sideways"/));
    expect(notes).toContainEqual(expect.stringMatching(/"Sea view"/));
    for (const m of notes) expect(m).not.toMatch(RAW);
  });

  test('lead statuses, meeting types and directions, booking status, unit status and facing', () => {
    const st = Object.fromEntries(c.leads.map((l) => [l.firstName, l.status]));
    expect(st).toEqual({ Gopal: 'New', Meena: 'Booked', Ravi: 'Site Visit Completed', Tara: 'Lost' });
    expect(c.interactions.map((i) => `${i.type}/${i.direction || ''}`)).toEqual(['Call/Inbound', 'Site Visit/Inbound', 'Note/']);
    expect(c.sales[0].status).toBe('Agreement Signed');
    expect(Object.fromEntries(c.units.map((u) => [u.key, `${u.status}/${u.facing || ''}`]))).toEqual({ 'B-101': 'available/North-East', 'B-102': 'available/North-West', 'B-201': 'sold/' });
  });
});

describe('import · the check and bringing the data in agree', () => {
  let mongod; let org; let owner;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    for (const M of [Sale, Lead, Unit, Interaction, User]) await M.init();
    org = await Organization.create({ name: 'Template Test Developers', country: 'India', city: 'Pune', type: 'builder' });
    owner = await User.create({ organization: org._id, firstName: 'Admin', lastName: 'Owner', email: 'owner@template-dev.test', password: 'Demo@1234', role: 'Business Head', isActive: true, invitationStatus: 'accepted' });
    const roles = await seedDefaultRoles(org._id, owner._id);
    owner.roleRef = roles.find((r) => r.isOwnerRole)._id; await owner.save({ validateBeforeSave: false });
  });

  afterAll(async () => { await mongoose.disconnect(); await mongod.stop(); });

  test('a template with "Residential", "Under construction", "Walk-in" and "Website" checks and imports with the same counts', async () => {
    const files = [{ name: 'intake.xlsx', buffer: await templateWorkbook() }];
    const check = await runImport({ files, mode: 'dry_run', options: {}, organizationId: org._id, actor: owner });
    expect(check.status).toBe('validated');
    const would = byEntity(check.counts);
    expect(would.Projects.created).toBe(1); expect(would.Clients.created).toBe(4); expect(would.Units.created).toBe(3);
    expect(would.Bookings.created).toBe(1); expect(would['Meetings & visits'].created).toBe(3);

    const run = await runImport({ files, mode: 'commit', options: {}, organizationId: org._id, actor: owner, background: false });
    expect(run.error).toBeFalsy();
    expect(['completed', 'completed_with_issues']).toContain(run.status);
    const did = byEntity(run.counts);
    for (const [entity, n] of Object.entries(would)) {
      expect([entity, did[entity]?.created]).toEqual([entity, n.created]);
      expect([entity, did[entity]?.rejected]).toEqual([entity, n.rejected]);
    }
    const p = await Project.findOne({ organization: org._id });
    expect(p.type).toBe('apartment'); expect(p.status).toBe('under-construction');
    expect((await Lead.find({ organization: org._id }).lean()).map((l) => l.source).sort()).toEqual(['Channel Partner', 'Direct', 'Direct', 'Marketing']);
    for (const i of run.issues) expect(i.message).not.toMatch(RAW);
  });

  test('values the platform refuses are refused by the check too, with a plain note — not after the check passed', async () => {
    const bad = () => {
      const c = emptyCanonical();
      c.project = { name: 'Gamma Court', type: 'skyscraper', status: 'launched', city: 'Pune', area: 'Aundh', fyTargets: [], paymentPlanTemplates: [] };
      return c;
    };
    const dry = await commitCanonical({ canonical: bad(), organizationId: org._id, actor: owner, options: {}, dryRun: true });
    const real = await commitCanonical({ canonical: bad(), organizationId: org._id, actor: owner, options: {}, dryRun: false });
    expect(byEntity(dry.counts).Projects).toMatchObject({ created: 0, rejected: 1 });
    expect(byEntity(real.counts).Projects).toMatchObject({ created: 0, rejected: 1 });
    expect(await Project.countDocuments({ organization: org._id, name: 'Gamma Court' })).toBe(0);
  });

  test('rows with words the models refuse: same counts in the check and the import, plain notes, nothing raw', async () => {
    const make = () => {
      const c = emptyCanonical();
      c.project = { name: 'Delta Heights', type: 'apartment', status: 'launched', city: 'Pune', area: 'Wakad', fyTargets: [], paymentPlanTemplates: [] };
      c.units = [{ key: 'D-101', towerCode: '', unitNumber: 'D-101', floor: 1, type: '2BHK', areaSqft: 700, basePrice: 7000000, currentPrice: 7000000, status: 'reserved-ish' },
        { key: 'D-102', towerCode: '', unitNumber: 'D-102', floor: 1, type: '2BHK', areaSqft: 700, basePrice: 7000000, currentPrice: 7000000, status: 'available' }];
      c.leads = [{ key: 'asha fictional', firstName: 'Asha', lastName: 'Fictional', phone: '+919800000501', source: 'Billboard', status: 'New' },
        { key: 'kiran madeup', firstName: 'Kiran', lastName: 'Madeup', phone: '+919800000502', source: 'Direct', status: 'Warmish' },
        { key: 'neel sample', firstName: 'Neel', lastName: 'Sample', phone: '+919800000503', source: 'Direct', status: 'New' }];
      c.interactions = [{ key: 'int:x1', leadKey: 'neel sample', type: 'Telegram', content: 'Pinged' }, { key: 'int:x2', leadKey: 'asha fictional', type: 'Call', content: 'Called' }];
      c.sales = [{ key: 'sale:D-102:1', unitKey: 'D-102', leadKey: 'neel sample', status: 'Kinda booked', salePrice: 7000000, costSheet: { agreementValue: 7000000 } }];
      return c;
    };
    const cd = make(); const cr = make();
    const dry = await commitCanonical({ canonical: cd, organizationId: org._id, actor: owner, options: {}, dryRun: true });
    const real = await commitCanonical({ canonical: cr, organizationId: org._id, actor: owner, options: {}, dryRun: false });
    const d = byEntity(dry.counts); const r = byEntity(real.counts);
    expect(d.Clients).toMatchObject({ created: 1, rejected: 2 });
    expect(d.Units).toMatchObject({ created: 1, rejected: 1 });
    expect(d['Meetings & visits']).toMatchObject({ created: 0, rejected: 2 });
    expect(d.Bookings).toMatchObject({ created: 0, rejected: 1 });
    for (const e of ['Clients', 'Units', 'Meetings & visits', 'Bookings']) expect([e, r[e].created, r[e].rejected]).toEqual([e, d[e].created, d[e].rejected]);
    expect(await Lead.countDocuments({ organization: org._id, phone: { $in: ['+919800000501', '+919800000502', '+919800000503'] } })).toBe(1);
    expect(await Unit.countDocuments({ organization: org._id, unitNumber: { $in: ['D-101', 'D-102'] } })).toBe(1);
    expect(await Sale.countDocuments({ organization: org._id, importKey: 'sale:D-102:1' })).toBe(0);
    for (const c of [cd, cr]) {
      const msgs = c.issues.map((i) => i.message);
      expect(msgs).toContainEqual(expect.stringMatching(/"Warmish"/));
      expect(msgs).toContainEqual(expect.stringMatching(/"Billboard"/));
      expect(msgs).toContainEqual(expect.stringMatching(/"Telegram"/));
      expect(msgs).toContainEqual(expect.stringMatching(/"Kinda booked"/));
      for (const m of msgs) expect(m).not.toMatch(RAW);
    }
    expect(cd.issues.map((i) => i.message).sort()).toEqual(cr.issues.map((i) => i.message).sort());
  });
});

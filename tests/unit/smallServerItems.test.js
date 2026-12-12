// tests/unit/smallServerItems.test.js
// DB-free tests for four small server fixes:
//   1. refusal messages a person can read
//   2. editing a lead keeps its channel partner history
//   3. Workspace tasks are limited to what the person may see
//   4. Workspace list rows carry only the catalog's columns, never private fields
import { describe, test, expect, jest } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';

import { authorize, hasPermission, hasAnyPermission } from '../../middleware/authMiddleware.js';
import { resolveErrorResponse } from '../../middleware/errorMiddleware.js';
import { setTarget } from '../../services/people/targetService.js';
import {
  buildChannelPartnerAttributionUpdate,
  stripServerOwnedLeadFields,
} from '../../utils/leadInput.js';
import Lead from '../../models/leadModel.js';
// Registers the models the Workspace catalogs read from.
import '../../models/salesModel.js';
import '../../models/paymentTransactionModel.js';
import '../../models/channelPartnerModel.js';
import '../../models/projectModel.js';
import '../../models/supportTicketModel.js';
import {
  taskViewLevel,
  taskVisibilityMatch,
  idsBelowLevel,
  resolveTaskVisibilityMatch,
} from '../../services/taskVisibility.js';
import tasksCatalog from '../../services/workspace/catalogs/tasksCatalog.js';
import { getCatalog, listCatalogModules } from '../../services/workspace/catalogs/index.js';
import {
  isSensitivePath,
  listRowPaths,
  buildListProjection,
  stripSensitiveFields,
} from '../../services/workspace/listProjection.js';

const oid = () => new mongoose.Types.ObjectId();
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// Words a person should never have to read in a refusal.
const ENGINEERING_WORDS = /\b(actor|hierarchy|payload|invalid|validation|ObjectId|IDs?|module|record|array|unauthorized|forbidden)\b/i;

// ─── 1. Refusal messages ──────────────────────────────────────────────────────
describe('refusal messages are written for people', () => {
  const refuse = (middleware, req) => {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; } };
    const next = jest.fn();
    let error = null;
    try { middleware(req, res, next); } catch (e) { error = e; }
    return { error, res, next };
  };

  test('missing permission: 403, plain words, no permission keys', () => {
    for (const mw of [hasPermission('leads:update', 'leads:delete'), hasAnyPermission('sales:view', 'sales:analytics')]) {
      const { error, res, next } = refuse(mw, { isOwner: false, userPermissions: [], user: {} });
      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
      expect(error.message).toBe('You do not have permission to do this. Ask your administrator if you need it.');
      expect(error.message).not.toMatch(/leads:|sales:/);
      // and this is what the error handler sends in production
      expect(resolveErrorResponse(error, res.statusCode, true)).toEqual({ statusCode: 403, message: error.message });
    }
  });

  test('wrong role: 403, plain words, no route talk', () => {
    const { error, res } = refuse(authorize('Business Head'), { isOwner: false, user: { role: 'Sales Executive' } });
    expect(res.statusCode).toBe(403);
    expect(error.message).toBe('Your role does not allow this. Ask your administrator if you need it.');
    expect(error.message).not.toMatch(/route|Sales Executive/);
  });

  test('permission checks still let the right people through', () => {
    expect(refuse(hasPermission('leads:update'), { userPermissions: ['leads:update'], user: {} }).next).toHaveBeenCalled();
    expect(refuse(hasAnyPermission('a', 'b'), { userPermissions: ['b'], user: {} }).next).toHaveBeenCalled();
    expect(refuse(hasPermission('leads:update'), { isOwner: true, user: {} }).next).toHaveBeenCalled();
    expect(refuse(authorize('Business Head'), { user: { role: 'Business Head' } }).next).toHaveBeenCalled();
  });

  test('setting your own target: 403 with a sentence that says what to do', async () => {
    const me = oid();
    await expect(setTarget({ _id: me }, me, new Date(), {})).rejects.toMatchObject({
      statusCode: 403,
      message: 'You cannot set your own target. Ask the person you report to.',
    });
  });

  // The old engineering phrases must not come back in the files that were reworded.
  const RETIRED = {
    'services/people/targetService.js': ['actor is not above', 'in the hierarchy'],
    'middleware/authMiddleware.js': ['is not authorized to access this route', 'Missing required permission', 'Requires at least one of', 'token failed', 'Not authorized, no token'],
    'controllers/roleController.js': ['hierarchy level', 'permissions array', 'newOwnerId is required'],
    'controllers/leadController.js': ['You are not authorized', 'Lead IDs array', 'Assigned user ID', 'Invalid lead id'],
    'controllers/salesController.js': ['Unit ID and Lead ID', 'not accessible'],
    'controllers/paymentController.js': ['Sale ID and template name', 'access denied', 'sale reference is required'],
    'controllers/taskController.js': ['taskIds array', 'assignedTo is required', 'sub-task depth'],
    'controllers/userController.js': ['Invalid role specified', "message: 'Validation failed'"],
    'controllers/invitationController.js': ['Invalid user ID format', 'Invalid invitation token', "message: 'Validation failed'"],
    'controllers/commissionController.js': ['Validation failed:', 'Commission IDs array', 'partner ID'],
    'controllers/channelPartnerController.js': ['Invalid channel partner category', 'Commission record not found'],
    'controllers/cpPortalController.js': ['Invalid channel partner category', 'Invalid user'],
    'controllers/partnershipController.js': ['Invalid partnership id'],
    'controllers/unitController.js': ['Invalid unit ID format', 'existing sales records'],
    'controllers/towerController.js': ['Invalid tower ID format'],
    'controllers/projectAccessController.js': ['arrays are required', 'must be an array'],
    'controllers/peopleController.js': ['?from or ?to'],
  };
  test.each(Object.entries(RETIRED))('%s no longer uses the old wording', (file, phrases) => {
    const source = read(file);
    for (const phrase of phrases) expect(source).not.toContain(phrase);
  });

  test('the new sentences avoid engineering words', () => {
    const NEW_MESSAGES = [
      'You cannot set your own target. Ask the person you report to.',
      'You can only set targets for people who report to you.',
      'You do not have permission to do this. Ask your administrator if you need it.',
      'Your role does not allow this. Ask your administrator if you need it.',
      'Your sign-in has ended. Please sign in again.',
      'You can only change leads that are assigned to you.',
      'You can only open leads that are assigned to you.',
      'Choose at least one lead.',
      'We could not find that lead.',
      'Choose a unit and a lead to make the booking.',
      'We could not find that booking, or you are not allowed to see it.',
      'Choose the booking or payment plan this payment is for.',
      'The person you chose is not in your organisation.',
      'Sub-tasks can only go three levels deep.',
      'You can only create roles that are below your own role.',
      'That role does not exist. Pick a role from the list.',
      'This invitation link no longer works. Ask for a new invitation.',
      'Choose a channel partner category from the list.',
      'This unit has a booking, so it cannot be deleted.',
      'Choose at least one person and one project.',
    ];
    const everything = Object.keys(RETIRED).map(read).join('\n') + read('middleware/inviteMiddleware.js');
    for (const message of NEW_MESSAGES) {
      expect(message).not.toMatch(ENGINEERING_WORDS);
      expect(everything).toContain(message);
    }
  });
});

// ─── 2. Lead edit keeps channel partner history ───────────────────────────────
describe('buildChannelPartnerAttributionUpdate', () => {
  const cp1 = oid(); const cp2 = oid(); const cp3 = oid();
  const agent1 = oid(); const cpUser1 = oid(); const tagger = oid(); const editor = oid();
  const row1 = oid(); const row2 = oid();
  const now = new Date('2026-12-11T10:00:00Z');

  const saved = () => ({
    viaChannelPartner: true,
    partners: [
      { _id: row1, channelPartner: cp1, agent: agent1, agentUser: cpUser1, sharePct: 60 },
      { _id: row2, channelPartner: cp2, agent: null, agentUser: null, sharePct: 40 },
    ],
    status: 'approved',
    taggedBy: tagger,
    taggedAt: new Date('2026-01-05'),
    history: [
      { at: new Date('2026-01-05'), by: tagger, action: 'tagged', note: 'first' },
      { at: new Date('2026-02-01'), by: tagger, action: 'approved', note: 'ok' },
    ],
  });
  const form = (partners, via = true) => ({ viaChannelPartner: via, partners });

  test('the form sending the same channel partners again writes nothing', () => {
    const same = form([
      { channelPartner: String(cp1), agent: String(agent1), sharePct: 60 },
      { channelPartner: String(cp2), agent: null, sharePct: '40' },
    ]);
    expect(buildChannelPartnerAttributionUpdate(saved(), same, { userId: editor, now })).toBeNull();
  });

  test('nothing usable in the request writes nothing', () => {
    for (const junk of [undefined, null, 'approved', [], 7]) {
      expect(buildChannelPartnerAttributionUpdate(saved(), junk, { userId: editor, now })).toBeNull();
    }
  });

  test('changing the channel partner never writes over status, tagger or history', () => {
    const out = buildChannelPartnerAttributionUpdate(saved(), form([{ channelPartner: String(cp3), agent: null, sharePct: 100 }]), { userId: editor, now });
    const keys = Object.keys(out.set);
    expect(keys).toEqual(expect.arrayContaining(['channelPartnerAttribution.viaChannelPartner', 'channelPartnerAttribution.partners']));
    // only dotted paths: the saved object as a whole is never replaced
    expect(keys.every((k) => k.startsWith('channelPartnerAttribution.'))).toBe(true);
    for (const kept of ['status', 'history', 'taggedBy', 'taggedAt']) {
      expect(out.set).not.toHaveProperty(`channelPartnerAttribution.${kept}`);
    }
    expect(out.set).not.toHaveProperty('channelPartnerAttribution');
  });

  test('a change adds one history entry that carries the partners as they were', () => {
    const out = buildChannelPartnerAttributionUpdate(saved(), form([{ channelPartner: String(cp3), agent: null, sharePct: 100 }]), { userId: editor, now });
    expect(out.historyEntry).toMatchObject({ at: now, by: editor, action: 'attribution_edited', previousViaChannelPartner: true });
    expect(out.historyEntry.note).toBe('Channel partner details changed on the lead.');
    expect(out.historyEntry.previousPartners).toEqual([
      { channelPartner: cp1, agent: agent1, agentUser: cpUser1, sharePct: 60 },
      { channelPartner: cp2, agent: null, agentUser: null, sharePct: 40 },
    ]);
    expect(out.set['channelPartnerAttribution.partners']).toEqual([
      { channelPartner: String(cp3), agent: null, sharePct: 100, agentUser: null },
    ]);
  });

  test('a channel partner that stays keeps its saved row and its own-user link', () => {
    const out = buildChannelPartnerAttributionUpdate(saved(), form([
      { channelPartner: String(cp1), agent: String(agent1), sharePct: 50, agentUser: 'forged' },
      { channelPartner: String(cp3), sharePct: 50 },
    ]), { userId: editor, now });
    const [kept, added] = out.set['channelPartnerAttribution.partners'];
    expect(kept).toEqual({ _id: row1, channelPartner: String(cp1), agent: String(agent1), agentUser: cpUser1, sharePct: 50 });
    expect(added).toEqual({ channelPartner: String(cp3), agent: null, agentUser: null, sharePct: 50 });
  });

  test('a request that leaves the partners list out keeps the saved partners', () => {
    // nothing else changed → nothing to write
    expect(buildChannelPartnerAttributionUpdate(saved(), { viaChannelPartner: true }, { userId: editor, now })).toBeNull();
    // the switch changed → only the switch is written; partners stay in the database
    const off = buildChannelPartnerAttributionUpdate(saved(), { viaChannelPartner: false }, { userId: editor, now });
    expect(off.set).toEqual({ 'channelPartnerAttribution.viaChannelPartner': false });
    expect(off.historyEntry.action).toBe('attribution_removed');
    expect(off.historyEntry.previousPartners).toHaveLength(2);
  });

  test('a request that leaves the switch out keeps the saved switch', () => {
    const out = buildChannelPartnerAttributionUpdate(saved(), { partners: [{ channelPartner: String(cp1), agent: String(agent1), sharePct: 100 }] }, { userId: editor, now });
    expect(out.set['channelPartnerAttribution.viaChannelPartner']).toBe(true);
    expect(out.set['channelPartnerAttribution.partners']).toHaveLength(1);
  });

  test('first channel partner on a lead: tagged, with who and when', () => {
    for (const before of [undefined, null, { viaChannelPartner: false, partners: [], status: 'tagged', taggedBy: null, taggedAt: null, history: [] }]) {
      const out = buildChannelPartnerAttributionUpdate(before, form([{ channelPartner: String(cp1), sharePct: 100 }]), { userId: editor, now });
      expect(out.set['channelPartnerAttribution.taggedBy']).toBe(editor);
      expect(out.set['channelPartnerAttribution.taggedAt']).toBe(now);
      expect(out.historyEntry).toMatchObject({ action: 'tagged', note: 'Channel partner added to the lead.', previousPartners: [] });
    }
    // an earlier tag is not written over
    const again = buildChannelPartnerAttributionUpdate(saved(), form([{ channelPartner: String(cp3), sharePct: 100 }]), { userId: editor, now });
    expect(again.set).not.toHaveProperty('channelPartnerAttribution.taggedAt');
  });

  test('rows without a channel partner are ignored', () => {
    const out = buildChannelPartnerAttributionUpdate(saved(), form([{ agent: String(agent1), sharePct: 100 }, 'junk']), { userId: editor, now });
    expect(out.set['channelPartnerAttribution.partners']).toEqual([]);
    expect(out.historyEntry.action).toBe('attribution_removed');
  });

  test('works on a Mongoose lead and the history entry fits the lead schema', () => {
    const lead = new Lead({ firstName: 'A', phone: '9000000000', organization: oid(), project: oid(), channelPartnerAttribution: saved() });
    const out = buildChannelPartnerAttributionUpdate(lead.channelPartnerAttribution, form([{ channelPartner: String(cp3), sharePct: 100 }]), { userId: editor, now });
    expect(out.historyEntry.previousPartners.map((p) => String(p.channelPartner))).toEqual([String(cp1), String(cp2)]);

    lead.channelPartnerAttribution.history.push(out.historyEntry);
    const stored = lead.toObject().channelPartnerAttribution.history;
    expect(stored).toHaveLength(3); // the two earlier entries are still there
    expect(stored[2].action).toBe('attribution_edited');
    expect(stored[2].previousPartners).toHaveLength(2);
    expect(String(stored[2].previousPartners[0].agentUser)).toBe(String(cpUser1));
    expect(stored[0].previousPartners).toBeUndefined(); // old entries are untouched
  });

  test('the lead controller merges instead of writing the form object over the saved one', () => {
    const source = read('controllers/leadController.js');
    expect(source).toContain('buildChannelPartnerAttributionUpdate(');
    expect(source).toContain("$push: { 'channelPartnerAttribution.history': cpAttributionUpdate.historyEntry }");
    // update and bulk update both drop the raw form object
    expect(source.match(/delete (req\.body|updateData)\.channelPartnerAttribution;/g)).toHaveLength(2);
    // the strip itself is unchanged for create
    expect(stripServerOwnedLeadFields({ channelPartnerAttribution: { viaChannelPartner: true, partners: [] } }))
      .toEqual({ channelPartnerAttribution: { viaChannelPartner: true, partners: [] } });
  });
});

// ─── 3. Workspace tasks follow the task list rule ─────────────────────────────
describe('task visibility', () => {
  const me = oid(); const junior = oid(); const org = oid();

  test('view level from permissions', () => {
    expect(taskViewLevel(['tasks:view'])).toBe('own');
    expect(taskViewLevel([])).toBe('own');
    expect(taskViewLevel(undefined)).toBe('own');
    expect(taskViewLevel('tasks:view_all')).toBe('own'); // not a list → narrowest
    expect(taskViewLevel(['tasks:view', 'tasks:view_team'])).toBe('team');
    expect(taskViewLevel(['tasks:view_team', 'tasks:view_all'])).toBe('all');
  });

  test('own: only tasks assigned to me, created by me, or that I watch', () => {
    expect(taskVisibilityMatch({ userId: me, permissions: ['tasks:view'], teamUserIds: [junior] })).toEqual({
      $or: [{ assignedTo: me }, { createdBy: me }, { watchers: me }],
    });
  });

  test('team: my tasks plus tasks assigned to people below me', () => {
    const match = taskVisibilityMatch({ userId: String(me), permissions: ['tasks:view_team'], teamUserIds: [junior, String(junior), me] });
    expect(match.$or).toHaveLength(3);
    expect(match.$or[0].assignedTo.$in.map(String)).toEqual([String(junior), String(me)]);
    expect(match.$or[0].assignedTo.$in.every((id) => id instanceof mongoose.Types.ObjectId)).toBe(true);
    expect(match.$or[1]).toEqual({ createdBy: me });
    expect(match.$or[2]).toEqual({ watchers: me });
  });

  test('team with nobody below → same as own tasks plus self', () => {
    expect(taskVisibilityMatch({ userId: me, permissions: ['tasks:view_team'] }).$or[0]).toEqual({ assignedTo: { $in: [me] } });
  });

  test('all: no extra condition', () => {
    expect(taskVisibilityMatch({ userId: me, permissions: ['tasks:view_all'] })).toEqual({});
  });

  test('people below a role level (a higher number is further down)', () => {
    const a = oid(); const b = oid(); const c = oid(); const d = oid();
    const users = [
      { _id: a, roleRef: { level: 2 } }, { _id: b, roleRef: { level: 3 } },
      { _id: c, roleRef: { level: 5 } }, { _id: d, roleRef: null }, { _id: oid() },
    ];
    expect(idsBelowLevel(users, 3)).toEqual([c]);
    expect(idsBelowLevel(users, 1)).toEqual([a, b, c]);
    expect(idsBelowLevel(users, undefined)).toEqual([]); // level unknown → nobody
  });

  test('resolve: no lookup is needed for own / all, or when the team is given', async () => {
    await expect(resolveTaskVisibilityMatch({ organization: org, userId: me, permissions: ['tasks:view'] }))
      .resolves.toEqual({ $or: [{ assignedTo: me }, { createdBy: me }, { watchers: me }] });
    await expect(resolveTaskVisibilityMatch({ organization: org, userId: me, permissions: ['tasks:view_all'] })).resolves.toEqual({});
    const team = await resolveTaskVisibilityMatch({ organization: org, userId: me, permissions: ['tasks:view_team'], teamUserIds: [junior] });
    expect(team.$or[0].assignedTo.$in).toEqual([junior, me]);
    // team permission but role level unknown → falls back to self only, without a lookup
    const unknown = await resolveTaskVisibilityMatch({ organization: org, userId: me, permissions: ['tasks:view_team'] });
    expect(unknown.$or[0].assignedTo.$in).toEqual([me]);
  });

  describe('Workspace tasks source', () => {
    const viewer = (over) => ({ organization: org, userId: me, accessibleProjectIds: [], isOwner: false, permissions: ['tasks:view'], ...over });

    test('plain tasks:view no longer sees the whole organisation', async () => {
      const match = await tasksCatalog.scope(viewer());
      expect(match.organization).toEqual(org);
      expect(match.$or).toEqual([{ assignedTo: me }, { createdBy: me }, { watchers: me }]);
    });

    test('no permissions at all → still only own tasks', async () => {
      expect((await tasksCatalog.scope(viewer({ permissions: undefined }))).$or).toHaveLength(3);
    });

    test('team permission → own + team', async () => {
      const match = await tasksCatalog.scope(viewer({ permissions: ['tasks:view', 'tasks:view_team'], teamUserIds: [junior] }));
      expect(match.$or[0]).toEqual({ assignedTo: { $in: [junior, me] } });
    });

    test('wider permission or owner → the organisation only', async () => {
      expect(await tasksCatalog.scope(viewer({ permissions: ['tasks:view_all'] }))).toEqual({ organization: org });
      expect(await tasksCatalog.scope(viewer({ isOwner: true, permissions: [] }))).toEqual({ organization: org });
    });

    test('the task list and the Workspace use the same helper', () => {
      expect(read('controllers/taskController.js')).toContain('await resolveTaskVisibilityMatch({');
      expect(read('services/workspace/queryEngine.js')).toContain('await catalog.scope(viewerCtx)');
      expect(read('controllers/workspaceController.js')).toContain('roleLevel: req.userRoleLevel');
    });
  });
});

// ─── 4. Workspace list rows ───────────────────────────────────────────────────
describe('Workspace list rows carry only catalog columns', () => {
  test('private fields are recognised by name', () => {
    for (const p of [
      'kyc', 'kyc.pan', 'kyc.aadhaarLast4', 'coApplicants', 'coApplicants.pan', 'coApplicants[].pan', 'pan', 'panNumber',
      'PANNumber', 'businessInfo.panNumber', 'aadhaar', 'aadhaarLast4', 'bankDetails', 'bankDetails.accountNumber',
      'receivedInAccount.accountNumber', 'paymentConfiguration.bankAccountDetails', 'password', 'refreshToken',
      'invitationToken', 'otp', 'loginOtp', 'apiKey', 'clientSecret', 'encryptedPan', '$where', 'a.$b', '', '  ', null, undefined, 7,
    ]) expect(isSensitivePath(p)).toBe(true);
  });

  test('ordinary fields are not caught', () => {
    for (const p of [
      'firstName', 'phone', 'status', 'profile.company', 'company', 'expandedView', 'span', 'daysSinceLastCPFollowUp',
      'channelPartner_label', 'requirements.unitType', 'budget.max', 'engagementMetrics.lastInteractionDate',
      'paymentMethod', 'paymentDate', 'amount', 'sale', 'title', 'clientEmail', 'expectedCompletionDate', 'totalUnits',
    ]) expect(isSensitivePath(p)).toBe(false);
  });

  const fakeCatalog = (over = {}) => ({
    fields: [
      { key: 'status', displayable: true, type: 'enum' },
      { key: 'assignedTo', displayable: true, type: 'ref' },
      { key: 'assignedToMe', displayable: false, type: 'boolean' },
      { key: 'kyc.pan', displayable: true, type: 'string' },      // a mistake in a catalog must not leak
      { key: 'aadhaarLast4', displayable: true, type: 'string' },
    ],
    projectField: 'project',
    listFields: ['firstName', 'budget', 'budget.max', 'coApplicants', 'kyc', 'bankDetails.accountNumber', '_id', 'status'],
    ...over,
  });

  test('rows hold _id, displayable columns (+ ref labels), the project and listFields — nothing private', () => {
    expect(listRowPaths(fakeCatalog())).toEqual(['_id', 'status', 'assignedTo', 'assignedTo_label', 'project', 'firstName', 'budget']);
    expect(buildListProjection(fakeCatalog())).toEqual({
      _id: 1, status: 1, assignedTo: 1, assignedTo_label: 1, project: 1, firstName: 1, budget: 1,
    });
  });

  test('a private field cannot be selected, however it is asked for', () => {
    const asked = ['kyc', 'kyc.pan', 'coApplicants.pan', 'pan', 'aadhaarLast4', 'bankDetails.accountNumber', 'password', '$$ROOT'];
    const projection = buildListProjection(fakeCatalog({ listFields: asked, fields: asked.map((key) => ({ key, displayable: true, type: 'ref' })) }));
    expect(projection).toEqual({ _id: 1, project: 1 });
  });

  test('an empty catalog still gives _id only', () => {
    expect(buildListProjection({ fields: [] })).toEqual({ _id: 1 });
    expect(buildListProjection(undefined)).toEqual({ _id: 1 });
  });

  test.each(listCatalogModules())('%s: the real catalog selects no private field and no whole document', (module) => {
    const catalog = getCatalog(module);
    const paths = listRowPaths(catalog);
    expect(paths[0]).toBe('_id');
    paths.slice(1).forEach((p) => expect(isSensitivePath(p)).toBe(false));
    // every displayable column is present, so no card loses a column
    catalog.fields.filter((f) => f.displayable).forEach((f) => expect(paths).toContain(f.key));
    // no path sits under another (Mongo refuses that)
    paths.forEach((p) => expect(paths.some((o) => o !== p && p.startsWith(`${o}.`))).toBe(false));
    // every listField is a real field on the model
    const schema = mongoose.model(catalog.baseModel).schema;
    (catalog.listFields || []).forEach((p) => expect(schema.path(p)).toBeTruthy());
  });

  test('leads: name and contact fields are listed, KYC and co-applicants are not', () => {
    const projection = buildListProjection(getCatalog('leads'));
    expect(projection).toMatchObject({ _id: 1, firstName: 1, lastName: 1, phone: 1, status: 1, project: 1, assignedTo_label: 1 });
    for (const hidden of ['kyc', 'kyc.pan', 'coApplicants', 'notes', 'organization', 'channelPartnerAttribution', 'enrichment']) {
      expect(projection).not.toHaveProperty(hidden);
    }
  });

  test('the engine ends the rows pipeline with the projection', () => {
    const source = read('services/workspace/queryEngine.js');
    expect(source).toMatch(/\{ \$limit: validPlan\.limit \},\s*\{ \$project: buildListProjection\(catalog\) \},\s*\];/);
    expect(source).toContain('stripSensitiveFields(row)');
  });

  test('stripSensitiveFields removes private fields at any depth and keeps the rest', () => {
    const id = oid(); const when = new Date();
    const row = {
      _id: id, firstName: 'Asha', createdAt: when,
      kyc: { pan: 'enc', status: 'complete' },
      profile: { company: 'Acme', panNumber: 'X' },
      people: [{ name: 'Co', pan: 'enc', aadhaarLast4: '1234' }],
      bankDetails: { accountNumber: '1' },
    };
    expect(stripSensitiveFields(row)).toEqual({
      _id: id, firstName: 'Asha', createdAt: when,
      profile: { company: 'Acme' },
      people: [{ name: 'Co' }],
    });
  });
});

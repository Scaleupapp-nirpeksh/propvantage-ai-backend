// tests/unit/cpPrivacyDecisions.test.js
// DB-free tests for three owner decisions on channel partner privacy:
//   D1  a lead the developer tagged to a channel partner shows the developer's
//       copy of the client's name and phone — and nothing else new
//   D2  changing a firm's bank details, PAN or GSTIN needs the same permission
//       as seeing them in full; other edits still go through, with a note
//   D3  tagging a lead or booking to a channel partner outside its approved
//       projects is saved, with a warning
import { describe, test, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';

import { cpLeadView, CP_LEAD_VIEW_FIELDS } from '../../utils/cpLeadView.js';
import {
  canSeeFullPayoutDetails,
  pickChannelPartnerInput,
  dropMaskedEchoes,
  withholdPayoutChanges,
  maskGstin,
  PAYOUT_PROTECTED_PATHS,
  PAYOUT_DETAILS_NOT_CHANGED_MESSAGE,
  CHANNEL_PARTNER_WRITABLE_PATHS,
} from '../../utils/channelPartnerView.js';
import {
  approvedProjectIdsFor,
  cpProjectApprovalWarnings,
  CP_PROJECT_NOT_APPROVED,
} from '../../utils/cpProjectAccess.js';
import { cpProjectWarnings } from '../../services/cpProjectWarningService.js';
import { PERMISSIONS } from '../../config/permissions.js';

const oid = () => new mongoose.Types.ObjectId();
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const fnBody = (src, startMarker) => {
  const start = src.indexOf(startMarker);
  if (start === -1) throw new Error(`not found in source: ${startMarker}`);
  const rest = src.slice(start + startMarker.length);
  const next = rest.search(/\n(export (async )?function |export const |const \w+ = asyncHandler)/);
  return next === -1 ? rest : rest.slice(0, next);
};
const ENGINEERING_WORDS = /\b(actor|payload|invalid|validation|ObjectId|IDs?|record|array|unauthorized|forbidden|token)\b/i;

// ─── D1. Leads the developer tagged ───────────────────────────────────────────
describe('D1: a lead the developer tagged shows the developer\'s copy of name and phone', () => {
  const lead = () => ({
    _id: oid(),
    project: { _id: oid(), name: 'Sky Towers', targetRevenue: 5e9 },
    assignedTo: { _id: oid(), firstName: 'Salesperson', email: 'sales@dev.example' },
    firstName: 'Meera',
    lastName: 'Iyer',
    phone: '9000000000',
    email: 'buyer@example.com',
    notes: 'Developer private note',
    score: 87,
    scoreGrade: 'A',
    priority: 'High',
    budget: { min: 1, max: 2 },
    enrichment: { summary: 'Works at a bank' },
    status: 'Contacted',
    channelPartnerAttribution: { viaChannelPartner: true, status: 'tagged', partners: [{ channelPartner: oid(), sharePct: 100 }] },
    createdAt: new Date('2026-10-01'),
  });

  test('with no prospect of its own the channel partner sees the developer\'s name and phone', () => {
    const view = cpLeadView(lead());
    expect(view.firstName).toBe('Meera');
    expect(view.lastName).toBe('Iyer');
    expect(view.phone).toBe('9000000000');
    expect(view.prospect).toBeNull();
  });

  test('nothing else new is shown: same fields as before, no email, notes, score or sales person', () => {
    const view = cpLeadView(lead());
    expect(Object.keys(view).sort()).toEqual([...CP_LEAD_VIEW_FIELDS].sort());
    const text = JSON.stringify(view);
    for (const secret of [
      'buyer@example.com', 'private note', '"score"', 'scoreGrade', 'Salesperson', 'sales@dev.example',
      'assignedTo', 'budget', 'Works at a bank', 'priority', 'targetRevenue', 'sharePct',
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  test('a field added to the lead later still does not leak', () => {
    const view = cpLeadView({ ...lead(), alternatePhone: '9111111111', someNewField: 'leak-me' });
    expect(JSON.stringify(view)).not.toMatch(/leak-me|9111111111/);
  });

  test('when the channel partner registered the client itself, its own name and phone still win', () => {
    const view = cpLeadView(lead(), { prospect: { _id: oid(), firstName: 'Asha', lastName: 'Rao', phone: '9812345678' } });
    expect(view.firstName).toBe('Asha');
    expect(view.phone).toBe('9812345678');
    expect(JSON.stringify(view)).not.toMatch(/Meera|9000000000/);
  });

  test('a lead with no name or phone saved gives empty text, not an error', () => {
    const view = cpLeadView({ _id: oid(), status: 'New' });
    expect([view.firstName, view.lastName, view.phone]).toEqual(['', '', '']);
  });

  test('the lead endpoints read only name and phone extra from the lead for a channel partner', () => {
    // The list lives beside the view it feeds; the lead endpoints import it.
    const ctrl = read('controllers/leadController.js');
    expect(ctrl).not.toMatch(/const CP_LEAD_SELECT =/);
    expect(ctrl.match(/\.select\(CP_LEAD_SELECT\)/g)).toHaveLength(2);
    const util = read('utils/cpLeadView.js');
    const select = util.match(/export const CP_LEAD_SELECT =\s*\n?\s*'([^']+)'/)[1].split(/\s+/);
    expect(select.sort()).toEqual([
      // history: read only for the developer's decision on the registration.
      'channelPartnerAttribution.history',
      'channelPartnerAttribution.status', 'createdAt', 'firstName', 'lastName', 'phone', 'project',
      'proposedStatusChange', 'status', 'statusChangedAt', 'statusHistory',
    ]);
  });
});

// ─── D2. Changing bank and tax details ────────────────────────────────────────
describe('D2: bank details, PAN and GSTIN can be changed only by someone who handles commission payments', () => {
  const stored = () => ({
    firmName: 'Rao Realty',
    pan: 'ABCDE1234F',
    gstin: '27ABCDE1234F1Z5',
    address: 'Old address',
    primaryContact: { name: 'Asha', email: 'a@x.in', phone: '98' },
    bankDetails: { accountName: 'Rao Realty', accountNumber: '123456789012', ifsc: 'HDFC0001234', bankName: 'HDFC' },
  });
  const pick = (body, current = stored()) => dropMaskedEchoes(pickChannelPartnerInput(body), current);

  test('the protected fields are the bank details, PAN and GSTIN, and all of them are writable fields', () => {
    expect([...PAYOUT_PROTECTED_PATHS].sort()).toEqual([
      'bankDetails.accountName', 'bankDetails.accountNumber', 'bankDetails.bankName', 'bankDetails.ifsc', 'gstin', 'pan',
    ]);
    for (const p of PAYOUT_PROTECTED_PATHS) expect(CHANNEL_PARTNER_WRITABLE_PATHS).toContain(p);
  });

  test('the permission is the same one that shows the details in full', () => {
    expect(canSeeFullPayoutDetails({ isOwner: true })).toBe(true);
    expect(canSeeFullPayoutDetails({ userPermissions: [PERMISSIONS.CHANNEL_PARTNERS.MANAGE_COMMISSIONS] })).toBe(true);
    expect(canSeeFullPayoutDetails({ userPermissions: [PERMISSIONS.COMMISSION_INVOICES.PAY] })).toBe(true);
    expect(canSeeFullPayoutDetails({ userPermissions: [PERMISSIONS.CHANNEL_PARTNERS.UPDATE] })).toBe(false);
  });

  test('without the permission: other details are saved, protected ones are left out, and the answer says so', () => {
    const r = withholdPayoutChanges(
      pick({
        firmName: 'Rao Realty LLP', address: 'New address', pan: 'ZZZZZ9999Z', gstin: '29ZZZZZ9999Z1Z5',
        primaryContact: { phone: '99' },
        bankDetails: { accountName: 'Someone Else', accountNumber: '999900001111', ifsc: 'ICIC0000001', bankName: 'ICICI' },
      }),
      stored(),
      { allowed: false }
    );
    expect(r.payoutDetailsNotChanged).toBe(true);
    expect(r.input).toEqual({ firmName: 'Rao Realty LLP', address: 'New address', 'primaryContact.phone': '99' });
  });

  test('each protected field on its own is held back', () => {
    for (const [body, pathName] of [
      [{ pan: 'ZZZZZ9999Z' }, 'pan'],
      [{ gstin: '29ZZZZZ9999Z1Z5' }, 'gstin'],
      [{ bankDetails: { accountName: 'Other' } }, 'bankDetails.accountName'],
      [{ bankDetails: { accountNumber: '1' } }, 'bankDetails.accountNumber'],
      [{ bankDetails: { ifsc: 'ICIC0000001' } }, 'bankDetails.ifsc'],
      [{ bankDetails: { bankName: 'ICICI' } }, 'bankDetails.bankName'],
    ]) {
      const r = withholdPayoutChanges(pick(body), stored(), { allowed: false });
      expect(r.input).not.toHaveProperty([pathName]);
      expect(r.payoutDetailsNotChanged).toBe(true);
    }
  });

  test('clearing a protected field counts as trying to change it', () => {
    const r = withholdPayoutChanges(pick({ pan: '', bankDetails: { accountNumber: '' } }), stored(), { allowed: false });
    expect(r.input).toEqual({});
    expect(r.payoutDetailsNotChanged).toBe(true);
  });

  test('an edit screen sending the same values back is not a try — no note', () => {
    const r = withholdPayoutChanges(
      pick({
        firmName: 'Rao Realty LLP', pan: 'XXXXXX234F', gstin: maskGstin('27ABCDE1234F1Z5'),
        bankDetails: { accountName: 'Rao Realty', accountNumber: 'XXXXXXXX9012', ifsc: 'hdfc0001234 ', bankName: 'HDFC' },
      }),
      stored(),
      { allowed: false }
    );
    expect(r.payoutDetailsNotChanged).toBe(false);
    expect(r.input).toEqual({ firmName: 'Rao Realty LLP' });
  });

  test('a firm with no bank details yet: empty values from the screen are not a try', () => {
    const blank = { firmName: 'New Firm', pan: '', gstin: '', bankDetails: { accountName: '', accountNumber: '', ifsc: '', bankName: '' } };
    const r = withholdPayoutChanges(pick({ ...blank, address: 'Somewhere' }, blank), blank, { allowed: false });
    expect(r.payoutDetailsNotChanged).toBe(false);
    expect(r.input).toEqual({ firmName: 'New Firm', address: 'Somewhere' });
  });

  test('with the permission everything passes through and there is no note', () => {
    const input = pick({ firmName: 'X', pan: 'ZZZZZ9999Z', bankDetails: { accountNumber: '999900001111' } });
    const r = withholdPayoutChanges(input, stored(), { allowed: true });
    expect(r.payoutDetailsNotChanged).toBe(false);
    expect(r.input).toEqual(input);
  });

  test('the input is not changed, and odd input does not break it', () => {
    const input = { pan: 'ZZZZZ9999Z', firmName: 'X' };
    withholdPayoutChanges(input, stored());
    expect(input).toEqual({ pan: 'ZZZZZ9999Z', firmName: 'X' });
    expect(withholdPayoutChanges(undefined, undefined)).toEqual({ input: {}, payoutDetailsNotChanged: false });
    expect(withholdPayoutChanges({ pan: 'A' }, null).payoutDetailsNotChanged).toBe(true);
  });

  test('the note is in plain words', () => {
    expect(PAYOUT_DETAILS_NOT_CHANGED_MESSAGE).toBe(
      'Bank and tax details can only be changed by someone who handles commission payments.'
    );
    expect(PAYOUT_DETAILS_NOT_CHANGED_MESSAGE).not.toMatch(ENGINEERING_WORDS);
  });

  test('the update endpoint applies the rule; the create endpoint lets the creator set the fields', () => {
    const ctrl = read('controllers/channelPartnerController.js');
    const update = fnBody(ctrl, 'const updateChannelPartner = asyncHandler');
    expect(update).toMatch(/withholdPayoutChanges\(/);
    expect(update).toMatch(/allowed: canSeeFullPayoutDetails\(req\)/);
    expect(update).toMatch(/payoutDetailsNotChanged: true, message: PAYOUT_DETAILS_NOT_CHANGED_MESSAGE/);
    const create = fnBody(ctrl, 'const createChannelPartner = asyncHandler');
    expect(create).not.toMatch(/withholdPayoutChanges\(/);
  });
});

// ─── D3. Tagging outside the approved projects ───────────────────────────────
describe('D3: tagging a channel partner outside its approved projects is saved with a warning', () => {
  const projectA = oid();
  const projectB = oid();
  const firm = (over = {}) => ({ _id: oid(), firmName: 'Rao Realty', approvedProjects: [], ...over });
  const partnership = (over = {}) => ({ status: 'active', projects: [], ...over });

  test('a project outside the partnership\'s "only these projects" list gives one warning', () => {
    const f = firm();
    const warnings = cpProjectApprovalWarnings({
      projectId: projectB,
      partners: [{ firm: f, partnership: partnership({ projects: [projectA] }) }],
    });
    expect(warnings).toEqual([{
      code: 'CP_PROJECT_NOT_APPROVED',
      message: 'Rao Realty is not approved for this project. The lead is saved; check with your channel partner team.',
      channelPartner: f._id,
      project: projectB,
    }]);
    expect(CP_PROJECT_NOT_APPROVED).toBe('CP_PROJECT_NOT_APPROVED');
  });

  test('a project inside the list, or no list at all, gives no warning', () => {
    expect(cpProjectApprovalWarnings({
      projectId: projectA, partners: [{ firm: firm(), partnership: partnership({ projects: [projectA] }) }],
    })).toEqual([]);
    expect(cpProjectApprovalWarnings({
      projectId: projectB, partners: [{ firm: firm(), partnership: partnership() }],
    })).toEqual([]);
    expect(cpProjectApprovalWarnings({ projectId: projectB, partners: [{ firm: firm(), partnership: null }] })).toEqual([]);
  });

  test('ids match whether they are text, ObjectIds or filled-in projects', () => {
    expect(cpProjectApprovalWarnings({
      projectId: { _id: projectA, name: 'Sky Towers' },
      partners: [{ firm: firm(), partnership: partnership({ projects: [String(projectA)] }) }],
    })).toEqual([]);
    expect(cpProjectApprovalWarnings({
      projectId: String(projectB),
      partners: [{ firm: firm(), partnership: partnership({ projects: [{ _id: projectA }] }) }],
    })).toHaveLength(1);
  });

  test('a firm with no partnership is judged by the approved projects saved on the firm', () => {
    const offPlatform = firm({ approvedProjects: [projectA] });
    expect(cpProjectApprovalWarnings({ projectId: projectB, partners: [{ firm: offPlatform }] })).toHaveLength(1);
    expect(cpProjectApprovalWarnings({ projectId: projectA, partners: [{ firm: offPlatform }] })).toEqual([]);
  });

  test('the partnership\'s list comes first; a partnership that is not active is not used', () => {
    const f = firm({ approvedProjects: [projectA, projectB] });
    expect(approvedProjectIdsFor({ firm: f, partnership: partnership({ projects: [projectA] }) })).toEqual([String(projectA)]);
    expect(approvedProjectIdsFor({ firm: f, partnership: partnership({ status: 'terminated', projects: [projectA] }) }))
      .toEqual([String(projectA), String(projectB)]);
    expect(approvedProjectIdsFor({ firm: f, partnership: partnership() })).toEqual([String(projectA), String(projectB)]);
    expect(approvedProjectIdsFor()).toEqual([]);
  });

  test('a booking says "booking"; two firms give one warning each; the same firm twice gives one', () => {
    const one = firm({ firmName: 'Rao Realty', approvedProjects: [projectA] });
    const two = firm({ firmName: 'Shah Homes', approvedProjects: [projectA] });
    const ok = firm({ firmName: 'Open Firm' });
    const warnings = cpProjectApprovalWarnings({
      projectId: projectB,
      subject: 'booking',
      partners: [{ firm: one }, { firm: two }, { firm: ok }, { firm: one }],
    });
    expect(warnings.map((w) => w.message)).toEqual([
      'Rao Realty is not approved for this project. The booking is saved; check with your channel partner team.',
      'Shah Homes is not approved for this project. The booking is saved; check with your channel partner team.',
    ]);
  });

  test('a firm with no name still reads sensibly, and the words are plain', () => {
    const [w] = cpProjectApprovalWarnings({ projectId: projectB, partners: [{ firm: firm({ firmName: '', approvedProjects: [projectA] }) }] });
    expect(w.message).toBe('This channel partner is not approved for this project. The lead is saved; check with your channel partner team.');
    expect(w.message).not.toMatch(ENGINEERING_WORDS);
  });

  test('nothing to check gives no warnings and never throws', async () => {
    expect(cpProjectApprovalWarnings()).toEqual([]);
    expect(cpProjectApprovalWarnings({ projectId: null, partners: [{ firm: firm({ approvedProjects: [projectA] }) }] })).toEqual([]);
    expect(cpProjectApprovalWarnings({ projectId: projectB, partners: [null, {}, { firm: null }] })).toEqual([]);
    // No partners, or no usable firm id: no database work.
    expect(await cpProjectWarnings({ organizationId: oid(), projectId: projectB, partners: [] })).toEqual([]);
    expect(await cpProjectWarnings({ organizationId: oid(), projectId: projectB, partners: [{ channelPartner: 'not-an-id' }] })).toEqual([]);
    expect(await cpProjectWarnings({ organizationId: oid(), projectId: null, partners: [{ channelPartner: oid() }] })).toEqual([]);
  });

  test('the lead and booking endpoints warn and never refuse for this', () => {
    const leads = read('controllers/leadController.js');
    for (const marker of ['const createLead = asyncHandler', 'const updateLead = asyncHandler']) {
      const body = fnBody(leads, marker);
      expect(body).toMatch(/cpProjectWarnings\(/);
      expect(body).toMatch(/warnings\.length > 0 \? \{ warnings \} : \{\}/);
    }
    const sales = fnBody(read('controllers/salesController.js'), 'const createSale = asyncHandler');
    expect(sales).toMatch(/cpProjectWarnings\(/);
    // both answers of createSale (waiting for discount approval, and booked) carry it
    expect(sales.match(/warnings: cpWarnings/g)).toHaveLength(2);
    const retag = fnBody(read('controllers/channelPartnerController.js'), 'const editSaleAttribution = asyncHandler');
    expect(retag).toMatch(/cpProjectWarnings\(/);
    // the lookup can never fail a save
    expect(read('services/cpProjectWarningService.js')).toMatch(/catch \(err\)[\s\S]*return \[\];/);
  });
});

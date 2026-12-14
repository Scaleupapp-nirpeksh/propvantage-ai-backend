// tests/unit/peopleServerFixes.test.js
// DB-free tests for the server fixes found by the iPhone run-throughs:
// the User schema (company-made roles, remove), the change-password limit and
// Origin check, approval rules' createdBy (seeding, saving, repair script),
// competitor-tool keys, project bank details, plain error answers, tasks bulk
// assign, team / company access by permission, and the company roll-up.
import { jest, describe, test, expect } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';

import User from '../../models/userModel.js';
import { legacyRoleForRole, LEGACY_ROLE_NAMES } from '../../utils/legacyRole.js';
import { verifyCsrfOriginUnlessBearer, isBearerWithoutCookie } from '../../middleware/csrfProtection.js';
import { seedDefaultApprovalPolicies } from '../../data/seedDefaultApprovalPolicies.js';
import { runApprovalCreatedByBackfill, summaryLines } from '../../data/backfillApprovalPolicyCreatedBy.js';
import { presentProviderConfig, buildProviderUpdate, maskSecret } from '../../utils/providerSecrets.js';
import { projectForViewer, canSeeBankDetails, maskAccountNumber } from '../../utils/projectBankPrivacy.js';
import {
  serviceErrorResponse, isOutsideServiceError, AI_UNAVAILABLE_MESSAGE, STORAGE_UNAVAILABLE_MESSAGE,
} from '../../utils/serviceErrors.js';
import { errorHandler, resolveErrorResponse, SERVER_FAULT_MESSAGE } from '../../middleware/errorMiddleware.js';
import { canViewTeam, canViewCompany, isOwnerLevel } from '../../services/people/hierarchyService.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const oid = () => new mongoose.Types.ObjectId();

// ─── 1 + 4. User schema ───────────────────────────────────────────────────────
describe('User schema', () => {
  test('a person given a company-made role passes validation (older field keeps a built-in name)', () => {
    const custom = { _id: oid(), name: 'Site Visit Lead', level: 6 };
    const u = new User({
      organization: oid(), firstName: 'Asha', lastName: 'Rao', email: 'asha@example.com',
      role: legacyRoleForRole(custom), roleRef: custom._id,
    });
    const err = u.validateSync();
    expect(err?.errors?.role).toBeUndefined();
  });

  test('the enum is the shared built-in list', () => {
    expect(User.schema.path('role').enumValues).toEqual([...LEGACY_ROLE_NAMES]);
  });

  test('deletedAt and deletedBy are real fields (no longer dropped on save)', () => {
    expect(User.schema.path('deletedAt')).toBeDefined();
    expect(User.schema.path('deletedBy')).toBeDefined();
    const by = oid();
    const u = new User({ deletedAt: new Date('2026-12-01'), deletedBy: by });
    expect(u.deletedAt).toEqual(new Date('2026-12-01'));
    expect(String(u.deletedBy)).toBe(String(by));
  });
});

// ─── 5. Change password: own limit, phone app passes the Origin check ────────
describe('change password and sign out everywhere', () => {
  const mkReq = (headers) => ({ get: (h) => headers[h.toLowerCase()] });
  const runMw = (req) => {
    let passed = false; let error = null;
    const res = { status: jest.fn() };
    try { verifyCsrfOriginUnlessBearer(req, res, () => { passed = true; }); } catch (e) { error = e; }
    return { passed, error, res };
  };

  test('a phone request (Bearer token, no cookie, no Origin) passes, even in production', () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const out = runMw(mkReq({ authorization: 'Bearer abc.def.ghi', 'x-client-platform': 'ios' }));
      expect(out.passed).toBe(true);
    } finally { process.env.NODE_ENV = prev; }
  });

  test('a request with a cookie still needs an allowed Origin in production', () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(isBearerWithoutCookie(mkReq({ authorization: 'Bearer x', cookie: 'refreshToken=1' }))).toBe(false);
      const out = runMw(mkReq({ authorization: 'Bearer x', cookie: 'refreshToken=1', origin: 'https://evil.example' }));
      expect(out.passed).toBe(false);
      expect(out.res.status).toHaveBeenCalledWith(403);
    } finally { process.env.NODE_ENV = prev; }
  });

  test('change-password has its own signed-in limit, not the reset limit, and logout-all skips Origin for Bearer', () => {
    const routes = read('routes/authRoutes.js');
    const block = routes.slice(routes.indexOf("'/change-password'"), routes.indexOf('changePassword\n);'));
    expect(block).toContain('changePasswordLimiter');
    expect(block).not.toContain('passwordResetLimiter');
    expect(block).toContain('verifyCsrfOriginUnlessBearer');
    expect(routes).toMatch(/const changePasswordLimiter = rateLimit\(\{[\s\S]*?keyGenerator: \(req\) => \(req\.user\?\._id/);
    expect(routes).toContain("router.post('/logout-all', verifyCsrfOriginUnlessBearer, protect, logoutAllDevices);");
    // The forgot / reset steps keep the reset limit.
    expect(routes).toContain("router.post('/forgot-password', passwordResetLimiter");
  });
});

// ─── 6. Approval rules need createdBy ────────────────────────────────────────
describe('approval rules createdBy', () => {
  test('seeding refuses to store rules without createdBy', async () => {
    await expect(seedDefaultApprovalPolicies(oid())).rejects.toThrow(/createdBy/);
  });

  test('every caller of the seeding passes createdBy', () => {
    for (const file of ['data/seedFullDemo.js', 'data/seedDemoData.js', 'data/migrateApprovalPermissions.js']) {
      const calls = read(file).match(/seedDefaultApprovalPolicies\(([^)]*)\)/g) || [];
      for (const c of calls) expect(c).toMatch(/seedDefaultApprovalPolicies\([^,]+,\s*[^)]+\)/);
    }
  });

  test('saving a rule fills a missing createdBy with the person editing', () => {
    const src = read('controllers/approvalController.js');
    expect(src).toMatch(/if \(!policy\.createdBy\) policy\.createdBy = req\.user\._id;/);
  });

  // In-memory models for the repair script.
  const makeModels = () => {
    const orgA = oid(); const orgB = oid();
    const ownerRoleA = { _id: oid(), organization: orgA, isOwnerRole: true };
    const ownerA = { _id: oid(), organization: orgA, roleRef: ownerRoleA._id };
    const policies = [
      { _id: 1, organization: orgA, createdBy: null },
      { _id: 2, organization: orgA },
      { _id: 3, organization: orgA, createdBy: oid() },
      { _id: 4, organization: orgB, createdBy: null }, // no owner found
    ];
    const missing = (p) => p.createdBy === null || p.createdBy === undefined;
    const inOrg = (f) => (p) => !f.organization || String(p.organization) === String(f.organization);
    const q = (v) => ({ select: () => q(v), sort: () => q(v), lean: () => Promise.resolve(v) });
    return {
      policies, ownerA, orgA,
      ApprovalPolicy: {
        countDocuments: jest.fn(async (f) => policies.filter(missing).filter(inOrg(f)).length),
        distinct: jest.fn(async () => [...new Set(policies.filter(missing).map((p) => String(p.organization)))].map((s) => new mongoose.Types.ObjectId(s))),
        updateMany: jest.fn(async (f, u) => {
          const hit = policies.filter(missing).filter(inOrg(f));
          hit.forEach((p) => { p.createdBy = u.$set.createdBy; });
          return { modifiedCount: hit.length };
        }),
      },
      Role: { find: jest.fn(() => q([ownerRoleA])) },
      User: { findOne: jest.fn((f) => q(String(f.roleRef) === String(ownerRoleA._id) ? ownerA : null)) },
    };
  };

  test('the repair script is a dry run by default and prints counts only', async () => {
    const m = makeModels();
    const out = await runApprovalCreatedByBackfill({ ...m, apply: false });
    expect(out).toEqual({ apply: false, missing: 3, companies: 2, fixed: 2, noOwner: 1 });
    expect(m.ApprovalPolicy.updateMany).not.toHaveBeenCalled();
    const text = summaryLines(out).join('\n');
    expect(text).toMatch(/DRY RUN/);
    expect(text).not.toMatch(/@|[0-9a-f]{24}/); // no emails, no ids
  });

  test('--apply fills createdBy with the owner, and a second run changes nothing', async () => {
    const m = makeModels();
    const first = await runApprovalCreatedByBackfill({ ...m, apply: true });
    expect(first.fixed).toBe(2);
    expect(m.policies.filter((p) => String(p.organization) === String(m.orgA)).every((p) => p.createdBy)).toBe(true);
    expect(String(m.policies[0].createdBy)).toBe(String(m.ownerA._id));
    const second = await runApprovalCreatedByBackfill({ ...m, apply: true });
    expect(second.fixed).toBe(0);
  });
});

// ─── 7. Competitor-tool keys ─────────────────────────────────────────────────
describe('competitor data provider keys', () => {
  test('a stored key is never sent back: only set / not set and the last 4', () => {
    const out = presentProviderConfig({
      providerName: 'propstack', isEnabled: true,
      credentials: { apiKey: 'sk_live_1234567890ABCD', apiSecret: 'topsecretvalueWXYZ', baseUrl: 'https://api.example.com' },
    });
    expect(out.credentials).toEqual({
      baseUrl: 'https://api.example.com',
      apiKeySet: true, apiKeyLast4: 'ABCD', apiSecretSet: true, apiSecretLast4: 'WXYZ',
    });
    expect(JSON.stringify(out)).not.toMatch(/sk_live|topsecret/);
    expect(presentProviderConfig({ providerName: 'manual' }).credentials).toMatchObject({ apiKeySet: false, apiKeyLast4: null });
    expect(maskSecret('short')).toEqual({ set: true, last4: null });
  });

  test('an update takes only known fields and sets keys one by one', () => {
    const { $set, $unset } = buildProviderUpdate({
      isEnabled: true, organization: 'x', providerName: 'y', configuredBy: 'z',
      credentials: { baseUrl: 'https://b', apiSecret: '' },
    });
    expect($set).toEqual({ isEnabled: true, 'credentials.baseUrl': 'https://b' });
    expect($unset).toEqual({ 'credentials.apiSecret': '' });
  });

  test('the phone app\'s flat "credentials.apiKey" keys are accepted too', () => {
    const { $set, $unset } = buildProviderUpdate({
      'credentials.apiKey': ' k-123456789 ', 'credentials.webhookUrl': '', 'credentials.$where': 'x',
    });
    expect($set).toEqual({ 'credentials.apiKey': 'k-123456789' });
    expect($unset).toEqual({ 'credentials.webhookUrl': '' });
  });

  test('both provider endpoints answer through the masking', () => {
    const src = read('controllers/competitiveAnalysisController.js');
    expect(src).toContain('data: configs.map(presentProviderConfig)');
    expect(src).toContain('data: presentProviderConfig(config)');
    expect(src).not.toMatch(/\.\.\.req\.body,\s*\n\s*configuredBy/);
  });
});

// ─── 8. Project bank details ─────────────────────────────────────────────────
describe('project bank details', () => {
  const project = {
    name: 'Tower A',
    paymentConfiguration: { bankAccountDetails: [{ bankName: 'HDFC', accountNumber: '50100012345678', ifscCode: 'HDFC0000001', accountHolderName: 'ABC Developers' }] },
    primaryBankAccount: { bankName: 'HDFC', accountNumber: '50100012345678' },
  };

  test('finance or project managers see the full account number', () => {
    for (const p of ['project_payments:manage_bank', 'project_payments:update_config', 'payments:verify', 'projects:update']) {
      expect(canSeeBankDetails({ userPermissions: [p] })).toBe(true);
    }
    expect(canSeeBankDetails({ isOwner: true })).toBe(true);
    expect(projectForViewer(project, { userPermissions: ['projects:update'] }).paymentConfiguration.bankAccountDetails[0].accountNumber)
      .toBe('50100012345678');
  });

  test('everyone else sees only the last 4 digits', () => {
    const out = projectForViewer(project, { userPermissions: ['projects:view', 'payments:record'] });
    expect(out.paymentConfiguration.bankAccountDetails[0].accountNumber).toBe('XXXXXXXXXX5678');
    expect(out.paymentConfiguration.bankAccountDetails[0].bankName).toBe('HDFC');
    expect(out.primaryBankAccount.accountNumber).toBe('XXXXXXXXXX5678');
    expect(JSON.stringify(out)).not.toContain('50100012345678');
    expect(project.paymentConfiguration.bankAccountDetails[0].accountNumber).toBe('50100012345678'); // not mutated
    expect(maskAccountNumber('')).toBe('');
  });

  test('the project list and project details both go through it', () => {
    const src = read('controllers/projectController.js');
    expect(src).toContain('data: projects.map((p) => projectForViewer(p, req))');
    expect(src).toContain('...projectForViewer(project, req),');
  });
});

// ─── 9. Plain error answers ──────────────────────────────────────────────────
describe('plain error answers', () => {
  class APIConnectionError extends Error {}
  test('the AI provider or storage being unavailable is a 503 in plain words', () => {
    expect(serviceErrorResponse(new APIConnectionError('Connection error.'))).toEqual({
      status: 503, body: { success: false, message: AI_UNAVAILABLE_MESSAGE, code: 'SERVICE_UNAVAILABLE' },
    });
    const s3 = Object.assign(new Error('getaddrinfo ENOTFOUND bucket.s3.amazonaws.com'), { code: 'ENOTFOUND', $metadata: {} });
    expect(isOutsideServiceError(s3)).toBe(true);
    expect(serviceErrorResponse(s3, { unavailableMessage: STORAGE_UNAVAILABLE_MESSAGE }).body.message).toBe(STORAGE_UNAVAILABLE_MESSAGE);
  });

  test('anything else is a 500 in plain words, and a refusal for people keeps its words', () => {
    const bug = serviceErrorResponse(new TypeError("Cannot read properties of undefined (reading 'x')"));
    expect(bug.status).toBe(500);
    expect(bug.body.message).not.toMatch(/undefined|TypeError/);
    const refusal = Object.assign(new Error('Type a message.'), { statusCode: 400 });
    expect(serviceErrorResponse(refusal)).toEqual({ status: 400, body: { success: false, message: 'Type a message.' } });
  });

  test('the CP assistant, lead insights, competition AI and signing answer through these', () => {
    expect(read('controllers/cpCopilotController.js')).toMatch(/sendServiceError\(res, err/);
    expect(read('controllers/aiController.js')).toMatch(/sendServiceError\(res, err, \{ assumeOutside: true \}/);
    const comp = read('controllers/competitiveAnalysisController.js');
    expect(comp.match(/failure: jobFailureResponse\(err\)/g)).toHaveLength(4);
    expect(comp).not.toMatch(/error: err\.message/);
    expect(read('controllers/esignController.js')).toContain('replyError(res, err, STORAGE_UNAVAILABLE_MESSAGE)');
  });

  test('the error handler never sends a stack in production, and 500s are plain words', () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
      const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
      errorHandler(new Error('boom at db.js:12'), { method: 'GET', originalUrl: '/x' }, res, () => {});
      spy.mockRestore();
      expect(res.statusCode).toBe(500);
      expect(res.body).toEqual({ message: SERVER_FAULT_MESSAGE });
      expect('stack' in res.body).toBe(false);
    } finally { process.env.NODE_ENV = prev; }
    // A vendor error on a 503 set by a controller never shows its text.
    class APIError extends Error {}
    expect(resolveErrorResponse(new APIError('Incorrect API key sk-1'), 503, true).message).not.toMatch(/API key/);
  });
});

// ─── 10. Tasks bulk assign ───────────────────────────────────────────────────
describe('tasks bulk assign', () => {
  test('needs tasks:assign as well as bulk actions', () => {
    const routes = read('routes/taskRoutes.js');
    expect(routes).toMatch(/'\/bulk\/assign',\s*hasPermission\(PERMISSIONS\.TASKS\.BULK_OPERATIONS, PERMISSIONS\.TASKS\.ASSIGN\)/);
  });
});

// ─── 11. Team and company access by permission / level ───────────────────────
describe('team and company access', () => {
  const custom = (level, permissions = []) => ({ role: 'Sales Executive', roleRef: { name: 'Regional Head', level, permissions } });

  test('a company-made head role leads a team (by level or the leadership permission)', () => {
    expect(canViewTeam(custom(3))).toBe(true);
    expect(canViewTeam(custom(7, ['dashboard:leadership']))).toBe(true);
    expect(canViewTeam(custom(5))).toBe(false);
    // Built-in heads still work.
    expect(canViewTeam({ role: 'Finance Head', roleRef: { level: 3, permissions: [] } })).toBe(true);
  });

  test('company performance is gated by permission and level, not by the role name', () => {
    expect(canViewCompany({ roleRef: { isOwnerRole: true, level: 0 } })).toBe(true);
    expect(canViewCompany({ role: 'Business Head', roleRef: { name: 'Chief Executive', level: 1, permissions: ['dashboard:leadership'] } })).toBe(true);
    // A role named "Business Head" without the permission does not get in.
    expect(canViewCompany({ role: 'Business Head', roleRef: { name: 'Business Head', level: 1, permissions: [] } })).toBe(false);
    // Heads do not see the whole company.
    expect(canViewCompany({ role: 'Sales Head', roleRef: { level: 3, permissions: ['dashboard:leadership'] } })).toBe(false);
    expect(isOwnerLevel({ role: 'Sales Executive', roleRef: { level: 1 } })).toBe(true);
  });
});

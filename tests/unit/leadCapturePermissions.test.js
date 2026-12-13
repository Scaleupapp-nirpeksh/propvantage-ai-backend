// tests/unit/leadCapturePermissions.test.js
// Lead sources: the permission strings, who gets them by default, and that
// every signed-in route checks them (the owner always passes).
import { jest, describe, test, expect } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { PERMISSIONS, ALL_PERMISSIONS } from '../../config/permissions.js';
import { DEFAULT_ROLES } from '../../data/defaultRoles.js';

// Sign-in stand-in: the test says which permissions the person has.
jest.unstable_mockModule('../../middleware/authMiddleware.js', () => ({
  protect: (req, res, next) => {
    req.user = { _id: 'u1', organization: 'org1' };
    req.isOwner = req.get('x-owner') === 'yes';
    req.userPermissions = (req.get('x-perms') || '').split(',').filter(Boolean);
    next();
  },
  requireOrgType: () => (req, res, next) => next(),
  // Same rule as the real one: every listed permission, owner always passes.
  hasPermission: (...needed) => (req, res, next) => {
    if (req.isOwner || needed.every((p) => req.userPermissions.includes(p))) return next();
    return res.status(403).json({ message: 'You do not have permission to do this.' });
  },
}));
const ok = (req, res) => res.json({ ok: true });
jest.unstable_mockModule('../../controllers/leadCaptureController.js', () => Object.fromEntries([
  'getSources', 'getChoices', 'putSource', 'postNewAddress', 'getSnippet', 'postTest', 'getActivity', 'getActivityItem',
  'postMakeLead', 'postDismiss', 'postUpload', 'getAdReporting', 'putGoogle', 'postGoogleNewAddress', 'putMeta',
  'deleteMetaKey', 'postMetaTest', 'getAdEvents', 'postRetryEvent',
].map((n) => [n, ok])));

jest.setTimeout(30000); // many requests; slow when the whole suite runs at once
const { default: router } = await import('../../routes/leadCaptureRoutes.js');
const app = express();
app.use(express.json());
app.use('/api/lead-capture', router);

const VIEW = 'lead_sources:view';
const MANAGE = 'lead_sources:manage';

describe('permission strings', () => {
  test('are in the catalog', () => {
    expect(PERMISSIONS.LEAD_SOURCES).toEqual({ VIEW, MANAGE });
    expect(ALL_PERMISSIONS).toEqual(expect.arrayContaining([VIEW, MANAGE]));
  });

  const perms = (name) => DEFAULT_ROLES.find((r) => r.name === name).permissions;
  test.each(['Organization Owner', 'Business Head', 'Project Director', 'Sales Head', 'Marketing Head'])('%s can set up lead sources', (role) => {
    expect(perms(role)).toEqual(expect.arrayContaining([VIEW, MANAGE]));
  });
  test('Sales Manager sees what arrived but cannot change the set-up', () => {
    expect(perms('Sales Manager')).toContain(VIEW);
    expect(perms('Sales Manager')).not.toContain(MANAGE);
  });
  test.each(['Finance Head', 'Finance Manager', 'Sales Executive'])('%s has no lead sources permission', (role) => {
    expect(perms(role)).not.toContain(VIEW);
    expect(perms(role)).not.toContain(MANAGE);
  });
});

describe('every route checks its permission', () => {
  const routes = [
    ['get', '/sources', [VIEW]],
    ['get', '/choices', [VIEW]],
    ['get', '/sources/website/snippet', [VIEW]],
    ['put', '/sources/website', [MANAGE]],
    ['post', '/sources/website/new-address', [MANAGE]],
    ['post', '/sources/website/test', [MANAGE]],
    ['get', '/activity', [VIEW]],
    ['get', '/activity/abc', [VIEW]],
    ['post', '/activity/abc/make-lead', [VIEW, 'leads:create']],
    ['post', '/activity/abc/dismiss', [VIEW, 'leads:create']],
    ['post', '/upload', [MANAGE]],
    ['get', '/ad-reporting', [MANAGE]],
    ['put', '/ad-reporting/google', [MANAGE]],
    ['post', '/ad-reporting/google/new-address', [MANAGE]],
    ['put', '/ad-reporting/meta', [MANAGE]],
    ['delete', '/ad-reporting/meta/key', [MANAGE]],
    ['post', '/ad-reporting/meta/test', [MANAGE]],
    ['get', '/ad-reporting/events', [MANAGE]],
    ['post', '/ad-reporting/events/abc/retry', [MANAGE]],
  ];

  test.each(routes)('%s %s', async (method, path, needed) => {
    const url = `/api/lead-capture${path}`;
    const none = await request(app)[method](url).set('x-perms', 'leads:view');
    expect(none.status).toBe(403);
    if (needed.length > 1) {
      const partial = await request(app)[method](url).set('x-perms', needed[0]);
      expect(partial.status).toBe(403);
    }
    const allowed = await request(app)[method](url).set('x-perms', needed.join(','));
    expect(allowed.status).toBe(200);
    const owner = await request(app)[method](url).set('x-owner', 'yes');
    expect(owner.status).toBe(200);
  });

  test('a person who may only look cannot change the set-up', async () => {
    const r = await request(app).put('/api/lead-capture/sources/website').set('x-perms', VIEW).send({ enabled: false });
    expect(r.status).toBe(403);
  });
});

// tests/unit/esignPermissions.test.js
// Who may send documents for signing and who may connect a provider account,
// and that every route checks it.
import fs from 'fs';
import path from 'path';
import { describe, test, expect } from '@jest/globals';
import { PERMISSIONS, ALL_PERMISSIONS, ALL_CP_PERMISSIONS, findInvalidPermissions } from '../../config/permissions.js';
import { DEFAULT_ROLES } from '../../data/defaultRoles.js';

const role = (name) => DEFAULT_ROLES.find((r) => r.name === name);
const read = (p) => fs.readFileSync(path.resolve(process.cwd(), p), 'utf8');

describe('Sign documents permissions', () => {
  test('are in the catalog and can be saved on roles', () => {
    expect(PERMISSIONS.ESIGN).toEqual({ SEND: 'esign:send', MANAGE_PROVIDER: 'esign:manage_provider' });
    expect(ALL_PERMISSIONS).toEqual(expect.arrayContaining(['esign:send', 'esign:manage_provider']));
    expect(findInvalidPermissions(['esign:send', 'esign:manage_provider'])).toEqual([]);
  });

  test.each(['Organization Owner', 'Business Head', 'Sales Head', 'Sales Manager', 'Finance Head', 'Finance Manager'])(
    '%s can send documents for signing', (name) => {
      expect(role(name).permissions).toContain('esign:send');
    }
  );

  test.each(['Project Director', 'Marketing Head', 'Sales Executive'])('%s cannot send by default', (name) => {
    expect(role(name).permissions).not.toContain('esign:send');
  });

  test('only the owner connects the provider account', () => {
    for (const r of DEFAULT_ROLES) {
      expect(r.permissions.includes('esign:manage_provider')).toBe(r.name === 'Organization Owner');
    }
  });

  test('a channel partner owner can send their own documents', () => {
    expect(ALL_CP_PERMISSIONS).toContain('esign:send');
    expect(ALL_CP_PERMISSIONS).not.toContain('esign:manage_provider');
  });
});

describe('every route checks a permission or a private link', () => {
  const routes = read('routes/esignRoutes.js');

  test('all signed-in routes sit behind protect', () => {
    const protectAt = routes.indexOf('router.use(protect)');
    expect(protectAt).toBeGreaterThan(0);
    const firstRoute = routes.search(/router\.(get|post|put|delete)\(/);
    expect(firstRoute).toBeGreaterThan(protectAt);
  });

  test('sending routes need esign:send and provider routes need esign:manage_provider', () => {
    const lines = routes.split('\n').filter((l) => /^router\.(get|post|put|delete)\(/.test(l));
    expect(lines.length).toBeGreaterThan(15);
    for (const line of lines) {
      if (line.includes("'/verify'")) continue; // any signed-in person may check a file
      if (line.includes("'/provider")) expect(line).toMatch(/,\s*manage,/);
      else expect(line).toMatch(/,\s*send,/);
    }
  });

  test('public routes are rate-limited and size-capped', () => {
    const pub = read('routes/esignPublicRoutes.js');
    for (const line of pub.split('\n').filter((l) => /^router\.(get|post)\(/.test(l))) {
      expect(line).toMatch(/Limiter/);
      if (line.startsWith('router.post')) expect(line).toMatch(/capBody\(/);
    }
    expect(read('routes/esignCallbackRoutes.js')).toMatch(/callbackLimiter/);
  });

  test('server mounts the update address before the JSON parser', () => {
    const server = read('server.js');
    const cb = server.indexOf("app.use('/api/public/esign/callback'");
    const json = server.indexOf("app.use(express.json(");
    expect(cb).toBeGreaterThan(0);
    expect(cb).toBeLessThan(json);
    expect(server).toMatch(/app\.use\('\/api\/esign', esignRoutes\)/);
    expect(server).toMatch(/app\.use\('\/api\/public\/esign', esignPublicRoutes\)/);
  });
});

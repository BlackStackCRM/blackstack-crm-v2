/**
 * PHASE 1M — Billing/Storage authorization uses ONLY Supabase-backed JWT claims.
 *
 * Proves the subscription middleware and the storage platform guard derive the
 * role/company from the validated claims and never read local account tables to
 * authorize. Local `subscriptions` rows are business data, not authorization.
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'node:fs';

const require_ = createRequire(import.meta.url);
const path = require_('node:path');
const { fileURLToPath } = require_('node:url');
const { createCheckSubscriptionStatus } = require_('../server/middleware/subscription');

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}

describe('subscription middleware (claim-only authorization)', () => {
  it('platform claim bypasses without any local DB read', () => {
    let dbRead = false;
    const check = createCheckSubscriptionStatus(() => { dbRead = true; throw new Error('local db read'); });
    let nextCalled = false;
    const req = { user: { hierarchyRole: 'platform', companyId: 'c1' }, method: 'GET', path: '' };
    check(req, mockRes(), () => { nextCalled = true; });
    expect(nextCalled).toBe(true);
    expect(dbRead).toBe(false);
  });

  it('a token WITHOUT claims is rejected (fail closed) before any DB read', () => {
    let dbRead = false;
    const check = createCheckSubscriptionStatus(() => { dbRead = true; throw new Error('local db read'); });
    const res = mockRes();
    let nextCalled = false;
    const req = { user: { userId: 'u1' }, method: 'GET', path: '' };
    check(req, res, () => { nextCalled = true; });
    expect(nextCalled).toBe(false);
    expect(res.statusCode).toBe(403);
    expect(dbRead).toBe(false);
  });
});

describe('storage router (claim-only platform guard)', () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'routes', 'storage.js'), 'utf8');

  it('does not import or use the local resolveCaller fallback', () => {
    expect(src).not.toMatch(/resolveCaller/);
  });

  it('derives the platform role from the validated claim', () => {
    expect(src).toMatch(/req\.user\s*&&\s*req\.user\.hierarchyRole/);
    expect(src).toMatch(/role\s*!==\s*'platform'/);
  });
});
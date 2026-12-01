/**
 * AGENCY ADMINISTRATOR ASSIGNMENT — Phase 2.9.6 tests
 *
 * Covers the Assign Agency Administrator failure (generic 500) and the minimal
 * fix:
 *   1. successful assignment
 *   2. invalid email
 *   3. duplicate administrator
 *   4. unauthorized caller
 *   5. RLS rejection (cloud lookup hidden -> NOT_FOUND)
 *   6. Supabase Auth failure (safe pass-through)
 *   7. database mapping failure (AGENCY_LOOKUP_FAILED)
 *   8. partial failure and retry (no partial state)
 *   9. correct agency association
 *  10. successful administrator login
 *
 * Every database is disposable (createDisposableDb); no production data is read
 * or written and no Supabase/Auth call is made.
 */

const path = require('node:path');
const { createDisposableDb } = require('../scripts/assert-disposable-db');

const { dbPath: DB_PATH } = createDisposableDb({
  suite: 'agency-admin-cloud.test.js',
  source: process.env.DB_PATH || path.join(__dirname, '../data/blackstack-crm.db'),
});
process.env.DB_PATH = DB_PATH;

const { DatabaseSync } = require('node:sqlite');
const { AgencyService } = require('../server/services/agency.service');
const { getConn } = require('../server/utils/db');
const { localIdToCloudUuid } = require('../server/services/supabase.service');
const { resolveCloudAgencyId, translateProvisionError, isUuid } = require('../server/services/agency-admin-cloud');
const { PasswordService } = require('../server/auth/password');
const { hasMotherCompanyPermission } = require('../server/middleware/motherCompany');
const { AppError } = require('../server/utils/errors');

const db = getConn();
const svc = new AgencyService(db);
const ACTOR = { id: 'admin', companyId: 'default', role: 'ADMIN' };
const PROVIDER = 'default';

function makeAgency(code, name) {
  const id = `agy_test_${code}`;
  const companyId = `company_test_${code}`;
  db.run('INSERT OR IGNORE INTO companies (id, name, status) VALUES (?,?,?)', [companyId, name, 'ACTIVE']);
  db.run(
    `INSERT OR IGNORE INTO agencies (id, company_id, provider_company_id, agency_code, name, status, is_active)
     VALUES (?,?,?,?,?,?,?)`,
    [id, companyId, PROVIDER, code, name, 'ACTIVE', 1],
  );
  return { id, companyId, code, name };
}

const A = makeAgency('AGY-TST00001', 'Alpha Test');
const B = makeAgency('AGY-TST00002', 'Beta Test');
let betaRow = null;

describe('cloud id mapping', () => {
  test('1. local-only agency id maps to a deterministic cloud UUID', () => {
    const cloudId = resolveCloudAgencyId({ id: A.id }, A.id);
    expect(isUuid(cloudId)).toBe(true);
    expect(cloudId).toBe(localIdToCloudUuid(A.id));
    expect(resolveCloudAgencyId({ id: A.id }, A.id)).toBe(cloudId);
  });

  test('cloud agency keeps its own UUID id', () => {
    const uuid = '11111111-2222-4333-8444-555555555555';
    expect(resolveCloudAgencyId({ id: uuid }, A.id)).toBe(uuid);
  });
});

describe('provision error translation', () => {
  test('5. RLS rejection (NOT_FOUND) -> safe 409 AGENCY_NOT_IN_CLOUD', () => {
    const out = translateProvisionError(new AppError('Agency not found.', 'NOT_FOUND', 404));
    expect(out).toBeInstanceOf(AppError);
    expect(out.code).toBe('AGENCY_NOT_IN_CLOUD');
    expect(out.status).toBe(409);
    expect(out.message).toMatch(/not been synced to the cloud/i);
  });

  test('7. database mapping failure -> safe 502 SUPABASE_AGENCY_LOOKUP_FAILED', () => {
    const out = translateProvisionError(new AppError('Could not verify the agency.', 'AGENCY_LOOKUP_FAILED', 502));
    expect(out.code).toBe('SUPABASE_AGENCY_LOOKUP_FAILED');
    expect(out.status).toBe(502);
  });

  test('6. Supabase Auth failure passes through unchanged', () => {
    const err = new AppError('Could not create the Supabase Auth account.', 'SUPABASE_AUTH_CREATE_FAILED', 502);
    expect(translateProvisionError(err)).toBe(err);
  });

  test('unknown errors pass through unchanged', () => {
    const err = new Error('boom');
    expect(translateProvisionError(err)).toBe(err);
  });
});

describe('administrator assignment', () => {
  test('1. successful assignment creates exactly one link', async () => {
    const row = await svc.assignAdministrator(A.id, {
      email: 'alpha@example.com', fullName: 'Alpha Admin', password: 'AlphaPassw0rd!',
      actor: ACTOR, providerCompanyId: PROVIDER, req: { headers: {} },
      agency: null, supabaseUserId: '00000000-0000-4000-8000-000000000001',
    });
    expect(row.email).toBe('alpha@example.com');
    expect(db.get('SELECT COUNT(*) c FROM agency_administrators WHERE user_id=?', [row.user_id]).c).toBe(1);
  });

  test('2. invalid email is rejected', async () => {
    await expect(svc.assignAdministrator(A.id, {
      email: 'not-an-email', fullName: 'X', password: 'ValidPassw0rd!',
      actor: ACTOR, providerCompanyId: PROVIDER, req: { headers: {} }, agency: null,
    })).rejects.toThrow(/valid administrator email/i);
  });

  test('3. duplicate administrator is refused with no second link', async () => {
    const before = db.get('SELECT COUNT(*) c FROM agency_administrators').c;
    await expect(svc.assignAdministrator(A.id, {
      email: 'alpha@example.com', fullName: 'Alpha Admin', password: 'AnotherPassw0rd!',
      actor: ACTOR, providerCompanyId: PROVIDER, req: { headers: {} }, agency: null,
    })).rejects.toThrow(/already an administrator/i);
    expect(db.get('SELECT COUNT(*) c FROM agency_administrators').c).toBe(before);
  });

  test('4. unauthorized caller lacks the Mother Company permission', () => {
    const plainUser = { id: 'u1', role: 'USER', permissions: ['contacts.view'] };
    expect(hasMotherCompanyPermission(plainUser, 'mother_company.agencies.admins.manage')).toBe(false);
    const mcUser = { id: 'a', role: 'ADMIN', permissions: ['mother_company.agencies.admins.manage'] };
    expect(hasMotherCompanyPermission(mcUser, 'mother_company.agencies.admins.manage')).toBe(true);
  });

  test('8. partial failure then retry leaves no partial state', async () => {
    const before = db.get('SELECT COUNT(*) c FROM agency_administrators').c;
    const original = PasswordService.hash;
    let failed = false;
    PasswordService.hash = async () => { if (!failed) { failed = true; throw new Error('simulated hash failure'); } return original('RetryPassw0rd!'); };
    try {
      await expect(svc.assignAdministrator(B.id, {
        email: 'beta@example.com', fullName: 'Beta Admin', password: 'RetryPassw0rd!',
        actor: ACTOR, providerCompanyId: PROVIDER, req: { headers: {} }, agency: null,
      })).rejects.toThrow(/simulated hash failure/);
      expect(db.get('SELECT COUNT(*) c FROM agency_administrators').c).toBe(before);
      const row = await svc.assignAdministrator(B.id, {
        email: 'beta@example.com', fullName: 'Beta Admin', password: 'RetryPassw0rd!',
        actor: ACTOR, providerCompanyId: PROVIDER, req: { headers: {} }, agency: null,
        supabaseUserId: '00000000-0000-4000-8000-000000000002',
      });
      expect(row.email).toBe('beta@example.com');
      expect(db.get('SELECT COUNT(*) c FROM agency_administrators').c).toBe(before + 1);
      betaRow = row;
    } finally {
      PasswordService.hash = original;
    }
  });

  test('9. the link is associated with the correct agency', () => {
    const link = db.get('SELECT agency_id FROM agency_administrators WHERE user_id = ?', [betaRow.user_id]);
    expect(link.agency_id).toBe(B.id);
  });

  test('10. the assigned administrator can authenticate with the password', async () => {
    const row = db.get('SELECT password_hash FROM users WHERE email = ?', ['beta@example.com']);
    await expect(PasswordService.verify('RetryPassw0rd!', row.password_hash)).resolves.toBe(true);
    await expect(PasswordService.verify('WrongPassword1!', row.password_hash)).resolves.toBe(false);
  });
});
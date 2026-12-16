import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(__dirname, '..', p), 'utf8');

const mig106 = read('supabase/migrations/106_agency_administrators_rls.sql');
const mig107 = read('supabase/migrations/107_agency_users_rls_corrected.sql');
const sync = read('server/services/cloudToLocalSync.service.js');
const idx = read('supabase/functions/mc-crud/index.ts');

describe('Phase 2.18 B — agency_administrators RLS closure (migration 106)', () => {
  it('enables RLS on agency_administrators', () => {
    expect(mig106).toMatch(/ALTER TABLE public\.agency_administrators ENABLE ROW LEVEL SECURITY/);
  });

  it('scopes reads to the caller subtree via visible_agency_ids()', () => {
    expect(mig106).toMatch(/FOR SELECT TO authenticated/);
    expect(mig106).toMatch(/agency_id IN \(SELECT visible_agency_ids\(\)\)/);
  });

  it('denies client writes', () => {
    expect(mig106).toMatch(/agency_admins_no_client_insert/);
    expect(mig106).toMatch(/agency_admins_no_client_update/);
    expect(mig106).toMatch(/agency_admins_no_client_delete/);
  });

  it('creates NO policy for anon (no anonymous administrator reads)', () => {
    expect(mig106).not.toMatch(/TO anon/);
    expect(mig106).not.toMatch(/TO PUBLIC/);
  });

  it('is idempotent (drop before create)', () => {
    expect(mig106).toMatch(/DROP POLICY IF EXISTS "agency_admins_subtree_read"/);
  });
});

describe('Phase 2.18 C — agency_users / agency_role_assignments (migration 107)', () => {
  it('enables RLS on both tables', () => {
    expect(mig107).toMatch(/ALTER TABLE public\.agency_users ENABLE ROW LEVEL SECURITY/);
    expect(mig107).toMatch(/ALTER TABLE public\.agency_role_assignments ENABLE ROW LEVEL SECURITY/);
  });

  it('uses the subtree helper (not own-agency only)', () => {
    expect(mig107).toMatch(/visible_agency_ids\(\)::text/);
    expect(mig107).not.toMatch(/agency_id = current_agency_id\(\)::text/);
  });

  it('creates NO policy for anon', () => {
    expect(mig107).not.toMatch(/TO anon/);
    expect(mig107).not.toMatch(/TO PUBLIC/);
  });

  it('does not depend on migration 106', () => {
    expect(mig107).not.toMatch(/mother_company_admins/);
  });
});

describe('Phase 2.18 B — anonymous access path removed', () => {
  it('cloudToLocalSync no longer queries agency_administrators', () => {
    expect(sync).not.toMatch(/from\('agency_administrators'\)/);
  });

  it('the removal is explicit and fail-closed', () => {
    // Phase 1P-J: cloudToLocalSync no longer mirrors local account tables —
    // Supabase is the sole authority and local hierarchy writes are removed.
    expect(sync).not.toMatch(/\.from\('agency_administrators'\)/);
    expect(sync).toMatch(/NO LONGER MIRRORED|NO LOCAL MIRROR WRITES/);
  });
});

describe('Phase 2.18 A — index.ts never trusts a client provider', () => {
  it('does not read providerCompanyId from the payload', () => {
    expect(idx).not.toMatch(/p\.providerCompanyId/);
  });

  it('forces the provider from the allow-list scope', () => {
    expect(idx).toMatch(/planAction\(scope/);
  });
});
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import bootstrap from '../scripts/bootstrap-mother-company';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, '..');

const readRepoFile = (rel) => readFileSync(join(repoRoot, rel), 'utf8');

const REAL_PROVIDER = 'company_mc_blackstack';
const E2E_PROVIDER = 'e2e-provider-20261130231111';

describe('Phase 2.23M B4 — provider sentinel static guard', () => {
  it('exposes the sentinel set and the resolver for static assertions', () => {
    expect(typeof bootstrap.isLegacyProviderId).toBe('function');
    expect(typeof bootstrap.resolveProviderCompanyId).toBe('function');
  });

  it('never falls back to the legacy default sentinel', () => {
    expect(bootstrap.resolveProviderCompanyId({})).toBeNull();
    expect(bootstrap.resolveProviderCompanyId({ BOOTSTRAP_MC_COMPANY_ID: '' })).toBeNull();
    expect(bootstrap.resolveProviderCompanyId({ BOOTSTRAP_MC_COMPANY_ID: '   ' })).toBeNull();
    expect(bootstrap.resolveProviderCompanyId({ BOOTSTRAP_MC_COMPANY_ID: 'default' })).toBeNull();
    expect(bootstrap.resolveProviderCompanyId({ BOOTSTRAP_MC_COMPANY_ID: ' DEFAULT ' })).toBeNull();
  });

  it('rejects every legacy sentinel spelling', () => {
    for (const value of ['', 'default', 'null', 'undefined', ' Default ', 'NULL']) {
      expect(bootstrap.isLegacyProviderId(value)).toBe(true);
    }
  });

  it('accepts a real provider id and trims surrounding whitespace', () => {
    expect(bootstrap.isLegacyProviderId(REAL_PROVIDER)).toBe(false);
    expect(bootstrap.resolveProviderCompanyId({ BOOTSTRAP_MC_COMPANY_ID: ` ${REAL_PROVIDER} ` })).toBe(
      REAL_PROVIDER,
    );
  });

  it('rejects E2E provider ids (exact prefix)', () => {
    expect(bootstrap.isLegacyProviderId(E2E_PROVIDER)).toBe(true);
    expect(bootstrap.resolveProviderCompanyId({ BOOTSTRAP_MC_COMPANY_ID: E2E_PROVIDER })).toBeNull();
  });

  it('rejects E2E provider ids with leading/trailing whitespace', () => {
    expect(bootstrap.isLegacyProviderId(`  ${E2E_PROVIDER}  `)).toBe(true);
    expect(bootstrap.resolveProviderCompanyId({ BOOTSTRAP_MC_COMPANY_ID: `\t${E2E_PROVIDER}\n` })).toBeNull();
  });

  it('rejects E2E provider ids regardless of casing', () => {
    for (const variant of ['E2E-PROVIDER-20261130231111', 'E2e-Provider-20261130231111', 'e2E-PROVIDER-x']) {
      expect(bootstrap.isLegacyProviderId(variant)).toBe(true);
    }
    expect(
      bootstrap.resolveProviderCompanyId({ BOOTSTRAP_MC_COMPANY_ID: 'E2E-PROVIDER-20261130231111' }),
    ).toBeNull();
  });

  it('preserves valid non-E2E provider ids', () => {
    for (const id of [REAL_PROVIDER, 'company_mc_other', 'e2e-providerx']) {
      expect(bootstrap.isLegacyProviderId(id)).toBe(false);
      expect(bootstrap.resolveProviderCompanyId({ BOOTSTRAP_MC_COMPANY_ID: id })).toBe(id);
    }
  });

  it('rejects missing and whitespace-only configuration', () => {
    expect(bootstrap.resolveProviderCompanyId({ BOOTSTRAP_MC_COMPANY_ID: undefined })).toBeNull();
    expect(bootstrap.resolveProviderCompanyId({ BOOTSTRAP_MC_COMPANY_ID: '   ' })).toBeNull();
    expect(bootstrap.isLegacyProviderId(undefined)).toBe(true);
    expect(bootstrap.isLegacyProviderId(null)).toBe(true);
  });

  it('keeps the provider identity and the local tenant anchor distinct in source', () => {
    const src = readRepoFile('scripts/bootstrap-mother-company.js');
    expect(src).toContain("const LEGACY_PROVIDER_IDS = new Set(['', 'default', 'null', 'undefined']);");
    expect(src).toContain('BOOTSTRAP_MC_COMPANY_ID');
    expect(src).toContain('LOCAL FK anchor');
    expect(src).toContain('providerCompanyId');
  });
});

describe('Phase 2.23M B4 — local tenant anchor must remain unchanged', () => {
  it('motherCompanyBootstrap.js still anchors the canonical mirror row on default', () => {
    const src = readRepoFile('server/database/motherCompanyBootstrap.js');
    expect(src).toContain("companyId: 'default'");
    expect(src).toContain("id: 'admin'");
  });

  it('seed.js still defaults the bootstrap company id to default', () => {
    const src = readRepoFile('server/database/seed.js');
    expect(src).toContain("process.env.BOOTSTRAP_COMPANY_ID || 'default'");
  });

  it('repositories still default to the local tenant anchor', () => {
    const repos = [
      'server/repositories/activity.repository.js',
      'server/repositories/audit.repository.js',
      'server/repositories/accounting-audit.repository.js',
      'server/repositories/accounting-base.repository.js',
    ];
    for (const rel of repos) {
      expect(readRepoFile(rel)).toContain("|| 'default'");
    }
  });

  it('does not refactor the 86 local migrations', () => {
    const dir = join(repoRoot, 'server/database/migrations');
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql'));
    expect(files.length).toBe(86);
    expect(files.some((f) => f.startsWith('102_'))).toBe(true);
    expect(files.some((f) => f.startsWith('103_'))).toBe(false);
  });

  it('keeps the Supabase provider migration out of the local chain', () => {
    const dir = join(repoRoot, 'server/database/migrations');
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql'));
    expect(files.some((f) => f.includes('mother_company_admins'))).toBe(false);
    expect(files.some((f) => f.includes('provider_company'))).toBe(false);
  });
});
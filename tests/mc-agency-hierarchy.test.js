import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AgencyService } from '../server/services/agency.service.js';
import { filterAgenciesForList } from '../server/utils/agencyListFilter.js';

const SAVED_URL = process.env.SUPABASE_URL;
const SAVED_KEY = process.env.SUPABASE_ANON_KEY;

function useTestEnv() {
  process.env.SUPABASE_URL = 'https://unit-test.invalid';
  process.env.SUPABASE_ANON_KEY = 'unit-test-public-key';
}
function restoreEnv() {
  if (SAVED_URL === undefined) delete process.env.SUPABASE_URL;
  else process.env.SUPABASE_URL = SAVED_URL;
  if (SAVED_KEY === undefined) delete process.env.SUPABASE_ANON_KEY;
  else process.env.SUPABASE_ANON_KEY = SAVED_KEY;
}

/**
 * Minimal Supabase chain mock. Honors the `is parent_agency_id null` filter so
 * stats assertions prove the root-only filter is actually applied (if the code
 * forgot it, the sub-agency row would be counted and the test would fail).
 */
function createMock(tables) {
  const queries = [];
  const from = (table) => {
    const rows = (tables[table] || []).slice();
    const q = {
      columns: null,
      options: null,
      filters: [],
      select(columns, options) { q.columns = columns; q.options = options; return q; },
      eq(col, val) { q.filters.push(['eq', col, val]); return q; },
      is(col, val) { q.filters.push(['is', col, val]); return q; },
      or(v) { q.filters.push(['or', v]); return q; },
      order() { return q; },
      range() { return q; },
      limit(v) { q.limitValue = v; return q; },
      then(resolve) {
        queries.push(q);
        if (q.options && q.options.count === 'exact') {
          return resolve({ count: rows.length, data: null, error: null });
        }
        let data = rows.slice();
        const parentIsNull = q.filters.some(([op, col, val]) => op === 'is' && col === 'parent_agency_id' && val === null);
        if (parentIsNull) data = data.filter((r) => !r.parent_agency_id);
        return resolve({ count: null, data, error: null });
      },
    };
    return q;
  };
  return { from, queries };
}

describe('MC agency hierarchy uses parent_agency_id (not SUB- prefix)', () => {
  beforeEach(useTestEnv);
  afterEach(restoreEnv);

  it('listFromSupabase selects parent_agency_id and returns root/sub rows with it intact', async () => {
    const rows = [
      { id: 'r1', agency_code: 'AGY-ROOT', name: 'Root', parent_agency_id: null },
      { id: 's1', agency_code: 'AGY-SUB', name: 'Sub', parent_agency_id: 'r1' },
    ];
    const client = createMock({ agencies: rows });
    const result = await new AgencyService(null).listFromSupabase({ providerCompanyId: 'default', client });

    const dataQuery = client.queries.find((q) => !(q.options && q.options.count === 'exact'));
    expect(dataQuery).toBeDefined();
    expect(dataQuery.columns).toContain('parent_agency_id');
    expect(result.total).toBe(2);
    expect(result.agencies).toHaveLength(2);
    const root = result.agencies.find((a) => a.id === 'r1');
    expect(root.parent_agency_id).toBeNull();
    const sub = result.agencies.find((a) => a.id === 's1');
    expect(sub.parent_agency_id).toBe('r1');
  });

  it('statsFromSupabase counts roots only and filters parent_agency_id IS NULL', async () => {
    const rows = [
      { id: 'r1', status: 'ACTIVE', parent_agency_id: null },
      { id: 'r2', status: 'PENDING', parent_agency_id: null },
      { id: 's1', status: 'ACTIVE', parent_agency_id: 'r1' },
    ];
    const client = createMock({ agencies: rows, agency_administrators: [] });
    const stats = await new AgencyService(null).statsFromSupabase('default', client);

    const statsQuery = client.queries.find((q) => q.columns === 'status');
    expect(statsQuery).toBeDefined();
    expect(statsQuery.filters).toContainEqual(['is', 'parent_agency_id', null]);
    expect(stats.totalAgencies).toBe(2);
    expect(stats.activeAgencies).toBe(1);
    expect(stats.pendingAgencies).toBe(1);
  });

  it('filterAgenciesForList returns roots only by default and all with includeSubagencies', () => {
    const agencies = [
      { id: 'r1', parent_agency_id: null },
      { id: 's1', parent_agency_id: 'r1' },
    ];
    expect(filterAgenciesForList(agencies, false).map((a) => a.id)).toEqual(['r1']);
    expect(filterAgenciesForList(agencies, true).map((a) => a.id)).toEqual(['r1', 's1']);
    expect(filterAgenciesForList(agencies, undefined).map((a) => a.id)).toEqual(['r1']);
    expect(filterAgenciesForList(agencies, 'true').map((a) => a.id)).toEqual(['r1', 's1']);
    expect(filterAgenciesForList(agencies, 'false').map((a) => a.id)).toEqual(['r1']);
    expect(filterAgenciesForList(null, false)).toEqual([]);
  });
});
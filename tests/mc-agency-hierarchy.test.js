/**
 * MC AGENCY HIERARCHY — canonical relationship structure (MASTER MISSION fix)
 *
 * The previous version of this file pinned the OLD architecture: a
 * `parent_agency_id` column on `agencies` and a `filterAgenciesForList()`
 * helper. Both are gone:
 *
 *   - `agencies.parent_agency_id` does NOT exist in production (migration 120
 *     is fresh-supabase-only and must never be applied there). The hierarchy is
 *     tracked in `agency_parent_relationships` (migration 007).
 *   - `listFromSupabase()` / `statsFromSupabase()` now fetch the parent map
 *     from `agency_parent_relationships` and derive root/child in memory
 *     (agency.service.js:474-541, 754-796). `filterAgenciesForList` was
 *     removed with the retired local-mirror list path.
 *
 * These tests pin the CURRENT architecture: hierarchy comes from the
 * relationship table, sub-agencies are excluded from root counts, and the
 * merged rows expose `parent_agency_id` (derived) for the UI.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AgencyService } from '../server/services/agency.service.js';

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
 * Minimal Supabase chain mock. Serves `agencies`, `agency_parent_relationships`
 * and `agency_administrators` rows; records each query so assertions can prove
 * the relationship table was actually consulted.
 */
function createMock(tables) {
  const queries = [];
  const from = (table) => {
    const rows = (tables[table] || []).slice();
    const q = {
      columns: null,
      options: null,
      filters: [],
      table,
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
        return resolve({ count: null, data: rows, error: null });
      },
    };
    return q;
  };
  return { from, queries };
}

describe('MC agency hierarchy uses agency_parent_relationships (canonical)', () => {
  beforeEach(useTestEnv);
  afterEach(restoreEnv);

  it('listFromSupabase derives parent_agency_id from agency_parent_relationships', async () => {
    const client = createMock({
      agencies: [
        { id: 'r1', agency_code: 'AGY-ROOT', name: 'Root', parent_agency_id: undefined },
        { id: 's1', agency_code: 'AGY-SUB', name: 'Sub', parent_agency_id: undefined },
      ],
      // canonical hierarchy: s1 is a child of r1
      agency_parent_relationships: [
        { child_agency_id: 's1', parent_agency_id: 'r1' },
      ],
    });
    const result = await new AgencyService(null).listFromSupabase({ providerCompanyId: 'default', client });

    // The relationship table MUST have been queried — never a parent column.
    expect(client.queries.some((q) => q.table === 'agency_parent_relationships')).toBe(true);
    expect(result.total).toBe(2);
    expect(result.agencies).toHaveLength(2);
    const root = result.agencies.find((a) => a.id === 'r1');
    const sub = result.agencies.find((a) => a.id === 's1');
    expect(root.parent_agency_id).toBeNull();      // derived: no relationship row
    expect(sub.parent_agency_id).toBe('r1');       // derived: relationship row
  });

  it('statsFromSupabase counts ROOT Distribution Agencies only (sub-agencies excluded via relationships)', async () => {
    const client = createMock({
      agencies: [
        { id: 'r1', status: 'ACTIVE' },
        { id: 'r2', status: 'PENDING' },
        { id: 's1', status: 'ACTIVE' },   // sub-agency of r1 — must NOT count
      ],
      agency_parent_relationships: [
        { child_agency_id: 's1', parent_agency_id: 'r1' },
      ],
      agency_administrators: [],
    });
    const stats = await new AgencyService(null).statsFromSupabase('default', client);

    expect(client.queries.some((q) => q.table === 'agency_parent_relationships')).toBe(true);
    expect(stats.totalAgencies).toBe(2);   // r1 + r2 only
    expect(stats.activeAgencies).toBe(1);  // r1 (s1's ACTIVE does not leak in)
    expect(stats.pendingAgencies).toBe(1); // r2
  });

  it('statsFromSupabase counts a flat hierarchy (no relationships) as all roots', async () => {
    const client = createMock({
      agencies: [
        { id: 'a', status: 'ACTIVE' },
        { id: 'b', status: 'TERMINATED' },
      ],
      agency_parent_relationships: [],
      agency_administrators: [],
    });
    const stats = await new AgencyService(null).statsFromSupabase('default', client);
    expect(stats.totalAgencies).toBe(2);
    expect(stats.activeAgencies).toBe(1);
  });
});

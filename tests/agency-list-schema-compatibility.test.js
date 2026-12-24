import { describe, expect, it } from 'vitest';
import { AgencyService } from '../server/services/agency.service.js';

function missingArchivedAtClient() {
  const queries = [];
  let agenciesRetried = false;

  return {
    queries,
    from(table) {
      // The hierarchy map is read from agency_parent_relationships (migration
      // 007) before the agencies rows, so the mock must support that table.
      if (table === 'agency_parent_relationships') {
        return { select: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) };
      }
      expect(table).toBe('agencies');
      return {
        select(columns, options) {
          const query = {
            columns,
            options,
            filters: [],
            eq(column, value) { this.filters.push(['eq', column, value]); return this; },
            is(column, value) { this.filters.push(['is', column, value]); return this; },
            or(value) { this.filters.push(['or', value]); return this; },
            order() { return this; },
            range() { return this; },
            limit(value) { this.limitValue = value; return this; },
            then(resolve, reject) {
              queries.push(this);
              const hasArchivedFilter = this.filters.some(([, column]) => column === 'archived_at');
              let result;
              if (hasArchivedFilter && !agenciesRetried) {
                agenciesRetried = true;
                result = { data: null, error: { code: '42703', message: 'column agencies.archived_at does not exist' } };
              } else {
                result = {
                  count: null,
                  data: [{ id: 'agency-e2e', agency_code: 'AGY-E2E', name: 'Test agency' }],
                  error: null,
                };
              }
              return Promise.resolve(result).then(resolve, reject);
            },
          };
          return query;
        },
      };
    },
  };
}

describe('Mother Company agency list schema compatibility', () => {
  it('retries the agencies query when archived_at is missing from PostgREST schema cache', async () => {
    const savedUrl = process.env.SUPABASE_URL;
    const savedAnonKey = process.env.SUPABASE_ANON_KEY;
    process.env.SUPABASE_URL = 'https://unit-test.invalid';
    process.env.SUPABASE_ANON_KEY = 'unit-test-public-key';

    try {
      const client = missingArchivedAtClient();
      const result = await new AgencyService(null).listFromSupabase({
        providerCompanyId: 'default',
        client,
      });

      expect(result).toEqual({
        total: 1,
        agencies: [{
          id: 'agency-e2e',
          agency_code: 'AGY-E2E',
          name: 'Test agency',
          parent_agency_id: null,
        }],
      });
      // 1 hierarchy query (relationships, not counted above) + 2 agency queries
      // (first with the archived_at filter that fails, then the retry).
      expect(client.queries).toHaveLength(2);
      expect(client.queries[0].filters).toContainEqual(['is', 'archived_at', null]);
      expect(client.queries[1].filters).not.toContainEqual(['is', 'archived_at', null]);
    } finally {
      if (savedUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = savedUrl;
      if (savedAnonKey === undefined) delete process.env.SUPABASE_ANON_KEY;
      else process.env.SUPABASE_ANON_KEY = savedAnonKey;
    }
  });
});

import { describe, expect, it } from 'vitest';
import { AgencyService } from '../server/services/agency.service.js';

function missingArchivedAtClient() {
  const queries = [];
  let countWithArchivedFilter = true;

  return {
    queries,
    from(table) {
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
              if (this.options?.head && hasArchivedFilter && countWithArchivedFilter) {
                // PostgREST HEAD errors have no response body in supabase-js.
                countWithArchivedFilter = false;
                result = { count: null, data: null, error: { message: '' } };
              } else if (this.options?.count === 'exact' && hasArchivedFilter && countWithArchivedFilter) {
                countWithArchivedFilter = false;
                result = {
                  count: null,
                  data: null,
                  error: { code: '42703', message: 'column agencies.archived_at does not exist' },
                };
              } else if (this.options?.count === 'exact') {
                result = { count: 1, data: null, error: null };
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
  it('retries count and data queries when archived_at is missing from PostgREST schema cache', async () => {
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
        agencies: [{ id: 'agency-e2e', agency_code: 'AGY-E2E', name: 'Test agency' }],
      });
      expect(client.queries).toHaveLength(3);
      expect(client.queries[0].filters).toContainEqual(['is', 'archived_at', null]);
      expect(client.queries[0].options?.head).not.toBe(true);
      expect(client.queries[0].limitValue).toBe(0);
      expect(client.queries[1].filters).not.toContainEqual(['is', 'archived_at', null]);
      expect(client.queries[1].limitValue).toBe(0);
      expect(client.queries[2].filters).not.toContainEqual(['is', 'archived_at', null]);
    } finally {
      if (savedUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = savedUrl;
      if (savedAnonKey === undefined) delete process.env.SUPABASE_ANON_KEY;
      else process.env.SUPABASE_ANON_KEY = savedAnonKey;
    }
  });
});

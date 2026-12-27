import { describe, expect, it } from 'vitest';
import { AgencyService } from '../server/services/agency.service.js';

describe('Mother Company statsFromSupabase error handling', () => {
  const savedUrl = process.env.SUPABASE_URL;
  const savedAnonKey = process.env.SUPABASE_ANON_KEY;
  process.env.SUPABASE_URL = 'https://unit-test.invalid';
  process.env.SUPABASE_ANON_KEY = 'unit-test-public-key';

  afterAll(() => {
    if (savedUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = savedUrl;
    if (savedAnonKey === undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY = savedAnonKey;
  });

  it('wraps a thrown Supabase error from agencies query in AppError SUPABASE_STATS_QUERY_FAILED', async () => {
    const service = new AgencyService(null);
    const client = {
      from(table) {
        if (table === 'agency_parent_relationships') {
          return { select: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) };
        }
        if (table === 'agencies') {
          return {
            select: () => ({
              eq: () => ({
                is: () => ({ limit: () => Promise.reject(new TypeError('Failed to fetch')) }),
                limit: () => Promise.reject(new TypeError('Failed to fetch')),
              }),
            }),
          };
        }
        return { select: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) };
      },
    };

    await expect(service.statsFromSupabase('default', client)).rejects.toMatchObject({
      code: 'SUPABASE_STATS_QUERY_FAILED',
      status: 502,
    });
  });

  it('wraps a thrown Supabase error from agency_administrators query in AppError SUPABASE_ADMIN_STATS_QUERY_FAILED', async () => {
    const service = new AgencyService(null);
    const client = {
      from(table) {
        if (table === 'agencies') {
          return {
            select: () => ({
              eq: () => ({
                is: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }),
                limit: () => Promise.resolve({ data: [], error: null }),
              }),
            }),
          };
        }
        if (table === 'agency_parent_relationships') {
          return { select: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) };
        }
        if (table === 'agency_administrators') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => Promise.reject(new TypeError('Failed to fetch')),
              }),
            }),
          };
        }
        return { select: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) };
      },
    };

    await expect(service.statsFromSupabase('default', client)).rejects.toMatchObject({
      code: 'SUPABASE_ADMIN_STATS_QUERY_FAILED',
      status: 502,
    });
  });

  it('returns stats normally when Supabase responds with { data, error }', async () => {
    const service = new AgencyService(null);
    const client = {
      from(table) {
        if (table === 'agency_parent_relationships') {
          return { select: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) };
        }
        if (table === 'agencies') {
          return {
            select: () => ({
              eq: () => ({
                is: () => ({ limit: () => Promise.resolve({
                  data: [{ id: 'a1', status: 'ACTIVE' }, { id: 'a2', status: 'PENDING' }],
                  error: null,
                }) }),
                limit: () => Promise.resolve({
                  data: [{ id: 'a1', status: 'ACTIVE' }, { id: 'a2', status: 'PENDING' }],
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === 'agency_administrators') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => Promise.resolve({ count: 3, error: null }),
              }),
            }),
          };
        }
        return { select: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) };
      },
    };

    const result = await service.statsFromSupabase('default', client);

    expect(result).toEqual({
      totalAgencies: 2,
      activeAgencies: 1,
      pendingAgencies: 1,
      suspendedAgencies: 0,
      terminatedAgencies: 0,
      activeAdministrators: 3,
    });
  });

  it('returns zeros when Supabase returns empty data', async () => {
    const service = new AgencyService(null);
    const client = {
      from(table) {
        if (table === 'agency_parent_relationships') {
          return { select: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) };
        }
        if (table === 'agencies') {
          return {
            select: () => ({
              eq: () => ({
                is: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }),
                limit: () => Promise.resolve({ data: [], error: null }),
              }),
            }),
          };
        }
        if (table === 'agency_administrators') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => Promise.resolve({ count: 0, error: null }),
              }),
            }),
          };
        }
        return { select: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) };
      },
    };

    const result = await service.statsFromSupabase('default', client);

    expect(result).toEqual({
      totalAgencies: 0,
      activeAgencies: 0,
      pendingAgencies: 0,
      suspendedAgencies: 0,
      terminatedAgencies: 0,
      activeAdministrators: 0,
    });
  });

  it('preserves AppError codes when Supabase returns an error object', async () => {
    const service = new AgencyService(null);
    const client = {
      from(table) {
        if (table === 'agencies') {
          return {
            select: () => ({
              eq: () => ({
                is: () => ({ limit: () => Promise.resolve({
                  data: null,
                  error: { message: 'column does not exist', code: '42703' },
                }) }),
                limit: () => Promise.resolve({
                  data: null,
                  error: { message: 'column does not exist', code: '42703' },
                }),
              }),
            }),
          };
        }
        if (table === 'agency_parent_relationships') {
          return { select: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) };
        }
        return { select: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) };
      },
    };

    await expect(service.statsFromSupabase('default', client)).rejects.toMatchObject({
      code: 'SUPABASE_STATS_QUERY_FAILED',
      status: 502,
    });
  });
});

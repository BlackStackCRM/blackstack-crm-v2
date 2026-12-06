import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

vi.mock('../server/services/supabase.client', () => ({
  supabaseCreateClient: vi.fn(() => {
    throw new Error('service-role client must not be constructed for a retired purge');
  }),
}));

import { StorageService } from '../server/services/storage.service';
import { supabaseCreateClient } from '../server/services/supabase.client';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');

function makeDb() {
  return {
    get: vi.fn(() => null),
    all: vi.fn(() => []),
    run: vi.fn(() => ({ changes: 0 })),
    exec: vi.fn(),
    prepare: vi.fn(() => ({ get: vi.fn(), all: vi.fn() })),
  };
}

describe('Tenant purge retirement (Phase 2.24H)', () => {
  it('fails closed before any database access or client construction', async () => {
    const db = makeDb();

    await expect(
      new StorageService(db).purgeAllTenantData('user-1', {
        confirm: 'DELETE ALL DATA',
        alsoPurgeSupabase: true,
      }),
    ).rejects.toMatchObject({ code: 'PURGE_RETIRED', status: 403 });

    expect(db.get).not.toHaveBeenCalled();
    expect(db.all).not.toHaveBeenCalled();
    expect(db.run).not.toHaveBeenCalled();
    expect(db.exec).not.toHaveBeenCalled();
    expect(supabaseCreateClient).not.toHaveBeenCalled();
  });

  it('never reaches the service-role RPC path', () => {
    const src = fs.readFileSync(path.join(root, 'server/services/storage.service.js'), 'utf8');
    const guardAt = src.indexOf('PURGE_APPLICATION_RETIRED.retired');
    const rpcAt = src.indexOf("rpc('purge_all_tenant_data')");
    expect(guardAt).toBeGreaterThan(-1);
    expect(rpcAt).toBeGreaterThan(-1);
    expect(guardAt).toBeLessThan(rpcAt);
  });

  it('route is fail-closed and does not call the service', () => {
    const src = fs.readFileSync(path.join(root, 'server/routes/storage.js'), 'utf8');
    const routeAt = src.indexOf("'/purge-all-data'");
    expect(routeAt).toBeGreaterThan(-1);
    const block = src.slice(routeAt, routeAt + 400);
    expect(block).toContain('PURGE_RETIRED');
    expect(src).not.toContain('purgeAllTenantData');
  });

  it('UI no longer exposes the purge action', () => {
    const storage = fs.readFileSync(path.join(root, 'public/js/pages/storage.js'), 'utf8');
    const settings = fs.readFileSync(path.join(root, 'public/js/pages/settings.js'), 'utf8');
    expect(storage).not.toContain('/storage/purge-all-data');
    expect(storage).not.toContain('storage-purge-all');
    expect(settings).not.toContain('factory-reset');
    expect(settings).not.toContain('confirmFactoryReset');
  });

  it('preserves unrelated storage functionality', () => {
    const src = fs.readFileSync(path.join(root, 'server/routes/storage.js'), 'utf8');
    for (const route of ['/sqlite', '/supabase', '/supabase/verify', '/orphans', '/search', '/sqlite/optimize', '/supabase/retry', '/sessions/clear']) {
      expect(src).toContain(`'${route}'`);
    }
    const service = fs.readFileSync(path.join(root, 'server/services/storage.service.js'), 'utf8');
    expect(service).toContain('sqliteMetrics()');
    expect(service).toContain('searchRecords(');
    expect(service).toContain('deleteSearchRecords(');
  });
});
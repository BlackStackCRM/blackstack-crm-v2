/**
 * REGRESSION — resilientSignIn return contract.
 *
 * resilientSignIn resolves with the Supabase auth response ({ user, session })
 * and rejects on Supabase/circuit errors. The login and password-change paths
 * must consume that response directly. Previously they destructured
 * `{ data, error }`, so a successful sign-in looked like an object without a
 * user and was misclassified as "authentication service is unreachable".
 *
 * The test uses a local mock Supabase token endpoint and the real auth
 * service/resilience/client stack, so it exercises the actual contract rather
 * than a mocked wrapper return value.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';

import { AuthService } from '../server/services/auth.service';

let server;
let baseUrl;
let mode = 'success';

function fakeConn() {
  return {
    get: () => null,
    run: () => ({}),
    prepare: () => ({ run: () => ({}) }),
    transaction: (fn) => fn(),
  };
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (mode === 'invalid') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error_code: 'invalid_login_credentials',
          error_description: 'Invalid login credentials',
          msg: 'Invalid login credentials',
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        access_token: 'access-token',
        token_type: 'bearer',
        expires_in: 3600,
        refresh_token: 'refresh-token',
        user: { id: 'user-1', email: 'admin@blackstack.local' },
      }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  process.env.SUPABASE_URL = baseUrl;
  process.env.SUPABASE_ANON_KEY = 'test-anon-key';
  process.env.BLACKSTACK_DESKTOP = '1';
});

afterAll(() => {
  server?.close();
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  delete process.env.BLACKSTACK_DESKTOP;
});

describe('resilientSignIn contract', () => {
  it('authenticates when the Supabase client resolves the raw auth response', async () => {
    mode = 'success';
    const svc = new AuthService(fakeConn());
    const result = await svc._verifyAgainstSupabase('admin@blackstack.local', 'admin123');

    expect(result).toEqual({
      userId: 'user-1',
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
    });
  });

  it('still classifies definitive Supabase rejections as invalid credentials', async () => {
    mode = 'invalid';
    const svc = new AuthService(fakeConn());
    await expect(svc._verifyAgainstSupabase('admin@blackstack.local', 'wrongpass'))
      .resolves.toBe('invalid');
  });
});
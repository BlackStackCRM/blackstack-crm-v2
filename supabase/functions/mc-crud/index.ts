// Supabase Edge Function: mc-crud
// ----------------------------------------------------------------------------
// TRUSTED server-side CRUD for Mother Company hierarchy:
//   Distribution Agency, Sub-Agency, Customer/Tenant.
//
// The SUPABASE_SERVICE_ROLE_KEY lives ONLY here (function secret). The desktop
// is anon-only and NEVER receives it.
//
// Authorization (fail-closed, in order):
//   1. Verify the caller's app JWT (HS256, pinned iss/aud/exp). Invalid -> 401,
//      and NO database call is made.
//   2. Caller `sub` (Supabase Auth UUID) must be an ACTIVE row in
//      mother_company_admins. Missing -> 403, no write.
//   3. The allow-list row must carry a REAL provider_company_id (legacy
//      'default' is rejected unless MC_ALLOW_LEGACY_DEFAULT_PROVIDER=true).
//   4. Caller must hold the EXISTING permission code for the action (or '*').
//   5. TARGET OWNERSHIP (Phase 2.18): every agency / parent agency / customer /
//      customer's agency touched by the action must belong to the caller's
//      provider. The provider is NEVER taken from the request payload and NEVER
//      from a session claim. Any mismatch -> 403 and NO write.
//   6. Only then is the atomic SECURITY DEFINER function (migration 104) called
//      with the service role. All-or-nothing; duplicate create is idempotent.
//
// Identity: `sub` is the SUPABASE AUTH UUID, never a local SQLite user id.
//
// Deploy (operator; requires secrets) — NOT done in this phase:
//   supabase link --project-ref <ref>
//   supabase secrets set SUPABASE_SERVICE_ROLE_KEY=<service-role-key>
//   supabase secrets set APP_JWT_SECRET=<JWT_SECRET>
//   supabase functions deploy mc-crud
// Desktop config: SUPABASE_MC_CRUD_URL=<this function's URL>
// ----------------------------------------------------------------------------
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { verifyAppJwt } from './jwt.ts';
import { AuthzError, planAction, resolveScope, type Lookups } from './authz.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Use POST.' } }, 405);

  const url = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const jwtSecret = Deno.env.get('APP_JWT_SECRET');
  if (!url || !serviceKey || !jwtSecret) {
    return json({ error: { code: 'MC_CRUD_NOT_CONFIGURED', message: 'CRUD service is not configured on the server.' } }, 503);
  }

  // 1. Verify caller JWT BEFORE any privileged client is used.
  const authHeader = req.headers.get('Authorization') || '';
  const jwt = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!jwt) return json({ error: { code: 'UNAUTHORIZED', message: 'Missing caller token.' } }, 401);
  const claims = await verifyAppJwt(jwt, jwtSecret);
  if (!claims) return json({ error: { code: 'UNAUTHORIZED', message: 'Invalid caller token.' } }, 401);

  // The local app JWT (server/auth/session.js) carries `userId` and `email`,
  // but NOT a `sub` claim. The allow-list is keyed by the SUPABASE AUTH UUID, so
  // resolve it server-side from the verified email (never trust a client id).
  const email = String(claims.email || '').trim().toLowerCase();
  if (!email) return json({ error: { code: 'UNAUTHORIZED', message: 'Invalid caller identity.' } }, 401);

  let body: any;
  try { body = await req.json(); } catch { return json({ error: { code: 'BAD_REQUEST', message: 'Invalid JSON body.' } }, 400); }
  const action = String(body.action || '').trim();

  // Service-role client is constructed here but NOT used until authz passes.
  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

  // Resolve the caller's REAL Supabase Auth UUID by email (service role read).
  // Fail closed: exactly ONE match; email CONFIRMED; not disabled/banned.
  const matches: any[] = [];
  for (let page = 1; page <= 100; page += 1) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) return json({ error: { code: 'MC_AUTHZ_LOOKUP_FAILED', message: 'Could not verify caller identity.' } }, 502);
    const users = (data && data.users) || [];
    for (const u of users) {
      if (String(u.email || '').trim().toLowerCase() === email) matches.push(u);
    }
    if (users.length < 1000) break;
  }
  if (matches.length === 0) {
    return json({ error: { code: 'UNAUTHORIZED', message: 'No Mother Company identity for this account.' } }, 401);
  }
  if (matches.length > 1) {
    return json({ error: { code: 'AMBIGUOUS_IDENTITY', message: 'Multiple Supabase identities match this account.' } }, 409);
  }
  const caller = matches[0];
  if (caller.disabled) return json({ error: { code: 'FORBIDDEN', message: 'This account is disabled.' } }, 403);
  const bannedUntil = caller.banned_until ? Date.parse(caller.banned_until) : NaN;
  if (!Number.isNaN(bannedUntil) && bannedUntil > Date.now()) {
    return json({ error: { code: 'FORBIDDEN', message: 'This account is suspended.' } }, 403);
  }
  if (!caller.email_confirmed_at) {
    return json({ error: { code: 'UNVERIFIED_EMAIL', message: 'This account email is not verified.' } }, 403);
  }
  const sub = String(caller.id || '').trim();
  if (!sub) return json({ error: { code: 'UNAUTHORIZED', message: 'Invalid caller identity.' } }, 401);

  // 2-3. Authoritative allow-list row -> Scope (provider + permissions).
  const { data: allow, error: allowErr } = await admin
    .from('mother_company_admins')
    .select('user_id, provider_company_id, permissions, is_active')
    .eq('user_id', sub)
    .maybeSingle();
  if (allowErr) return json({ error: { code: 'MC_AUTHZ_LOOKUP_FAILED', message: 'Could not verify Mother Company access.' } }, 502);

  const allowLegacy = Deno.env.get('MC_ALLOW_LEGACY_DEFAULT_PROVIDER') === 'true';

  try {
    const scope = resolveScope(allow, { allowLegacyDefault: allowLegacy });

    // Service-role lookups used ONLY for target-ownership checks.
    const lookups: Lookups = {
      async agency(id: string) {
        const { data, error } = await admin
          .from('agencies')
          .select('id, provider_company_id, agency_code')
          .eq('id', String(id))
          .maybeSingle();
        if (error) return null; // invalid uuid / missing -> not found (fail closed)
        return data as any;
      },
      async customer(companyId: string) {
        const { data, error } = await admin
          .from('customer_tenant_agencies')
          .select('company_id, agency_id')
          .eq('company_id', String(companyId))
          .maybeSingle();
        if (error) return null;
        return data as any;
      },
    };

    // 4-5. Permission + target ownership. Throws AuthzError -> mapped below.
    const plan = await planAction(scope, action, body.payload || {}, lookups);

    // 6. Authorized -> atomic database operation (service role, one transaction).
    const { data, error } = await admin.rpc(plan.rpc, plan.args);
    if (error) {
      const msg = String(error.message || 'Database operation failed.');
      const status = /duplicate|already exists/i.test(msg) ? 409
        : /not found/i.test(msg) ? 404
        : /transition|required|must be|Unknown/i.test(msg) ? 400
        : 502;
      return json({ error: { code: 'MC_CRUD_FAILED', message: msg } }, status);
    }
    return json({ ok: true, data });
  } catch (e) {
    if (e instanceof AuthzError) {
      return json({ error: { code: e.code, message: e.message } }, e.status);
    }
    // Never leak stack traces or secrets.
    return json({ error: { code: 'MC_CRUD_FAILED', message: 'Authorization check failed.' } }, 500);
  }
});
'use strict';

/**
 * SUPABASE-BACKED ACCOUNT VALIDITY  (Phase 1K)
 *
 * The ONLY authority for whether an account may continue to act is the
 * authenticated user's own `profiles.is_active` row in Supabase. There is NO
 * local `users` / `companies` / `user_roles` / `role_permissions` fallback:
 * when Supabase is unreachable, the token is invalid, the profile is missing,
 * or the query errors, the result is FAIL-CLOSED (never authorized).
 *
 * The profile is read AS THE USER (Authorization: Bearer <access_token>) and
 * filtered by the token's own `sub`, so RLS `profiles_self_read` plus the
 * explicit `user_id` filter make it impossible to read another user's profile.
 *
 * ARCHITECTURE NOTE:
 *   Mother Company Admin (platform) is a FOURTH tier, separate from the
 *   3-level hierarchy (agency/sub_agency/customer_tenant). Its authorization
 *   source is mother_company_admins (via current_mc_provider_company_id() RPC),
 *   NOT the profiles table. The RPC already checks m.is_active, so a non-null
 *   return value means the MC Admin is active.
 *
 *   We MUST check the MC provider RPC FIRST, and only query profiles
 *   if the user is NOT a Mother Company Admin.
 *
 *   In standalone server mode (no Electron refresh token sink), the user's
 *   access token may be unavailable. For Mother Company admins, we fall back
 *   to checking mother_company_admins directly with the service role client.
 *
 * All dependencies are injected so the behaviour is unit-testable without a
 * network or a real Supabase project.
 */

const DEFAULT_TIMEOUT_MS = 8000;

/**
 * Resolve a promise-like with a hard timeout. Never rejects; resolves to one of
 *   { value }            — the promise settled in time
 *   { error }            — the promise rejected
 *   { __timeout: true }  — the deadline elapsed first
 */
function withTimeout(promise, ms, label) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; resolve({ __timeout: true, label }); }
    }, ms);
    Promise.resolve(promise).then(
      (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ value }); } },
      (error) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ error }); } },
    );
  });
}

/**
 * Verify the account is active in Supabase.
 *
 * @param {object} deps
 * @param {() => Promise<string|null>} deps.getUserAccessToken  request-scoped user token
 * @param {(token:string)=>object}     deps.createAuthedClient  authed Supabase client factory
 * @param {(token:string)=>{payload?:{sub?:string}}|null} deps.decodeToken  shape decode
 * @param {number} [deps.timeoutMs]
 * @param {object} [deps.log]
 * @param {string} [deps.supabaseUserId]   Supabase Auth UUID from session (for MC admin fallback)
 * @param {string} [deps.hierarchyRole]    hierarchyRole from session (for MC admin fallback)
 * @param {Function} [deps.getServiceRoleClient]  factory for service role client (for MC admin fallback)
 * @returns {Promise<{ok:true,userId:string}|{ok:false,reason:string}>}
 */
async function verifyAccountActive(deps) {
  const {
    getUserAccessToken,
    createAuthedClient,
    decodeToken,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    log = console,
    supabaseUserId,
    hierarchyRole,
    getServiceRoleClient,
  } = deps || {};

  if (typeof getUserAccessToken !== 'function'
    || typeof createAuthedClient !== 'function'
    || typeof decodeToken !== 'function') {
    return { ok: false, reason: 'MISCONFIGURED' };
  }

  // 1. Obtain the current user's Supabase access token. Unavailable / timeout
  //    is fail-closed — never a local fallback.
  const tokRes = await withTimeout(getUserAccessToken(), timeoutMs, 'token');
  if (tokRes.__timeout) {
    log.warn && log.warn('[account-validity] token acquisition timed out');
    return { ok: false, reason: 'UNAVAILABLE' };
  }
  if (tokRes.error) {
    log.warn && log.warn('[account-validity] token acquisition failed');
    return { ok: false, reason: 'UNAVAILABLE' };
  }
  const token = tokRes.value;

  // 2. Mother Company Admin fallback: if no user access token but we have
  //    hierarchyRole=platform and supabaseUserId, use service role client
  //    to check mother_company_admins directly.
  const isPlatform = hierarchyRole === 'platform';
  if (!token && isPlatform && supabaseUserId && getServiceRoleClient) {
    try {
      const svcClient = getServiceRoleClient(timeoutMs);
      if (svcClient) {
        const { data, error } = await svcClient
          .from('mother_company_admins')
          .select('provider_company_id')
          .eq('user_id', supabaseUserId)
          .eq('is_active', true)
          .limit(1);
        if (!error && data && data.length > 0) {
          log.info && log.info('[account-validity] MC admin verified via service role fallback');
          return { ok: true, userId: supabaseUserId };
        }
        if (error) {
          log.warn && log.warn('[account-validity] MC admin service role check failed:', error.message);
        }
      }
    } catch (e) {
      log.warn && log.warn('[account-validity] MC admin service role fallback error:', e.message);
    }
    // Fall through to NO_TOKEN if fallback fails
  }

  if (!token) return { ok: false, reason: 'NO_TOKEN' };

  // 3. The authenticated Supabase user id is the token subject.
  const decoded = decodeToken(token);
  const sub = decoded && decoded.payload && decoded.payload.sub;
  if (!sub) {
    log.warn && log.warn('[account-validity] token has no subject');
    return { ok: false, reason: 'INVALID_TOKEN' };
  }

  // 4. Create authenticated client.
  let client;
  try {
    client = createAuthedClient(token);
  } catch (e) {
    log.warn && log.warn('[account-validity] client creation failed');
    return { ok: false, reason: 'UNAVAILABLE' };
  }

  // 5. FIRST: Check if user is a Mother Company Admin via RPC.
  //    The RPC current_mc_provider_company_id() already checks m.is_active.
  //    A non-null return means the MC Admin is active.
  let providerCompanyId = null;
  try {
    const rr = await withTimeout(Promise.resolve(client.rpc('current_mc_provider_company_id')), timeoutMs, 'mc');
    if (!rr.__timeout && !rr.error && rr.value && !rr.value.error && rr.value.data) {
      providerCompanyId = rr.value.data;
    }
  } catch (e) { /* non-fatal: treated as not-platform */ }

  if (providerCompanyId) {
    // Mother Company Admin detected and active (RPC validated m.is_active).
    return { ok: true, userId: sub };
  }

  // 6. NOT a Mother Company Admin — query profiles table for 3-level hierarchy users.
  let query;
  try {
    query = client.from('profiles').select('user_id, is_active, agency_id').eq('user_id', sub).limit(1);
  } catch (e) {
    log.warn && log.warn('[account-validity] query build failed');
    return { ok: false, reason: 'DB_ERROR' };
  }

  const res = await withTimeout(Promise.resolve(query), timeoutMs, 'query');
  if (res.__timeout) {
    log.warn && log.warn('[account-validity] profile query timed out');
    return { ok: false, reason: 'UNAVAILABLE' };
  }
  if (res.error) {
    log.warn && log.warn('[account-validity] profile query threw');
    return { ok: false, reason: 'DB_ERROR' };
  }

  const r = res.value || {};
  if (r.error) {
    log.warn && log.warn('[account-validity] profile query returned an error');
    return { ok: false, reason: 'DB_ERROR' };
  }
  const row = Array.isArray(r.data) ? r.data[0] : r.data;
  if (!row) return { ok: false, reason: 'NO_PROFILE' };
  if (row.is_active === false || row.is_active === 0) return { ok: false, reason: 'INACTIVE' };

  // Linked agency must be ACTIVE: suspending/terminating an agency must kill
  // live sessions immediately, not just future logins. Fail-closed on any
  // unreadable/missing agency row when the profile is agency-scoped.
  if (row.agency_id) {
    let aq;
    try {
      aq = client.from('agencies').select('status').eq('id', row.agency_id).limit(1);
    } catch (e) {
      log.warn && log.warn('[account-validity] agency query build failed');
      return { ok: false, reason: 'DB_ERROR' };
    }
    const ares = await withTimeout(Promise.resolve(aq), timeoutMs, 'agency');
    if (ares.__timeout) {
      log.warn && log.warn('[account-validity] agency query timed out');
      return { ok: false, reason: 'UNAVAILABLE' };
    }
    if (ares.error || !ares.value || ares.value.error) {
      log.warn && log.warn('[account-validity] agency query failed');
      return { ok: false, reason: 'DB_ERROR' };
    }
    const arow = Array.isArray(ares.value.data) ? ares.value.data[0] : ares.value.data;
    if (!arow || String(arow.status || '').toUpperCase() !== 'ACTIVE') {
      return { ok: false, reason: 'AGENCY_NOT_ACTIVE' };
    }
  }

  return { ok: true, userId: row.user_id || sub };
}

module.exports = { verifyAccountActive, withTimeout, DEFAULT_TIMEOUT_MS };
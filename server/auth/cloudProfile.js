'use strict';

/**
 * SUPABASE-BACKED PROFILE READ  (Phase 1L)
 *
 * Reads the authenticated user's AUTHORITATIVE profile from Supabase under the
 * caller's own RLS token. There is NO local mirror reconstruction: on any
 * failure (no token, invalid token, missing/inactive profile, unavailable,
 * timeout, query error) the result is fail-closed.
 *
 * Tables / columns used (verified in supabase/migrations):
 *   profiles(user_id, username, role, agency_id, parent_user_id,
 *            must_change_password, is_active)          — 090
 *   agencies(id, company_id)                            — 003
 *   customer_tenant_agencies(company_id, agency_id)     — 092
 *   current_mc_provider_company_id()  (SECURITY DEFINER, granted to
 *            authenticated; mother_company_admins is service-role-only) — 108
 *
 * RLS relied upon: profiles_self_read, agencies_subtree_read,
 *   cta_subtree_read (all keyed on auth.uid() = the token subject).
 *
 * ARCHITECTURE NOTE:
 *   Mother Company Admin (platform) is a FOURTH tier, separate from the
 *   3-level hierarchy (agency/sub_agency/customer_tenant). Its authorization
 *   source is mother_company_admins (via current_mc_provider_company_id() RPC),
 *   NOT the profiles table. The profiles table's role CHECK constraint only
 *   allows ('agency','sub_agency','customer_tenant') — no 'platform' role.
 *   Therefore we MUST check the MC provider RPC FIRST, and only query profiles
 *   if the user is NOT a Mother Company Admin.
 */

const { withTimeout, DEFAULT_TIMEOUT_MS } = require('./accountValidity');

function row0(data) {
  return Array.isArray(data) ? data[0] : data;
}

async function readCloudProfile(deps) {
  const {
    getUserAccessToken,
    createAuthedClient,
    decodeToken,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    log = console,
  } = deps || {};

  if (typeof getUserAccessToken !== 'function'
    || typeof createAuthedClient !== 'function'
    || typeof decodeToken !== 'function') {
    return { ok: false, reason: 'MISCONFIGURED' };
  }

  // 1. Request-scoped user access token (fail closed).
  const tok = await withTimeout(getUserAccessToken(), timeoutMs, 'token');
  if (tok.__timeout) { log.warn && log.warn('[cloud-profile] token timed out'); return { ok: false, reason: 'UNAVAILABLE' }; }
  if (tok.error) { log.warn && log.warn('[cloud-profile] token acquisition failed'); return { ok: false, reason: 'UNAVAILABLE' }; }
  const token = tok.value;
  if (!token) return { ok: false, reason: 'NO_TOKEN' };

  // 2. Authenticated identity = token subject.
  const decoded = decodeToken(token);
  const claims = (decoded && decoded.payload) || {};
  const sub = claims.sub;
  if (!sub) { log.warn && log.warn('[cloud-profile] token has no subject'); return { ok: false, reason: 'INVALID_TOKEN' }; }

  let client;
  try { client = createAuthedClient(token); } catch (e) { return { ok: false, reason: 'UNAVAILABLE' }; }

  // 3. FIRST: Check if user is a Mother Company Admin via RPC.
  //    This is the authoritative check for platform tier — does NOT require profiles row.
  let providerCompanyId = null;
  try {
    const rr = await withTimeout(Promise.resolve(client.rpc('current_mc_provider_company_id')), timeoutMs, 'mc');
    if (!rr.__timeout && !rr.error && rr.value && !rr.value.error && rr.value.data) {
      providerCompanyId = rr.value.data;
    }
  } catch (e) { /* non-fatal: treated as not-platform */ }

  if (providerCompanyId) {
    // Mother Company Admin detected — build platform profile directly from token claims.
    // No profiles table query needed (profiles doesn't support 'platform' role).
    return {
      ok: true,
      profile: {
        userId: sub,
        email: claims.email || null,
        username: claims.user_metadata?.username || claims.email?.split('@')[0] || 'admin',
        role: 'platform',
        agencyId: null,
        companyId: providerCompanyId,
        parentUserId: null,
        mustChangePassword: false,
        isActive: true,
      },
    };
  }

  // 4. NOT a Mother Company Admin — query profiles table for 3-level hierarchy users.
  let pq;
  try {
    pq = client.from('profiles')
      .select('user_id, username, role, agency_id, parent_user_id, must_change_password, is_active')
      .eq('user_id', sub).limit(1);
  } catch (e) { return { ok: false, reason: 'DB_ERROR' }; }
  const pr = await withTimeout(Promise.resolve(pq), timeoutMs, 'profile');
  if (pr.__timeout) { log.warn && log.warn('[cloud-profile] profile query timed out'); return { ok: false, reason: 'UNAVAILABLE' }; }
  if (pr.error) { log.warn && log.warn('[cloud-profile] profile query threw'); return { ok: false, reason: 'DB_ERROR' }; }
  const prd = pr.value || {};
  if (prd.error) { log.warn && log.warn('[cloud-profile] profile query returned an error'); return { ok: false, reason: 'DB_ERROR' }; }
  const row = row0(prd.data);
  if (!row) return { ok: false, reason: 'NO_PROFILE' };
  if (row.is_active === false || row.is_active === 0) return { ok: false, reason: 'INACTIVE' };

  let role = row.role;
  let agencyId = row.agency_id || null;
  let companyId = null;

  if (agencyId) {
    // 5a. The agency's own tenant company (agencies_subtree_read).
    //     A linked agency that is not ACTIVE (PENDING/SUSPENDED/TERMINATED)
    //     blocks login entirely — suspension must take effect at sign-in,
    //     not only on subsequent requests.
    let agencyRowSeen = false;
    try {
      const ar = await withTimeout(
        Promise.resolve(client.from('agencies').select('company_id, status').eq('id', agencyId).limit(1)),
        timeoutMs, 'agency',
      );
      if (!ar.__timeout && !ar.error && ar.value && !ar.value.error) {
        const arow = row0(ar.value.data);
        if (arow) {
          agencyRowSeen = true;
          if (String(arow.status || '').toUpperCase() !== 'ACTIVE') {
            return { ok: false, reason: 'AGENCY_NOT_ACTIVE' };
          }
          if (arow.company_id) companyId = arow.company_id;
        }
      }
    } catch (e) { /* ignore */ }
    if (!agencyRowSeen) return { ok: false, reason: 'AGENCY_NOT_FOUND' };

    // 5b. Customer tenant company mapping (cta_subtree_read).
    if (!companyId) {
      try {
        const cr = await withTimeout(
          Promise.resolve(client.from('customer_tenant_agencies').select('company_id').eq('agency_id', agencyId).limit(1)),
          timeoutMs, 'cta',
        );
        if (!cr.__timeout && !cr.error && cr.value && !cr.value.error) {
          const crow = row0(cr.value.data);
          if (crow && crow.company_id) companyId = crow.company_id;
        }
      } catch (e) { /* ignore */ }
    }
  }

  return {
    ok: true,
    profile: {
      userId: sub,
      email: claims.email || null,
      username: row.username || null,
      role,
      agencyId,
      companyId,
      parentUserId: row.parent_user_id || null,
      mustChangePassword: Boolean(row.must_change_password),
      isActive: true,
    },
  };
}

module.exports = { readCloudProfile };
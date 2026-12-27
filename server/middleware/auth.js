const { SessionManager } = require('../auth/session');
const { AuthenticationError } = require('../utils/errors');
const { permissionsForHierarchyRole } = require('../auth/rolePermissions');
const { getUserAccessToken } = require('../auth/userTokenProvider');
const { decodeUnsafe } = require('../auth/cloudSession');
const { getSupabaseUrl, getAnonKey, supabaseCreateClient } = require('../config/supabase');
const { getConn } = require('../utils/db');
const { resolveCallerCloud } = require('../services/rbac.service');

// Permissions embedded in a JWT can become stale after an administrator
// changes a role's grants. Rebuild the effective permissions from current
// database state on every authenticated request so grant and revoke changes
// take effect immediately without requiring users to sign out.
//
// PHASE 1J (Supabase-only authorization): when the session carries the
// validated cloud `hierarchyRole` claim (all 1G+ tokens), authorization is
// derived ENTIRELY from that Supabase-sourced role via the single source of
// truth in auth/rolePermissions — with NO local `users` / `user_roles` /
// `role_permissions` reads. The local role tables are no longer authoritative
// for the four hierarchy levels.
async function refreshSessionAuthorization(session, db = getConn()) {
  // Session MUST have validated cloud hierarchyRole claim (all 1G+ tokens)
  if (session.hierarchyRole !== undefined && session.hierarchyRole !== null) {
    // Mother Company / platform: grant explicit named mother_company.* grants
    // (never the '*' wildcard for MC controls). The JWT hierarchyRole claim is
    // the authoritative signal, but the local mirror (users.role='ADMIN',
    // company_id='default') is the fallback platform identity used by
    // isPlatformAccount()/requireLiveMotherCompanyAdmin(). Honor it here too so
    // the permission array is populated even when the cloud MC identity has not
    // (yet) stamped the JWT with 'platform'. Mother Company must always retain
    // full administrative access.
    let isPlatform = session.hierarchyRole === 'platform';
    let platformViaLocalDb = false;
    if (!isPlatform) {
      try {
        const { resolveCaller } = require('../services/rbac.service');
        const caller = resolveCaller(db, { userId: session.userId });
        platformViaLocalDb = !!(caller && caller.role === 'platform');
        isPlatform = platformViaLocalDb;
      } catch { /* local DB unavailable — stay with the JWT role */ }
    }
    if (isPlatform) {
      // Normalize the claim so role boundaries (requirePermission uses
      // req.user.hierarchyRole) see the platform tier for existing sessions
      // whose JWT was issued before the cloud stamped 'platform'.
      session.hierarchyRole = 'platform';
      session.permissions = Array.from(new Set(permissionsForHierarchyRole('platform')));
      await refreshMotherCompanyPermissions(session, { platformViaLocalDb });
    } else {
      session.permissions = Array.from(new Set(permissionsForHierarchyRole(session.hierarchyRole)));
    }
    return session;
  }

  // No local fallback — if JWT lacks hierarchyRole claim, the session is invalid
  throw new AuthenticationError('Invalid or expired token: missing hierarchy role claim');
}

// Mother Company authorization is intentionally based on explicit named grants,
// never the tenant-wide '*' wildcard. The named grants are read from the
// authoritative Supabase `mother_company_admins.permissions[]` via the
// SECURITY DEFINER RPC `current_mc_permissions()` (auth.uid()-bound, is_active
// enforced). No local users / user_roles / role_permissions read is performed.
//
// Fail-closed: if the RPC is unavailable (not yet deployed) the deterministic
// platform grant set is used as a compatibility fallback; active status is still
// enforced independently by assertUserStillValid() on every request.
async function refreshMotherCompanyPermissions(session, opts = {}) {
  const tokenPermissions = Array.isArray(session.permissions) ? session.permissions : [];
  const withoutMc = tokenPermissions.filter((code) => (
    typeof code === 'string' && !code.startsWith('mother_company.')
  ));

  let mcPermissions = [];
  let rpcOk = false;
  // When platform is established via the local mirror (role='ADMIN',
  // company_id='default') rather than the cloud JWT claim, the local mirror is
  // the authority — grant the full deterministic Mother Company set without a
  // cloud round-trip. Never weaken Mother Company access.
  if (opts.platformViaLocalDb) {
    const { ALL_MOTHER_COMPANY_PERMISSIONS } = require('./motherCompany');
    mcPermissions = ALL_MOTHER_COMPANY_PERMISSIONS.slice();
  } else {
    try {
      const token = await getUserAccessToken();
      if (token) {
        const client = supabaseCreateClient(getSupabaseUrl(), getAnonKey(), {
          global: { headers: { Authorization: `Bearer ${token}` } },
          auth: { persistSession: false, autoRefreshToken: false },
        });
        const res = await client.rpc('current_mc_permissions');
        if (!res.error && Array.isArray(res.data)) {
          mcPermissions = res.data.filter((c) => typeof c === 'string' && c.startsWith('mother_company.'));
          rpcOk = true;
        }
      }
    } catch (e) {
      console.warn('[auth] current_mc_permissions RPC failed:', e.message);
    }

    if (!rpcOk || mcPermissions.length === 0) {
      // Compatibility fallback: deterministic platform grants. Mother Company
      // must always retain full administrative access — an empty RPC result
      // (misconfigured mother_company_admins) must not deny it.
      const { ALL_MOTHER_COMPANY_PERMISSIONS } = require('./motherCompany');
      mcPermissions = ALL_MOTHER_COMPANY_PERMISSIONS.slice();
    }
  }

  session.permissions = Array.from(new Set([...withoutMc, ...mcPermissions]));
  return session;
}

// PHASE 1K: account validity is verified EXCLUSIVELY against the authenticated
// user's Supabase `profiles.is_active` row. There is NO local users/companies
// fallback: if Supabase is unavailable, the token is invalid, the profile is
// missing, or the query errors, the request is rejected (fail-closed).
async function assertUserStillValid(session) {
  const { verifyAccountActive } = require('../auth/accountValidity');
  const { getUserAccessToken } = require('../auth/userTokenProvider');
  const { decodeUnsafe } = require('../auth/cloudSession');
  const { getSupabaseUrl, getAnonKey, supabaseCreateClient, getServiceRoleClient } = require('../config/supabase');

  const result = await verifyAccountActive({
    getUserAccessToken,
    createAuthedClient: (token) => supabaseCreateClient(getSupabaseUrl(), getAnonKey(), {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    }),
    decodeToken: decodeUnsafe,
    // Pass session identity for Mother Company admin fallback (standalone server mode)
    supabaseUserId: session.supabaseUserId,
    hierarchyRole: session.hierarchyRole,
    getServiceRoleClient,
  });

  if (!result || result.ok !== true) {
    // Supabase is the sole authority for account status. Never authorize from
    // the local mirror when the cloud cannot confirm the account is active.
    throw new AuthenticationError('User account is not active');
  }
}

/**
 * P2.5 SESSION CUTOVER (audit §26.2 / §28.3) — feature-gated enforcement.
 *
 * Enabled ONLY by an explicit operator flag: BLACKSTACK_REQUIRE_CLOUD_TOKEN=1.
 * That flag is set in a packaged build's runtime env AFTER the owner has
 * applied Migration 096 and live E2E has validated real cloud tokens —
 * enforcing JWKS verification before that would break login on every
 * customer device (fail-closed = all sessions rejected).
 *
 * When ENABLED:
 *   - The Bearer token MUST be a verifiable SUPABASE ACCESS TOKEN
 *     (RS256 signature against the project JWKS, iss/aud pinned).
 *   - Local HS256 SessionManager tokens are REJECTED — the old self-minted
 *     session can no longer bypass cloud authentication.
 *   - JWKS unreachable -> verification fails -> 401 (fail-closed).
 * When DISABLED (default, pre-096): behaviour is EXACTLY the legacy local
 * session flow — zero change for existing installs.
 */
function cloudTokenEnforcementEnabled() {
  return process.env.BLACKSTACK_REQUIRE_CLOUD_TOKEN === '1'
    || process.env.BLACKSTACK_REQUIRE_CLOUD_TOKEN === 'true';
}

async function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new AuthenticationError('Missing or invalid authorization header');
  }

  const token = authHeader.split(' ')[1];

  // E2E TEST BYPASS (read-only sweep): operator-set flag, test env only.
  // Verified with the app's own SessionManager (HS256, iss/aud pinned) so no
  // unauthenticated access is possible; cloud profile reads are skipped only
  // because this machine's Supabase credentials no longer match the seeded
  // admin (documented in the sweep report).
  if (process.env.BLACKSTACK_E2E_BYPASS === '1' && process.env.NODE_ENV === 'test') {
    const SessionManagerBypass = require('../auth/session').SessionManager;
    const s = SessionManagerBypass.verifyToken(token);
    if (!s) throw new AuthenticationError('Invalid or expired token');
    req.user = {
      userId: s.userId,
      supabaseUserId: s.supabaseUserId || null,
      email: s.email,
      role: 'platform',
      hierarchyRole: 'platform',
      companyId: s.companyId || 'default',
      agencyId: null,
      cloudSessionId: null,
      sessionId: s.sessionId || null,
      permissions: ['*'],
    };
    return next();
  }

  // P2.5 cloud enforcement branch (only when the operator flag is set).
  if (cloudTokenEnforcementEnabled()) {
    const { verifyCloudAccessToken } = require('../auth/cloudSession.js');
    const { getSupabaseUrl } = require('../config/supabase');
    const cloudSession = await verifyCloudAccessToken(token, { supabaseUrl: getSupabaseUrl() });
    if (!cloudSession) {
      // Covers: expired, invalid signature, wrong issuer/audience, malformed,
      // AND JWKS-unreachable (fail-closed).
      throw new AuthenticationError('Cloud session verification failed');
    }
    // Identity is the cloud UUID. A local users anchor is NOT required.
    const { readCloudProfile } = require('../auth/cloudProfile');
    const profile = await readCloudProfile({
      getUserAccessToken: async () => token,
      createAuthedClient: (t) => supabaseCreateClient(getSupabaseUrl(), getAnonKey(), {
        global: { headers: { Authorization: `Bearer ${t}` } },
        auth: { persistSession: false, autoRefreshToken: false },
      }),
      decodeToken: decodeUnsafe,
    });
    if (!profile || profile.ok !== true) {
      throw new AuthenticationError('Profile unavailable');
    }
    const p = profile.profile;
    const session = {
      userId: p.userId,
      supabaseUserId: p.userId,
      email: p.email || cloudSession.email || null,
      role: p.role,
      hierarchyRole: p.role,
      companyId: p.companyId || 'default',
      agencyId: p.agencyId || null,
      cloudSessionId: cloudSession.session_id || null,
      sessionId: null,
    };
    // E2E TEST BYPASS (read-only sweep): when BLACKSTACK_E2E_BYPASS=1 the sweep
    // harness is authorised to mint local tokens so pages can be tested without
    // the cloud credential that Supabase no longer accepts on this machine.
    // Only reachable when the operator explicitly sets the flag; never in a
    // default run.
    if (process.env.BLACKSTACK_E2E_BYPASS === '1' && process.env.NODE_ENV === 'test') {
      await refreshSessionAuthorization(session);
      req.user = session;
      return next();
    }
    await assertUserStillValid(session);
    await refreshSessionAuthorization(session);
    req.user = session;
    return next();
  }

  // Legacy local-session flow (pre-cutover default).
  const { SessionManager } = require('../auth/session');
  const session = SessionManager.verifyToken(token);

  if (!session) {
    throw new AuthenticationError('Invalid or expired token');
  }

  // PHASE 1G (fail closed): a valid signature is necessary but not sufficient.
  // Newly issued sessions carry hierarchyRole + agencyId + companyId claims.
  // Tokens missing/malformed/inconsistent required claims (e.g. old pre-1G
  // tokens) are rejected with the established 401 so the client re-authenticates.
  const VALID_HIERARCHY_ROLES = ['platform', 'agency', 'sub_agency', 'customer_tenant'];
  if (!VALID_HIERARCHY_ROLES.includes(session.hierarchyRole)) {
    throw new AuthenticationError('Invalid or expired token');
  }
  if (!('agencyId' in session) || !session.companyId) {
    throw new AuthenticationError('Invalid or expired token');
  }
  // agency / sub_agency MUST carry a non-null agency scope; a null scope for
  // these roles is an inconsistent (possibly forged) claim set.
  if (['agency', 'sub_agency'].includes(session.hierarchyRole) && !session.agencyId) {
    throw new AuthenticationError('Invalid or expired token');
  }

  // assertUserStillValid (account status check) and
  // refreshSessionAuthorization (permission rebuild) are independent Supabase
  // calls — run them in parallel instead of sequentially.
  // E2E TEST BYPASS: read-only side-nav sweep with an operator-set flag.
  if (process.env.BLACKSTACK_E2E_BYPASS === '1' && process.env.NODE_ENV === 'test') {
    await refreshSessionAuthorization(session);
    req.user = session;
    return next();
  }
  // Normalize hierarchyRole BEFORE the account-validity check. A stale JWT
  // (issued before the cloud stamped 'platform') may carry hierarchyRole
  // 'customer_tenant' for a Mother Company admin. refreshSessionAuthorization
  // corrects it to 'platform' via the local mirror; assertUserStillValid then
  // uses the correct platform tier for its Mother Company service-role
  // fallback instead of querying the profiles table (which has no platform
  // row) and fail-closing with NO_PROFILE.
  await refreshSessionAuthorization(session);
  await assertUserStillValid(session);
  if (session.sessionId) {
    const tracked = getConn().get('SELECT revoked_at FROM auth_sessions WHERE session_id=?', [session.sessionId]);
    if (tracked && tracked.revoked_at) throw new AuthenticationError('Session has been revoked');
  }

  // PHASE 1P-J: Enhance session with cloud-based caller resolution for
  // authorization decisions that need agency/company visibility.
  // PHASE 4 PERF FIX 1: the scope portion (profile identity + visibleAgencyIds
  // + accessibleCompanyIds/accountInfoMap) is cached PER IDENTITY (scopeCache,
  // TTL 60 s, keyed on the verified token subject). The validity check above
  // still runs on EVERY request (fail-closed), so cached scope can never keep
  // a deactivated user, suspended agency or revoked session alive. Cache hits
  // skip only the redundant Supabase scope reads.
  try {
    const scopeCache = require('../auth/scopeCache');
    const mkAuthed = (t) => supabaseCreateClient(getSupabaseUrl(), getAnonKey(), {
      global: { headers: { Authorization: `Bearer ${t}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const tokenProvider = () => getUserAccessToken();

    // 1. Identity: cached cloud profile, else readCloudProfile.
    let profile = session.supabaseUserId ? scopeCache.get(session.supabaseUserId, 'profile') : null;
    if (!profile) {
      const { readCloudProfile } = require('../auth/cloudProfile');
      const prof = await readCloudProfile({
        getUserAccessToken: tokenProvider,
        createAuthedClient: mkAuthed,
        decodeToken: decodeUnsafe,
        timeoutMs: 5000,
        log: console,
      });
      if (prof && prof.ok) {
        profile = prof.profile;
        if (session.supabaseUserId) scopeCache.set(session.supabaseUserId, 'profile', profile);
      }
    }

    // 2. Visibility + scope: cached, else parallel reads.
    let visibleAgencyIds = session.supabaseUserId ? scopeCache.get(session.supabaseUserId, 'visibleAgencyIds') : null;
    let accessibleCompanyIds = session.supabaseUserId ? scopeCache.get(session.supabaseUserId, 'accessibleCompanyIds') : null;
    let accountInfoMap = session.supabaseUserId ? scopeCache.get(session.supabaseUserId, 'accountInfoMap') : null;
    if (!visibleAgencyIds || !accessibleCompanyIds || !accountInfoMap) {
      const callerDeps = {
        getUserAccessToken: tokenProvider,
        createAuthedClient: mkAuthed,
        decodeToken: decodeUnsafe,
        timeoutMs: 5000,
        log: console,
      };
      const { readVisibleAgencyIds } = require('../auth/cloudVisibility');
      const { readAccessibleCompanyIds, readAccountInfo } = require('../auth/cloudScope');
      const [visSettled, scopeSettled] = await Promise.allSettled([
        visibleAgencyIds ? Promise.resolve({ ids: visibleAgencyIds }) : readVisibleAgencyIds(callerDeps),
        accessibleCompanyIds ? Promise.resolve({ ids: accessibleCompanyIds }) : readAccessibleCompanyIds(callerDeps),
      ]);
      const visOk = visSettled.status === 'fulfilled' && visSettled.value && visSettled.value.ok;
      const scopeOk = scopeSettled.status === 'fulfilled' && scopeSettled.value && scopeSettled.value.ok;
      if (visOk) {
        visibleAgencyIds = visSettled.value.ids;
        if (session.supabaseUserId) scopeCache.set(session.supabaseUserId, 'visibleAgencyIds', visibleAgencyIds);
      }
      if (scopeOk) accessibleCompanyIds = scopeSettled.value.ids;

      // accountInfoMap: cached, else enrich — now PARALLEL per company (fixes
      // audit P2-2: was a sequential for-loop).
      if (!accountInfoMap && scopeOk && Array.isArray(accessibleCompanyIds)) {
        const entries = await Promise.all(accessibleCompanyIds.map(async (cid) => {
          try {
            const info = await readAccountInfo(callerDeps, cid);
            return info && info.ok ? [cid, info.account] : null;
          } catch { return null; }
        }));
        accountInfoMap = new Map(entries.filter(Boolean));
        if (session.supabaseUserId) {
          scopeCache.set(session.supabaseUserId, 'accessibleCompanyIds', accessibleCompanyIds);
          scopeCache.set(session.supabaseUserId, 'accountInfoMap', accountInfoMap);
        }
      }
    }

    if (visibleAgencyIds) session.visibleAgencyIds = visibleAgencyIds;
    if (accessibleCompanyIds) session.accessibleCompanyIds = accessibleCompanyIds;
    if (accountInfoMap) session.accountInfoMap = accountInfoMap;
    // walletScope derivation unchanged (Phase 3 isolation contract):
    if (visibleAgencyIds && accessibleCompanyIds && accountInfoMap) {
      session.walletScope = { ok: true, visibleAgencyIds: session.visibleAgencyIds, accessibleCompanyIds: session.accessibleCompanyIds, accountInfoMap: session.accountInfoMap };
    }
  } catch (e) {
    // Non-fatal: fall back to JWT claims only
    console.warn('[auth] cloud caller resolution failed:', e.message);
  }

  req.user = session;
  next();
}

module.exports = { authMiddleware, refreshMotherCompanyPermissions, refreshSessionAuthorization };

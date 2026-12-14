/**
 * ROLE-BASED ACCESS — server-side scoping for the 3-level hierarchy.
 *
 * ROLES
 *   agency           (L1) — sees its subtree; creates sub-agencies + customer tenants
 *   sub_agency       (L2) — sees itself + its customer tenants; creates customer tenants
 *                           under ITSELF only
 *   customer_tenant  (L3) — sees only its own record; creates nothing
 *
 * SECURITY INVARIANTS
 *   * role + agency_id ALWAYS come from the server-side session/user lookup —
 *     never from the request body, headers, or user_metadata.
 *   * Account creation uses supabase.auth.admin (service_role, server-only).
 *   * username → email resolution happens server-side (client sends username only).
 *   * Login failures are indistinguishable (unknown user vs wrong password):
 *     same message, same generic 401 — no user enumeration.
 *
 * SUPABASE-ONLY: All hierarchy/authorization decisions are resolved from
 * Supabase via RLS-backed functions. The local SQLite account tables are
 * NO LONGER authoritative for the four hierarchy levels.
 */

const { readVisibleAgencyIds } = require('../auth/cloudVisibility');
const { readCloudProfile } = require('../auth/cloudProfile');
const { readAccessibleCompanyIds, readAccountInfo } = require('../auth/cloudScope');

/**
 * SUPABASE-BACKED CALLER RESOLUTION (Phase 1P-J)
 *
 * Resolves the caller's hierarchy role, agency scope, and company access
 * entirely from Supabase using the authenticated user's RLS token.
 * NO local database reads for hierarchy/authorization decisions.
 *
 * @param {object} deps - Dependency injection for testability
 * @param {Function} deps.getUserAccessToken - Returns Supabase access token
 * @param {Function} deps.createAuthedClient - Creates Supabase client with token
 * @param {Function} deps.decodeToken - Decodes JWT (unsafe, for sub claim)
 * @param {number} [deps.timeoutMs] - Optional timeout
 * @param {object} [deps.log] - Optional logger
 * @returns {Promise<{localUserId:string, localCompanyId:string, role:string, localAgencyId:string|null, supabaseUserId:string, walletScope?:object, visibleAgencyIds:string[], accessibleCompanyIds:string[], accountInfoMap:Map}|null>}
 */
async function resolveCallerCloud(deps) {
  const { getUserAccessToken, createAuthedClient, decodeToken, timeoutMs = 5000, log = console } = deps || {};

  if (typeof getUserAccessToken !== 'function' || typeof createAuthedClient !== 'function' || typeof decodeToken !== 'function') {
    log.warn && log.warn('[resolveCallerCloud] misconfigured dependencies');
    return null;
  }

  // 1. Get user access token
  let token;
  try {
    token = await getUserAccessToken();
  } catch (e) {
    log.warn && log.warn('[resolveCallerCloud] token acquisition failed:', e.message);
    return null;
  }
  if (!token) return null;

  // 2. Decode token to get Supabase user ID
  const decoded = decodeToken(token);
  const sub = decoded && decoded.payload && decoded.payload.sub;
  if (!sub) return null;

  // 4-6. Read cloud profile, visible agency IDs, and wallet/billing scope in
  //      parallel — all three are independent Supabase calls keyed on the same
  //      token and do not depend on each other's results. Previously awaited
  //      sequentially, tripling the per-request latency on slow links.
  const callerDeps = {
    getUserAccessToken: async () => token,
    createAuthedClient: (t) => createAuthedClient(t),
    decodeToken,
    timeoutMs,
    log,
  };
  const [profileSettled, visibleSettled, scopeSettled] = await Promise.allSettled([
    readCloudProfile(callerDeps),
    readVisibleAgencyIds(callerDeps),
    readAccessibleCompanyIds(callerDeps),
  ]);

  let profileResult = profileSettled.status === 'fulfilled' ? profileSettled.value : null;
  if (profileSettled.status === 'rejected') {
    log.warn && log.warn('[resolveCallerCloud] readCloudProfile failed:', profileSettled.reason?.message);
  }

  if (!profileResult || profileResult.ok !== true) {
    log.warn && log.warn('[resolveCallerCloud] profile unavailable:', profileResult && profileResult.reason);
    return null;
  }
  const profile = profileResult.profile;

  let visibleResult = visibleSettled.status === 'fulfilled' ? visibleSettled.value : null;
  if (visibleSettled.status === 'rejected') {
    log.warn && log.warn('[resolveCallerCloud] readVisibleAgencyIds failed:', visibleSettled.reason?.message);
  }

  if (!visibleResult || visibleResult.ok !== true) {
    log.warn && log.warn('[resolveCallerCloud] visibility unavailable:', visibleResult && visibleResult.reason);
    return null;
  }

  let scopeResult = scopeSettled.status === 'fulfilled' ? scopeSettled.value : { ok: false, reason: 'SCOPE_ERROR' };
  if (scopeSettled.status === 'rejected') {
    log.warn && log.warn('[resolveCallerCloud] readAccessibleCompanyIds failed:', scopeSettled.reason?.message);
    scopeResult = { ok: false, reason: 'SCOPE_ERROR' };
  }

  let accountInfoMap = new Map();
  if (scopeResult && scopeResult.ok && scopeResult.ids) {
    // Read account info for each company
    for (const companyId of scopeResult.ids) {
      try {
        const infoResult = await readAccountInfo({
          getUserAccessToken: async () => token,
          createAuthedClient: (t) => createAuthedClient(t),
          decodeToken,
          timeoutMs,
          log,
        }, companyId);
        if (infoResult && infoResult.ok) {
          accountInfoMap.set(companyId, infoResult.account);
        }
      } catch (e) {
        // ignore individual failures
      }
    }
  }

  return {
    localUserId: profile.userId,
    localCompanyId: profile.companyId,
    role: profile.role,
    localAgencyId: profile.agencyId,
    supabaseUserId: profile.userId,
    walletScope: scopeResult && scopeResult.ok ? { ok: true, visibleAgencyIds: visibleResult.ids, accessibleCompanyIds: scopeResult.ids, accountInfoMap } : { ok: false, reason: scopeResult && scopeResult.reason },
    visibleAgencyIds: visibleResult.ids,
    accessibleCompanyIds: scopeResult && scopeResult.ok ? scopeResult.ids : [],
    accountInfoMap,
  };
}

// LEGACY FUNCTIONS — RETAINED ONLY for internal service calls that lack JWT claims
// (e.g., wallet service internal calls). These MUST NOT be used for account
// authorization decisions in the four-level hierarchy workflows.
/** @deprecated Use resolveCallerCloud for all account authorization. */
function resolveHierarchyRole(db, user) {
  if (!user) return null;
  const get = (sql, params) => {
    if (typeof db.get === 'function') return db.get(sql, params);
    return db.prepare(sql).get(...(Array.isArray(params) ? params : [params]));
  };
  if (user.role === 'ADMIN' || user.hierarchy_role === 'platform') return 'platform';
  if (user.hierarchy_role === 'customer_tenant' || user.role === 'CUSTOMER_ADMIN' || user.role === 'customer_tenant') {
    return 'customer_tenant';
  }

  const assignment = get(
    `SELECT a.agency_code,
            EXISTS(SELECT 1 FROM agency_parent_relationships rel WHERE rel.child_agency_id=a.id) AS has_parent
     FROM agency_administrators aa JOIN agencies a ON a.id=aa.agency_id
     WHERE aa.user_id=? AND aa.status='ACTIVE' LIMIT 1`,
    [user.id],
  );
  const linkedToSubAgency = !!assignment && (
    String(assignment.agency_code || '').toUpperCase().startsWith('SUB-')
    || Number(assignment.has_parent || 0) === 1
  );
  if (linkedToSubAgency || user.hierarchy_role === 'sub_agency' || user.role === 'sub_agency') {
    return 'sub_agency';
  }
  if (assignment) return 'agency';
  if (user.role === 'AGENCY_ADMIN') return 'sub_agency';
  if (user.hierarchy_role === 'agency' || user.role === 'agency') return 'agency';
  return 'customer_tenant';
}

/** @deprecated Use readVisibleAgencyIds for all account visibility. */
function getVisibleAgencyIds(db, localAgencyId, role) {
  if (!localAgencyId) return [];
  if (role === 'customer_tenant') return [localAgencyId];
  if (role === 'platform') {
    const rows = typeof db.all === 'function'
      ? db.all('SELECT id FROM agencies')
      : db.prepare('SELECT id FROM agencies').all();
    return rows.map((r) => r.id);
  }
  const ids = [localAgencyId];
  const frontier = [localAgencyId];
  const seen = new Set([localAgencyId]);
  while (frontier.length) {
    const cur = frontier.shift();
    const childRows = typeof db.all === 'function'
      ? db.all(
          'SELECT child_agency_id AS id FROM agency_parent_relationships WHERE parent_agency_id = ?',
          [cur],
        )
      : db.prepare(
          'SELECT child_agency_id AS id FROM agency_parent_relationships WHERE parent_agency_id = ?',
        ).all(cur);
    const children = childRows.map((c) => c.id);
    for (const cid of children) {
      if (!cid || seen.has(cid)) continue;
      seen.add(cid);
      ids.push(cid);
      frontier.push(cid);
    }
  }
  return ids;
}

/** @deprecated Use resolveCallerCloud for all account authorization. */
function resolveCaller(db, session) {
  if (session && session.hierarchyRole !== undefined && session.companyId) {
    return {
      localUserId: session.userId,
      localCompanyId: session.companyId,
      role: session.hierarchyRole,
      localAgencyId: session.agencyId || null,
      supabaseUserId: null,
    };
  }
  const get = (sql, params) => {
    if (typeof db.get === 'function') return db.get(sql, params);
    return db.prepare(sql).get(...(Array.isArray(params) ? params : [params]));
  };
  const user = get('SELECT id, company_id, role, status, hierarchy_role, supabase_user_id, must_change_password, parent_user_id FROM users WHERE id = ?', [session.userId]);
  if (!user || String(user.status).toLowerCase() !== 'active') return null;
  const role = resolveHierarchyRole(db, user);
  const link = get(
    `SELECT a.id AS agency_id FROM agency_administrators aa JOIN agencies a ON a.id = aa.agency_id
     WHERE aa.user_id = ? AND aa.status = 'ACTIVE' LIMIT 1`,
    [user.id],
  );
  let localAgencyId = link ? link.agency_id : null;
  if (!localAgencyId && user.hierarchy_role && user.hierarchy_role !== 'customer_tenant') {
    const byCompany = get(
      'SELECT id FROM agencies WHERE company_id = ? LIMIT 1',
      [user.company_id],
    );
    if (byCompany) localAgencyId = byCompany.id;
  }
  if (!localAgencyId && user.hierarchy_role && user.hierarchy_role !== 'customer_tenant' && user.parent_user_id) {
    const byParent = get(
      `SELECT a.id AS agency_id FROM agency_administrators aa JOIN agencies a ON a.id = aa.agency_id
       WHERE aa.user_id = ? AND aa.status = 'ACTIVE' LIMIT 1`,
      [user.parent_user_id],
    );
    if (byParent) localAgencyId = byParent.agency_id;
    if (!localAgencyId) {
      const byParentCompany = get(
        `SELECT a.id AS agency_id FROM agencies a
         JOIN users pu ON pu.company_id = a.company_id
         JOIN agency_administrators aa ON aa.agency_id = a.id AND aa.status = 'ACTIVE'
         WHERE pu.id = ? LIMIT 1`,
        [user.parent_user_id],
      );
      if (byParentCompany) localAgencyId = byParentCompany.agency_id;
    }
    if (!localAgencyId && user.hierarchy_role && user.hierarchy_role !== 'customer_tenant') {
      const byOwnCompany = get(
        'SELECT id FROM agencies WHERE company_id = ? LIMIT 1',
        [user.company_id],
      );
      if (byOwnCompany) localAgencyId = byOwnCompany.id;
    }
  }
  return {
    localUserId: user.id,
    localCompanyId: user.company_id,
    role,
    localAgencyId,
    supabaseUserId: user.supabase_user_id || null,
  };
}

module.exports = {
  // Supabase-backed (authoritative)
  resolveCallerCloud,
  readVisibleAgencyIds,
  readAccessibleCompanyIds,
  readAccountInfo,
  // Legacy (internal only, not for account hierarchy)
  resolveHierarchyRole,
  getVisibleAgencyIds,
  resolveCaller,
};

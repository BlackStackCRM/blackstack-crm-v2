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
const { ValidationError, AuthorizationError, NotFoundError, AppError } = require('../utils/errors');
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

// ============================================================================
// CHILD ACCOUNT CREATION (restored — My Hierarchy "Create Sub-Agency" /
// "Create Customer Tenant" workflow)
//
// The PHASE 1 retirement deleted createChildAccount()/generatePassword() along
// with POST /api/accounts/create, so a Distribution Agency could no longer
// create Sub-Agencies or Customer/Tenant accounts from My Hierarchy. They are
// restored here as a SUPERABASE-FIRST flow implemented entirely through the
// trusted provisioning Edge Function (provision-agency-admin):
//
//   * The CALLER's identity, role and agency scope are resolved from the
//     session JWT claims (verified against the live Supabase profile by
//     authMiddleware on every request) — never from the request body.
//   * The CHILD's Supabase Auth identity, profile, agency row,
//     agency_parent_relationships / customer_tenant_agencies mapping are
//     created by the Edge Function under the service role, with the parent
//     agency and provider company resolved from TRUSTED server-side data.
//   * The creation matrix is enforced twice: here (assertCanCreate) and again
//     inside the Edge Function (HIERARCHY_FORBIDDEN fail-closed).
//
// No service-role credential is used by, or shipped with, the desktop app.
// ============================================================================

const crypto = require('crypto');
const { getConn } = require('../utils/db');
const { generateId } = require('../utils/generateId');
const { localIdToCloudUuid } = require('./supabase.service');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolve a parent agency id to its LOCAL id. Mother Company API payloads can
 * carry Supabase UUIDs; the local mirror keys relationships on local ids. If the
 * value is a UUID that is not a local agency id, try the deterministic
 * local→cloud mapping in reverse (localIdToCloudUuid) so the new sub-agency
 * still appears under the right Distribution Agency locally.
 */
function resolveLocalParent(db, parentId) {
  if (!parentId) return null;
  if (db.get('SELECT id FROM agencies WHERE id = ? LIMIT 1', [parentId])) return parentId;
  let rows = [];
  try { rows = db.all('SELECT id FROM agencies') || []; } catch { return parentId; }
  for (const row of rows) {
    try {
      if (localIdToCloudUuid(row.id) === parentId) return row.id;
    } catch { /* non-mappable id */ }
  }
  return parentId;
}

/**
 * Best-effort LOCAL mirror of a successfully provisioned cloud account.
 * The Edge Function is authoritative in Supabase; the desktop's operational
 * store (SQLite) must also contain the new agency/company, relationship, admin
 * link and user so My Hierarchy lists it immediately. Failures are logged but
 * never fail the creation response — Supabase remains the source of truth.
 */
function mirrorChildAccountLocally({ targetRole, cloudUserId, account, caller, localParentId, email, fullName, password }) {
  try {
    const db = getConn();
    const parentLocal = resolveLocalParent(db, localParentId);
    const provider = (account && account.provider_company_id) || caller.localCompanyId || 'default';
    const username = String(email || '').split('@')[0];
    const display = String(fullName || username);
    const passwordHash = require('bcryptjs').hashSync(String(password || ''), 10);
    db.transaction(() => {
      if (targetRole === 'sub_agency') {
        const companyId = `company_${cloudUserId}`;
        const code = 'SUB-' + String(cloudUserId).replace(/-/g, '').slice(0, 8).toUpperCase();
        db.run('INSERT OR IGNORE INTO companies (id, name, status) VALUES (?, ?, ?)',
          [provider, provider === 'default' ? 'Default Provider' : provider, 'ACTIVE']);
        db.run('INSERT OR IGNORE INTO companies (id, name, status) VALUES (?, ?, ?)',
          [companyId, display, 'ACTIVE']);
        db.run('INSERT OR IGNORE INTO agencies (id, company_id, provider_company_id, name, agency_code, status) VALUES (?, ?, ?, ?, ?, ?)',
          [cloudUserId, companyId, provider, display, code, 'PENDING']);
        db.run('INSERT OR IGNORE INTO agency_parent_relationships (child_agency_id, parent_agency_id, created_by) VALUES (?, ?, ?)',
          [cloudUserId, parentLocal, caller.supabaseUserId || null]);
        const userId = generateId('usr');
        db.run(`INSERT OR IGNORE INTO users
          (id, company_id, username, email, password_hash, full_name, role, status,
           hierarchy_role, must_change_password, supabase_user_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 'sub_agency', 1, ?, CURRENT_TIMESTAMP)`,
          [userId, companyId, username, email, passwordHash, display, 'AGENCY_ADMIN', cloudUserId]);
        db.run(`INSERT OR IGNORE INTO agency_administrators
          (id, agency_id, user_id, company_id, role_code, assigned_by, assigned_at, status)
          VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, 'ACTIVE')`,
          [generateId('aa'), cloudUserId, userId, companyId, 'AGENCY_ADMIN', caller.supabaseUserId || null]);
      } else {
        const companyId = 'cmp_' + String(cloudUserId).replace(/-/g, '');
        db.run('INSERT OR IGNORE INTO companies (id, name, status) VALUES (?, ?, ?)',
          [companyId, display, 'ACTIVE']);
        if (localParentId) {
          db.run('INSERT OR IGNORE INTO customer_tenant_agencies (company_id, agency_id, provider_company_id, assigned_by) VALUES (?, ?, ?, ?)',
            [companyId, parentLocal, provider, caller.supabaseUserId || null]);
          db.run('INSERT OR IGNORE INTO customer_tenant_agency_history (id, company_id, old_agency_id, new_agency_id, changed_by) VALUES (?, ?, NULL, ?, ?)',
            [generateId('ctah'), companyId, parentLocal, caller.supabaseUserId || null]);
        }
        const userId = generateId('usr');
        db.run(`INSERT OR IGNORE INTO users
          (id, company_id, username, email, password_hash, full_name, role, status,
           hierarchy_role, must_change_password, supabase_user_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 'customer_tenant', 1, ?, CURRENT_TIMESTAMP)`,
          [userId, companyId, username, email, passwordHash, display, 'CUSTOMER_ADMIN', cloudUserId]);
      }
    });
  } catch (e) {
    console.error('[rbac] local mirror of created account failed:', e && e.message ? e.message : String(e));
  }
}

/** Generate a strong random password (server-side; 20 chars, 4 classes). */
function generatePassword() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%&*?';
  const bytes = crypto.randomBytes(20);
  let out = '';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

/** Creation matrix — which hierarchy role may create which child role. */
const CREATION_MATRIX = Object.freeze({
  platform: ['agency', 'sub_agency', 'customer_tenant'],
  agency: ['sub_agency', 'customer_tenant'],
  sub_agency: ['customer_tenant'],
  customer_tenant: [],
});

/**
 * Validate a creation request against the caller's role + subtree.
 * The parent agency is ALWAYS the caller's own agency for hierarchy callers
 * (subtree ownership); a client-supplied parent id must match it or, for a
 * Sub-Agency creating a customer, be one of its own children.
 */
function assertCanCreate(caller, { role: targetRole, parentAgencyId }) {
  if (!caller || !caller.role) throw new AuthorizationError('Authentication required.');
  if (!CREATION_MATRIX[caller.role] || !CREATION_MATRIX[caller.role].includes(targetRole)) {
    throw new AuthorizationError(`Role "${caller.role}" cannot create "${targetRole}" accounts.`);
  }
  // The platform operator administers the whole tree.
  if (caller.role === 'platform') return;
  if (!caller.localAgencyId) {
    throw new AuthorizationError('Your account is not linked to an agency.');
  }
  // The parent for any hierarchy caller is its own agency (DA) or itself (SA).
  // A requested parent must be the caller's own agency — anything else is the
  // #1 privilege-escalation vector and is rejected outright.
  if (parentAgencyId && String(parentAgencyId) !== String(caller.localAgencyId)) {
    throw new AuthorizationError('The target parent agency is outside your scope.');
  }
}

/**
 * Create a child account through the trusted provisioning Edge Function.
 *
 * `caller` comes from the verified session (hierarchyRole/agencyId claims
 * proven against the live Supabase profile); intent comes ONLY from the
 * request body's email/password/targetRole.
 *
 * @returns {{ supabaseUserId:string, email:string, username:string,
 *             role:string, parentAgencyId:string|null, created:boolean }}
 */
async function createChildAccount(caller, { email, password, targetRole, displayName, parentAgencyId, legal_name, address, city, state, country, pincode }) {
  assertCanCreate(caller, { role: targetRole, parentAgencyId });

  const mail = String(email || '').trim().toLowerCase();
  const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  if (!EMAIL_SHAPE.test(mail)) {
    throw new ValidationError('Account creation failed.', { email: 'A valid email address is required.' });
  }
  if (!password || password.length < 10) {
    throw new ValidationError('Account creation failed.', { password: 'Password must be at least 10 characters.' });
  }

  const provision = require('./agency-admin-provision');
  if (!provision.isProvisioningConfigured()) {
    throw new AppError('Provisioning service not configured', 'PROVISION_NOT_CONFIGURED', 503);
  }
  const { getUserAccessToken } = require('../auth/userTokenProvider');
  const callerJwt = await getUserAccessToken();
  if (!callerJwt) {
    throw new AppError('Cannot provision the account: no cloud session.', 'PROVISION_NO_CLOUD_SESSION', 502);
  }
  const bearer = `Bearer ${callerJwt}`;
  const fullName = displayName || mail.split('@')[0];
  const username = mail.split('@')[0];

  // The Edge Function resolves the parent agency (caller's own verified
  // agency) and the provider company from TRUSTED Supabase data. A Mother
  // Company caller may pass an explicit parent (validated there); every other
  // role's parent is always the caller's own agency and is never taken from
  // the request.
  let effectiveParent = caller.localAgencyId;
  let cloudParentForEdge = null;
  if (targetRole === 'sub_agency' && caller.role === 'platform') {
    effectiveParent = parentAgencyId || caller.localAgencyId || null;
    cloudParentForEdge = effectiveParent && !UUID_RE.test(effectiveParent)
      ? localIdToCloudUuid(effectiveParent)
      : effectiveParent;
  }
  const result = targetRole === 'sub_agency'
    ? await provision.provisionSubAgencyAuthUser({
      email: mail, password, fullName, name: fullName, username,
      parentAgencyId: cloudParentForEdge, callerJwt: bearer,
    })
    : await provision.provisionCustomerAuthUser({ email: mail, password, parentAgencyId: caller.localAgencyId, fullName, username, customerName: fullName, callerJwt: bearer, legal_name, address, city, state, country, pincode });

  const user = (result && result.user) || {};

  // Phase 1G: ONE audit entry for a COMPLETED customer-tenant creation via
  // this route. `created:false` is the Edge Function's idempotent retry
  // (existing identity returned) — no duplicate entry is written for it.
  if (targetRole === 'customer_tenant') {
    try {
      const { ACTIONS, auditCustomerTenant } = require('./customerTenantAudit.service');
      const { supabaseCreateClient, getSupabaseUrl, getAnonKey } = require('../config/supabase');
      let auditClient = null;
      try {
        auditClient = supabaseCreateClient(getSupabaseUrl(), getAnonKey(), {
          global: { headers: { Authorization: `Bearer ${callerJwt}` } },
          auth: { persistSession: false, autoRefreshToken: false },
        });
      } catch { /* skip-safe below */ }
      const auditRes = await auditCustomerTenant({
        supabase: auditClient,
        action: ACTIONS.CREATED,
        ownerAgencyId: caller.localAgencyId,
        actor: { supabaseUserId: caller.supabaseUserId || null, userId: caller.localUserId || caller.localAgencyId || null },
        entityId: (result.account && result.account.id) || user.id,
        newValues: {
          email: user.email || mail,
          name: fullName,
          role: targetRole,
          agency_id: caller.localAgencyId,
          parent_agency_id: result.account ? result.account.parent_agency_id : null,
          created: Boolean(result && result.created),
        },
      });
      if (!auditRes.ok && !auditRes.skipped) {
        console.warn('[audit] createChildAccount business op succeeded but audit write failed:', { error: auditRes.error && auditRes.error.message });
      }
    } catch (auditErr) {
      console.warn('[audit] createChildAccount audit threw (business op unaffected):', auditErr && auditErr.message);
    }
  }

  mirrorChildAccountLocally({
    targetRole,
    cloudUserId: user.id,
    account: result.account,
    caller,
    localParentId: targetRole === 'sub_agency' ? effectiveParent : caller.localAgencyId,
    email: mail,
    fullName,
    password,
  });

  return {
    supabaseUserId: user.id || null,
    email: user.email || mail,
    username: mail,
    role: targetRole,
    parentAgencyId: targetRole === 'sub_agency' ? effectiveParent : caller.localAgencyId,
    created: Boolean(result && result.created),
  };
}

module.exports = {
  // Supabase-backed (authoritative)
  resolveCallerCloud,
  readVisibleAgencyIds,
  readAccessibleCompanyIds,
  readAccountInfo,
  // Child account creation (Edge-Function-backed, Supabase-first)
  CREATION_MATRIX,
  generatePassword,
  assertCanCreate,
  createChildAccount,
  // Legacy (internal only, not for account hierarchy)
  resolveHierarchyRole,
  getVisibleAgencyIds,
  resolveCaller,
};

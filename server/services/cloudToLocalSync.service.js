/**
 * CLOUD → LOCAL IDENTITY SYNC  (Supabase profiles = source of truth)
 *
 * PHASE 1P-J: Supabase is now the ONLY authority for login identity,
 * role, agency association, parent, must-change flag, and account status.
 * The local SQLite account tables (users, agencies, agency_administrators,
 * agency_parent_relationships) are NO LONGER MIRRORED from Supabase.
 *
 * This module is retained ONLY for:
 *   - Mother Company bootstrap mirror (local session anchor for admin@blackstack.local)
 *   - Non-account operational data that may still need local caching
 *
 * Rules:
 *   - The profile is read AS THE USER (Authorization: Bearer <access_token>) so
 *     RLS `profiles_self_read` exposes exactly the caller's own row.
 *   - Missing / unreadable / invalid / inactive profiles are handled EXPLICITLY;
 *     a privileged role is NEVER assigned by default.
 *   - The local `users.password_hash` column is NOT a credential (sentinel only).
 *   - No secret is logged or returned.
 *   - Account hierarchy/identity writes to local DB are REMOVED.
 */

const { isUuid } = require('../database/motherCompanyBootstrap');
const { ensureMotherCompanyAdmin, MOTHER_COMPANY, resolveBootstrapIdentity } = require('../database/motherCompanyBootstrap');
const {
  getSupabaseClient,
  isConfigured,
  getSupabaseUrl,
  getAnonKey,
  supabaseCreateClient,
} = require('../config/supabase');

/** Build a client that reads RLS rows AS the authenticated user. */
function authedClient(accessToken) {
  if (!accessToken) return getSupabaseClient();
  try {
    return supabaseCreateClient(getSupabaseUrl(), getAnonKey(), {
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
  } catch {
    return getSupabaseClient();
  }
}

/** Read the authenticated user's own profile (authoritative identity). */
async function readAuthenticatedProfile(sb, supabaseUserId) {
  const { data, error } = await sb
    .from('profiles')
    .select('user_id, username, role, agency_id, parent_user_id, must_change_password, is_active')
    .eq('user_id', supabaseUserId)
    .limit(1);
  if (error) throw new Error(error.message || 'profiles lookup failed');
  return Array.isArray(data) ? (data[0] || null) : (data || null);
}

/**
 * Pull the authenticated user's identity from Supabase.
 * NO LONGER writes local account mirror rows (users, agencies, etc.).
 * ONLY ensures Mother Company bootstrap mirror for admin@blackstack.local.
 *
 * @param {object} db         better-sqlite3-style handle
 * @param {{email?:string, supabaseUserId?:string, accessToken?:string, refreshToken?:string}} identity
 * @param {object} log        logger (defaults to console)
 * @returns {Promise<{synced:boolean, reason?:string, role?:string, companyId?:string, agencyId?:string|null}>}
 */
async function syncUserCompanyFromCloud(db, identity, log = console) {
  const email = String((identity && identity.email) || '').trim().toLowerCase();
  const supabaseUserId = identity && identity.supabaseUserId;
  const accessToken = identity && identity.accessToken;

  if (!isConfigured()) return { synced: false, reason: 'UNCONFIGURED' };
  if (!supabaseUserId || !isUuid(supabaseUserId)) {
    log.warn && log.warn('[cloud-sync] missing/invalid supabaseUserId');
    return { synced: false, reason: 'NO_IDENTITY' };
  }

  // Platform administrator self-heal (identity proven by the Supabase UUID,
  // never by email alone).
  const mcIdentity = resolveBootstrapIdentity();
  if (email === mcIdentity.email && supabaseUserId === mcIdentity.supabaseUserId) {
    const res = ensureMotherCompanyAdmin(db, { supabaseUserId, log });
    // Healthy outcomes: row created now, OR pre-existing mirror already bound
    // to this verified UUID (created:false with matching supabaseUserId).
    const ok = !!res && (res.ok === true || res.created === true
      || (!!res.userId && String(res.supabaseUserId || '') === mcIdentity.supabaseUserId));
    if (!ok) return { synced: false, reason: (res && res.reason) || 'BOOTSTRAP_FAILED' };
    log.info && log.info('[cloud-sync] Mother Company mirror ensured');
    return { synced: true, reason: 'PLATFORM_ADMIN', role: 'platform', companyId: MOTHER_COMPANY.companyId, agencyId: null };
  }

  let profile;
  try {
    profile = await readAuthenticatedProfile(authedClient(accessToken), supabaseUserId);
  } catch (e) {
    log.warn && log.warn('[cloud-sync] profile read failed:', e.message);
    return { synced: false, reason: 'PROFILE_READ_ERROR' };
  }
  if (!profile) {
    log.warn && log.warn('[cloud-sync] no authenticated profile for', supabaseUserId);
    return { synced: false, reason: 'NO_PROFILE' };
  }

  const role = String(profile.role || '').toLowerCase();
  const validRoles = ['agency', 'sub_agency', 'customer_tenant', 'platform'];
  if (!validRoles.includes(role)) {
    log.error && log.error('[cloud-sync] invalid/missing profile role — refusing default role');
    return { synced: false, reason: 'INVALID_ROLE' };
  }
  if (profile.is_active === false) {
    log.warn && log.warn('[cloud-sync] profile is inactive for', supabaseUserId);
    return { synced: false, reason: 'INACTIVE' };
  }

  // NO LOCAL MIRROR WRITES for account hierarchy.
  // Supabase is the sole authority. Local SQLite account tables are not maintained.
  // The local session anchor for non-platform users will be created on-demand
  // by the login flow if needed, but hierarchy/role comes from Supabase.

  log.info && log.info(`[cloud-sync] Verified ${email} (role=${role}) - no local mirror writes`);
  return { synced: true, reason: 'OK', role, companyId: null, agencyId: profile.agency_id || null };
}

module.exports = { syncUserCompanyFromCloud };
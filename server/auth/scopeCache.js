'use strict';

/**
 * PHASE 4 PERFORMANCE FIX 1 — per-session authorization/scope cache.
 *
 * WHAT IS CACHED (TTL, default 60 s, per authenticated identity):
 *   - cloudProfile        (readCloudProfile result)
 *   - visibleAgencyIds    (visible_agency_ids RPC)
 *   - accessibleCompanyIds+accountInfoMap (scope + per-company enrichment)
 *
 * SAFETY CONTRACT (owner-mandated constraints):
 *   C1. Cache key = supabaseUserId (the authenticated cloud identity).
 *       Entries from one identity are NEVER served to another: the accessor
 *       recomputes the key from the CURRENT request's verified token subject
 *       on every call, so a different agency/user can never read another's
 *       scope.
 *   C2. FAIL-CLOSED VALIDITY IS NOT CACHED. assertUserStillValid() (the
 *       profiles.is_active + agencies.status check) runs on EVERY request
 *       exactly as before — a deactivated user, suspended agency, or revoked
 *       session is rejected immediately even while cached scope exists.
 *   C3. refreshSessionAuthorization() (permission codes from hierarchyRole)
 *       is NOT cached — it stays a pure local mapping, so permission changes
 *       to the role mapping take effect instantly.
 *   C4. invalidate(userId) is exported and called by account state changes
 *       (deactivation / agency status change paths). Unknown identities
 *       purge the whole cache.
 *   C5. TTL expiry => miss => fresh Supabase reads => fail-closed on error
 *       (the cached value is only USED, never trusted past its TTL).
 *   C6. No secrets cached. Only IDs, names, types and permission inputs.
 */

/**
 * TTL in ms. Floor 20 ms so tests can exercise expiry; default 60 s.
 * NOTE: evaluated at require-time (env override supported).
 */
const TTL_MS = (() => {
  const raw = parseInt(process.env.SCOPE_CACHE_TTL_MS, 10);
  if (Number.isFinite(raw) && raw >= 20) return raw;
  return 60_000;
})();

/** @type {Map<string, {expiresAt:number, data:object}>} key = supabaseUserId */
const cache = new Map();

function now() { return Date.now(); }

function pruneExpired() {
  const t = now();
  for (const [k, v] of cache) if (v.expiresAt <= t) cache.delete(k);
}

function keyFor(supabaseUserId) {
  const k = String(supabaseUserId || '');
  if (!k) throw new Error('scope-cache: supabaseUserId required');
  return k;
}

/** Read a cached section for THIS identity, or null when absent/expired. */
function get(supabaseUserId, section) {
  pruneExpired();
  const k = keyFor(supabaseUserId);
  const entry = cache.get(k);
  if (!entry || entry.expiresAt <= now()) return null;
  return entry.data[section] ?? null;
}

/** Store a section for THIS identity. */
function set(supabaseUserId, section, value) {
  pruneExpired();
  const entry = cache.get(keyFor(supabaseUserId)) || { expiresAt: now() + TTL_MS, data: {} };
  // Keep the ORIGINAL expiry so a long-lived session cannot chain TTLs forever.
  entry.data[section] = value;
  cache.set(keyFor(supabaseUserId), entry);
  return value;
}

/** Invalidate one identity (call on deactivation/reassignment/permission change). */
function invalidate(supabaseUserId) {
  if (!supabaseUserId) { cache.clear(); return true; }
  cache.delete(keyFor(supabaseUserId));
  return true;
}

/** Invalidate everything (role mapping changes, tests, logout-all). */
function invalidateAll() { cache.clear(); }

function size() { pruneExpired(); return cache.size; }

module.exports = { get, set, invalidate, invalidateAll, size, TTL_MS };

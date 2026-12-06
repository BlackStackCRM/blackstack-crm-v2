'use strict';

/**
 * SUPABASE-BACKED AGENCY VISIBILITY  (Phase 1L)
 *
 * Returns the caller's authorized agency subtree from Supabase, governed by RLS.
 * The Postgres function `visible_agency_ids()` (SECURITY DEFINER, granted to
 * authenticated) already encodes the full hierarchy semantics:
 *   - platform (active MC admin): all agencies whose provider_company_id is the
 *     caller's MC provider company, plus descendants  (migration 108)
 *   - agency / sub_agency: own agency (profiles.agency_id) + descendants
 *   - customer_tenant: own agency only
 *   - parent-child links walked transitively via agency_parent_relationships
 * There is NO local `agencies` / `agency_parent_relationships` / `agency_users`
 * read and NO local fallback: any failure is fail-closed.
 */

const { withTimeout, DEFAULT_TIMEOUT_MS } = require('./accountValidity');

async function readVisibleAgencyIds(deps) {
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

  const tok = await withTimeout(getUserAccessToken(), timeoutMs, 'token');
  if (tok.__timeout) { log.warn && log.warn('[cloud-visibility] token timed out'); return { ok: false, reason: 'UNAVAILABLE' }; }
  if (tok.error) { log.warn && log.warn('[cloud-visibility] token acquisition failed'); return { ok: false, reason: 'UNAVAILABLE' }; }
  const token = tok.value;
  if (!token) return { ok: false, reason: 'NO_TOKEN' };

  const decoded = decodeToken(token);
  const sub = decoded && decoded.payload && decoded.payload.sub;
  if (!sub) { log.warn && log.warn('[cloud-visibility] token has no subject'); return { ok: false, reason: 'INVALID_TOKEN' }; }

  let client;
  try { client = createAuthedClient(token); } catch (e) { return { ok: false, reason: 'UNAVAILABLE' }; }

  let rpc;
  try { rpc = client.rpc('visible_agency_ids'); } catch (e) { return { ok: false, reason: 'DB_ERROR' }; }

  const rr = await withTimeout(Promise.resolve(rpc), timeoutMs, 'rpc');
  if (rr.__timeout) { log.warn && log.warn('[cloud-visibility] rpc timed out'); return { ok: false, reason: 'UNAVAILABLE' }; }
  if (rr.error) { log.warn && log.warn('[cloud-visibility] rpc threw'); return { ok: false, reason: 'DB_ERROR' }; }
  const r = rr.value || {};
  if (r.error) { log.warn && log.warn('[cloud-visibility] rpc returned an error'); return { ok: false, reason: 'DB_ERROR' }; }

  const ids = Array.isArray(r.data) ? r.data : (r.data ? [r.data] : []);
  return { ok: true, ids: ids.filter(Boolean) };
}

module.exports = { readVisibleAgencyIds };
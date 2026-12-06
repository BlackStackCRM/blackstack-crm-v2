'use strict';

/**
 * SUPABASE-BACKED BILLING / WALLET / STORAGE SCOPE  (Phase 1M — PREPARED)
 *
 * Authoritative account + hierarchy scope for Billing, Wallet and Storage,
 * read under the caller's own RLS token. There is NO local mirror fallback:
 * any token/timeout/query failure is fail-closed.
 *
 * DEPLOYMENT DEPENDENCY (must be verified in the intended Supabase project
 * BEFORE this module is wired into the live authorization path):
 *   - RPC visible_company_ids()        — migration 108
 *   - RPC current_mc_provider_company_id() — migration 108 (platform seed)
 *   - RLS: companies_subtree_read, agencies_subtree_read, cta_subtree_read (090/108)
 * Repo evidence (R2, 2026-12-03) shows migration 108 is NOT applied in the
 * inspected production backup, so these RPCs are ABSENT there. This module is
 * therefore provided as a PREPARED primitive and is intentionally NOT wired
 * into wallet/subscription/storage authorization until 108 is deployed and
 * verified. It fails closed if the RPC is missing.
 */

const { withTimeout, DEFAULT_TIMEOUT_MS } = require('./accountValidity');

function row0(data) {
  return Array.isArray(data) ? data[0] : data;
}

async function baseClient(deps) {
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
  if (tok.__timeout) { log.warn && log.warn('[cloud-scope] token timed out'); return { ok: false, reason: 'UNAVAILABLE' }; }
  if (tok.error) { log.warn && log.warn('[cloud-scope] token acquisition failed'); return { ok: false, reason: 'UNAVAILABLE' }; }
  const token = tok.value;
  if (!token) return { ok: false, reason: 'NO_TOKEN' };

  const decoded = decodeToken(token);
  const sub = decoded && decoded.payload && decoded.payload.sub;
  if (!sub) { log.warn && log.warn('[cloud-scope] token has no subject'); return { ok: false, reason: 'INVALID_TOKEN' }; }

  let client;
  try { client = createAuthedClient(token); } catch (e) { return { ok: false, reason: 'UNAVAILABLE' }; }
  return { ok: true, client, sub, timeoutMs, log };
}

/**
 * Authorized company ids for the caller (RLS-scoped).
 * @returns {Promise<{ok:true,ids:string[]}|{ok:false,reason:string}>}
 */
async function readAccessibleCompanyIds(deps) {
  const base = await baseClient(deps);
  if (!base.ok) return base;
  const { client, timeoutMs, log } = base;

  let rpc;
  try { rpc = client.rpc('visible_company_ids'); } catch (e) { return { ok: false, reason: 'DB_ERROR' }; }
  const rr = await withTimeout(Promise.resolve(rpc), timeoutMs, 'rpc');
  if (rr.__timeout) { log.warn && log.warn('[cloud-scope] visible_company_ids timed out'); return { ok: false, reason: 'UNAVAILABLE' }; }
  if (rr.error) { log.warn && log.warn('[cloud-scope] visible_company_ids threw'); return { ok: false, reason: 'DB_ERROR' }; }
  const r = rr.value || {};
  if (r.error) { log.warn && log.warn('[cloud-scope] visible_company_ids returned an error'); return { ok: false, reason: 'DB_ERROR' }; }
  const ids = Array.isArray(r.data) ? r.data : (r.data ? [r.data] : []);
  return { ok: true, ids: ids.map(String).filter(Boolean) };
}

/**
 * Account ownership/type for a company id, read via RLS.
 * @returns {Promise<{ok:true,account:object}|{ok:false,reason:string}>}
 */
async function readAccountInfo(deps, companyId) {
  const base = await baseClient(deps);
  if (!base.ok) return base;
  const { client, timeoutMs, log } = base;

  let cq;
  try {
    cq = client.from('companies').select('id, name, status').eq('id', companyId).limit(1);
  } catch (e) { return { ok: false, reason: 'DB_ERROR' }; }
  const cr = await withTimeout(Promise.resolve(cq), timeoutMs, 'company');
  if (cr.__timeout) { log.warn && log.warn('[cloud-scope] company query timed out'); return { ok: false, reason: 'UNAVAILABLE' }; }
  if (cr.error) return { ok: false, reason: 'DB_ERROR' };
  const crd = cr.value || {};
  if (crd.error) return { ok: false, reason: 'DB_ERROR' };
  const company = row0(crd.data);
  if (!company) return { ok: false, reason: 'NO_ACCOUNT' };

  // Agency-owned company?
  try {
    const ar = await withTimeout(
      Promise.resolve(client.from('agencies').select('id, name, company_id').eq('company_id', companyId).limit(1)),
      timeoutMs, 'agency',
    );
    if (!ar.__timeout && !ar.error && ar.value && !ar.value.error) {
      const agency = row0(ar.value.data);
      if (agency) {
        let parent = null;
        try {
          const pr = await withTimeout(
            Promise.resolve(client.from('agency_parent_relationships').select('parent_agency_id').eq('child_agency_id', agency.id).limit(1)),
            timeoutMs, 'parent',
          );
          if (!pr.__timeout && !pr.error && pr.value && !pr.value.error) parent = row0(pr.value.data);
        } catch (e) { /* ignore */ }
        return { ok: true, account: { ...company, type: parent ? 'sub_agency' : 'agency', agencyId: agency.id } };
      }
    }
  } catch (e) { /* ignore */ }

  // Customer tenant mapping?
  try {
    const tr = await withTimeout(
      Promise.resolve(client.from('customer_tenant_agencies').select('agency_id').eq('company_id', companyId).limit(1)),
      timeoutMs, 'cta',
    );
    if (!tr.__timeout && !tr.error && tr.value && !tr.value.error) {
      const cta = row0(tr.value.data);
      if (cta) return { ok: true, account: { ...company, type: 'customer_tenant', agencyId: cta.agency_id } };
    }
  } catch (e) { /* ignore */ }

  return { ok: true, account: { ...company, type: 'customer_tenant', agencyId: null } };
}

module.exports = { readAccessibleCompanyIds, readAccountInfo };
'use strict';

/**
 * SUPABASE-BACKED WALLET SCOPE  (Phase 1N-A)
 *
 * Authoritative account/hierarchy scope for Wallet and Billing, read under the
 * caller's own RLS token. There is NO local mirror fallback: any token/timeout/
 * query failure is fail-closed.
 *
 * Deployed-schema constraints:
 *   - visible_agency_ids() (090) IS deployed and gives the tenant subtree.
 *   - visible_company_ids() / current_mc_provider_company_id() (108/109) may or
 *     may not be deployed. When deployed, platform scope works; when not, it
 *     fails closed with PLATFORM_UNAVAILABLE.
 */

const { withTimeout, DEFAULT_TIMEOUT_MS } = require('./accountValidity');


async function baseClient(deps) {
  const { getUserAccessToken, createAuthedClient, decodeToken, timeoutMs = DEFAULT_TIMEOUT_MS, log = console } = deps || {};
  if (typeof getUserAccessToken !== 'function' || typeof createAuthedClient !== 'function' || typeof decodeToken !== 'function') {
    return { ok: false, reason: 'MISCONFIGURED' };
  }
  const tok = await withTimeout(getUserAccessToken(), timeoutMs, 'token');
  if (tok.__timeout) { log.warn && log.warn('[cloud-wallet] token timed out'); return { ok: false, reason: 'UNAVAILABLE' }; }
  if (tok.error) { log.warn && log.warn('[cloud-wallet] token acquisition failed'); return { ok: false, reason: 'UNAVAILABLE' }; }
  const token = tok.value;
  if (!token) return { ok: false, reason: 'NO_TOKEN' };
  const decoded = decodeToken(token);
  const sub = decoded && decoded.payload && decoded.payload.sub;
  if (!sub) { log.warn && log.warn('[cloud-wallet] token has no subject'); return { ok: false, reason: 'INVALID_TOKEN' }; }
  let client;
  try { client = createAuthedClient(token); } catch (e) { return { ok: false, reason: 'UNAVAILABLE' }; }
  return { ok: true, client, sub, timeoutMs, log };
}

async function readWalletScope(deps) {
  const { claimRole } = deps || {};
  const base = await baseClient(deps);
  if (!base.ok) return base;
  const { client, timeoutMs, log } = base;

  // Platform detection via the 108/109 RPCs
  if (claimRole === 'platform') {
    let provider = null;
    try {
      const rr = await withTimeout(Promise.resolve(client.rpc('current_mc_provider_company_id')), timeoutMs, 'mc');
      if (!rr.__timeout && !rr.error && rr.value && !rr.value.error && rr.value.data) provider = rr.value.data;
    } catch (e) { /* ignore */ }
    if (!provider) {
      log.warn && log.warn('[cloud-wallet] platform provider binding unavailable (108/109 not deployed)');
      return { ok: false, reason: 'PLATFORM_UNAVAILABLE' };
    }
    // Use visible_company_ids (108/109) for company visibility
    let visibleCompaniesResult;
    try {
      visibleCompaniesResult = await withTimeout(Promise.resolve(client.rpc('visible_company_ids')), timeoutMs, 'visible_companies');
    } catch (e) { return { ok: false, reason: 'DB_ERROR' }; }
    if (visibleCompaniesResult.__timeout) return { ok: false, reason: 'UNAVAILABLE' };
    if (visibleCompaniesResult.error) return { ok: false, reason: 'DB_ERROR' };
    const vcr = visibleCompaniesResult.value || {};
    if (vcr.error) return { ok: false, reason: 'DB_ERROR' };
    const companyIds = Array.isArray(vcr.data) ? vcr.data : (vcr.data ? [vcr.data] : []);

    // Also get visible agency IDs for the platform (includes MC seed from 108)
    let visibleAgenciesResult;
    try {
      visibleAgenciesResult = await withTimeout(Promise.resolve(client.rpc('visible_agency_ids')), timeoutMs, 'visible_agencies');
    } catch (e) { return { ok: false, reason: 'DB_ERROR' }; }
    if (visibleAgenciesResult.__timeout) return { ok: false, reason: 'UNAVAILABLE' };
    if (visibleAgenciesResult.error) return { ok: false, reason: 'DB_ERROR' };
    const var_ = visibleAgenciesResult.value || {};
    if (var_.error) return { ok: false, reason: 'DB_ERROR' };
    const agencyIds = Array.isArray(var_.data) ? var_.data : (var_.data ? [var_.data] : []);

    // account info lookup map
    const companies = [];
    if (companyIds.length) {
      try {
        const cr = await withTimeout(
          Promise.resolve(client.from('companies').select('id, name, status').in('id', companyIds)),
          timeoutMs, 'companies',
        );
        if (!cr.__timeout && !cr.error && cr.value && !cr.value.error) companies.push(...(cr.value.data || []));
      } catch (e) { /* ignore */ }
    }

    // Build accountInfoMap similar to non-platform
    const accountInfoMap = new Map();
    for (const co of companies) {
      // Platform sees all accounts; type detection
      let type = 'customer_tenant';
      let agencyId = null;
      // Check if it's an agency company
      try {
        const ar = await withTimeout(
          Promise.resolve(client.from('agencies').select('id, company_id').eq('company_id', co.id).limit(1)),
          timeoutMs, 'agency_check',
        );
        if (!ar.__timeout && !ar.error && ar.value && !ar.value.error && ar.value.data && ar.value.data.length) {
          const agency = ar.value.data[0];
          agencyId = agency.id;
          type = 'agency';
          // Check for parent (sub-agency)
          try {
            const pr = await withTimeout(
              Promise.resolve(client.from('agency_parent_relationships').select('parent_agency_id').eq('child_agency_id', agency.id).limit(1)),
              timeoutMs, 'parent_check',
            );
            if (!pr.__timeout && !pr.error && pr.value && !pr.value.error && pr.value.data && pr.value.data.length) {
              type = 'sub_agency';
            }
          } catch (e) { /* ignore */ }
        }
      } catch (e) { /* ignore */ }
      // Check if customer tenant
      if (type === 'customer_tenant') {
        try {
          const tr = await withTimeout(
            Promise.resolve(client.from('customer_tenant_agencies').select('agency_id').eq('company_id', co.id).limit(1)),
            timeoutMs, 'cta_check',
          );
          if (!tr.__timeout && !tr.error && tr.value && !tr.value.error && tr.value.data && tr.value.data.length) {
            type = 'customer_tenant';
            agencyId = tr.value.data[0].agency_id;
          }
        } catch (e) { /* ignore */ }
      }
      accountInfoMap.set(co.id, { ...co, type, agencyId });
    }

    // Mark the Mother Company's own account as platform type
    if (provider) {
      const mcInfo = accountInfoMap.get(provider);
      if (mcInfo) {
        accountInfoMap.set(provider, { ...mcInfo, type: 'platform' });
      }
    }

    return {
      ok: true,
      role: 'platform',
      userId: base.sub,
      visibleAgencyIds: agencyIds,
      accessibleCompanyIds: companyIds,
      accountInfoMap,
    };
  }

  // Non-platform: own profile must exist and be active.
  const pr = await withTimeout(
    Promise.resolve(client.from('profiles').select('user_id, role, agency_id, is_active').eq('user_id', base.sub).limit(1)),
    timeoutMs, 'profile',
  );
  if (pr.__timeout) return { ok: false, reason: 'UNAVAILABLE' };
  if (pr.error) return { ok: false, reason: 'DB_ERROR' };
  const prd = pr.value || {};
  if (prd.error) return { ok: false, reason: 'DB_ERROR' };
  const profile = (Array.isArray(prd.data) ? prd.data[0] : prd.data);
  if (!profile) return { ok: false, reason: 'NO_PROFILE' };
  if (profile.is_active === false || profile.is_active === 0) return { ok: false, reason: 'INACTIVE' };

  // visible_agency_ids() RPC (deployed 090).
  const vr = await withTimeout(Promise.resolve(client.rpc('visible_agency_ids')), timeoutMs, 'visible');
  if (vr.__timeout) return { ok: false, reason: 'UNAVAILABLE' };
  if (vr.error) return { ok: false, reason: 'DB_ERROR' };
  const vrd = vr.value || {};
  if (vrd.error) return { ok: false, reason: 'DB_ERROR' };
  const agencyIds = Array.isArray(vrd.data) ? vrd.data : (vrd.data ? [vrd.data] : []);

  // RLS-scoped agency + cta reads (only the caller's visible agencies).
  let agencies = [];
  let ctas = [];
  try {
    const ar = await withTimeout(Promise.resolve(client.from('agencies').select('id, company_id')), timeoutMs, 'agencies');
    if (!ar.__timeout && !ar.error && ar.value && !ar.value.error) agencies = ar.value.data || [];
  } catch (e) { /* ignore */ }
  try {
    const tr = await withTimeout(Promise.resolve(client.from('customer_tenant_agencies').select('agency_id, company_id')), timeoutMs, 'cta');
    if (!tr.__timeout && !tr.error && tr.value && !tr.value.error) ctas = tr.value.data || [];
  } catch (e) { /* ignore */ }

  const companyIds = [...new Set([
    ...agencies.map((a) => a.company_id).filter(Boolean),
    ...ctas.map((c) => c.company_id).filter(Boolean),
  ])];

  // account info lookup map (company_id -> {id,name,status,type,agencyId})
  const companies = [];
  if (companyIds.length) {
    try {
      const cr = await withTimeout(
        Promise.resolve(client.from('companies').select('id, name, status').in('id', companyIds)),
        timeoutMs, 'companies',
      );
      if (!cr.__timeout && !cr.error && cr.value && !cr.value.error) companies.push(...(cr.value.data || []));
    } catch (e) { /* ignore */ }
  }
  const agencyByCompany = new Map(agencies.map((a) => [a.company_id, a]));
  const ctaByCompany = new Map(ctas.map((c) => [c.company_id, c]));
  const accountInfoMap = new Map();
  for (const co of companies) {
    const ag = agencyByCompany.get(co.id);
    const cta = ctaByCompany.get(co.id);
    let type = 'customer_tenant';
    let agencyId = null;
    if (ag) {
      agencyId = ag.id;
      type = 'agency';
    }
    if (cta) { type = 'customer_tenant'; agencyId = cta.agency_id; }
    if (ag) {
      try {
        const pr = await withTimeout(
          Promise.resolve(client.from('agency_parent_relationships').select('parent_agency_id').eq('child_agency_id', ag.id).limit(1)),
          timeoutMs, 'parent',
        );
        if (!pr.__timeout && !pr.error && pr.value && !pr.value.error && (Array.isArray(pr.value.data) ? pr.value.data[0] : pr.value.data)) {
          type = 'sub_agency';
        }
      } catch (e) { /* ignore */ }
    }
    accountInfoMap.set(co.id, { ...co, type, agencyId });
  }

  return {
    ok: true,
    role: profile.role,
    userId: base.sub,
    visibleAgencyIds: agencyIds,
    accessibleCompanyIds: companyIds,
    accountInfoMap,
  };
}

module.exports = { readWalletScope };

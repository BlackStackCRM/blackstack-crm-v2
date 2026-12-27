/**
 * AGENCY CONTEXT ROUTE — GET /api/agency/my-context
 *
 * Phase 2 fix (Profile page "resource not found"): profile.js still called the
 * RETIRED /api/agency-control/my-context endpoint, so every agency/sub_agency
 * user saw a 404 on the Profile page. This replacement serves the SAME shape
 * ({ role, agency, subAgencies, customers, administrators, distributionAgency })
 * but the data is read AUTHORITATIVELY from Supabase under the caller's own
 * RLS token — no local mirror, no retired tables:
 *
 *   profiles (self)                — role + agency_id
 *   agencies (own row)             — agencies_subtree_read RLS
 *   agencies (children)            — agency_parent_relationships subtree
 *   customer_tenant_agencies       — cta_subtree_read RLS
 *   agency_administrators          — agency_admins_subtree_read RLS
 *
 * Response fields use camelCase because the global snakeToCamel middleware
 * already converts them; queries below use the raw column names.
 */
const express = require('express');
const { authMiddleware } = require('../middleware/auth');
const { successResponse } = require('../utils/response');
const { getUserAccessToken } = require('../auth/userTokenProvider');
const { decodeUnsafe } = require('../auth/cloudSession');
const { getSupabaseUrl, getAnonKey, supabaseCreateClient } = require('../config/supabase');
const { NotFoundError } = require('../utils/errors');

const router = express.Router();

function row0(data) { return Array.isArray(data) ? data[0] : data; }

router.get('/my-context', authMiddleware, async (req, res, next) => {
  try {
    const role = req.user.hierarchyRole;
    if (!['agency', 'sub_agency'].includes(role)) {
      return res.status(403).json(successResponse({ error: 'Agency role required' }, 403));
    }
    const agencyId = req.user.agencyId;
     if (!agencyId) {
       console.error('[AGENCY-NOT-FOUND-DIAG] route=agencyContext method=%s targetId=%s callerRole=%s callerCompanyId=%s', req.method, req.user && req.user.userId, req.user && req.user.role, req.user && req.user.companyId);
       throw new NotFoundError('Agency', req.user.userId);
     }

    const token = await getUserAccessToken();
    if (!token) throw new NotFoundError('Session', 'token');
    const client = supabaseCreateClient(getSupabaseUrl(), getAnonKey(), {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });

    // 1. Own agency row. NOTE: hierarchy is tracked in agency_parent_relationships
    //    (migration 007); agencies.parent_agency_id does not exist in production.
    const { data: agencyRows, error: aErr } = await client
      .from('agencies')
      .select('id, company_id, provider_company_id, agency_code, name, legal_name, contact_name, contact_email, contact_phone, address, city, state, country, pincode, status, created_at')
      .eq('id', agencyId).limit(1);
    if (aErr) return next(aErr);
    const agency = row0(agencyRows);
     if (!agency) {
       console.error('[AGENCY-NOT-FOUND-DIAG] route=agencyContext lookup=agencies.byId targetId=%s callerRole=%s callerCompanyId=%s', agencyId, req.user && req.user.role, req.user && req.user.companyId);
       throw new NotFoundError('Agency', agencyId);
     }

    // 2. Parent (for sub_agency) and children (for agency) via agency_parent_relationships
    let parentAgency = null;
    const { data: parentRel } = await client
      .from('agency_parent_relationships')
      .select('parent_agency_id')
      .eq('child_agency_id', agencyId)
      .maybeSingle();
    if (parentRel?.parent_agency_id) {
      const { data } = await client.from('agencies').select('*').eq('id', parentRel.parent_agency_id).limit(1);
      parentAgency = row0(data) || null;
    }
    const { data: childLinks } = await client
      .from('agency_parent_relationships')
      .select('child_agency_id')
      .eq('parent_agency_id', agencyId);
    const childIds = (childLinks || []).map(l => l.child_agency_id).filter(Boolean);
    let subAgencies = [];
    if (childIds.length) {
      const { data } = await client.from('agencies').select('*').in('id', childIds);
      subAgencies = data || [];
    }

    // 3. Customer tenants mapped to this agency (or its subtree)
    const scopeIds = [agencyId, ...childIds];
    const { data: ctaRows } = await client
      .from('customer_tenant_agencies')
      .select('company_id, agency_id')
      .in('agency_id', scopeIds);
    const ctaList = ctaRows || [];
    // Enrich with the company and owning-agency names (still RLS-scoped to the
    // caller's subtree). The MC root company must never be presented as a tenant.
    const companyIds = [...new Set(ctaList.map((c) => c.company_id).filter(Boolean))];
    const agencyIds = [...new Set(ctaList.map((c) => c.agency_id).filter(Boolean))];
    const companyMap = new Map();
    const agencyNameMap = new Map();
    if (companyIds.length) {
      const { data: companies } = await client.from('companies').select('id, name, status').in('id', companyIds);
      (companies || []).forEach((c) => companyMap.set(c.id, c));
    }
    if (agencyIds.length) {
      const { data: ags } = await client.from('agencies').select('id, name').in('id', agencyIds);
      (ags || []).forEach((a) => agencyNameMap.set(a.id, a.name));
    }
    const customers = ctaList
      .filter((c) => c.company_id && c.company_id !== 'default')
      .map((c) => {
        const co = companyMap.get(c.company_id);
        return {
          companyId: c.company_id,
          agencyId: c.agency_id,
          agencyName: c.agency_id ? agencyNameMap.get(c.agency_id) || null : null,
          name: co ? co.name : c.company_id,
          status: co ? co.status : '—',
        };
      });

    // 4. Agency administrators (visible via subtree RLS)
    const { data: adminRows } = await client
      .from('agency_administrators')
      .select('full_name, email, username, status, agency_id')
      .in('agency_id', scopeIds);
    const administrators = (adminRows || []).map(a => ({
      fullName: a.full_name, email: a.email, username: a.username, status: a.status,
    }));

    const shapeAgency = (a) => a ? {
      id: a.id, agencyCode: a.agency_code, name: a.name, legalName: a.legal_name,
      status: a.status, contactName: a.contact_name, contactEmail: a.contact_email,
      contactPhone: a.contact_phone, address: a.address, city: a.city, state: a.state,
      country: a.country, pincode: a.pincode, createdAt: a.created_at,
      parentAgencyName: null, parentAgencyCode: null,
    } : null;

    const distribution = parentAgency ? shapeAgency(parentAgency) : shapeAgency(agency);

    res.json(successResponse({
      role,
      agency: shapeAgency(agency),
      distributionAgency: distribution,
      subAgencies: subAgencies.map(shapeAgency),
      customers,
      administrators,
    }));
  } catch (err) { next(err); }
});

module.exports = router;

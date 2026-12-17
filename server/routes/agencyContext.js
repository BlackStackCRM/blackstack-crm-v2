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
    if (!agencyId) throw new NotFoundError('Agency', req.user.userId);

    const token = await getUserAccessToken();
    if (!token) throw new NotFoundError('Session', 'token');
    const client = supabaseCreateClient(getSupabaseUrl(), getAnonKey(), {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });

    // 1. Own agency row
    const { data: agencyRows, error: aErr } = await client
      .from('agencies')
      .select('id, company_id, provider_company_id, parent_agency_id, agency_code, name, legal_name, contact_name, contact_email, contact_phone, address, city, state, country, pincode, status, created_at')
      .eq('id', agencyId).limit(1);
    if (aErr) return next(aErr);
    const agency = row0(agencyRows);
    if (!agency) throw new NotFoundError('Agency', agencyId);

    // 2. Parent (for sub_agency) and children (for agency)
    let parentAgency = null;
    if (agency.parent_agency_id) {
      const { data } = await client.from('agencies').select('*').eq('id', agency.parent_agency_id).limit(1);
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
    const customers = (ctaRows || []).map(c => ({
      companyId: c.company_id,
      agencyId: c.agency_id,
      name: c.company_id,
      status: '—',
    }));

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

/**
 * MOTHER COMPANY / DISTRIBUTION AGENCY ROUTES — Phase 1
 *
 * Every route below is guarded on the server by BOTH:
 *   1. authMiddleware                 — a valid, unexpired, live session; and
 *   2. requireMotherCompany(<code>)   — an EXPLICIT mother_company.* permission
 *
 * Neither check can be satisfied by the frontend. Hiding a menu entry is a
 * usability measure; these guards are the actual control. A customer-company
 * administrator holding the ADMIN role carries '*' in their session, and that
 * wildcard deliberately does NOT satisfy these guards (see middleware/motherCompany.js).
 * Reaching this page by typing the URL gets an empty shell and a 403; it cannot reveal agency data.
 */

const express = require('express');
const { authMiddleware } = require('../middleware/auth');
const {
  requireMotherCompany,
  requireAnyMotherCompanyPermission,
  MOTHER_COMPANY_PERMISSIONS: P,
} = require('../middleware/motherCompany');
const { AgencyService } = require('../services/agency.service');
// The app already has a response contract: every endpoint replies through
// successResponse()/errorResponse() and a middleware converts snake_case keys to
// camelCase. Returning a hand-rolled { data: ... } envelope here would make this
// router the only endpoint shape in the API, so it uses the shared helpers.
const { successResponse } = require('../utils/response');
const { getConn } = require('../utils/db');
const { ValidationError, AppError, NotFoundError, AuthorizationError } = require('../utils/errors');
const { resolveCaller } = require('../services/rbac.service');
const { PasswordService } = require('../auth/password');
const { filterAgenciesForList } = require('../utils/agencyListFilter');

const router = express.Router();

// Auth first for the whole router, then per-route Mother Company permission.
// Express 4 does not catch rejected promises from async middleware — wrap so
// an auth failure returns 401 instead of hanging the request.
router.use((req, res, next) => {
  Promise.resolve(authMiddleware(req, res, next)).catch(next);
});

const svc = () => new AgencyService(getConn());

// Get a Supabase service role client for Mother Company operations (bypasses RLS).
// Returns null in desktop builds where the service-role key is not available.
function getMotherCompanyClient() {
  const { getServiceRoleClient } = require('../config/supabase');
  return getServiceRoleClient();
}

// Get a Supabase client for Mother Company read operations.
// In server/CI builds, uses the service role key (bypasses RLS).
// In desktop builds, falls back to a user-scoped client with the caller's JWT
// (RLS applies — platform operators see all agencies under their provider company).
async function getMotherCompanySupabaseClient(req) {
  const serviceClient = getMotherCompanyClient();
  if (serviceClient) return serviceClient;
  // Desktop build: service role not available. Build a user-scoped client.
  const { getSupabaseUrl, getAnonKey } = require('../config/supabase');
  const { getUserAccessToken } = require('../auth/userTokenProvider');
  const token = await getUserAccessToken();
  if (token) {
    const { createClient } = require('@supabase/supabase-js');
    return createClient(getSupabaseUrl(), getAnonKey(), {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: `Bearer ${token}` } },
    });
  }
  return null;
}

// Live authorization revalidation against the LOCAL SQLite DB (the authority for
// mother-company role/permissions/status). Session claims are never trusted on
// their own: a demoted, suspended or deactivated operator is rejected here even
// if their 7-day token still carries the old role/permission.
function liveHasPermission(db, userId, code) {
  const get = (sql, params) => (typeof db.get === 'function'
    ? db.get(sql, params)
    : db.prepare(sql).get(...(Array.isArray(params) ? params : [params])));
  return !!get(
    `SELECT 1 FROM user_roles ur
     JOIN role_permissions rp ON rp.role_id = ur.role_id
     JOIN permissions p ON p.id = rp.permission_id
     WHERE ur.user_id = ? AND p.code = ? LIMIT 1`,
    [userId, code],
  );
}

function requireLiveMotherCompanyAdmin(req) {
  const caller = resolveCaller(getConn(), { userId: req.user.userId });
  if (!caller) throw new AuthorizationError('Mother Company access required');
  if (caller.role === 'platform') return;
  if (liveHasPermission(getConn(), req.user.userId, P.AGENCIES_ADMINS)) return;
  throw new AuthorizationError('Mother Company access required');
}

// ── Dashboard ────────────────────────────────────────────────────────────────

router.get('/dashboard',
  requireAnyMotherCompanyPermission(),
  async (req, res, next) => {
    try {
      const service = svc();
      // Supabase is the ONLY authoritative source for Mother Company statistics.
      // No local fallback — if Supabase fails, the error is propagated to the client.
      const mcClient = getMotherCompanyClient();
      const stats = await service.statsFromSupabase(req.user.companyId, mcClient);
      const licenses = await new AgencyService(getConn()).getLicenseOverview(req.user.companyId);
      res.json(successResponse({
        stats,
        licenses,
        motherCompany: {
          companyId: req.user.companyId,
          permissions: req.user.permissions.filter((x) => x.startsWith('mother_company.')),
        },
      }));
    } catch (err) { next(err); }
  });

// ── Agencies ─────────────────────────────────────────────────────────────────

router.get('/agencies',
  requireMotherCompany(P.AGENCIES_VIEW),
  async (req, res, next) => {
    try {
      const service = svc();
      const commonOpts = {
        providerCompanyId: req.user.companyId,
        search: req.query.search,
        status: req.query.status,
        isActive: req.query.isActive,
        limit: req.query.limit,
        offset: req.query.offset,
        client: getMotherCompanyClient(),
      };
      // Supabase is the ONLY authoritative source for agency accounts.
      // No local fallback, no merge — if Supabase fails, the error is propagated.
      // Hierarchy is determined solely by parent_agency_id, never by agency_code.
      // Default (Distribution Agencies list) returns root agencies only.
      // includeSubagencies=true returns all agencies (with parent_agency_id) for
      // parent selectors that need to offer sub-agencies as customers' parents.
      const result = await service.listFromSupabase(commonOpts);
      const agencies = filterAgenciesForList(result.agencies, req.query.include_subagencies);
      res.json(successResponse({ agencies, total: agencies.length }));
    } catch (err) {
      next(err);
    }
  });

// ── Account-type counts (tab badges) ─────────────────────────────────────────
// Returns counts for Distribution Agencies, Sub-Agencies and Customer/Tenants
// so the frontend can render tab badges without loading full lists.

router.get('/account-types',
  requireAnyMotherCompanyPermission(),
  async (req, res, next) => {
    try {
      const service = svc();
      const mcClient = await getMotherCompanySupabaseClient(req);
      if (!mcClient) throw new AppError('Supabase client unavailable', 'SUPABASE_CLIENT_UNAVAILABLE', 503);
      const providerCompanyId = req.user.companyId;

      // Distribution Agencies vs Sub-Agencies: hierarchy lives in
      // agency_parent_relationships (migration 007); agencies.parent_agency_id
      // does not exist in production. Count in memory so the split is scoped to
      // this provider.
      const { data: providerAgencyRows, error: providerAgencyErr } = await mcClient
        .from('agencies')
        .select('id')
        .eq('provider_company_id', providerCompanyId)
        .is('archived_at', null)
        .limit(100000);
      if (providerAgencyErr) throw new AppError(providerAgencyErr.message || 'DA count query failed', 'DA_COUNT_FAILED', 502);

      const { data: relationshipRows, error: relationshipErr } = await mcClient
        .from('agency_parent_relationships')
        .select('child_agency_id')
        .limit(100000);
      if (relationshipErr) throw new AppError(relationshipErr.message || 'SA count query failed', 'SA_COUNT_FAILED', 502);

      const childIds = new Set((relationshipRows || []).map(r => r.child_agency_id).filter(Boolean));
      const allAgencyCount = (providerAgencyRows || []).length;
      const subAgencyCount = (providerAgencyRows || []).filter(a => childIds.has(a.id)).length;
      const daCount = allAgencyCount - subAgencyCount;

      // Customer/Tenants: distinct companies with a customer_tenant_agencies mapping.
      // Mother Company (companies.id = 'default') is the root company and must
      // never appear as a customer/tenant. Exclude companies that are agencies
      // (stale/misclassified CTA rows must not inflate the badge or count).
      const { data: agencyRowsForCt } = await mcClient
        .from('agencies')
        .select('id, company_id')
        .eq('provider_company_id', providerCompanyId)
        .limit(100000);
      const ctExcluded = new Set((agencyRowsForCt || []).map((a) => a.id).concat((agencyRowsForCt || []).map((a) => a.company_id)).filter(Boolean));

      const ctRowsRes = await mcClient
        .from('customer_tenant_agencies')
        .select('company_id')
        .eq('provider_company_id', providerCompanyId)
        .neq('company_id', 'default')
        .limit(100000);
      if (ctRowsRes.error) throw new AppError(ctRowsRes.error.message || 'CT count query failed', 'CT_COUNT_FAILED', 502);
      const customerTenantCount = new Set((ctRowsRes.data || []).map((r) => r.company_id).filter((id) => !ctExcluded.has(id))).size;

      res.json(successResponse({
        distributionAgencies: daCount,
        subAgencies: subAgencyCount,
        customerTenants: customerTenantCount,
      }));
    } catch (err) { next(err); }
  });

// ── Per-type account listing ─────────────────────────────────────────────────
// type=distribution_agency | sub_agency | customer_tenant
// Each type gets independent search, status filter and pagination.

router.get('/accounts',
  requireAnyMotherCompanyPermission(),
  async (req, res, next) => {
    try {
      const service = svc();
      const mcClient = await getMotherCompanySupabaseClient(req);
      if (!mcClient) throw new AppError('Supabase client unavailable', 'SUPABASE_CLIENT_UNAVAILABLE', 503);
      const commonOpts = {
        providerCompanyId: req.user.companyId,
        search: req.query.search,
        status: req.query.status,
        isActive: req.query.isActive,
        limit: req.query.limit,
        offset: req.query.offset,
        client: mcClient,
      };

      const type = req.query.type;

      if (type === 'sub_agency') {
        commonOpts.parentAgencyIdFilter = 'child';
        const result = await service.listFromSupabase(commonOpts);
        res.json(successResponse({
          accounts: result.agencies.map((a) => ({
            id: a.id,
            code: a.agency_code,
            name: a.name,
            contactName: a.contact_name,
            contactEmail: a.contact_email,
            contactPhone: a.contact_phone,
            city: a.city,
            status: a.status,
            createdAt: a.created_at,
            parentAgencyId: a.parent_agency_id,
            type: 'sub_agency',
          })),
          total: result.total,
        }));
      } else if (type === 'customer_tenant') {
        // Customer/Tenants: companies joined with customer_tenant_agencies
        const lim = Math.min(Number(req.query.limit) || 50, 200);
        const off = Math.max(Number(req.query.offset) || 0, 0);

        // Strict classification: a company is a Customer/Tenant only if it has a
        // customer_tenant_agencies mapping AND is NOT an agency. Agencies (and
        // their own company records) must never appear in this listing even if
        // a stale/misclassified CTA row exists for them.
        const { data: agencyRows } = await mcClient
          .from('agencies')
          .select('id, company_id')
          .eq('provider_company_id', req.user.companyId)
          .limit(100000);
        const agencyCompanyIds = (agencyRows || []).map((a) => a.company_id).filter(Boolean);
        const agencyRecordIds = (agencyRows || []).map((a) => a.id).filter(Boolean);
        const excludedIds = Array.from(new Set([...agencyCompanyIds, ...agencyRecordIds]));

        const buildQ = () => {
          let q = mcClient
            .from('companies')
            .select(`
              id, name, status, created_at, updated_at,
              customer_tenant_agencies!customer_tenant_agencies_company_id_fkey(agency_id, provider_company_id, assigned_at)
            `)
            .eq('customer_tenant_agencies.provider_company_id', req.user.companyId)
            .neq('id', 'default')
            .neq('status', 'ARCHIVED');
          if (excludedIds.length) q = q.not('id', 'in', `(${excludedIds.join(',')})`);
          return q.order('created_at', { ascending: false });
        };

        let q = buildQ().range(off, off + lim - 1);
        let countQ = mcClient
          .from('companies')
          .select('id, customer_tenant_agencies!customer_tenant_agencies_company_id_fkey(provider_company_id)', { count: 'exact', head: true })
          .eq('customer_tenant_agencies.provider_company_id', req.user.companyId)
          .neq('id', 'default')
          .neq('status', 'ARCHIVED');
        if (excludedIds.length) countQ = countQ.not('id', 'in', `(${excludedIds.join(',')})`);

        if (req.query.search) {
          const ilike = `%${req.query.search}%`;
          q = q.or(`name.ilike.${ilike}`);
          countQ = countQ.or(`name.ilike.${ilike}`);
        }
        if (req.query.status) {
          q = q.eq('status', req.query.status);
          countQ = countQ.eq('status', req.query.status);
        }

        const countRes = await countQ;
        if (countRes.error) throw new AppError(countRes.error.message || 'CT count query failed', 'CT_COUNT_FAILED', 502);
        const total = countRes.count || 0;

        const { data, error } = await q;
        if (error) throw new AppError(error.message || 'CT query failed', 'CT_QUERY_FAILED', 502);
        const agencyIds = Array.from(new Set((data || []).map(r => r.customer_tenant_agencies?.[0]?.agency_id).filter(Boolean)));
        let agencyNames = new Map();
        if (agencyIds.length) {
          const { data: agencyData } = await mcClient
            .from('agencies')
            .select('id, agency_code, name')
            .in('id', agencyIds);
          if (agencyData) {
            agencyData.forEach((a) => agencyNames.set(a.id, { code: a.agency_code, name: a.name }));
          }
        }

        const accounts = (data || []).map((c) => {
          const cta = c.customer_tenant_agencies?.[0] || {};
          const agencyInfo = cta.agency_id ? agencyNames.get(cta.agency_id) : null;
          return {
            id: c.id,
            code: c.id.slice(-8).toUpperCase(),
            name: c.name,
            contactName: null,
            contactEmail: null,
            contactPhone: null,
            city: null,
            status: c.status,
            createdAt: c.created_at,
            parentAgencyId: cta.agency_id || null,
            parentAgencyCode: agencyInfo ? agencyInfo.code : null,
            parentAgencyName: agencyInfo ? agencyInfo.name : null,
            parentType: cta.agency_id ? 'agency' : 'mother_company',
            type: 'customer_tenant',
          };
        });

        res.json(successResponse({ accounts, total }));
      } else {
        // Default: Distribution Agencies only (parent_agency_id IS NULL)
        commonOpts.parentAgencyIdFilter = 'root';
        const result = await service.listFromSupabase(commonOpts);
        res.json(successResponse({
          accounts: result.agencies.map((a) => ({
            id: a.id,
            code: a.agency_code,
            name: a.name,
            contactName: a.contact_name,
            contactEmail: a.contact_email,
            contactPhone: a.contact_phone,
            city: a.city,
            status: a.status,
            createdAt: a.created_at,
            parentAgencyId: a.parent_agency_id,
            type: 'distribution_agency',
          })),
          total: result.total,
        }));
      }
     } catch (err) { next(err); }
  });

router.get('/agencies/:id',
  requireMotherCompany(P.AGENCIES_VIEW),
  async (req, res, next) => {
    const service = svc();
    const mcClient = await getMotherCompanySupabaseClient(req);
    if (!mcClient) throw new AppError('Supabase client unavailable', 'SUPABASE_CLIENT_UNAVAILABLE', 503);
    // Supabase is the ONLY authoritative source. No local fallback.
    const agency = await service.getByIdFromSupabase(req.params.id, mcClient);
    // Fetch parent agency name if this agency has a parent (sub-agency).
    let parentAgency = null;
    if (agency && agency.parent_agency_id) {
      try {
        parentAgency = await service.getByIdFromSupabase(agency.parent_agency_id, mcClient);
      } catch (e) {
        parentAgency = null;
      }
    }
    // Fetch administrators and status history from Supabase using the cloud agency UUID.
    const [administrators, statusHistory] = await Promise.all([
      service.listAdministratorsFromSupabase(agency.id, mcClient),
      service.statusHistoryFromSupabase(agency.id, mcClient),
    ]);
    res.json(successResponse({ agency, parentAgency, administrators, statusHistory }));
  });

router.post('/agencies',
  requireMotherCompany(P.AGENCIES_CREATE),
  async (req, res, next) => {
    try {
      const service = svc();
      // Supabase-first: create agency in Supabase, then create local mirror.
      const agency = await service.createAgencySupabaseFirst({
        payload: req.body || {},
        actor: req.user,
        providerCompanyId: req.user.companyId,
        req,
      });
      res.status(201).json(successResponse({ agency }, 201));
    } catch (err) {
      next(err);
    }
  });

router.patch('/agencies/:id',
  requireMotherCompany(P.AGENCIES_EDIT),
  async (req, res, next) => {
    try {
      const service = svc();
      // Supabase-first: update in Supabase, then update local mirror.
      const agency = await service.updateAgencySupabaseFirst(req.params.id, {
        payload: req.body || {},
        actor: req.user,
        providerCompanyId: req.user.companyId,
        req,
      });
      res.json(successResponse({ agency }));
    } catch (err) {
      next(err);
    }
  });

router.post('/agencies/:id/status',
  requireMotherCompany(P.AGENCIES_STATUS),
  async (req, res, next) => {
    try {
      const { status, reason } = req.body || {};
      const service = svc();
      // Supabase-first: update status in Supabase, then update local mirror.
      const updated = await service.changeStatusSupabaseFirst(req.params.id, {
        status,
        reason,
        actor: req.user,
        providerCompanyId: req.user.companyId,
        req,
      });
      res.json(successResponse({ agency: updated }));
    } catch (err) {
      next(err);
    }
  });

// ── Sub-agency creation ──────────────────────────────────────────────────────
// Creates a sub-agency under a distribution agency. The sub-agency inherits
// the parent's provider_company_id. A sub-agency cannot be a parent itself.

router.post('/agencies/:id/sub-agencies',
  requireMotherCompany(P.AGENCIES_SUBAGENCIES),
  async (req, res, next) => {
    try {
      const service = svc();
      const subAgency = await service.createSubAgencySupabaseFirst({
        parentId: req.params.id,
        payload: req.body || {},
        actor: req.user,
        providerCompanyId: req.user.companyId,
        req,
      });
      res.status(201).json(successResponse({ agency: subAgency }, 201));
    } catch (err) {
      next(err);
    }
  });

// ── Customer / tenant creation ───────────────────────────────────────────────
// Creates a customer/tenant assigned to an agency (distribution or sub-agency).
// The customer is a company row + customer_tenant_agencies mapping.
// Supports three parent types via the parentType body field:
//   - mother_company: customer directly under the MC provider (no agency)
//   - distribution_agency: customer linked to the :id agency (must be a DA)
//   - sub_agency: customer linked to :id (sub-agency) AND its owning DA
//
// Also provisions a Supabase Auth user + profile for the customer tenant login.

router.post('/customer-tenants',
  requireMotherCompany(P.AGENCIES_CUSTOMERS),
  async (req, res, next) => {
    try {
      const provision = require('../services/agency-admin-provision');
      const useProvisioning = provision.isProvisioningConfigured();
      const { getUserAccessToken } = require('../auth/userTokenProvider');

      const { email, password, full_name, name, ...restPayload } = req.body || {};
      if (!email || !password) {
        throw new AppError('Email and password are required for customer tenant provisioning.', 'VALIDATION_ERROR', 400);
      }

      const cloudCallerJwt = useProvisioning ? await getUserAccessToken() : null;
      if (useProvisioning && !cloudCallerJwt) {
        throw new AppError('Cannot provision customer tenant: no cloud session for the provisioning service.', 'PROVISION_NO_CLOUD_SESSION', 502);
      }

      const callerJwt = cloudCallerJwt ? `Bearer ${cloudCallerJwt}` : req.headers.authorization;
      const provisionResult = await provision.provisionCustomerAuthUser({
        email,
        password,
        parentAgencyId: null, // MC-direct customer
        providerCompanyId: req.user.companyId,
        callerJwt,
        fullName: full_name,
        username: email.split('@')[0],
        customerName: name,
        legal_name: restPayload.legal_name,
        address: restPayload.address,
        city: restPayload.city,
        state: restPayload.state,
        country: restPayload.country,
        pincode: restPayload.pincode,
      });

      // Phase 1G: ONE audit entry for the COMPLETED provisioning. The Edge
      // Function runs under the service role and cannot honour aae_app_insert
      // RLS, so the desktop writes the entry here with the caller's JWT after
      // a confirmed 2xx provisioning response. `created:false` means the Edge
      // Function returned an EXISTING identity idempotently — no second entry
      // for the same tenant creation.
      const { auditCustomerTenant } = require('../services/customerTenantAudit.service');
      const auditClient = await new AgencyService(getConn())._userScopedClient();
      const auditRes = await auditCustomerTenant({
        supabase: auditClient,
        action: 'CUSTOMER_TENANT_CREATED',
        ownerAgencyId: null, // MC-direct: no owning agency — helper skips safely
        actor: req.user,
        entityId: (provisionResult.account && provisionResult.account.id) || (provisionResult.user && provisionResult.user.id),
        newValues: {
          email: provisionResult.user && provisionResult.user.email,
          name: name || full_name || email.split('@')[0],
          parent_type: 'mother_company',
          provider_company_id: req.user.companyId,
          created: Boolean(provisionResult.created),
        },
        req,
      });
      if (!auditRes.ok && !auditRes.skipped) {
        console.warn('[audit] customer-tenant creation succeeded but audit write failed:', { error: auditRes.error && auditRes.error.message });
      }

      res.status(201).json(successResponse({
        customer: {
          id: provisionResult.account?.id || provisionResult.user?.id,
          email: provisionResult.user?.email,
          name: name || full_name || email.split('@')[0],
          parentType: 'mother_company',
          agencyId: null,
          providerCompanyId: req.user.companyId,
          status: 'ACTIVE',
        },
        authUser: provisionResult.user,
        created: provisionResult.created,
      }, 201));
    } catch (err) {
      next(err);
    }
  });

// ── Customer tenant detail (by company ID) ──────────────────────────────────

router.get('/customer-tenants/:id',
  requireMotherCompany(P.AGENCIES_VIEW),
  async (req, res, next) => {
    try {
      const mcClient = await getMotherCompanySupabaseClient(req);
      if (!mcClient) throw new AppError('Supabase client unavailable', 'SUPABASE_CLIENT_UNAVAILABLE', 503);
       const { data, error } = await mcClient
        .from('companies')
        .select('id, name, status, created_at, updated_at, customer_tenant_agencies!customer_tenant_agencies_company_id_fkey(agency_id, provider_company_id, assigned_at)')
        .eq('id', req.params.id)
        .neq('id', 'default')
        .limit(1);
      if (error) throw new AppError(error.message || 'Customer tenant query failed', 'CT_QUERY_FAILED', 502);
      if (!data || !data[0]) throw new AppError('Customer/Tenant not found', 'NOT_FOUND', 404);
      const c = data[0];
      const cta = c.customer_tenant_agencies?.[0] || {};

      // Administrators of this tenant (local mirror) and their Supabase Auth
      // linkage, so View Details shows the login identity behind the tenant.
      const administrators = getConn().all(
        `SELECT id, full_name, email, username, role, status, supabase_user_id
         FROM users WHERE company_id = ? AND role = 'CUSTOMER_ADMIN'
         ORDER BY created_at DESC`,
        [c.id],
      ).map((u) => ({
        id: u.id,
        fullName: u.full_name,
        email: u.email,
        username: u.username,
        role: u.role,
        status: u.status,
        authUserId: u.supabase_user_id || null,
      }));
      const primaryAuthUserId = administrators.find((a) => String(a.status).toUpperCase() === 'ACTIVE')?.authUserId || administrators[0]?.authUserId || null;

      let agencyInfo = null;
      if (cta.agency_id) {
        const { data: agencyData } = await mcClient
          .from('agencies')
          .select('id, agency_code, name')
          .eq('id', cta.agency_id)
          .limit(1);
        if (agencyData && agencyData[0]) {
          agencyInfo = { code: agencyData[0].agency_code, name: agencyData[0].name };
        }
      }

      res.json(successResponse({
        customer: {
          id: c.id,
          code: c.id.slice(-8).toUpperCase(),
          name: c.name,
          status: c.status,
          createdAt: c.created_at,
          updatedAt: c.updated_at,
          parentAgencyId: cta.agency_id || null,
          parentAgencyCode: agencyInfo ? agencyInfo.code : null,
          parentAgencyName: agencyInfo ? agencyInfo.name : null,
          parentType: cta.agency_id ? 'agency' : 'mother_company',
          type: 'customer_tenant',
          administrators,
          authUserId: primaryAuthUserId,
        }
      }));
    } catch (err) {
      next(err);
    }
  });

router.post('/agencies/:id/customer-tenants',
  requireMotherCompany(P.AGENCIES_CUSTOMERS),
  async (req, res, next) => {
    try {
      const provision = require('../services/agency-admin-provision');
      const useProvisioning = provision.isProvisioningConfigured();
      const { getUserAccessToken } = require('../auth/userTokenProvider');

      const { email, password, full_name, name, parent_type, ...restPayload } = req.body || {};
      if (!email || !password) {
        throw new AppError('Email and password are required for customer tenant provisioning.', 'VALIDATION_ERROR', 400);
      }

      // Resolve the agency to get its cloud UUID for parent_agency_id
      const service = svc();
      let cloudAgencyId = req.params.id;
      const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!uuidRe.test(req.params.id)) {
        const { getSupabaseClient } = require('../config/supabase');
        const sb = getSupabaseClient();
        const { data, error } = await sb
          .from('agencies')
          .select('id')
          .eq('agency_code', req.params.id)
          .limit(1);
        if (error) throw new AppError(error.message || 'Supabase agency lookup failed', 'SUPABASE_AGENCY_LOOKUP_FAILED', 502);
        if (!data || !data[0]) throw new AppError('Agency not found', 'NOT_FOUND', 404);
        cloudAgencyId = data[0].id;
      }

      const cloudCallerJwt = useProvisioning ? await getUserAccessToken() : null;
      if (useProvisioning && !cloudCallerJwt) {
        throw new AppError('Cannot provision customer tenant: no cloud session for the provisioning service.', 'PROVISION_NO_CLOUD_SESSION', 502);
      }

      const callerJwt = cloudCallerJwt ? `Bearer ${cloudCallerJwt}` : req.headers.authorization;
      const parentType = parent_type || 'distribution_agency';
      const provisionResult = await provision.provisionCustomerAuthUser({
        email,
        password,
        parentAgencyId: cloudAgencyId,
        providerCompanyId: req.user.companyId,
        callerJwt,
        fullName: full_name,
        username: email.split('@')[0],
        customerName: name,
        legal_name: restPayload.legal_name,
        address: restPayload.address,
        city: restPayload.city,
        state: restPayload.state,
        country: restPayload.country,
        pincode: restPayload.pincode,
      });

      // Phase 1G: ONE audit entry for the COMPLETED provisioning (see the
      // MC-direct route above for the architecture note). ownerAgencyId is the
      // resolved owning agency cloud UUID so aae_app_insert authorizes it.
      const { auditCustomerTenant } = require('../services/customerTenantAudit.service');
      const auditClient = await new AgencyService(getConn())._userScopedClient();
      const auditRes = await auditCustomerTenant({
        supabase: auditClient,
        action: 'CUSTOMER_TENANT_CREATED',
        ownerAgencyId: cloudAgencyId,
        actor: req.user,
        entityId: (provisionResult.account && provisionResult.account.id) || (provisionResult.user && provisionResult.user.id),
        newValues: {
          email: provisionResult.user && provisionResult.user.email,
          name: name || full_name || email.split('@')[0],
          parent_type: parentType,
          agency_id: cloudAgencyId,
          provider_company_id: req.user.companyId,
          created: Boolean(provisionResult.created),
        },
        req,
      });
      if (!auditRes.ok && !auditRes.skipped) {
        console.warn('[audit] customer-tenant creation succeeded but audit write failed:', { agencyId: cloudAgencyId, error: auditRes.error && auditRes.error.message });
      }

      res.status(201).json(successResponse({
        customer: {
          id: provisionResult.account?.id || provisionResult.user?.id,
          email: provisionResult.user?.email,
          name: name || full_name || email.split('@')[0],
          parentType,
          agencyId: cloudAgencyId,
          providerCompanyId: req.user.companyId,
          status: 'ACTIVE',
        },
        authUser: provisionResult.user,
        created: provisionResult.created,
      }, 201));
    } catch (err) {
      next(err);
    }
  });

// ── Agency administrators ────────────────────────────────────────────────────

router.get('/agencies/:id/administrators',
  requireMotherCompany(P.AGENCIES_VIEW),
  async (req, res, next) => {
    const service = svc();
    let agency = null;
    try {
      agency = await service.getByIdFromSupabase(req.params.id);
    } catch (supabaseErr) {
      console.warn('[mother-company] Supabase single-agency lookup failed, falling back to local SQLite:', supabaseErr.message);
      agency = service.getForCompany(req.params.id, req.user.companyId);
    }
    let localAgencyId = req.params.id;
    if (agency && agency.agency_code) {
      const localByCode = service.findByCode(agency.agency_code);
      if (localByCode) {
        localAgencyId = localByCode.id;
      }
    }
    res.json(successResponse({ administrators: service.listAdministrators(localAgencyId) }));
  });

router.post('/agencies/:id/administrators',
  requireMotherCompany(P.AGENCIES_ADMINS),
  async (req, res, next) => {
    try {
      // Revalidate the caller against the authoritative DB on every request;
      // never authorize on the (up to 7-day) session claims alone.
      requireLiveMotherCompanyAdmin(req);
      // NOTE: app.js rewrites req.body to snake_case before any route runs
      // (see the camelToSnake middleware), so routes destructure snake_case keys.
      // Destructuring `fullName` here silently received undefined.
      const {
        email,
        full_name: fullName,
        password,
        username,
      } = req.body || {};
      // Length policy is enforced here, BEFORE hashing: once hashed, the
      // plaintext is gone and the service can no longer judge its strength.
      if (!password || String(password).length < 10) {
        throw new ValidationError('Administrator password must be at least 10 characters.');
      }
      const service = svc();
      let agency = null;
      let cloudAgencyId = null;
      try {
        agency = await service.getByIdFromSupabase(req.params.id);
        cloudAgencyId = agency && agency.id;
      } catch (supabaseErr) {
        console.warn('[mother-company] Supabase single-agency lookup failed, falling back to local SQLite:', supabaseErr.message);
        agency = service.getForCompany(req.params.id, req.user.companyId);
      }
      // Supabase IDs are NOT valid local SQLite PKs. Resolve the local agency
      // by code so the SQLite transaction inserts a valid `agency_id`.
      let localAgencyId = req.params.id;
      if (agency && agency.agency_code) {
        const localByCode = service.findByCode(agency.agency_code);
        if (localByCode) {
          localAgencyId = localByCode.id;
          agency = localByCode;
        }
      }
      if (!cloudAgencyId && agency && agency.agency_code) {
        try {
          const { getSupabaseClient: getCloudClient } = require('../config/supabase');
          const cloudClient = (await service._userScopedClient()) || getCloudClient();
          const cloudByCode = await service._findSupabaseAgency(cloudClient, agency.agency_code);
          if (cloudByCode) cloudAgencyId = cloudByCode.id;
        } catch (cloudResolveErr) {
          console.warn('[mother-company] cloud agency resolution by code failed:', cloudResolveErr.message);
        }
      }
      const provisioningAgencyId = cloudAgencyId || (agency && agency.id) || localAgencyId;
      const normalizedEmail = String(email || '').trim().toLowerCase();
      const existingLocal = service.db.get('SELECT id, status FROM users WHERE lower(trim(email)) = ?', [normalizedEmail]);
      const existingLink = existingLocal && service.db.get(
        'SELECT id, agency_id, status FROM agency_administrators WHERE user_id = ?', [existingLocal.id],
      );
      const { getServiceRoleClient } = require('../config/supabase');
      const { ensureAgencyAuthUser, findAuthUserByEmail } = require('../services/agency-admin-auth');
      // Phase 73: when a trusted provisioning endpoint is configured, delegate the
      // privileged Auth admin call to it (service role stays server-side). When it
      // is NOT configured, the desktop cannot call auth.admin.* APIs directly —
      // require provisioning instead of silently skipping Auth creation.
      const provision = require('../services/agency-admin-provision');
      const useProvisioning = provision.isProvisioningConfigured();
      let sb = null;
      if (!useProvisioning) {
        sb = getServiceRoleClient();
        if (!sb) {
          throw new AppError('Supabase Auth administrator provisioning is not configured. Set SUPABASE_PROVISION_URL to delegate privileged Auth operations.', 'PROVISION_NOT_CONFIGURED', 503);
        }
      }
      const authMatch = sb ? await findAuthUserByEmail(sb, normalizedEmail) : null;
      if (existingLink && existingLink.agency_id !== localAgencyId) {
        throw new AppError('This account is already linked to another agency.', 'CONFLICT', 409);
      }
      if (existingLink && String(existingLink.status).toUpperCase() === 'ACTIVE'
        && String(existingLocal.status).toUpperCase() === 'ACTIVE') {
        throw new AppError('This user is already an active administrator for this agency.', 'CONFLICT', 409);
      }

      let identity = null;
      const { getUserAccessToken } = require('../auth/userTokenProvider');
      const cloudCallerJwt = useProvisioning ? await getUserAccessToken() : null;
      if (useProvisioning && !cloudCallerJwt) {
        throw new AppError('Cannot provision administrator: no cloud session for the provisioning service.', 'PROVISION_NO_CLOUD_SESSION', 502);
      }
      if (useProvisioning) {
        identity = await provision.provisionAgencyAuthUser({
          email: normalizedEmail,
          password,
          agencyId: provisioningAgencyId,
          fullName,
          username,
          callerJwt: cloudCallerJwt ? `Bearer ${cloudCallerJwt}` : req.headers.authorization,
        });
      } else if (sb) {
        identity = await ensureAgencyAuthUser(sb, {
          email: normalizedEmail,
          username,
          password,
          agencyId: provisioningAgencyId,
          existingUser: authMatch,
        });
      }

      let administrator;
      try {
        administrator = await service.assignAdministrator(localAgencyId, {
          email: normalizedEmail,
          fullName,
          username,
          password,
          actor: req.user,
          providerCompanyId: req.user.companyId,
          req,
          agency,
          supabaseUserId: identity && identity.user.id,
        });
      } catch (assignError) {
        if (identity && identity.created) {
          if (useProvisioning) {
            // Trusted rollback: remove the freshly created Auth identity so a
            // failed local write never leaves an orphaned Supabase user.
            await provision.rollbackProvisionedUser({ userId: identity.user.id, callerJwt: cloudCallerJwt ? `Bearer ${cloudCallerJwt}` : req.headers.authorization });
          } else if (sb) {
            const { error: cleanupError } = await sb.auth.admin.deleteUser(identity.user.id);
            if (cleanupError && cleanupError.code !== 'user_not_found') {
              console.error('[mother-company] failed to roll back new Auth identity after local assign failure', {
                authUserId: identity.user.id,
                code: cleanupError.code || 'unknown',
              });
            }
          }
        }
        throw assignError;
      }

      if (identity && sb) {
        const { error: profileError } = await sb.from('profiles').upsert({
          user_id: identity.user.id,
          username: String(username || normalizedEmail).trim().toLowerCase(),
          role: 'agency',
          agency_id: provisioningAgencyId,
          parent_user_id: null,
          must_change_password: true,
          is_active: true,
        }, { onConflict: 'user_id' });
        if (profileError) {
          console.error('[mother-company] linked Auth identity has pending profile sync', {
            authUserId: identity.user.id,
            code: profileError.code || 'unknown',
          });
        }

        // Also write the agency_administrators link to Supabase (authoritative)
        const adminLinkId = identity.user.id; // Use the Auth user ID as the admin link ID
        const adminLinkPayload = {
          id: adminLinkId,
          agency_id: provisioningAgencyId,
          user_id: identity.user.id,
          full_name: fullName,
          email: normalizedEmail,
          username: username ? String(username).trim() : null,
          role_code: 'AGENCY_ADMIN',
          status: 'ACTIVE',
          assigned_by: req.user.userId,
          assigned_at: new Date().toISOString(),
        };
        const { error: adminLinkError } = await sb
          .from('agency_administrators')
          .upsert([adminLinkPayload], { onConflict: 'id' });
        if (adminLinkError) {
          console.error('[mother-company] Supabase agency_administrators upsert failed:', adminLinkError.message);
          throw new AppError('Failed to create administrator link in Supabase.', 'SUPABASE_ADMIN_LINK_FAILED', 502);
        }
      }

      try {
        const agencyAfter = service.getForCompany(localAgencyId, req.user.companyId);
        console.log('[SYNC] agencyAfter id:', agencyAfter && agencyAfter.id);
        service._syncAgencyToCloud(service.db, agencyAfter, req.user);
      } catch (e) {
        console.error('[SYNC] admin sync threw:', e instanceof Error ? e.message : String(e));
      }
      res.status(201).json(successResponse({ administrator }, 201));
    } catch (err) {
      next(err);
    }
  });

router.post('/agencies/:id/administrators/:adminId/reset-password',
  requireMotherCompany(P.AGENCIES_ADMINS),
  async (req, res, next) => {
    try {
      const password = String((req.body || {}).password || '');
      if (password.length < 10) {
        throw new ValidationError('Password reset failed.', { password: 'Password must be at least 10 characters.' });
      }

      const service = svc();
      const mcClient = await getMotherCompanySupabaseClient(req);
      if (!mcClient) throw new AppError('Supabase client unavailable', 'SUPABASE_CLIENT_UNAVAILABLE', 503);

      // Verify agency exists in Supabase and belongs to this provider.
       const agency = await service.getByIdFromSupabase(req.params.id, mcClient);
       if (!agency) {
         console.error('[AGENCY-NOT-FOUND-DIAG] route=motherCompany resetAgencyAdminPassword method=POST targetId=%s callerRole=%s callerCompanyId=%s callerAgencyId=%s providerCompanyId=%s', req.params.id, req.user && req.user.role, req.user && req.user.companyId, req.user && req.user.agencyId, req.user && req.user.companyId);
         throw new NotFoundError('Agency', req.params.id);
       }

      // Fetch administrators from Supabase to find the matching admin.
      const administrators = await service.listAdministratorsFromSupabase(agency.id, mcClient);
      const admin = administrators.find((a) => a.id === req.params.adminId);
      if (!admin) throw new NotFoundError('Active agency administrator', req.params.adminId);
      if (String(admin.status || '').toUpperCase() !== 'ACTIVE') {
        throw new NotFoundError('Active agency administrator', req.params.adminId);
      }

      // admin.user_id is the Supabase Auth user ID (from agency_administrators.user_id -> supabase_users.id).
      const supabaseUserId = admin.user_id;
      if (!supabaseUserId) {
        throw new AppError('Administrator has no Auth linkage.', 'NO_AUTH_LINKAGE', 400);
      }

      const { isConfigured, getSupabaseClient } = require('../config/supabase');
      if (!isConfigured()) {
        throw new AppError('Supabase is unavailable for resetting this Auth password.', 'SUPABASE_UNAVAILABLE', 503);
      }
      const { error } = await getSupabaseClient().auth.admin.updateUserById(
        supabaseUserId,
        { password },
      );
      if (error) {
        throw new AppError('Supabase rejected the administrator password reset.', 'SUPABASE_AUTH_UPDATE_FAILED', 502);
      }
      const { error: profileError } = await getSupabaseClient().from('profiles')
        .update({ must_change_password: true }).eq('user_id', supabaseUserId);
      if (profileError) {
        console.warn('[mother-company] password reset succeeded but profile flag sync failed:', profileError.code || 'unknown');
      }

      await service.audit({
        actorId: req.user.userId,
        agencyId: agency.id,
        action: 'MOTHER_COMPANY_ADMIN_PASSWORD_RESET',
        entity: 'AGENCY_ADMIN',
        entityId: admin.id,
        oldValues: { agency_id: agency.id },
        newValues: { must_change_password: true },
        req,
      });

      res.json(successResponse({ administratorId: admin.id, updated: true }));
    } catch (err) {
      next(err);
    }
  });

router.delete('/agencies/:id/administrators/:adminId',
  requireMotherCompany(P.AGENCIES_ADMINS),
  async (req, res, next) => {
    try {
      // Supabase-first: revoke in Supabase agency_administrators, then local mirror
      const service = svc();
      // Resolve cloud agency ID
      let cloudAgencyId = req.params.id;
      const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!uuidRe.test(req.params.id)) {
        const { isConfigured, getSupabaseClient } = require('../config/supabase');
        if (isConfigured()) {
          const client = getSupabaseClient();
          const { data, error } = await client
            .from('agencies')
            .select('id')
            .eq('agency_code', req.params.id)
            .limit(1);
          if (error) throw new AppError(error.message || 'Supabase lookup failed', 'SUPABASE_LOOKUP_FAILED', 502);
          if (data && data[0]) cloudAgencyId = data[0].id;
        }
      }

      // Resolve local adminId to Supabase user_id if needed
      let supabaseUserId = req.params.adminId;
      if (!uuidRe.test(req.params.adminId)) {
        // Look up the local admin to get supabase_user_id
        const localAdmin = service.db.get(
          `SELECT supabase_user_id FROM users WHERE id = ?`,
          [req.params.adminId]
        );
        if (localAdmin && localAdmin.supabase_user_id) {
          supabaseUserId = localAdmin.supabase_user_id;
        }
      }

      // 1. Revoke in Supabase (authoritative) - set status to REVOKED
      const { isConfigured, getSupabaseClient } = require('../config/supabase');
      if (!isConfigured()) {
        throw new AppError('Supabase not configured', 'SUPABASE_NOT_CONFIGURED', 503);
      }
      const client = getSupabaseClient();

      const { error: revokeError } = await client
        .from('agency_administrators')
        .update({
          status: 'REVOKED',
          revoked_at: new Date().toISOString(),
          revoked_by: req.user.userId,
        })
        .eq('agency_id', cloudAgencyId)
        .eq('user_id', supabaseUserId);
      if (revokeError) {
        console.warn('[mother-company] Supabase admin revoke failed:', revokeError.message);
        throw new AppError('Failed to revoke administrator in Supabase.', 'SUPABASE_ADMIN_REVOKE_FAILED', 502);
      }

      // 2. Also revoke in local mirror
      // Resolve local agency ID by agency_code
      const supabaseAgency = await service.getByIdFromSupabase(cloudAgencyId);
      let localAgencyId = req.params.id;
      if (supabaseAgency && supabaseAgency.agency_code) {
        const localByCode = service.findByCode(supabaseAgency.agency_code);
        if (localByCode) localAgencyId = localByCode.id;
      }
      const administrator = service.revokeAdministrator(localAgencyId, {
        adminId: req.params.adminId,
        actor: req.user,
        providerCompanyId: req.user.companyId,
        req,
      });
      res.json(successResponse({ administrator }));
    } catch (err) {
      next(err);
    }
  });

// ── Agency archive / unarchive (Migration 114 soft-delete model) ──────────────
// "Remove" means archive: set archived_at + archived_by, retain all history.
// Permanent deletion is PROHIBITED for this release. Migration 115 is deferred.
// Provider isolation is enforced server-side: provider_company_id must match
// the caller's provider company (req.user.companyId). The service-role client
// bypasses RLS, so explicit provider checks are mandatory.

// Helper: check whether the local agencies table has archive columns
// (Migration 114 not yet applied locally means columns may be missing).
function hasLocalArchiveColumns(db) {
  try {
    const cols = db.prepare('PRAGMA table_info(agencies)').all();
    return cols.some(c => c.name === 'archived_at') && cols.some(c => c.name === 'archived_by');
  } catch { return false; }
}

/**
 * Detect whether a Supabase/PostgREST error indicates a missing archived_at column.
 * PostgREST reports this as PostgreSQL undefined_column (42703) or schema-cache lookup failure (PGRST204).
 * Only treat it as the compatibility case when the error names the column we are checking.
 */
function isMissingArchivedAtColumn(error) {
  if (!error) return false;
  const message = String(error.message || error);
  if (!/\barchived_at\b/i.test(message)) return false;
  return String(error.code || '') === '42703'
    || /(?:does not exist|not found|unknown column|schema cache)/i.test(message);
}

// Resolve cloud agency ID from UUID or agency_code using a Supabase client.
async function resolveCloudAgencyId(mcClient, idOrCode) {
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (uuidRe.test(idOrCode)) return idOrCode;
  const { data, error } = await mcClient
    .from('agencies')
    .select('id')
    .eq('agency_code', idOrCode)
    .limit(1);
  if (error) throw new AppError(error.message || 'Supabase lookup failed', 'SUPABASE_AGENCY_LOOKUP_FAILED', 502);
   if (!data || !data[0]) {
     console.error('[AGENCY-NOT-FOUND-DIAG] fn=resolveCloudAgencyId lookup=agencies.byAgencyCode targetId=%s', idOrCode);
     throw new NotFoundError('Agency', idOrCode);
   }
  return data[0].id;
}

// Fetch agency row and enforce provider isolation. Returns the agency row.
// Handles missing archived_at/archived_by columns gracefully (Migration 114 not applied).
async function getAgencyAndEnforceProvider(mcClient, cloudAgencyId, callerCompanyId) {
  // First try with archive columns
  let { data, error } = await mcClient
    .from('agencies')
    .select('id, agency_code, provider_company_id, archived_at, archived_by')
    .eq('id', cloudAgencyId)
    .limit(1);

  // Retry without archive columns if they don't exist (Migration 114 not applied)
  if (error && isMissingArchivedAtColumn(error)) {
    const retry = await mcClient
      .from('agencies')
      .select('id, agency_code, provider_company_id')
      .eq('id', cloudAgencyId)
      .limit(1);
    data = retry.data;
    error = retry.error;
  }

  if (error) throw new AppError(error.message || 'Supabase agency lookup failed', 'SUPABASE_AGENCY_LOOKUP_FAILED', 502);
   if (!data || data.length === 0) {
     console.error('[AGENCY-NOT-FOUND-DIAG] fn=getAgencyAndEnforceProvider lookup=agencies.byId targetId=%s callerCompanyId=%s', cloudAgencyId, callerCompanyId);
     throw new NotFoundError('Agency', cloudAgencyId);
   }
  const agency = data[0];
  // Provider isolation: service-role bypasses RLS, so enforce server-side.
  if (agency.provider_company_id !== callerCompanyId) {
    throw new AuthorizationError('Agency belongs to a different provider company.');
  }
  return agency;
}

// Apply archive markers to the local mirror (no-op if columns don't exist yet).
function archiveLocalAgency(db, agencyId, agencyCode, now, archivedBy) {
  try {
    db.run(
      'UPDATE agencies SET archived_at = ?, archived_by = ? WHERE id = ? AND provider_company_id = ? AND archived_at IS NULL',
      [now, archivedBy, agencyId, archivedBy]
    );
  } catch (e) {
    // Column may not exist locally yet (Migration 114 not applied) — warn only.
    console.warn('[mother-company] local archive skipped:', e.message);
  }
}

function unarchiveLocalAgency(db, agencyId, archivedBy) {
  try {
    db.run(
      'UPDATE agencies SET archived_at = NULL, archived_by = NULL WHERE id = ? AND provider_company_id = ? AND archived_at IS NOT NULL',
      [agencyId, archivedBy]
    );
  } catch (e) {
    console.warn('[mother-company] local unarchive skipped:', e.message);
  }
}

// ── Single Archive ────────────────────────────────────────────────────────────
router.patch('/agencies/:id/archive',
  requireMotherCompany(P.AGENCIES_EDIT),
  async (req, res, next) => {
    try {
      const service = svc();
      const mcClient = getMotherCompanyClient() || await new AgencyService(getConn())._userScopedClient();
      const db = getConn();
      const callerCompanyId = req.user.companyId;
      const archivedBy = req.user.supabaseUserId || req.user.userId;
      const now = new Date().toISOString();

      const cloudAgencyId = await resolveCloudAgencyId(mcClient, req.params.id);
      const agency = await getAgencyAndEnforceProvider(mcClient, cloudAgencyId, callerCompanyId);

      if (agency.archived_at) {
        throw new ValidationError('Agency is already archived.', { agency_code: agency.agency_code });
      }

      // Archive in Supabase — MUST fail clearly if archived_at/archived_by columns don't exist.
      const { error: archiveError } = await mcClient
        .from('agencies')
        .update({ archived_at: now, archived_by: archivedBy })
        .eq('id', cloudAgencyId);
      if (archiveError) {
        if (isMissingArchivedAtColumn(archiveError)) {
          throw new AppError(
            'Archive operation not supported: the database schema is missing the archived_at/archived_by columns required for soft-delete. Apply Migration 114 to enable archiving.',
            'ARCHIVE_COLUMNS_MISSING',
            501
          );
        }
        throw new AppError(archiveError.message || 'Supabase archive failed', 'SUPABASE_AGENCY_ARCHIVE_FAILED', 502);
      }

      // Archive in local mirror (best-effort; columns may not exist yet).
      const localByCode = service.findByCode(agency.agency_code);
      const localId = localByCode ? localByCode.id : req.params.id;
      if (hasLocalArchiveColumns(db)) {
        archiveLocalAgency(db, localId, agency.agency_code, now, archivedBy);
      }

      res.json(successResponse({ archived: true, agency_id: cloudAgencyId, archived_at: now, archived_by: archivedBy }));
    } catch (err) { next(err); }
  });

// ── Single Unarchive ──────────────────────────────────────────────────────────
router.patch('/agencies/:id/unarchive',
  requireMotherCompany(P.AGENCIES_EDIT),
  async (req, res, next) => {
    try {
      const service = svc();
      const mcClient = getMotherCompanyClient() || await new AgencyService(getConn())._userScopedClient();
      const db = getConn();
      const callerCompanyId = req.user.companyId;
      const archivedBy = req.user.supabaseUserId || req.user.userId;

      const cloudAgencyId = await resolveCloudAgencyId(mcClient, req.params.id);
      const agency = await getAgencyAndEnforceProvider(mcClient, cloudAgencyId, callerCompanyId);

      if (!agency.archived_at) {
        throw new ValidationError('Agency is not archived.', { agency_code: agency.agency_code });
      }

      // Clear archive markers in Supabase — MUST fail clearly if archived_at/archived_by columns don't exist.
      const { error: unarchiveError } = await mcClient
        .from('agencies')
        .update({ archived_at: null, archived_by: null })
        .eq('id', cloudAgencyId);
      if (unarchiveError) {
        if (isMissingArchivedAtColumn(unarchiveError)) {
          throw new AppError(
            'Unarchive operation not supported: the database schema is missing the archived_at/archived_by columns required for soft-delete. Apply Migration 114 to enable archiving.',
            'ARCHIVE_COLUMNS_MISSING',
            501
          );
        }
        throw new AppError(unarchiveError.message || 'Supabase unarchive failed', 'SUPABASE_AGENCY_UNARCHIVE_FAILED', 502);
      }

      // Clear in local mirror.
      const localByCode = service.findByCode(agency.agency_code);
      const localId = localByCode ? localByCode.id : req.params.id;
      if (hasLocalArchiveColumns(db)) {
        unarchiveLocalAgency(db, localId, archivedBy);
      }

      res.json(successResponse({ archived: false, agency_id: cloudAgencyId }));
    } catch (err) { next(err); }
  });

// ── Bulk Archive ──────────────────────────────────────────────────────────────
router.patch('/agencies/archive',
  requireMotherCompany(P.AGENCIES_EDIT),
  async (req, res, next) => {
    try {
      const service = svc();
      const mcClient = getMotherCompanyClient() || await new AgencyService(getConn())._userScopedClient();
      const db = getConn();
      const callerCompanyId = req.user.companyId;
      const archivedBy = req.user.supabaseUserId || req.user.userId;
      const now = new Date().toISOString();

      const { ids } = req.body || {};
      if (!Array.isArray(ids) || ids.length === 0) {
        throw new ValidationError('Request body must include a non-empty "ids" array.', { ids: 'required' });
      }

      const results = { archived: [], skipped: [], errors: [] };
      for (const idOrCode of ids) {
        try {
          const cloudAgencyId = await resolveCloudAgencyId(mcClient, idOrCode);
          const agency = await getAgencyAndEnforceProvider(mcClient, cloudAgencyId, callerCompanyId);

          if (agency.archived_at) {
            results.skipped.push({ id: idOrCode, reason: 'already_archived' });
            continue;
          }

          const { error: archiveError } = await mcClient
          .from('agencies')
          .update({ archived_at: now, archived_by: archivedBy })
          .eq('id', cloudAgencyId);
        if (archiveError) {
          if (isMissingArchivedAtColumn(archiveError)) {
            throw new AppError(
              'Archive operation not supported: the database schema is missing the archived_at/archived_by columns required for soft-delete. Apply Migration 114 to enable archiving.',
              'ARCHIVE_COLUMNS_MISSING',
              501
            );
          }
          throw new AppError(archiveError.message || 'Supabase archive failed', 'SUPABASE_ARCHIVE_FAILED', 502);
        }

          const localByCode = service.findByCode(agency.agency_code);
          const localId = localByCode ? localByCode.id : idOrCode;
          if (hasLocalArchiveColumns(db)) {
            archiveLocalAgency(db, localId, agency.agency_code, now, archivedBy);
          }

          results.archived.push({ id: idOrCode, agency_id: cloudAgencyId, agency_code: agency.agency_code });
        } catch (e) {
          results.errors.push({ id: idOrCode, message: e.message });
        }
      }

      res.json(successResponse(results));
    } catch (err) { next(err); }
  });

// ── Customer Tenant archive / unarchive ──────────────────────────────────────
// Customer tenants are company rows + customer_tenant_agencies mappings (NOT
// agencies). Archive sets companies.status = 'ARCHIVED'; Unarchive restores to
// 'ACTIVE'. No rows are deleted — account ID, identity, credentials, mappings
// and history are all preserved. Archived tenants are excluded from the active
// customer-tenant listing (see GET /accounts, type=customer_tenant).
//
// Provider isolation: the caller's provider_company_id must match the
// customer_tenant_agencies.provider_company_id. The service-role client bypasses
// RLS, so this is enforced server-side.
router.patch('/customer-tenants/:id/archive',
  requireMotherCompany(P.AGENCIES_EDIT),
  async (req, res, next) => {
    try {
      const { archiveCustomerTenant } = require('../services/customerTenantArchive.service');
      const mcClient = getMotherCompanyClient() || await new AgencyService(getConn())._userScopedClient();
      if (!mcClient) throw new AppError('Supabase client unavailable', 'SUPABASE_CLIENT_UNAVAILABLE', 503);
      const result = await archiveCustomerTenant({
        supabase: mcClient,
        db: getConn(),
        tenantId: req.params.id,
        providerCompanyId: req.user.companyId,
        actorId: req.user.supabaseUserId || req.user.userId,
        auditCtx: { actor: req.user, req, auditClient: await new AgencyService(getConn())._userScopedClient() },
      });
      res.json(successResponse(result));
    } catch (err) { next(err); }
  });

router.patch('/customer-tenants/:id/unarchive',
  requireMotherCompany(P.AGENCIES_EDIT),
  async (req, res, next) => {
    try {
      const { unarchiveCustomerTenant } = require('../services/customerTenantArchive.service');
      const mcClient = getMotherCompanyClient() || await new AgencyService(getConn())._userScopedClient();
      if (!mcClient) throw new AppError('Supabase client unavailable', 'SUPABASE_CLIENT_UNAVAILABLE', 503);
      const result = await unarchiveCustomerTenant({
        supabase: mcClient,
        db: getConn(),
        tenantId: req.params.id,
        providerCompanyId: req.user.companyId,
        actorId: req.user.supabaseUserId || req.user.userId,
        auditCtx: { actor: req.user, req, auditClient: await new AgencyService(getConn())._userScopedClient() },
      });
      res.json(successResponse(result));
    } catch (err) { next(err); }
  });

// ── Audit history ────────────────────────────────────────────────────────────

router.get('/audit',
  requireMotherCompany(P.AUDIT_VIEW),
  (req, res) => {
    res.json(successResponse({ entries: svc().auditHistory(req.user.companyId, { limit: req.query.limit }) }));
  });

module.exports = router;
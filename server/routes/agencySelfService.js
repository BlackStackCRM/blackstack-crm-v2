/**
 * AGENCY SELF-SERVICE PROVISIONING ROUTES
 *
 * Allows Distribution Agencies and Sub-Agencies to create sub-agencies
 * and customer tenants within their own hierarchy scope.
 *
 * Authorization is based on hierarchy role permissions:
 * - agency (DA): can create sub-agencies and customer tenants
 * - sub_agency (SA): can create customer tenants only
 * - customer_tenant: cannot create any child accounts
 * - platform (MC): handled by /api/mother-company routes
 */
const express = require('express');
const { authMiddleware } = require('../middleware/auth');
const { successResponse } = require('../utils/response');
const { AppError, AuthorizationError, AuthenticationError } = require('../utils/errors');
const { getUserAccessToken } = require('../auth/userTokenProvider');
const provision = require('../services/agency-admin-provision');

/** User-scoped Supabase client (caller's JWT) — used for the Phase 1G audit
 *  write so actor identity and aae_app_insert RLS derive from auth.uid(). */
async function getAuthedSupabaseClient() {
  const { getSupabaseUrl, getAnonKey, supabaseCreateClient } = require('../config/supabase');
  const token = await getUserAccessToken();
  if (!token) return null;
  return supabaseCreateClient(getSupabaseUrl(), getAnonKey(), {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

const router = express.Router();

// Permission constants
const P = {
  SUBAGENCIES_CREATE: 'agency_control.subagencies.create',
  SUBAGENCIES_VIEW: 'agency_control.subagencies.view',
  CUSTOMERS_MANAGE: 'agency_control.customers.manage',
};

/**
 * Hierarchy role check - ensures caller has the right role for the action
 */
function requireHierarchyRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      throw new AuthenticationError('Authentication required');
    }
    const role = req.user.hierarchyRole || req.user.role;
    if (!allowedRoles.includes(role)) {
      throw new AuthorizationError('Insufficient hierarchy level for this action');
    }
    next();
  };
}

/**
 * Specific permission check for the action
 */
function requirePermission(permissionCode) {
  return (req, res, next) => {
    if (!req.user) {
      throw new AuthenticationError('Authentication required');
    }
    const permissions = req.user.permissions || [];
    if (!permissions.includes(permissionCode) && !permissions.includes('*')) {
      throw new AuthorizationError('Permission denied');
    }
    next();
  };
}

// ── Sub-Agency Creation (Distribution Agency only) ────────────────────────────
// POST /api/agency/sub-agencies
// Body: { email, password, full_name, name, ... }
router.post('/sub-agencies',
  authMiddleware,
  requireHierarchyRole('agency'),
  requirePermission(P.SUBAGENCIES_CREATE),
  async (req, res, next) => {
    try {
      const useProvisioning = provision.isProvisioningConfigured();
      if (!useProvisioning) {
        throw new AppError('Provisioning service not configured', 'PROVISION_NOT_CONFIGURED', 503);
      }

      const { email, password, full_name, name, ...restPayload } = req.body || {};
      if (!email || !password) {
        throw new AppError('Email and password are required for sub-agency provisioning.', 'VALIDATION_ERROR', 400);
      }

      const cloudCallerJwt = await getUserAccessToken();
      if (!cloudCallerJwt) {
        throw new AppError('Cannot provision sub-agency: no cloud session for the provisioning service.', 'PROVISION_NO_CLOUD_SESSION', 502);
      }

      const callerJwt = `Bearer ${cloudCallerJwt}`;
      // FIX (DA sub-agency 403): this previously sent action 'create_agency_admin',
      // which the provisioning Edge Function reserves for PLATFORM callers only —
      // every Distribution Agency received HIERARCHY_FORBIDDEN (403) and could
      // never create a sub-agency. 'create_sub_agency' is the correct action: the
      // Edge Function resolves the parent from the CALLER'S OWN verified agency
      // (agency role branch in core.ts) and creates a sub_agency profile, so the
      // parent agency is always the logged-in DA and can never be spoofed.
      const provisionResult = await provision.provisionSubAgencyAuthUser({
        email,
        password,
        fullName: full_name || name,
        name,
        username: email.split('@')[0],
        callerJwt,
      });

      res.status(201).json(successResponse({
        agency: {
          id: provisionResult.account?.id || provisionResult.user?.id,
          email: provisionResult.user?.email,
          name: name || full_name || email.split('@')[0],
          parentAgencyId: req.user.agencyId,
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

// ── Customer Tenant Creation (DA and SA) ──────────────────────────────────────
// POST /api/agency/customer-tenants
// Body: { email, password, full_name, name, parent_type?, ... }
router.post('/customer-tenants',
  authMiddleware,
  requireHierarchyRole('agency', 'sub_agency'),
  requirePermission(P.CUSTOMERS_MANAGE),
  async (req, res, next) => {
    try {
      const useProvisioning = provision.isProvisioningConfigured();
      if (!useProvisioning) {
        throw new AppError('Provisioning service not configured', 'PROVISION_NOT_CONFIGURED', 503);
      }

      const { email, password, full_name, name, parent_type, ...restPayload } = req.body || {};
      if (!email || !password) {
        throw new AppError('Email and password are required for customer tenant provisioning.', 'VALIDATION_ERROR', 400);
      }

      // Determine parent agency ID based on caller's role
      let parentAgencyId = req.user.agencyId;
      if (req.user.hierarchyRole === 'agency') {
        // DA creating customer under themselves
        parentAgencyId = req.user.agencyId;
      } else if (req.user.hierarchyRole === 'sub_agency') {
        // SA creating customer under themselves
        parentAgencyId = req.user.agencyId;
      }

      const cloudCallerJwt = await getUserAccessToken();
      if (!cloudCallerJwt) {
        throw new AppError('Cannot provision customer tenant: no cloud session for the provisioning service.', 'PROVISION_NO_CLOUD_SESSION', 502);
      }

      const callerJwt = `Bearer ${cloudCallerJwt}`;
      // SECURITY (provider isolation): providerCompanyId is NO LONGER taken from
      // the request/caller's tenant company id — the Edge Function now resolves
      // the authoritative provider from the caller's OWN agency row (trusted
      // Supabase data), so a compromised client cannot file a child account
      // under a foreign provider company.
      const provisionResult = await provision.provisionCustomerAuthUser({
        email,
        password,
        parentAgencyId,
        callerJwt,
        fullName: full_name,
        username: email.split('@')[0],
        customerName: name,
      });

      // Phase 1G: ONE audit entry for the COMPLETED provisioning. The caller's
      // own verified agency is the owning agency (see the parentAgencyId
      // resolution above), so aae_app_insert's visible_agency_ids() check
      // authorizes the insert under the caller's JWT.
      const { auditCustomerTenant } = require('../services/customerTenantAudit.service');
      const auditClient = await getAuthedSupabaseClient();
      const auditRes = await auditCustomerTenant({
        supabase: auditClient,
        action: 'CUSTOMER_TENANT_CREATED',
        ownerAgencyId: parentAgencyId,
        actor: req.user,
        entityId: (provisionResult.account && provisionResult.account.id) || (provisionResult.user && provisionResult.user.id),
        newValues: {
          email: provisionResult.user && provisionResult.user.email,
          name: name || full_name || email.split('@')[0],
          parent_type: req.user.hierarchyRole === 'agency' ? 'distribution_agency' : 'sub_agency',
          agency_id: parentAgencyId,
          provider_company_id: req.user.companyId,
          created: Boolean(provisionResult.created),
        },
        req,
      });
      if (!auditRes.ok && !auditRes.skipped) {
        console.warn('[audit] customer-tenant creation succeeded but audit write failed:', { parentAgencyId, error: auditRes.error && auditRes.error.message });
      }

      res.status(201).json(successResponse({
        customer: {
          id: provisionResult.account?.id || provisionResult.user?.id,
          email: provisionResult.user?.email,
          name: name || full_name || email.split('@')[0],
          parentType: req.user.hierarchyRole === 'agency' ? 'distribution_agency' : 'sub_agency',
          agencyId: parentAgencyId,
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

// ── List Sub-Agencies (DA only) ───────────────────────────────────────────────
// GET /api/agency/sub-agencies
router.get('/sub-agencies',
  authMiddleware,
  requireHierarchyRole('agency'),
  requirePermission(P.SUBAGENCIES_VIEW),
  async (req, res, next) => {
    try {
      // FIX: the previous implementation read Supabase with the anonymous
      // client (no user JWT), so RLS hid every row and the list was always
      // empty. The hierarchy is local-first (agency_administrators →
      // agency_parent_relationships); use the same scoped service the
      // /agency-control route uses, which is relationship-based.
      const { AgencyControlService } = require('../services/agencyControl.service');
      const { getConn } = require('../utils/db');
      const data = await new AgencyControlService(getConn()).listSubAgencies(req.user.userId, req.user);
      res.json(successResponse({
        parentAgency: data.parentAgency,
        subAgencies: data.agencies,
        agencies: data.agencies,
      }));
    } catch (err) {
      next(err);
    }
  });

module.exports = router;
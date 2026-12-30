/**
 * Customer Tenant archive / unarchive — Mother Company control.
 *
 * Extracted from server/routes/motherCompany.js so the operation is testable
 * with injected dependencies (Supabase client + local SQLite handle) and has a
 * single implementation shared by the route. No module mocking is required:
 * callers pass the client/handle they want used.
 *
 * Semantics (Migration 114 soft-delete model applied to companies.status):
 *   - archive sets companies.status = 'ARCHIVED' (no row deletion; identity,
 *     credentials, tenant mapping and history are retained).
 *   - unarchive restores companies.status = 'ACTIVE'.
 *   - Archived tenants are excluded from the active customer-tenant listing.
 *
 * Provider isolation is enforced server-side: the customer_tenant_agencies
 * provider_company_id must equal the caller's provider company (the
 * service-role client bypasses RLS, so this check is mandatory).
 */

const { AppError, NotFoundError, AuthorizationError } = require('../utils/errors');
const { ACTIONS, auditCustomerTenant } = require('./customerTenantAudit.service');

const CUSTOMER_TENANT_SELECT = `
  id, name, status,
  customer_tenant_agencies!customer_tenant_agencies_company_id_fkey(provider_company_id)
`;

/**
 * Load a customer tenant (company row) together with its provider mapping and
 * enforce provider isolation. Returns the company row.
 */
async function _loadTenantForProvider(supabase, tenantId, providerCompanyId) {
  const { data: company, error: companyError } = await supabase
    .from('companies')
    .select(CUSTOMER_TENANT_SELECT)
    .eq('id', tenantId)
    .limit(1);
  if (companyError) {
    throw new AppError(companyError.message || 'Supabase customer tenant lookup failed', 'SUPABASE_CT_LOOKUP_FAILED', 502);
  }
  if (!company || company.length === 0) throw new NotFoundError('Customer Tenant', tenantId);
  const c = company[0];
  const cta = c.customer_tenant_agencies?.[0] || {};
  if (String(cta.provider_company_id || '') !== String(providerCompanyId)) {
    throw new AuthorizationError('Customer tenant belongs to a different provider company.');
  }
  return c;
}

/**
 * Archive a customer tenant (soft delete via companies.status = 'ARCHIVED').
 * @param {object} deps
 * @param {object} deps.supabase Supabase client (service-role or user-scoped)
 * @param {object} deps.db Local SQLite handle (best-effort mirror; may be null)
 * @param {string} deps.tenantId Company id of the customer tenant
 * @param {string} deps.providerCompanyId Caller's provider company id
 * @param {string} deps.actorId Acting user id (for the mirror/audit)
 * @returns {Promise<{archived:boolean, customer_tenant_id:string, name:string, archived_at:string, archived_by:string}>}
 */
async function archiveCustomerTenant({ supabase, db, tenantId, providerCompanyId, actorId, ownerAgencyId, auditCtx }) {
  if (!supabase) throw new AppError('Supabase client unavailable', 'SUPABASE_CLIENT_UNAVAILABLE', 503);
  const now = new Date().toISOString();
  const c = await _loadTenantForProvider(supabase, tenantId, providerCompanyId);
  if (c.status === 'ARCHIVED') {
    throw new AppError('Customer tenant is already archived.', 'CUSTOMER_TENANT_ALREADY_ARCHIVED', 409);
  }

  const { error: archiveError } = await supabase
    .from('companies')
    .update({ status: 'ARCHIVED', updated_at: now })
    .eq('id', c.id);
  if (archiveError) {
    throw new AppError(archiveError.message || 'Supabase customer tenant archive failed', 'SUPABASE_CT_ARCHIVE_FAILED', 502);
  }

  // Local mirror (best-effort; columns may not exist on older local schemas).
  try {
    db?.run?.('UPDATE companies SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status <> ?',
      ['ARCHIVED', c.id, 'ARCHIVED']);
  } catch (e) { console.warn('[mother-company] local customer tenant archive skipped:', e.message); }

  // Phase 1G: completed archive audit. The owning agency comes from the
  // tenant's customer_tenant_agencies mapping (resolved with the same client).
  await _auditArchive({ supabase, tenantId: c.id, providerCompanyId, oldStatus: 'ACTIVE', newStatus: 'ARCHIVED',
    action: ACTIONS.ARCHIVED, actorId, ownerAgencyId, auditCtx });

  return { archived: true, customer_tenant_id: c.id, name: c.name, archived_at: now, archived_by: actorId };
}

/**
 * Unarchive a customer tenant (restore companies.status = 'ACTIVE').
 * @returns {Promise<{archived:false, customer_tenant_id:string, name:string}>}
 */
async function unarchiveCustomerTenant({ supabase, db, tenantId, providerCompanyId, actorId, ownerAgencyId, auditCtx }) {
  if (!supabase) throw new AppError('Supabase client unavailable', 'SUPABASE_CLIENT_UNAVAILABLE', 503);
  const now = new Date().toISOString();
  const c = await _loadTenantForProvider(supabase, tenantId, providerCompanyId);
  if (c.status !== 'ARCHIVED') {
    throw new AppError('Customer tenant is not archived.', 'CUSTOMER_TENANT_NOT_ARCHIVED', 409);
  }

  const { error: unarchiveError } = await supabase
    .from('companies')
    .update({ status: 'ACTIVE', updated_at: now })
    .eq('id', c.id);
  if (unarchiveError) {
    throw new AppError(unarchiveError.message || 'Supabase customer tenant unarchive failed', 'SUPABASE_CT_UNARCHIVE_FAILED', 502);
  }

  try {
    db?.run?.('UPDATE companies SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = ?',
      ['ACTIVE', c.id, 'ARCHIVED']);
  } catch (e) { console.warn('[mother-company] local customer tenant unarchive skipped:', e.message); }

  // Phase 1G: completed unarchive audit.
  await _auditArchive({ supabase, tenantId: c.id, providerCompanyId, oldStatus: 'ARCHIVED', newStatus: 'ACTIVE',
    action: ACTIONS.UNARCHIVED, actorId, ownerAgencyId, auditCtx });

  return { archived: false, customer_tenant_id: c.id, name: c.name };
}

/**
 * Phase 1G: write the archive/unarchive audit entry.
 * IMPORTANT: even when `supabase` is a service-role client (trusted-host
 * builds), the AUDIT entry is always written with the CALLER'S user-scoped
 * client so actor identity comes from the authenticated JWT and
 * aae_app_insert RLS applies. No service-role credential is used for audit.
 */
async function _auditArchive({ supabase, tenantId, providerCompanyId, oldStatus, newStatus, action, actorId, ownerAgencyId, auditCtx }) {
  let auditClient = (auditCtx && auditCtx.auditClient) || null;
  if (!auditClient) {
    try {
      const { getUserAccessToken } = require('../auth/userTokenProvider');
      const { getSupabaseUrl, getAnonKey, supabaseCreateClient } = require('../config/supabase');
      const token = await getUserAccessToken();
      if (token) {
        auditClient = supabaseCreateClient(getSupabaseUrl(), getAnonKey(), {
          global: { headers: { Authorization: `Bearer ${token}` } },
          auth: { persistSession: false, autoRefreshToken: false },
        });
      }
    } catch { /* no token — audit will be skipped & logged */ }
  }
  // Resolve the owning agency from the tenant mapping when not supplied.
  let owningAgency = ownerAgencyId || null;
  if (!owningAgency) {
    try {
      const probe = auditClient || supabase;
      const { data } = await probe
        .from('customer_tenant_agencies')
        .select('agency_id')
        .eq('company_id', tenantId)
        .limit(1);
      owningAgency = (data && data[0] && data[0].agency_id) || null;
    } catch { /* skipped below when unresolved */ }
  }
  const actor = (auditCtx && auditCtx.actor) || { userId: actorId };
  return auditCustomerTenant({
    supabase: auditClient,
    action,
    ownerAgencyId: owningAgency,
    actor,
    entityId: tenantId,
    oldValues: { status: oldStatus },
    newValues: { status: newStatus, provider_company_id: providerCompanyId },
    req: auditCtx && auditCtx.req,
  });
}

module.exports = {
  archiveCustomerTenant,
  unarchiveCustomerTenant,
  _loadTenantForProvider,
};

/**
 * CUSTOMER TENANT AUDIT WRITER (Phase 1G)
 *
 * One shared path for every CUSTOMER_TENANT_* audit entry, so no two services
 * can double-record the same business operation and no caller can forget the
 * sensitive-field scrubbing or the immutable-table rules.
 *
 * Persistence target: public.agency_audit_entries (Supabase ONLY — append-only:
 *   aae_app_insert   INSERT WITH CHECK agency_id IN visible_agency_ids()
 *   aae_subtree_read SELECT agency_id IN visible_agency_ids()
 *   aae_no_update    RESTRICTIVE UPDATE USING(false)
 *   aae_no_delete    RESTRICTIVE DELETE USING(false)
 * ) — migrations 114/120. The client is ALWAYS the caller's user-scoped
 * (JWT-carrying) client; no service-role key is used or accepted here.
 *
 * Ownership rule: the owning agency_id is the agency that OWNS the tenant
 * (customer_tenant_agencies.agency_id). For an MC-direct tenant (NULL agency)
 * the caller's provider context has no agency row, so the entry is skipped —
 * visible_agency_ids() can never authorize such an insert and forcing one
 * would only produce RLS rejections.
 *
 * Actor rule: canonical actor is the Supabase Auth user id
 * (actor.supabaseUserId || actor.userId). The value is never taken from the
 * request body.
 *
 * Contract: auditCustomerTenant() NEVER throws and NEVER fails the business
 * operation; it returns { ok, error?, skipped? } so callers can report audit
 * success/failure explicitly. Failures are logged, not queued (no SQLite audit
 * persistence, no retry queue).
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ACTIONS = Object.freeze({
  CREATED: 'CUSTOMER_TENANT_CREATED',
  UPDATED: 'CUSTOMER_TENANT_UPDATED',
  STATUS: 'CUSTOMER_TENANT_STATUS_CHANGED',
  ARCHIVED: 'CUSTOMER_TENANT_ARCHIVED',
  UNARCHIVED: 'CUSTOMER_TENANT_UNARCHIVED',
  ADMIN_ASSIGNED: 'CUSTOMER_TENANT_ADMIN_ASSIGNED',
  ADMIN_UPDATED: 'CUSTOMER_TENANT_ADMIN_UPDATED',
  ADMIN_REVOKED: 'CUSTOMER_TENANT_ADMIN_REVOKED',
  REMOVED: 'CUSTOMER_TENANT_REMOVED',
});

/** Keys that must never reach the immutable audit table. */
const SENSITIVE = ['password', 'password_hash', 'token', 'secret', 'key', 'pin'];

function scrub(obj) {
  if (!obj) return null;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE.some((s) => k.toLowerCase().includes(s))) continue;
    out[k] = v;
  }
  return Object.keys(out).length ? JSON.stringify(out) : null;
}

/** Canonical actor id: Supabase Auth UUID when known, else the local user id. */
function canonicalActorId(actor) {
  if (!actor) return null;
  return actor.supabaseUserId || actor.userId || actor.id || null;
}

/**
 * Resolve the owning agency to its cloud UUID for the aae FK.
 * `ownerAgencyId` may be a cloud UUID (preferred), a local agy_* id or null.
 * `resolveCloudAgencyId` (optional) maps a non-UUID to its cloud UUID.
 */
function resolveAgencyUuid(ownerAgencyId, resolveCloudAgencyId) {
  if (!ownerAgencyId) return null;
  const id = String(ownerAgencyId);
  if (UUID_RE.test(id)) return id;
  if (typeof resolveCloudAgencyId === 'function') {
    try {
      const mapped = resolveCloudAgencyId(id);
      return mapped && UUID_RE.test(String(mapped)) ? String(mapped) : null;
    } catch { return null; }
  }
  return null;
}

/**
 * Write one audit entry for a completed Customer Tenant business operation.
 *
 * @param {object} args
 * @param {object} args.supabase    Authenticated (user-scoped) Supabase client. REQUIRED.
 * @param {string} args.action      One of ACTIONS.
 * @param {string|null} args.ownerAgencyId  Owning agency (cloud UUID or local id).
 * @param {object} args.actor       Verified session actor (NOT request-body data).
 * @param {string} args.entityId    Customer tenant company id.
 * @param {object|null} args.oldValues
 * @param {object|null} args.newValues
 * @param {object|null} args.req    Express request (ip / user-agent / session).
 * @param {Function} [args.resolveCloudAgencyId]  local-id → cloud-uuid mapper.
 * @returns {Promise<{ok:boolean, error?:Error, skipped?:string}>}
 */
async function auditCustomerTenant(args) {
  const {
    supabase, action, ownerAgencyId, actor, entityId,
    oldValues, newValues, req, resolveCloudAgencyId,
  } = args || {};

  try {
    if (!supabase) {
      console.warn('[ct-audit] skipped: no authenticated Supabase client', { action, entityId });
      return { ok: false, skipped: 'no_authenticated_client', error: new Error('no authenticated Supabase client') };
    }
    if (!Object.values(ACTIONS).includes(action)) {
      console.warn('[ct-audit] skipped: unknown action', { action });
      return { ok: false, skipped: 'unknown_action', error: new Error('unknown audit action') };
    }
    const agencyUuid = resolveAgencyUuid(ownerAgencyId, resolveCloudAgencyId);
    if (!agencyUuid) {
      // MC-direct tenants (no owning agency) cannot pass aae_app_insert — skip
      // rather than write an entry RLS is guaranteed to reject.
      console.warn('[ct-audit] skipped: no resolvable owning agency_id', { action, entityId });
      return { ok: false, skipped: 'no_resolvable_agency', error: new Error('no resolvable owning agency_id') };
    }

    const { error } = await supabase.from('agency_audit_entries').insert([{
      agency_id: agencyUuid,
      actor_id: canonicalActorId(actor),
      action,
      entity: 'CUSTOMER_TENANT',
      entity_id: entityId ? String(entityId) : null,
      old_values: scrub(oldValues),
      new_values: scrub(newValues),
      ip_address: req ? req.ip || null : null,
      user_agent: req ? String(req.headers['user-agent'] || '').slice(0, 250) : null,
      session_id: req && req.user ? req.user.sessionId || null : null,
    }]);
    if (error) {
      const err = new Error(error.message || JSON.stringify(error));
      console.error('[ct-audit] agency_audit_entries insert failed:', {
        action, entityId, agency_id: agencyUuid, error: err.message,
      });
      return { ok: false, error: err };
    }
    return { ok: true };
  } catch (err) {
    const e = err instanceof Error ? err : new Error(String(err));
    console.error('[ct-audit] agency_audit_entries insert threw:', {
      action, entityId, error: e.message,
    });
    return { ok: false, error: e };
  }
}

module.exports = { ACTIONS, auditCustomerTenant, canonicalActorId, resolveAgencyUuid, scrub };

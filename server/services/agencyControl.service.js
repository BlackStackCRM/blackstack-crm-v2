/**
 * AGENCY CONTROL SERVICE — sub-agency hierarchy + customer tenants.
 *
 * Serves public/js/pages/agency-control.js. The caller is a Distribution
 * Agency administrator (or the Mother Company operator): their scope is the
 * agency they administer, per agency_administrators.user_id = caller.
 *
 * TENANT RULES
 *   - A sub-agency is created under the caller's agency (parent link).
 *   - Only the parent agency may change a child's status; transitions follow
 *     the same ALLOWED_TRANSITIONS table as the Mother Company flow.
 *   - Customer tenants are companies assigned to an agency within the caller's
 *     scope (their own agency or one of its sub-agencies).
 *   - Cross-tenant access is reported as NOT FOUND, never 403 (no existence leak).
 */

const { ValidationError, NotFoundError, AuthorizationError, AppError } = require('../utils/errors');
const { generateId } = require('../utils/generateId');
const { getSupabaseClient, getSupabaseUrl, getAnonKey, supabaseCreateClient } = require('../config/supabase');
const { getUserAccessToken } = require('../auth/userTokenProvider');
const { localIdToCloudUuid } = require('../services/supabase.service');
const { ACTIONS, auditCustomerTenant } = require('./customerTenantAudit.service');

function isUuid(str) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(str));
}

/** Create a Supabase client carrying the caller's own JWT so RLS
 *  (auth.uid()) permits agency table reads by cloud UUID. Falls back to the
 *  unauthenticated client when no access token is available. */
async function getAuthedSupabaseClient() {
  const token = await getUserAccessToken();
  if (token) {
    return supabaseCreateClient(getSupabaseUrl(), getAnonKey(), {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return getSupabaseClient();
}

const STATUS_VALUES = ['ACTIVE', 'SUSPENDED', 'PENDING', 'TERMINATED'];

/** Same transition table as AgencyService — one source of truth. */
const ALLOWED_TRANSITIONS = Object.freeze({
  PENDING: ['ACTIVE', 'SUSPENDED', 'TERMINATED'],
  ACTIVE: ['SUSPENDED', 'TERMINATED'],
  SUSPENDED: ['ACTIVE', 'TERMINATED'],
  TERMINATED: [],
});

const toCamelAgency = (a) => a && {
  id: a.id,
  name: a.name,
  agencyCode: a.agency_code,
  status: a.status,
  contactEmail: a.contact_email,
  contactPhone: a.contact_phone,
  address: a.address,
  city: a.city,
  state: a.state,
  country: a.country,
  pincode: a.pincode,
  createdAt: a.created_at,
  updatedAt: a.updated_at,
  activatedAt: a.activated_at,
  suspendedAt: a.suspended_at,
  suspendedReason: a.suspended_reason,
  isActive: a.is_active,
  providerCompanyId: a.provider_company_id,
  companyId: a.company_id,
  legalName: a.legal_name,
  contactName: a.contact_name,
  notes: a.notes,
  createdBy: a.created_by,
  agencyCode: a.agency_code || a.agencyCode,
};

class AgencyControlService {
  constructor(db) {
    this.db = db;
  }

  /** Phase 1G: one shared audit writer for CUSTOMER_TENANT_* actions.
   *  Uses the caller's authenticated (user-scoped) client — RLS applies.
   *  Never throws; failures are logged and reported, not fatal. */
  async _auditCustomerTenant({ action, ownerAgencyId, actor, entityId, oldValues, newValues, req }) {
    let client = null;
    try { client = await this._userScopedClient() || null; } catch { client = null; }
    return auditCustomerTenant({
      supabase: client,
      action,
      ownerAgencyId,
      actor: actor || null,
      entityId,
      oldValues,
      newValues,
      req,
      resolveCloudAgencyId: (id) => localIdToCloudUuid(id),
    });
  }

  /** Resolve a Supabase cloud UUID agency ID to its local SQLite equivalent.
   *  Returns the resolved local id, or null when no resolution is possible.
   *  This closes the cloud-UUID / local-ID boundary gap that lets a cloud
   *  UUID (user.agencyId from JWT) reach assertAgencyInScope() where it is
   *  compared against local scoped ids and rejected as NotFoundError. */
  async resolveAgencyId(userId, agencyId) {
    if (!agencyId) return null;
    // Already a local id present in the agencies table — no resolution needed.
    const localRow = this.db.get('SELECT id FROM agencies WHERE id = ?', [agencyId]);
    if (localRow) return agencyId;
    // Cloud UUID: reverse the deterministic localIdToCloudUuid mapping to find
    // the local agency row that maps to this cloud id.
    if (isUuid(agencyId)) {
      try {
        const allLocal = this.db.all('SELECT id FROM agencies');
        const match = (allLocal || []).find((r) => localIdToCloudUuid(r.id) === agencyId);
        if (match) return match.id;
      } catch { /* fall through to agency_code cross-reference below */ }
      // Random Supabase UUIDs are NOT deterministically mappable via
      // localIdToCloudUuid(). Use agency_code as the cross-reference (same
      // pattern as createSubAgency() parent resolution): query Supabase by
      // cloud UUID to get agency_code, then look up the local agency by code.
      try {
        const sb = await getAuthedSupabaseClient();
        const { data, error } = await sb
          .from('agencies')
          .select('id, agency_code')
          .eq('id', agencyId)
          .limit(1);
        if (!error && data && data[0] && data[0].agency_code) {
          const localByCode = this.db.get(
            'SELECT id FROM agencies WHERE agency_code = ?',
            [data[0].agency_code],
          );
          if (localByCode) return localByCode.id;
        }
      } catch { /* cloud lookup unavailable — fall through to caller fallback */ }
    }
    // Last resort: if the caller administers a local agency, use that as the
    // caller's own sub-agency identity when the supplied id is a cloud UUID
    // that the caller cannot match locally.
    if (isUuid(agencyId)) {
      const caller = await this.callerAgency(userId);
      if (caller && caller.id) return caller.id;
    }
    return null;
  }

  async callerAgency(userId) {
    // Resolve Supabase user_id (from JWT) to local users.id via
    // users.supabase_user_id. The JWT carries the Supabase auth user UUID as
    // `userId`, but local agency_administrators stores the local users.id
    // (ULID). Bridge the gap so scope enforcement works for cloud-authenticated
    // callers against the local mirror.
    let resolvedUserId = userId;
    try {
      const localUser = this.db.get('SELECT id FROM users WHERE supabase_user_id = ? LIMIT 1', [userId]);
      if (localUser) resolvedUserId = localUser.id;
    } catch { /* users table may lack supabase_user_id column */ }

    try {
      const row = this.db.get(
        `SELECT a.id, a.agency_code, a.name, a.status, a.company_id, a.provider_company_id
         FROM agency_administrators aa
         JOIN agencies a ON a.id = aa.agency_id
         WHERE aa.user_id = ? AND aa.status = 'ACTIVE'
         LIMIT 1`,
        [resolvedUserId],
      );
      if (row) return row;
    } catch { /* fall through to agency_code cross-reference then cloud */ }
    // Format-mismatch fallback: agency_administrators.agency_id and
    // agencies.id may use different ID formats (local agy_* vs cloud UUID).
    // Look up the administrator row first, then resolve the agency by
    // agency_code — the reliable cross-reference between formats.
    try {
      const aaRow = this.db.get(
        'SELECT agency_id, agency_code FROM agency_administrators WHERE user_id = ? AND status = ? LIMIT 1',
        [userId, 'ACTIVE'],
      );
      if (aaRow && aaRow.agency_code) {
        const agencyByCode = this.db.get(
          'SELECT id, agency_code, name, status, company_id, provider_company_id FROM agencies WHERE agency_code = ?',
          [aaRow.agency_code],
        );
        if (agencyByCode) return agencyByCode;
      }
    } catch { /* fall through to cloud */ }
    try {
      const sb = await getAuthedSupabaseClient();
      const { data, error } = await sb
        .from('agency_administrators')
        .select('agency_id, agencies!inner(id, agency_code, name, status, company_id, provider_company_id)')
        .eq('user_id', userId)
        .eq('status', 'ACTIVE')
        .limit(1);
      if (error) throw error;
      const row2 = data && data[0];
      if (!row2) return null;
      const agency = row2.agencies;
      // Cloud returns a Supabase UUID as agency.id. Resolve it to the local
      // SQLite id via agency_code cross-reference so scopedAgencyIds() and
      // resolveAgencyId() compare like-for-like local IDs. If no local agency
      // matches, return null — never propagate a cloud UUID to callers, or
      // the local SQLite INSERT will fail with a FK constraint error.
      let localId = null;
      if (!isUuid(agency.id)) {
        localId = agency.id;
      } else if (agency.agency_code) {
        const localByCode = this.db.get(
          'SELECT id, agency_code, name, status, company_id, provider_company_id FROM agencies WHERE agency_code = ?',
          [agency.agency_code],
        );
        if (localByCode) localId = localByCode.id;
      }
      if (!localId) return null;
      return {
        id: localId,
        agency_code: agency.agency_code,
        name: agency.name,
        status: agency.status,
        company_id: agency.company_id,
        provider_company_id: agency.provider_company_id,
      };
    } catch {
      return null;
    }
  }

    async listSubAgencies(userId, user) {
    // FIX (parent info, task): each row now carries its PARENT agency's
    // id/name/code via a LEFT JOIN through agency_parent_relationships, so the
    // View Details modal can display which root agency the sub-agency belongs
    // to. (The View modal renders from the list payload.)
    const caller = await this.callerAgency(userId);
    const isAdmin = (user && user.role === 'ADMIN') || (Array.isArray(user && user.permissions) && user.permissions.includes('*'));
    const PARENT_SELECT = `
      SELECT a.*,
             p.id AS parent_agency_id, p.name AS parent_agency_name, p.agency_code AS parent_agency_code
      FROM agencies a
      LEFT JOIN agency_parent_relationships rel ON rel.child_agency_id = a.id
      LEFT JOIN agencies p ON p.id = rel.parent_agency_id`;
    const withParent = (rows) => rows.map((r) => ({
      ...toCamelAgency(r),
      parentAgencyId: r.parent_agency_id || null,
      parentAgencyName: r.parent_agency_name || null,
      parentAgencyCode: r.parent_agency_code || null,
    }));
    if (isAdmin && !caller) {
      // Mother Company operator: every agency that HAS a parent relationship.
      // Hierarchy is the relationship, never the agency_code prefix.
      const rows = this.db.all(
        `SELECT a.*
         FROM agencies a
         WHERE EXISTS (SELECT 1 FROM agency_parent_relationships rel WHERE rel.child_agency_id = a.id)
           AND a.status != 'TERMINATED'
         ORDER BY a.name ASC`);
      return { parentAgency: null, agencies: withParent(rows) };
    }
    if (!caller) return { parentAgency: null, agencies: [] };

    // The list shows ONLY the caller's sub-agencies (children) — the caller's
    // own agency row is the header (parentAgency), not a list row. Matches the
    // audited test contract: fresh scope = empty list, parent = own agency.
    const childIds = [];
    try {
      const rels = this.db.all(
        'SELECT child_agency_id AS id FROM agency_parent_relationships WHERE parent_agency_id = ?',
        [caller.id],
      );
      for (const rel of rels) childIds.push(rel.id);
    } catch { /* parent link table missing for this caller; empty list */ }

    const scoped = [...new Set(childIds)].filter(Boolean);
    if (!scoped.length) return { parentAgency: toCamelAgency(caller), agencies: [] };
    const placeholders = scoped.map(() => '?').join(',');
    // Children are identified by the parent relationship above. No agency_code
    // prefix filter: a sub-agency's code format is not the hierarchy source of
    // truth (migration 007 keeps it in agency_parent_relationships).
    const rows = this.db.all(
      `${PARENT_SELECT} WHERE a.id IN (${placeholders}) AND a.status != 'TERMINATED' ORDER BY a.name ASC`,
      scoped,
    );
    return { parentAgency: toCamelAgency(caller), agencies: withParent(rows) };
  }

  /** ROOT distribution agencies — serves the MOTHER COMPANY page.
   *  Strict separation (task: conceptual split): rows WITHOUT a parent
   *  relationship. Sub-agencies are exclusively the Agency Control page's
   *  domain (listSubAgencies above); the Mother Company page manages only
   *  top-level distribution agencies, which have no parent link. */
  listRootAgencies() {
    const rows = this.db.all(
      `SELECT a.*
       FROM agencies a
       WHERE a.status != 'TERMINATED'
         AND NOT EXISTS (SELECT 1 FROM agency_parent_relationships rel WHERE rel.child_agency_id = a.id)
       ORDER BY a.name ASC`);
    return { agencies: rows.map(toCamelAgency) };
  }
      async scopedAgencyIds(userId, callerAgencyId = null) {
    const parent = await this.callerAgency(userId);
    if (!parent) {
      // Cloud-authenticated caller with no local agency_administrators mirror.
      // Use the trusted JWT agencyId (server-signed) as the caller's own
      // agency scope. Never fall back to ALL agencies — that is an ADMIN bypass.
      if (callerAgencyId) return [callerAgencyId];
      return [];
    }
    let children = [];
    try {
      const sb = await getAuthedSupabaseClient();
      const { data, error } = await sb
        .from('agency_parent_relationships')
        .select('child_agency_id')
        .eq('parent_agency_id', parent.id);
      if (error) throw error;
      children = (data || []).map((item) => item.child_agency_id);
    } catch {
      const rows = this.db.all(
        'SELECT child_agency_id AS id FROM agency_parent_relationships WHERE parent_agency_id = ?',
        [parent.id],
      );
      children = rows.map((c) => c.id);
    }
    const local = [parent.id, ...children].filter(Boolean);
    // FIX (sub-agency cloud probe 400s): the cloud round-trip below queried
    // `agencies.id = <local agy_*>` — Supabase rejects non-UUID input, the
    // whole block threw, and the previously-returned `local` scope was
    // discarded, collapsing every local-first caller's scope to []. Map local
    // ids to their deterministic cloud UUIDs first (and probe BOTH the local
    // uuid AND its cloud twin), then MERGE with the local scope instead of
    // replacing it. A cloud outage can now only ever narrow the cloud-side
    // extras — never the caller's own local subtree.
    const { localIdToCloudUuid } = require('../services/supabase.service');
    const isUuid = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));
    try {
      const sb = await getAuthedSupabaseClient();
      const cloudIds = local.filter((id) => !isUuid(id)).map((id) => localIdToCloudUuid(id)).filter(Boolean);
      const probeTargets = [...new Set([...local.filter(isUuid), ...cloudIds])];
      const mapped = (await Promise.all(probeTargets.map(async (id) => {
        const { data, error } = await sb.from('agencies').select('id').eq('id', id).limit(1);
        if (error) return null; // per-probe failure ≠ scope collapse
        return data && data[0] ? data[0].id : null;
      }))).filter(Boolean);
      const cloud = await Promise.all(mapped.filter(Boolean).map(async (parentCloudId) => {
        const { data, error } = await sb.from('agency_parent_relationships').select('child_agency_id').eq('parent_agency_id', parentCloudId);
        if (error) return [];
        return (data || []).map((item) => item.child_agency_id);
      }));
      const cloudChildren = cloud.flat();
      // merge, don't replace: local subtree always survives a cloud error
      const merge = new Set([...local, ...mapped, ...cloudChildren]);
      // translate any cloud-uuid children back to local ids when possible
      for (const cid of cloudChildren) {
        if (!isUuid(cid)) continue;
        const allLocal = this.db.all('SELECT id FROM agencies');
        const match = (allLocal || []).find((r) => localIdToCloudUuid(r.id) === cid);
        if (match) merge.add(match.id);
      }
      return Array.from(merge).filter(Boolean);
    } catch {
      return local;
    }
  }


  async createSubAgency(user, { name, parentAgencyId }) {
    const cleanName = String(name || '').trim();
    if (!cleanName) throw new ValidationError('Sub-agency validation failed.', { name: 'Name is required.' });
    // FIX (audit F2, §3.1): id namespace parity restored. The rebuilt version
    // used crypto.randomUUID() + 'SUB-' + Date.now(), producing ids that
    // mismatched generateId('agy') conventions everywhere else and cloud ids
    // that localIdToCloudUuid() would re-hash (create/create sync mismatch).
    // company stub now uses generateId('cmp') — the same namespace
    // createCustomer uses — instead of 'company_' + agencyId.
    const id = generateId('agy');
    const companyId = generateId('cmp');
    const code = 'SUB-' + id.slice(-8).toUpperCase();
    // Resolve the caller BEFORE any write. An agency administrator creates
    // under their own agency by default; a Mother Company ADMIN with no
    // administered agency may still create, but MUST choose a parent from the
    // UI dropdown (validated below against the admin fallback scope).
    const caller = await this.callerAgency(user && (user.userId || user));
    const isAdmin = (user && user.role === 'ADMIN') || (Array.isArray(user && user.permissions) && user.permissions.includes('*'));
    if (!caller && !isAdmin) {
      throw new AuthorizationError('Only an agency administrator can create sub-agencies.');
    }
    // PARENT SELECTION (task: "Parent Agency" dropdown):
    // The UI now sends the agency the new sub-agency belongs under. Default is
    // the caller's own agency (audited behavior). An explicitly provided parent
    // must exist locally and be inside the caller's scope — otherwise the
    // parent link would silently orphan the new agency (scopedAgencyIds could
    // never see it) or leak cross-tenant structure.
    let parentId = caller ? caller.id : null;
    let parentProvider = null;
    if (parentAgencyId && String(parentAgencyId).trim() && (!caller || String(parentAgencyId).trim() !== caller.id)) {
      const requested = String(parentAgencyId).trim();
      // FIX (cloud-id parity): the Parent Agency dropdown is populated from
      // /mother-company/agencies, whose rows carry SUPABASE UUID ids — while
      // this table (and agency_parent_relationships) key on LOCAL ids. A UUID
      // parent that is missing locally is NOT an error: resolve cloud → local
      // by agency_code (the audited pattern) and use the local id. Only a
      // genuinely unknown id (neither local nor cloud) is rejected.
      let parentRow = this.db.get(
        'SELECT id, name, status, agency_code, provider_company_id FROM agencies WHERE id = ?',
        [requested],
      );
      if (!parentRow && isUuid(requested)) {
        try {
          const sb = getSupabaseClient();
          const { data, error } = await sb.from('agencies').select('id, agency_code, name, status, provider_company_id').eq('id', requested).limit(1);
          if (!error && data && data[0] && data[0].agency_code) {
            parentRow = this.db.get(
              'SELECT id, name, status, agency_code, provider_company_id FROM agencies WHERE agency_code = ?',
              [data[0].agency_code],
            );
          }
        } catch { /* cloud lookup unavailable — fall through to the error below */ }
      }
      if (!parentRow) {
        throw new ValidationError('Sub-agency validation failed.', { parentAgencyId: 'Selected parent agency does not exist.' });
      }
      // Scope check against the RESOLVED LOCAL id (a cloud UUID will not be
      // in the local scope list; the local row's id is the canonical key).
      const scoped = await this.scopedAgencyIds(user && (user.userId || user));
      if (!scoped.includes(parentRow.id)) {
        throw new AuthorizationError('The selected parent agency is outside your scope.');
      }
      // Guard: a sub-agency cannot be a parent (one level of hierarchy by
      // design; deep nesting was never specified). Hierarchy is the
      // relationship table, not the agency_code prefix.
      const parentRel = this.db.get(
        'SELECT child_agency_id FROM agency_parent_relationships WHERE child_agency_id = ? LIMIT 1',
        [parentRow.id],
      );
      if (parentRel) {
        throw new ValidationError('Sub-agency validation failed.', { parentAgencyId: 'A sub-agency cannot be a parent agency. Choose a distribution agency.' });
      }
      parentProvider = parentRow.provider_company_id || null;
      // Use the LOCAL id for the relationship row — agency_parent_relationships
      // keys on local ids (scopedAgencyIds/listSubAgencies join on them).
      parentId = parentRow.id;
    }
    if (!parentId && !isAdmin) {
      throw new ValidationError('Sub-agency validation failed.', { parentAgencyId: 'Select the parent agency this sub-agency belongs to.' });
    }

    // 1. Save to Local SQLite (Ensure related companies exist first to avoid FK errors)
    try {
      // The new sub-agency inherits the PARENT's provider company (or the
      // caller's for a same-agency parent) — never a hardcoded 'default' — so
      // non-default providers stay isolated.
      const providerCompanyId = parentProvider
      || (caller && (caller.provider_company_id || caller.company_id))
      || 'default';
      this.db.run(
        'INSERT OR IGNORE INTO companies (id, name, status) VALUES (?, ?, ?)',
        [providerCompanyId, providerCompanyId === 'default' ? 'Default Provider' : providerCompanyId, 'ACTIVE'],
      );
      // Ensure the agency's own tenant company exists
      this.db.run('INSERT OR IGNORE INTO companies (id, name, status) VALUES (?, ?, ?)', [companyId, cleanName, 'ACTIVE']);

      // Insert the agency
      this.db.run(
        'INSERT INTO agencies (id, company_id, provider_company_id, name, agency_code, status) VALUES (?, ?, ?, ?, ?, ?)',
        [id, companyId, providerCompanyId, cleanName, code, 'PENDING']
      );
      // Parent link only when a parent exists. ROOT agencies (created by the
      // Mother Company operator via the MC page) have no parent link by
      // design — strict separation: roots are MC territory, subs are AC.
      if (parentId) {
        this.db.run(
          'INSERT INTO agency_parent_relationships (child_agency_id, parent_agency_id, created_by) VALUES (?,?,?)',
          [id, parentId, user && user.userId],
        );
      }
    } catch (err) {
      console.error('Local create failed:', err);
      throw err;
    }

    // 2. Cloud sync — PHASE 1G: the forwardAgencyToCloud() delegation was
    // removed (function deleted in Phase 1C; the call was dead and would have
    // thrown). Sub-agency creation is Supabase-first via the hierarchy flow;
    // the parent-child link below is pushed explicitly.

    // FIX (audit P0 — F1): the parent-child link was never pushed to Supabase,
    // leaving the cloud hierarchy flat (agency_parent_relationships = 0 rows).
    // Push the relationship using the cloud UUIDs of BOTH agencies (local
    // agy_* ids are deterministic-mapped via localIdToCloudUuid). Best-effort:
    // the local link is the authority; a cloud failure is logged, not thrown.
    try {
      const sb = await this._userScopedClient() || getSupabaseClient();
      const cloudChild = isUuid(id) ? id : localIdToCloudUuid(id);
      const cloudParent = isUuid(parentId) ? parentId : localIdToCloudUuid(parentId);
      const { error: relErr } = await sb.from('agency_parent_relationships').upsert(
        [{ child_agency_id: cloudChild, parent_agency_id: cloudParent, created_by: (user && user.userId) || null }],
        { onConflict: 'child_agency_id' },
      );
      if (relErr) console.error('[agency-control] parent relationship cloud sync failed:', relErr.message || JSON.stringify(relErr));
    } catch (relSyncErr) {
      console.error('[agency-control] parent relationship cloud sync threw:', relSyncErr && relSyncErr.message ? relSyncErr.message : String(relSyncErr));
    }

    return { id, name: cleanName, agencyCode: code, status: 'PENDING', parentAgencyId: parentId };
  }
  async changeSubAgencyStatus(userId, agencyId, { status, reason }) {
    if (!STATUS_VALUES.includes(status)) {
      throw new ValidationError('Invalid status.', { status: `Status must be one of ${STATUS_VALUES.join(', ')}.` });
    }
    const resolved = await this.resolveAgencyId(userId, agencyId);
    if (resolved) agencyId = resolved;
    const scoped = await this.scopedAgencyIds(userId);
    let agency = await this.db.get('SELECT * FROM agencies WHERE id = ?', [agencyId]);
    let isLocal = true;
    if (!agency) {
      try {
        const sb = getSupabaseClient();
        const { data, error } = await sb.from('agencies').select('*').eq('id', agencyId).limit(1);
        if (!error && data && data[0]) {
          agency = data[0];
          isLocal = false;
        }
      } catch {}
    }
     if (!agency || !scoped.includes(agencyId)) {
       console.error('[AGENCY-NOT-FOUND-DIAG] fn=changeSubAgencyStatus lookup=agencies/scoped targetId=%s userId=%s', agencyId, userId);
       throw new NotFoundError('Agency', agencyId);
     }
    if (agency.status === status) {
      return toCamelAgency(isLocal ? agency : (this.db.get('SELECT * FROM agencies WHERE id = ?', [agencyId]) || agency));
    }
    if (!(ALLOWED_TRANSITIONS[agency.status] || []).includes(status)) {
      throw new ValidationError(`Invalid transition ${agency.status} -> ${status}.`);
    }
    if (isLocal) {
      this.db.transaction(() => {
        const isActive = status === 'ACTIVE' ? 1 : 0;
        this.db.run(
          `UPDATE agencies SET status = ?, is_active = ?,
             activated_at = CASE WHEN ? = 'ACTIVE' THEN CURRENT_TIMESTAMP ELSE activated_at END,
             suspended_at = CASE WHEN ? = 'SUSPENDED' THEN CURRENT_TIMESTAMP ELSE suspended_at END,
             suspended_reason = CASE WHEN ? = 'SUSPENDED' THEN ? ELSE suspended_reason END,
             updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          [status, isActive, status, status, status, reason || null, agencyId],
        );
        this.db.run(
          'INSERT INTO agency_status_history (id, agency_id, from_status, to_status, reason, changed_by) VALUES (?,?,?,?,?,?)',
          [generateId('ash'), agencyId, agency.status, status, reason || null, userId],
        );
      })();
      return toCamelAgency(this.db.get('SELECT * FROM agencies WHERE id = ?', [agencyId]));
    }
    const isActive = status === 'ACTIVE' ? 1 : 0;
    const updatePayload = {
      status,
      is_active: isActive,
      activated_at: status === 'ACTIVE' ? new Date().toISOString() : undefined,
      suspended_at: status === 'SUSPENDED' ? new Date().toISOString() : undefined,
      suspended_reason: status === 'SUSPENDED' ? (reason || null) : undefined,
      updated_at: new Date().toISOString(),
    };
    Object.keys(updatePayload).forEach((k) => updatePayload[k] === undefined && delete updatePayload[k]);
    try {
      const sb = getSupabaseClient();
      const { data, error } = await sb.from('agencies').update(updatePayload).eq('id', agencyId).select('*').limit(1);
      if (error) {
        console.error('[agency-control] changeSubAgencyStatus cloud update failed:', JSON.stringify(error));
        throw new Error('Cloud status update failed: ' + (error.message || JSON.stringify(error)));
      }
      if (!data || !data[0]) {
        console.error('[agency-control] changeSubAgencyStatus cloud update returned empty:', JSON.stringify({ agencyId, updatePayload }));
        throw new Error('Cloud status update returned no data.');
      }
      try {
        // FIX (audit F4, §3.3): the old line hashed the input id unconditionally
        // (`localIdToCloudUuid(agencyId) || agencyId`), so for a LOCAL agy_* id
        // it computed a cloud UUID that exists nowhere locally, the `existing`
        // lookup failed, and the INSERT branch created a duplicate local agency
        // row under the cloud id. Only hash when the input is cloud-shaped.
        const localId = isUuid(agencyId) ? localIdToCloudUuid(agencyId) : agencyId;
        const existing = this.db.get('SELECT id FROM agencies WHERE id = ?', [localId]);
        if (existing) {
          this.db.run(
            `UPDATE agencies SET status = ?, is_active = ?, activated_at = ?, suspended_at = ?, suspended_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
            [status, isActive, updatePayload.activated_at || null, updatePayload.suspended_at || null, updatePayload.suspended_reason || null, localId]
          );
        } else {
          this.db.run(
            `INSERT INTO agencies (id, company_id, provider_company_id, agency_code, name, status, is_active, activated_at, suspended_at, suspended_reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
            [localId, agency.company_id || null, agency.provider_company_id || 'default', agency.agency_code || null, agency.name || null, status, isActive, updatePayload.activated_at || null, updatePayload.suspended_at || null, updatePayload.suspended_reason || null]
          );
        }
      } catch (localErr) {
        console.error('[agency-control] changeSubAgencyStatus local upsert failed:', localErr && localErr.message ? localErr.message : String(localErr));
      }
      return toCamelAgency(data[0]);
    } catch (syncErr) {
      console.error('[agency-control] changeSubAgencyStatus cloud update exception:', syncErr && syncErr.message ? syncErr.message : String(syncErr));
      throw syncErr;
    }
  }

  async bulkSubAgencyStatus(userId, { ids = [], status, reason }) {
    const scoped = await this.scopedAgencyIds(userId);
    const valid = (Array.isArray(ids) ? ids : []).filter((id) => scoped.includes(id));
    if (!valid.length) return { updated: 0 };
    this.db.transaction(() => {
      const placeholders = valid.map(() => '?').join(',');
      const rows = this.db.all(`SELECT id, status FROM agencies WHERE id IN (${placeholders})`, valid);
      for (const row of rows) {
        if (row.status === status) continue;
        if (!(ALLOWED_TRANSITIONS[row.status] || []).includes(status)) continue;
        const isActive = status === 'ACTIVE' ? 1 : 0;
        this.db.run(
          `UPDATE agencies SET status = ?, is_active = ?,
             activated_at = CASE WHEN ? = 'ACTIVE' THEN CURRENT_TIMESTAMP ELSE activated_at END,
             suspended_at = CASE WHEN ? = 'SUSPENDED' THEN CURRENT_TIMESTAMP ELSE suspended_at END,
             suspended_reason = CASE WHEN ? = 'SUSPENDED' THEN ? ELSE suspended_reason END,
             updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          [status, isActive, status, status, status, reason || null, row.id],
        );
        this.db.run(
          'INSERT INTO agency_status_history (id, agency_id, from_status, to_status, reason, changed_by) VALUES (?,?,?,?,?,?)',
          [generateId('ash'), row.id, row.status, status, reason || null, userId],
        );
      }
    })();
    return { updated: valid.length };
  }

    async bulkRemoveSubAgencies(userId, { ids = [] }) {
    if (!Array.isArray(ids) || ids.length === 0) return { updated: 0, agencies: [] };
    let deleted = 0;
    const deletedAgencies = [];
    for (const agencyId of ids) {
      try {
        await this.removeSubAgency(userId, agencyId);
        deleted++;
        deletedAgencies.push({ id: agencyId });
      } catch (err) {
        console.error('[agency-control] bulkRemoveSubAgencies failed for', agencyId, ':', err.message);
      }
    }
    return { updated: deleted, agencies: deletedAgencies };
  }

  async updateSubAgency(userId, agencyId, body) {
    const resolved = await this.resolveAgencyId(userId, agencyId);
    if (resolved) agencyId = resolved;
    const scoped = await this.scopedAgencyIds(userId);
    let agency = await this.db.get('SELECT * FROM agencies WHERE id = ?', [agencyId]);
    let isLocal = true;
    if (!agency) {
      try {
        const sb = getSupabaseClient();
        const { data, error } = await sb.from('agencies').select('*').eq('id', agencyId).limit(1);
        if (!error && data && data[0]) { agency = data[0]; isLocal = false; }
      } catch {}
    }
     if (!agency || !scoped.includes(agencyId)) {
       console.error('[AGENCY-NOT-FOUND-DIAG] fn=changeSubAgencyStatus lookup=agencies/scoped targetId=%s userId=%s', agencyId, userId);
       throw new NotFoundError('Agency', agencyId);
     }
    
    const updates = {};
    if (body.name && String(body.name).trim()) updates.name = String(body.name).trim();
    if (body.agencyCode) updates.agency_code = String(body.agencyCode).trim();
    if ('contactEmail' in body) updates.contact_email = String(body.contactEmail || '').trim();
    if ('contactPhone' in body) updates.contact_phone = String(body.contactPhone || '').trim();
    
    // Add new fields
    if ('address' in body) updates.address = String(body.address || '').trim();
    if ('city' in body) updates.city = String(body.city || '').trim();
    if ('state' in body) updates.state = String(body.state || '').trim();
    if ('pincode' in body) updates.pincode = String(body.pincode || '').trim();

    if (!Object.keys(updates).length) return toCamelAgency(isLocal ? agency : this.db.get('SELECT * FROM agencies WHERE id = ?', [agencyId]) || agency);
    
    updates.updated_at = new Date().toISOString();
    let updated = agency;
    
    if (isLocal) {
      const setClause = Object.keys(updates).map((k) => k + ' = ?').join(', ');
      const params = Object.keys(updates).map((k) => updates[k]);
      params.push(agencyId);
      this.db.run('UPDATE agencies SET ' + setClause + ' WHERE id = ?', params);
      updated = this.db.get('SELECT * FROM agencies WHERE id = ?', [agencyId]);
    } else {
      try {
        const sb = getSupabaseClient();
        const { data, error } = await sb.from('agencies').update(updates).eq('id', agencyId).select('*').limit(1);
        if (!error && data && data[0]) updated = data[0];
      } catch (syncErr) { console.error('Cloud update failed:', syncErr); }
    }
    return toCamelAgency(updated);
  }

    async removeSubAgency(userId, agencyId) {
    // FIX (audit F3, §3.2): three defects from the rebuild restored to the
    // audited design:
    //   (a) the local deletes ran OUTSIDE a transaction — partial deletes
    //       persisted if any statement failed mid-sequence;
    //   (b) cloud_sync_status / cloud_sync_log were NOT purged, leaving a
    //       PENDING/FAILED sync row the retry worker would later re-upsert —
    //       the resurrection bug through the front door;
    //   (c) the Supabase deletes used the RAW local agencyId, which matches
    //       ZERO rows for a locally-created agy_* id (silent no-op, error:null)
    //       while the local row WAS deleted — the ghost-row defect. All cloud
    //       deletes now go through the isUuid-mapped cloudId.
    try {
      this.db.transaction(() => {
        this.db.run('DELETE FROM customer_tenant_agencies WHERE agency_id = ?', [agencyId]);
        this.db.run('DELETE FROM agency_parent_relationships WHERE child_agency_id = ? OR parent_agency_id = ?', [agencyId, agencyId]);
        this.db.run('DELETE FROM agency_administrators WHERE agency_id = ?', [agencyId]);
        this.db.run('DELETE FROM agency_status_history WHERE agency_id = ?', [agencyId]);
        this.db.run('DELETE FROM cloud_sync_status WHERE agency_id = ?', [agencyId]);
        this.db.run('DELETE FROM cloud_sync_log WHERE agency_id = ?', [agencyId]);
        this.db.run('DELETE FROM agencies WHERE id = ?', [agencyId]);
      })();
    } catch (err) {
      console.error('Local delete failed:', err);
      throw err;
    }

    // 2. Delete from Supabase with the correct id mapping
    try {
      const sb = getSupabaseClient();
      if (sb) {
        const cloudId = isUuid(agencyId) ? agencyId : localIdToCloudUuid(agencyId);
        await sb.from('customer_tenant_agencies').delete().eq('agency_id', cloudId);
        const orCondition = 'child_agency_id.eq.' + cloudId + ',parent_agency_id.eq.' + cloudId;
        await sb.from('agency_parent_relationships').delete().or(orCondition);
        await sb.from('agency_administrators').delete().eq('agency_id', cloudId);
        await sb.from('agency_status_history').delete().eq('agency_id', cloudId);
        await sb.from('agencies').delete().eq('id', cloudId);
      }
    } catch (e) { console.error('SB Delete Error:', e); }
    
    return true;
  }
    async addSubAgencyAdmin(userId, agencyId, { fullName, email, username, password }) {
    await this.assertAgencyInScope(userId, agencyId);
    let agency = this.db.get('SELECT * FROM agencies WHERE id = ?', [agencyId]);
    let isLocal = true;
    if (!agency) {
      try {
        const sb = getSupabaseClient();
        const { data, error } = await sb.from('agencies').select('*').eq('id', agencyId).limit(1);
        if (!error && data && data[0]) {
          agency = data[0];
          isLocal = false;
        }
      } catch {}
    }
     if (!agency) {
       console.error('[AGENCY-NOT-FOUND-DIAG] fn=addSubAgencyAdmin lookup=agencies.byId targetId=%s userId=%s', agencyId, userId);
       throw new NotFoundError('Agency', agencyId);
     }
    if (!isLocal) throw new AppError('Agency must be synchronized to local storage before assigning an administrator.', 'AGENCY_SYNC_REQUIRED', 409);
    const clean = {
      fullName: String(fullName || '').trim(),
      email: String(email || '').trim().toLowerCase(),
      username: String(username || '').trim(),
      password: String(password || ''),
    };
    const missing = {};
    if (!clean.fullName) missing.fullName = 'Full name is required.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean.email)) missing.email = 'A valid email address is required.';
    if (!clean.username) missing.username = 'Username is required.';
    if (clean.password.length < 10) missing.password = 'Password must be at least 10 characters.';
    if (Object.keys(missing).length) throw new ValidationError('Admin validation failed.', missing);

    const localUser = this.db.get('SELECT * FROM users WHERE lower(trim(email)) = lower(?)', [clean.email]);
    const usernameOwner = this.db.get('SELECT id, email FROM users WHERE lower(username) = lower(?)', [clean.username]);
    const existingLink = localUser && this.db.get(
      'SELECT id, agency_id, status FROM agency_administrators WHERE user_id = ?', [localUser.id],
    );
    const { isConfigured, getSupabaseClient } = require('../config/supabase');
    const supabase = isConfigured() ? getSupabaseClient() : null;
    const { ensureAgencyAuthUser, findAuthUserByEmail } = require('./agency-admin-auth');
    const authMatch = supabase ? await findAuthUserByEmail(supabase, clean.email) : null;
    if (usernameOwner && (!localUser || usernameOwner.id !== localUser.id)) {
      throw new AppError('That username is already assigned to another user.', 'CONFLICT', 409);
    }
    if (existingLink && existingLink.agency_id !== agencyId) {
      throw new AppError('This account is already linked to another agency.', 'CONFLICT', 409);
    }
    if (localUser && String(localUser.status).toUpperCase() === 'ACTIVE'
      && existingLink && String(existingLink.status).toUpperCase() === 'ACTIVE') {
      throw new AppError('This user is already an active administrator for this agency.', 'CONFLICT', 409);
    }

    let authUser = null;
    let authCreated = false;
    if (supabase) {
      const identity = await ensureAgencyAuthUser(supabase, {
        email: clean.email, username: clean.username, password: clean.password,
        agencyId: localIdToCloudUuid(agencyId) || agencyId,
        existingUser: authMatch,
      });
      authUser = identity.user;
      authCreated = identity.created;
    }

    const companyId = agency.company_id || ('company_' + agencyId);
    this.db.run(
      "INSERT OR IGNORE INTO companies (id, name, status) VALUES (?, ?, 'ACTIVE')",
      [companyId, agency ? (agency.name || agencyId) : agencyId],
    );

    const adminId = generateId('aa');
    const assignedAdminId = existingLink ? existingLink.id : adminId;
    const userIdForAdmin = localUser ? localUser.id : generateId('usr');
    const passwordHash = await require('../auth/password').PasswordService.hash(clean.password);
    try {
      this.db.transaction(() => {
        if (localUser) {
          this.db.run(
            `UPDATE users SET company_id=?, username=?, password_hash=?, full_name=?, role='AGENCY_ADMIN',
               status='ACTIVE', hierarchy_role='agency', must_change_password=1,
               supabase_user_id=COALESCE(?, supabase_user_id), updated_at=CURRENT_TIMESTAMP WHERE id=?`,
            [companyId, clean.username, passwordHash, clean.fullName, authUser && authUser.id, userIdForAdmin],
          );
        } else {
          this.db.run(
            `INSERT INTO users (id, company_id, username, email, password_hash, full_name, role, status,
                                hierarchy_role, must_change_password, supabase_user_id, created_at)
             VALUES (?,?,?,?,?,?,?,'ACTIVE','agency',1,?,CURRENT_TIMESTAMP)`,
            [userIdForAdmin, companyId, clean.username, clean.email, passwordHash, clean.fullName, 'AGENCY_ADMIN', authUser && authUser.id],
          );
        }
        if (existingLink) {
          this.db.run(
            `UPDATE agency_administrators SET status='ACTIVE', revoked_at=NULL, revoked_by=NULL,
               assigned_by=?, assigned_at=CURRENT_TIMESTAMP WHERE id=?`,
            [userId, existingLink.id],
          );
        } else {
          this.db.run(
            `INSERT INTO agency_administrators (id, agency_id, user_id, company_id, role_code, assigned_by, assigned_at, status)
             VALUES (?,?,?,?,?,?,CURRENT_TIMESTAMP,'ACTIVE')`,
            [adminId, agencyId, userIdForAdmin, companyId, 'AGENCY_ADMIN', userId],
          );
        }
      })();
    } catch (error) {
      if (authCreated && authUser && supabase) {
        const { error: rollbackError } = await supabase.auth.admin.deleteUser(authUser.id);
        if (rollbackError && rollbackError.code !== 'user_not_found') {
          console.error('[agency-admin] created Auth identity needs cleanup after local transaction failure', { authUserId: authUser.id, code: rollbackError.code || 'unknown' });
        }
      }
      const msg = String(error && error.message || error);
      if (/UNIQUE constraint failed: users\.(email|username)/i.test(msg)) {
        throw new AppError('A user with this email or username is already assigned.', 'CONFLICT', 409);
      }
      throw error;
    }

    if (supabase && authUser) {
      const { error: profileError } = await supabase.from('profiles').upsert({
        user_id: authUser.id,
        username: clean.username.toLowerCase(),
        role: 'agency',
        agency_id: localIdToCloudUuid(agencyId) || agencyId,
        must_change_password: true,
        is_active: true,
      }, { onConflict: 'user_id' });
      if (profileError) console.error('[agency-admin] profile mirror sync failed', { authUserId: authUser.id, code: profileError.code || 'unknown' });
    }

    // Mirror the local assignment to the public agency table when configured.
    try {
      if (supabase) {
        const cloudAgencyId = localIdToCloudUuid(agencyId) || agencyId;
        const { error } = await supabase.from('agency_administrators').upsert([{
          id: localIdToCloudUuid(assignedAdminId),
          agency_id: cloudAgencyId,
          company_id: localIdToCloudUuid(companyId),
          user_id: authUser && authUser.id,
          role_code: 'AGENCY_ADMIN',
          assigned_by: localIdToCloudUuid(userId),
          status: 'ACTIVE',
        }], { onConflict: 'id' });
        if (error) console.error('[agency-admin] public mirror sync failed', { adminId: assignedAdminId, code: error.code || 'unknown' });
      }
    } catch (syncErr) {
      console.error('[agency-admin] public mirror sync exception', { adminId: assignedAdminId, message: syncErr.message });
    }
    
    return { id: assignedAdminId, agencyId, fullName: clean.fullName, email: clean.email, username: clean.username };
  }

  async permanentlyDeleteAdministrator(actorUserId, adminLinkId) {
    const link = this.db.get(
      `SELECT aa.id AS admin_id, aa.agency_id, aa.user_id, u.email, u.supabase_user_id,
              u.role AS user_role
       FROM agency_administrators aa JOIN users u ON u.id = aa.user_id
       WHERE aa.id = ?`,
      [adminLinkId],
    );
    if (!link) throw new NotFoundError('Agency administrator', adminLinkId);

    const isPlatformAdmin = Boolean(this.db.get(
      `SELECT 1 AS ok FROM users u
       LEFT JOIN user_roles ur ON ur.user_id = u.id
       WHERE u.id = ? AND (upper(u.role) = 'ADMIN' OR ur.role_id = 'role_admin') LIMIT 1`,
      [actorUserId],
    ));
    const owner = this.db.get(
      `SELECT aa.agency_id AS owner_agency_id
       FROM agency_administrators aa
       WHERE aa.user_id = ? AND aa.status = 'ACTIVE' LIMIT 1`,
      [actorUserId],
    );
    const ownsAgency = owner && (owner.owner_agency_id === link.agency_id || this.db.get(
      `SELECT 1 AS ok FROM agency_parent_relationships
       WHERE parent_agency_id = ? AND child_agency_id = ? LIMIT 1`,
      [owner.owner_agency_id, link.agency_id],
    ));
    if (!isPlatformAdmin && !ownsAgency) {
      throw new AuthorizationError('Only a platform administrator or the owning agency administrator can permanently delete this account.');
    }

    const otherLinks = this.db.get(
      'SELECT COUNT(*) AS n FROM agency_administrators WHERE user_id = ? AND id <> ?',
      [link.user_id, link.admin_id],
    ).n;
    if (otherLinks > 0) {
      throw new AppError('This account is linked to another agency; remove only this agency assignment.', 'CONFLICT', 409);
    }

    const allowedReferences = new Set([
      'agency_administrators.user_id',
      // The durable cleanup job must be allowed to retain its own user link
      // while a failed Auth operation is retried.
      'admin_identity_cleanup_queue.user_id',
      'user_roles.user_id',
      'audit_logs.user_id',
      'notifications.user_id',
    ]);
    const blockers = [];
    for (const { name: table } of this.db.all("SELECT name FROM sqlite_master WHERE type='table'")) {
      if (table.startsWith('sqlite_')) continue;
      const quotedTable = `"${table.replace(/"/g, '""')}"`;
      const columns = this.db.all(`PRAGMA table_info(${quotedTable})`);
      const foreignKeys = this.db.all(`PRAGMA foreign_key_list(${quotedTable})`);
      const candidateColumns = new Set([
        ...foreignKeys.filter((fk) => fk.table === 'users').map((fk) => fk.from),
        ...columns.filter((column) => /(user|owner|assign|actor|parent_user|manager).*id/i.test(column.name)
          || ['created_by', 'updated_by', 'assigned_by', 'revoked_by', 'actor'].includes(column.name)).map((column) => column.name),
      ]);
      for (const column of candidateColumns) {
        let count = 0;
        try {
          count = this.db.get(`SELECT COUNT(*) AS n FROM ${quotedTable} WHERE "${column.replace(/"/g, '""')}" = ?`, [link.user_id]).n;
        } catch { continue; }
        if (count && !allowedReferences.has(`${table}.${column}`)) blockers.push({ table, column, count });
      }
    }
    if (blockers.length) {
      throw new AppError('This user has dependent records and cannot be permanently deleted.', 'ENTITY_HAS_DEPENDENCIES', 409);
    }

    const queueId = `admin-delete-${link.admin_id}`;
    this.db.run(
      `INSERT INTO admin_identity_cleanup_queue (id, agency_admin_id, user_id, supabase_user_id, phase)
       VALUES (?, ?, ?, ?, 'PENDING_AUTH')
       ON CONFLICT(id) DO UPDATE SET attempts=admin_identity_cleanup_queue.attempts+1,
         last_error=NULL, updated_at=CURRENT_TIMESTAMP`,
      [queueId, link.admin_id, link.user_id, link.supabase_user_id || null],
    );

    let supabase = null;
    let authUserId = link.supabase_user_id || null;
    try {
      const { isConfigured, getSupabaseClient } = require('../config/supabase');
      if (isConfigured()) {
        supabase = getSupabaseClient();
        if (!authUserId) {
          const { findAuthUserByEmail } = require('./agency-admin-auth');
          const match = await findAuthUserByEmail(supabase, link.email);
          authUserId = match && match.id;
        }
      } else if (authUserId) {
        throw new AppError('Supabase is unavailable for deleting the linked Auth identity.', 'SUPABASE_UNAVAILABLE', 503);
      }

      if (authUserId && supabase) {
        const { error } = await supabase.auth.admin.deleteUser(authUserId);
        if (error && error.code !== 'user_not_found') throw new AppError('Supabase Auth deletion failed.', 'SUPABASE_AUTH_DELETE_FAILED', 502);
        this.db.run(
          `UPDATE admin_identity_cleanup_queue SET supabase_user_id=?, phase='AUTH_DELETED', updated_at=CURRENT_TIMESTAMP WHERE id=?`,
          [authUserId, queueId],
        );
        const { error: profileError } = await supabase.from('profiles').delete().eq('user_id', authUserId);
        // Some deployments store the Auth identity only and do not have a
        // public.profiles table. A missing optional mirror is already clean.
        if (profileError && !['PGRST205', '42P01'].includes(profileError.code)) {
          throw new AppError('Supabase profile cleanup failed.', 'SUPABASE_PROFILE_DELETE_FAILED', 502);
        }
      } else {
        this.db.run(`UPDATE admin_identity_cleanup_queue SET phase='AUTH_DELETED', updated_at=CURRENT_TIMESTAMP WHERE id=?`, [queueId]);
      }

      if (supabase) {
        const { error: mirrorError } = await supabase.from('agency_administrators')
          .delete()
          .eq('id', localIdToCloudUuid(link.admin_id));
        if (mirrorError) throw new AppError('Supabase administrator mirror cleanup failed.', 'SUPABASE_MIRROR_DELETE_FAILED', 502);
      }
      this.db.run(`UPDATE admin_identity_cleanup_queue SET phase='CLOUD_MIRROR_DELETED', updated_at=CURRENT_TIMESTAMP WHERE id=?`, [queueId]);

      this.db.transaction(() => {
        const currentLink = this.db.get('SELECT user_id FROM agency_administrators WHERE id = ?', [link.admin_id]);
        if (!currentLink || currentLink.user_id !== link.user_id) throw new AppError('Administrator link changed during deletion.', 'CONFLICT', 409);
        this.db.run('DELETE FROM agency_administrators WHERE id = ?', [link.admin_id]);
        this.db.run('DELETE FROM user_roles WHERE user_id = ?', [link.user_id]);
        this.db.run('DELETE FROM users WHERE id = ?', [link.user_id]);
        this.db.run(`UPDATE admin_identity_cleanup_queue SET phase='COMPLETE', updated_at=CURRENT_TIMESTAMP WHERE id=?`, [queueId]);
      })();
      return { id: link.admin_id, deleted: true };
    } catch (error) {
      const message = String(error && error.message || error).slice(0, 500);
      try {
        this.db.run(
          'UPDATE admin_identity_cleanup_queue SET supabase_user_id=COALESCE(?,supabase_user_id), attempts=attempts+1, last_error=?, updated_at=CURRENT_TIMESTAMP WHERE id=?',
          [authUserId, message, queueId],
        );
      } catch (queueError) {
        console.error('[admin-hard-delete] retry queue update failed', { queueId, message: queueError.message });
      }
      console.error('[admin-hard-delete] cleanup remains pending', { queueId, phase: this.db.get('SELECT phase FROM admin_identity_cleanup_queue WHERE id=?', [queueId])?.phase || 'UNKNOWN' });
      throw error;
    }
  }

  async resetSubAgencyAdminPassword(userId, agencyId, { password }) {
    await this.assertAgencyInScope(userId, agencyId);
    const passwordHash = await require('../auth/password').PasswordService.hash(password || '');
    const admin = this.db.get('SELECT id FROM agency_administrators WHERE agency_id = ? AND status = ? LIMIT 1', [agencyId, 'ACTIVE']);
    if (!admin) {
      throw new NotFoundError('Agency administrator', agencyId);
    }
    this.db.run('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, admin.user_id || admin.id]);
    try {
      const sb = getSupabaseClient();
      const { error } = await sb
        .from('agency_administrators')
        .update({ password_hash: passwordHash })
        .eq('agency_id', agencyId)
        .eq('status', 'ACTIVE');
      if (error) console.error('[agency-control] resetSubAgencyAdminPassword cloud sync failed:', error.message);
    } catch (syncErr) {
      console.error('[agency-control] resetSubAgencyAdminPassword cloud sync exception:', syncErr && syncErr.message ? syncErr.message : String(syncErr));
    }
    return { agencyId, updated: true };
  }

    async getSubAgency(userId, agencyId) {
    // FIX (parent info): include the parent agency's id/name/code so the View
    // Details modal can show which root agency this sub-agency belongs to.
    const agency = this.db.get(
      `SELECT a.*,
              p.id AS parent_agency_id, p.name AS parent_agency_name, p.agency_code AS parent_agency_code
       FROM agencies a
       LEFT JOIN agency_parent_relationships rel ON rel.child_agency_id = a.id
       LEFT JOIN agencies p ON p.id = rel.parent_agency_id
       WHERE a.id = ?`,
      [agencyId],
    );
    if (!agency) return null;
    return {
      ...toCamelAgency(agency),
      parentAgencyId: agency.parent_agency_id || null,
      parentAgencyName: agency.parent_agency_name || null,
      parentAgencyCode: agency.parent_agency_code || null,
    };
  }

    async listSubAgencyAdministrators(userId, agencyId) {
    console.log('LIST ADMINS SERVICE:', { agencyId });
    // FIX: the local agency_administrators table is a LINK table — it has NO
    // full_name/email/username columns. The old SELECT referenced those
    // columns directly, threw "no such column" on every call, and the catch
    // swallowed it → the View modal always showed "No administrators assigned"
    // even with admins present. Identity lives in users (joined via user_id).
    // Local-first id mapping, same policy as the rest of the service: resolve
    // the local agency row from whatever id form arrived (local agy_* text or
    // cloud UUID), then query by that local id; fall back to the raw id.
    try {
      let localAgencyId = agencyId;
      if (isUuid(agencyId)) {
        const localRow = this.db.get('SELECT id FROM agencies WHERE id = ? LIMIT 1', [agencyId]);
        if (!localRow) {
          // Cloud-only agency: no local administrators exist by definition.
          console.log('LIST ADMINS SERVICE:', { agencyId, count: 0, note: 'cloud-only agency, no local rows' });
          return [];
        }
        localAgencyId = localRow.id;
      }
      const local = this.db.all(
        `SELECT aa.id, aa.agency_id, aa.user_id, aa.role_code, aa.status,
                u.full_name, u.email, u.username
         FROM agency_administrators aa
         LEFT JOIN users u ON u.id = aa.user_id
         WHERE aa.agency_id = ?
         ORDER BY aa.assigned_at DESC`,
        [localAgencyId],
      );
      console.log('LIST ADMINS SERVICE:', { agencyId, count: local.length });
      return local.map((admin) => ({
        id: admin.id,
        agencyId: admin.agency_id,
        userId: admin.user_id,
        roleCode: admin.role_code,
        fullName: admin.full_name || '',
        email: admin.email || '',
        username: admin.username || '',
        status: admin.status,
      }));
    } catch (e) {
      console.error('DB Error listing admins:', e);
      return []; 
    }
  }

  /** Supabase client scoped to the CALLER's JWT so RLS resolves auth.uid().
   * Returns null when no token is available (fail-closed). */
  async _userScopedClient() {
    try {
      const { getSupabaseUrl, getAnonKey } = require('../config/supabase');
      const token = await getUserAccessToken();
      if (token) {
        const { createClient } = require('@supabase/supabase-js');
        return createClient(getSupabaseUrl(), getAnonKey(), {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { headers: { Authorization: `Bearer ${token}` } },
        });
      }
    } catch { /* no token available */ }
    return null;
  }

  _readLocalCustomers(scoped) {
    const placeholders = scoped.map(() => '?').join(',');
    return this.db.all(
      `SELECT c.id, c.name, c.status, cta.agency_id AS agencyId, a.name AS agencyName
       FROM customer_tenant_agencies cta
       JOIN companies c ON c.id = cta.company_id
       LEFT JOIN agencies a ON a.id = cta.agency_id
       WHERE cta.agency_id IN (${placeholders})
         AND c.id <> 'default'
         AND c.status <> 'ARCHIVED'
       ORDER BY c.name ASC`,
      scoped,
    );
  }

  async _cloudCustomers(scoped) {
    // Prefer a user-scoped client so RLS enforces the caller's own agency scope
    // (auth.uid() = the caller). When no user access token is available (e.g. no
    // stored Supabase refresh token), fall back to a server-side client so
    // cloud-only provisioned Customer Tenants remain visible. The caller's scope
    // is validated upstream by scopedAgencyIds() and enforced here via cloudScope.
    let sb = await this._userScopedClient();
    if (!sb) {
      let svc;
      try { svc = getSupabaseClient(); } catch { return null; }
      if (!svc) return null;
      sb = svc;
    }
    // Cloud rows are keyed by Supabase UUIDs; map the local scope ids that
    // have a deterministic cloud counterpart and query only those.
    const cloudScope = [...new Set(scoped
      .map((id) => (isUuid(id) ? id : localIdToCloudUuid(id)))
      .filter((id) => id && (isUuid(id) || id)))];
    if (!cloudScope.length) return [];
    try {
      const { data, error } = await sb
        .from('customer_tenant_agencies')
        .select('company_id, agency_id, companies!customer_tenant_agencies_company_id_fkey(id, name, status)')
        .in('agency_id', cloudScope);
      if (error) throw new Error(error.message || JSON.stringify(error));
      const rows = (data || [])
        .filter((item) => item.companies && item.companies.id && item.companies.id !== 'default' && item.companies.status !== 'ARCHIVED')
        .map((item) => ({
          id: item.companies.id,
          code: String(item.companies.id).slice(-8).toUpperCase(),
          name: item.companies.name,
          status: item.companies.status,
          agencyId: item.agency_id,
          agencyName: null,
        }));
      // Dedup by company id — multiple relationship rows for the same company
      // must not produce duplicate listing entries.
      const deduped = [];
      const seen = new Set();
      for (const row of rows) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        deduped.push(row);
      }
      const agencyIds = [...new Set(deduped.map((row) => row.agencyId).filter(Boolean))];
      if (agencyIds.length) {
        const { data: agencies } = await sb.from('agencies').select('id, name').in('id', agencyIds);
        const agencyMap = new Map((agencies || []).map((a) => [a.id, a.name]));
        for (const row of deduped) row.agencyName = agencyMap.get(row.agencyId) || null;
      }
      return deduped;
    } catch (err) {
      throw new Error('Supabase customer tenant fetch failed: ' + (err && err.message ? err.message : String(err)), { cause: err });
    }
  }

  async listCustomers(userId, callerAgencyId = null) {
    const scoped = await this.scopedAgencyIds(userId, callerAgencyId);
    if (!scoped.length) return { customers: [] };
    // Supabase is the source of truth for Customer Tenants. Always query the
    // cloud (user-JWT-scoped) so cloud-created records appear even when the
    // local SQLite mirror is empty. Merge with the local mirror for any rows
    // that haven't synced yet, de-duplicating by company id.
    const cloud = await this._cloudCustomers(scoped);
    const local = this._readLocalCustomers(scoped);
    const byId = new Map();
    for (const row of (cloud || [])) byId.set(row.id, row);
    for (const row of (local || [])) {
      if (!row.code) row.code = String(row.id || '').slice(-8).toUpperCase();
      if (!byId.has(row.id)) byId.set(row.id, row);
    }
    return { customers: Array.from(byId.values()) };
  }

  async assertAgencyInScope(userId, agencyId, callerAgencyId = null) {
    // Resolve a Supabase cloud UUID to the local SQLite id so that cloud ids
    // (e.g. user.agencyId from JWT) are accepted when they map to a local
    // agency the caller administers.
    const resolved = await this.resolveAgencyId(userId, agencyId);
    if (resolved) agencyId = resolved;
    // Determine the caller's authorized agency from trusted server-side data.
    // The JWT agencyId (callerAgencyId) takes precedence over local lookup.
    let callerAgency;
    if (callerAgencyId) {
      callerAgency = { id: callerAgencyId };
    } else {
      callerAgency = await this.callerAgency(userId);
    }
    if (!callerAgency) {
      throw new NotFoundError('Agency scope', agencyId);
    }
    const scoped = await this.scopedAgencyIds(userId, callerAgency.id);
    if (!scoped.includes(agencyId)) {
      let exists = false;
      try {
        const sb = await getAuthedSupabaseClient();
        const { data } = await sb.from('agencies').select('id').eq('id', agencyId).limit(1);
        exists = Boolean(data && data[0]);
      } catch {
        exists = Boolean(this.db.get('SELECT id FROM agencies WHERE id = ?', [agencyId]));
      }
      throw new NotFoundError(exists ? 'Agency scope' : 'Agency', agencyId);
    }
  }

  async createCustomer(userId, { name, agencyId }, callerAgencyId = null, auditCtx = null) {
    const clean = String(name || '').trim();
    if (!clean || clean.length > 200) {
      throw new ValidationError('Customer validation failed.', { name: 'Name is required (max 200 characters).' });
    }
    if (!agencyId) {
      throw new ValidationError('Customer validation failed.', { agencyId: 'An agency must be selected.' });
    }
    // Resolve the caller's authorized agency from trusted server-side data.
    // The JWT agencyId (callerAgencyId) is server-signed and takes precedence.
    // Never trust frontend-provided agency IDs as authorization.
    let caller = await this.callerAgency(userId);
    if (!caller && callerAgencyId) {
      caller = { id: callerAgencyId };
    }
    if (!caller) {
      throw new NotFoundError('Agency scope', agencyId);
    }
    // Resolve a Supabase cloud UUID to the local SQLite id before scope check.
    const resolved = await this.resolveAgencyId(userId, agencyId);
    if (resolved) agencyId = resolved;
    // Enforce agency authorization on the backend for every customer-creation
    // request. The requested agency must belong to the caller's hierarchy.
    await this.assertAgencyInScope(userId, agencyId, caller.id);
    // When the frontend sends a cloud UUID that cannot be resolved to a local
    // ID (e.g. the local agency doesn't have a matching agency_code), fall back
    // to the caller's own verified local agency. This prevents FK constraint
    // failures when inserting into customer_tenant_agencies.
    if (isUuid(agencyId) && caller.id && !isUuid(caller.id)) {
      agencyId = caller.id;
    }
    const dup = this.db.get('SELECT id FROM companies WHERE LOWER(name) = LOWER(?) LIMIT 1', [clean]);
    if (dup) {
      throw new ValidationError('Customer validation failed.', { name: `A company named "${clean}" already exists.` });
    }
    // The CTA provider is the caller's PROVIDER company — never the
    // agency's own tenant company (company_id) and never a hardcoded 'default'.
    const providerCompanyId = (caller && (caller.provider_company_id || caller.company_id))
      || 'default';
    // Register a stub agency for cloud-authenticated callers whose cloud UUID
    // has no local agency_administrators mirror. Done ONLY after scope check
    // passes, so it cannot be used to bypass authorization. Satisfies FK
    // constraints on customer_tenant_agencies.agency_id.
    if (!resolved && isUuid(agencyId) && !this.db.get('SELECT id FROM agencies WHERE id = ?', [agencyId])) {
      try {
        this.db.run(
          'INSERT INTO agencies (id, agency_code, name, status, provider_company_id, company_id) VALUES (?, ?, ?, ?, ?, ?)',
          [agencyId, agencyId, 'Cloud Agency', 'ACTIVE', 'default', 'default'],
        );
      } catch { /* ignore races; agencyExists check below will catch real conflicts */ }
    }
    const agencyExists = this.db.get('SELECT id FROM agencies WHERE id = ?', [agencyId]);
     if (!agencyExists) {
       console.error('[AGENCY-NOT-FOUND-DIAG] fn=createCustomer lookup=agencies.byId targetId=%s userId=%s callerAgencyId=%s', agencyId, userId, callerAgencyId);
       throw new NotFoundError('Agency', agencyId);
     }
    const companyId = this.db.transaction(() => {
      const id = generateId('cmp');
      this.db.run('INSERT INTO companies (id, name, status) VALUES (?,?,?)', [id, clean, 'ACTIVE']);
      this.db.run(
        'INSERT INTO customer_tenant_agencies (company_id, agency_id, provider_company_id, assigned_by) VALUES (?,?,?,?)',
        [id, agencyId, providerCompanyId, userId],
      );
      this.db.run(
        'INSERT INTO customer_tenant_agency_history (id, company_id, old_agency_id, new_agency_id, changed_by) VALUES (?,?,?,?,?)',
        [generateId('ctah'), id, null, agencyId, userId],
      );
      return id;
    })();
    const agency = this.db.get('SELECT name FROM agencies WHERE id = ?', [agencyId]);

    // FIX (audit P1 — F2): the customer mapping was never pushed to Supabase,
    // and pushing it blind would fail the FK customer_tenant_agencies.company_id
    // → companies.id unless the customer's company row exists in the cloud
    // first (this is exactly what blocked the Digisolution mapping).
    // Order matters: (1) company stub, (2) mapping. Best-effort — local is
    // the authority; failures are logged, not thrown.
    try {
      const sb = await this._userScopedClient() || getSupabaseClient();
      const cloudAgencyId = isUuid(agencyId) ? agencyId : localIdToCloudUuid(agencyId);
      await sb.from('companies').upsert(
        [{ id: companyId, name: clean, status: 'ACTIVE' }],
        { onConflict: 'id' },
      );
      const { error: mapErr } = await sb.from('customer_tenant_agencies').upsert(
        [{ company_id: companyId, agency_id: cloudAgencyId, provider_company_id: providerCompanyId, assigned_by: userId }],
        { onConflict: 'company_id' },
      );
      if (mapErr) console.error('[agency-control] customer mapping cloud sync failed:', mapErr.message || JSON.stringify(mapErr));
    } catch (custSyncErr) {
      console.error('[agency-control] customer mapping cloud sync threw:', custSyncErr && custSyncErr.message ? custSyncErr.message : String(custSyncErr));
    }

    // Phase 1G: audit the COMPLETED creation (cloud mapping succeeded or was
    // best-effort skipped; the local tenant row is committed either way).
    await this._auditCustomerTenant({
      action: ACTIONS.CREATED,
      ownerAgencyId: agencyId,
      actor: auditCtx && auditCtx.actor,
      entityId: companyId,
      newValues: { name: clean, agency_id: agencyId, provider_company_id: providerCompanyId, status: 'ACTIVE' },
      req: auditCtx && auditCtx.req,
    });

    return { id: companyId, name: clean, agencyId, agencyName: agency ? agency.name : null, status: 'ACTIVE' };
  }

  async reassignCustomer(userId, customerId, { agencyId }, auditCtx = null) {
    if (!agencyId) {
      throw new ValidationError('Reassignment failed.', { agencyId: 'An agency must be selected.' });
    }
    const resolved = await this.resolveAgencyId(userId, agencyId);
    if (resolved) agencyId = resolved;
    await this.assertAgencyInScope(userId, agencyId);
    const current = this.db.get(
      'SELECT cta.company_id, cta.agency_id FROM customer_tenant_agencies cta WHERE cta.company_id = ?',
      [customerId],
    );
    if (!current) throw new NotFoundError('Customer', customerId);
    await this.assertAgencyInScope(userId, current.agency_id);
    if (current.agency_id === agencyId) {
      throw new ValidationError('Customer is already assigned to that agency.');
    }
    this.db.transaction(() => {
      this.db.run(
        'UPDATE customer_tenant_agencies SET agency_id = ?, assigned_by = ?, assigned_at = CURRENT_TIMESTAMP WHERE company_id = ?',
        [agencyId, userId, customerId],
      );
      this.db.run(
        'INSERT INTO customer_tenant_agency_history (id, company_id, old_agency_id, new_agency_id, changed_by) VALUES (?,?,?,?,?)',
        [generateId('ctah'), customerId, current.agency_id, agencyId, userId],
      );
    })();

    // FIX (audit P1 companion): keep the cloud mapping in sync on reassign —
    // otherwise the cloud row still points at the OLD agency after a local
    // reassignment. Best-effort, local is authoritative.
    try {
      const sb = await this._userScopedClient() || getSupabaseClient();
      const cloudAgencyId = isUuid(agencyId) ? agencyId : localIdToCloudUuid(agencyId);
      const { error: mapErr } = await sb.from('customer_tenant_agencies')
        .update({ agency_id: cloudAgencyId, assigned_by: userId, assigned_at: new Date().toISOString() })
        .eq('company_id', customerId);
      if (mapErr) console.error('[agency-control] customer reassign cloud sync failed:', mapErr.message || JSON.stringify(mapErr));
    } catch (custSyncErr) {
      console.error('[agency-control] customer reassign cloud sync threw:', custSyncErr && custSyncErr.message ? custSyncErr.message : String(custSyncErr));
    }

    // Phase 1G: completed tenant reassignment (an UPDATE of the owning agency).
    await this._auditCustomerTenant({
      action: ACTIONS.UPDATED,
      ownerAgencyId: agencyId,
      actor: auditCtx && auditCtx.actor,
      entityId: customerId,
      oldValues: { agency_id: current.agency_id },
      newValues: { agency_id: agencyId },
      req: auditCtx && auditCtx.req,
    });

    return { id: customerId, agencyId };
  }

  async changeCustomerAccess(userId, customerId, { status }, callerAgencyId = null, auditCtx = null) {
    if (!['ACTIVE', 'SUSPENDED'].includes(status)) {
      throw new ValidationError('Invalid access status.', { status: 'Access must be ACTIVE or SUSPENDED.' });
    }
    let current = this.db.get(
      'SELECT cta.agency_id FROM customer_tenant_agencies cta WHERE cta.company_id = ?',
      [customerId],
    );
    if (!current) {
      try {
        const sb = await this._userScopedClient() || getSupabaseClient();
        const { data, error } = await sb.from('customer_tenant_agencies').select('agency_id').eq('company_id', customerId).limit(1);
        if (!error && data && data[0]) current = { agency_id: data[0].agency_id };
      } catch { /* fall through */ }
    }
    if (!current) throw new NotFoundError('Customer', customerId);
    await this.assertAgencyInScope(userId, current.agency_id, callerAgencyId);
    // Read status from local first, then Supabase
    let company = this.db.get('SELECT status FROM companies WHERE id = ?', [customerId]);
    if (!company) {
      try {
        const sb = await this._userScopedClient() || getSupabaseClient();
        const { data } = await sb.from('companies').select('status').eq('id', customerId).limit(1);
        if (data && data[0]) company = data[0];
      } catch { /* fall through */ }
    }
    if (company && company.status === status) {
      throw new ValidationError(`Customer is already ${status}.`);
    }
    const previousStatus = company ? company.status : null;
    this.db.run('UPDATE companies SET status = ? WHERE id = ?', [status, customerId]);
    // Sync to Supabase
    try {
      const sb = await this._userScopedClient() || getSupabaseClient();
      await sb.from('companies').update({ status }).eq('id', customerId);
    } catch { /* best-effort */ }

    // Phase 1G: completed status change.
    await this._auditCustomerTenant({
      action: ACTIONS.STATUS,
      ownerAgencyId: current.agency_id,
      actor: auditCtx && auditCtx.actor,
      entityId: customerId,
      oldValues: { status: previousStatus },
      newValues: { status },
      req: auditCtx && auditCtx.req,
    });

    return { id: customerId, status };
  }

  /** Fetch a single customer tenant by company id (for View Details). */
  async getCustomer(userId, customerId, callerAgencyId = null) {
    let current = this.db.get(
      'SELECT cta.agency_id AS agency_id FROM customer_tenant_agencies cta WHERE cta.company_id = ?',
      [customerId],
    );
    if (!current) {
      try {
        const sb = await this._userScopedClient() || getSupabaseClient();
        const { data, error } = await sb.from('customer_tenant_agencies').select('agency_id').eq('company_id', customerId).limit(1);
        if (!error && data && data[0]) current = { agency_id: data[0].agency_id };
      } catch { /* fall through */ }
    }
    if (!current) throw new NotFoundError('Customer', customerId);
    await this.assertAgencyInScope(userId, current.agency_id, callerAgencyId);
    // Read company from local or Supabase
    let company = this.db.get('SELECT id, name, status FROM companies WHERE id = ?', [customerId]);
    if (!company) {
      try {
        const sb = await this._userScopedClient() || getSupabaseClient();
        const { data } = await sb.from('companies').select('id, name, status').eq('id', customerId).limit(1);
        if (data && data[0]) company = data[0];
      } catch { /* fall through */ }
    }
    if (!company) throw new NotFoundError('Customer', customerId);
    // Fetch administrators
    const admins = this.db.all(
      `SELECT id, full_name, email, username, status FROM users WHERE company_id = ? AND role = 'CUSTOMER_ADMIN'`,
      [customerId],
    ) || [];
    return {
      id: company.id,
      name: company.name,
      status: company.status,
      agencyId: current.agency_id,
      administrators: admins.map((a) => ({
        id: a.id, fullName: a.full_name, email: a.email, username: a.username, status: a.status,
      })),
    };
  }

  /** Rename a customer tenant (updates the underlying `companies` row). */
  async renameCustomer(userId, customerId, { name, email, full_name }, callerAgencyId = null, auditCtx = null) {
    const clean = String(name || '').trim();
    if (!clean || clean.length > 200) {
      throw new ValidationError('Customer validation failed.', { name: 'Name is required (max 200 characters).' });
    }
    const cleanEmail = email ? String(email).trim().toLowerCase() : null;
    const cleanFullName = full_name ? String(full_name).trim() : null;
    if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      throw new ValidationError('Customer validation failed.', { email: 'A valid email address is required.' });
    }
    let current = this.db.get(
      'SELECT cta.agency_id AS agency_id FROM customer_tenant_agencies cta WHERE cta.company_id = ?',
      [customerId],
    );
    if (!current) {
      try {
        const sb = await this._userScopedClient() || getSupabaseClient();
        const { data, error } = await sb.from('customer_tenant_agencies').select('agency_id').eq('company_id', customerId).limit(1);
        if (!error && data && data[0]) current = { agency_id: data[0].agency_id };
      } catch { /* fall through */ }
    }
    if (!current) throw new NotFoundError('Customer', customerId);
    await this.assertAgencyInScope(userId, current.agency_id, callerAgencyId);
    const dup = this.db.get('SELECT id FROM companies WHERE LOWER(name) = LOWER(?) AND id != ? LIMIT 1', [clean, customerId]);
    if (dup) {
      throw new ValidationError('Customer validation failed.', { name: `A company named "${clean}" already exists.` });
    }
    const oldName = (this.db.get('SELECT name FROM companies WHERE id = ?', [customerId]) || {}).name || null;
    this.db.run('UPDATE companies SET name = ? WHERE id = ?', [clean, customerId]);
    // Keep the tenant administrator's login identity in sync when the edit
    // form includes an email/name (previously the email was silently ignored).
    let adminUpdated = false;
    if (cleanEmail || cleanFullName) {
      const admin = this.db.get(
        `SELECT id FROM users WHERE company_id = ? AND role = 'CUSTOMER_ADMIN'
         ORDER BY created_at ASC LIMIT 1`,
        [customerId],
      );
      if (admin) {
        if (cleanEmail) {
          const dupUser = this.db.get(
            'SELECT id FROM users WHERE LOWER(email) = LOWER(?) AND id != ? LIMIT 1',
            [cleanEmail, admin.id],
          );
          if (dupUser) {
            throw new ValidationError('Admin validation failed.', { email: 'A user with this email already exists.' });
          }
          this.db.run('UPDATE users SET email = ? WHERE id = ?', [cleanEmail, admin.id]);
        }
        if (cleanFullName) this.db.run('UPDATE users SET full_name = ? WHERE id = ?', [cleanFullName, admin.id]);
        adminUpdated = true;
      }
    }

    // Phase 1G: completed rename/update of the tenant.
    await this._auditCustomerTenant({
      action: ACTIONS.UPDATED,
      ownerAgencyId: current.agency_id,
      actor: auditCtx && auditCtx.actor,
      entityId: customerId,
      oldValues: oldName !== clean ? { name: oldName } : null,
      newValues: { name: clean },
      req: auditCtx && auditCtx.req,
    });

    return { id: customerId, name: clean, agencyId: current.agency_id, adminUpdated };
  }

  /** Remove a customer tenant: deletes the agency mapping + history rows. The
   *  `companies` row is intentionally KEPT — other modules (contacts, deals,
   *  billing) reference it; only the tenant assignment is removed. */
  async removeCustomer(userId, customerId, callerAgencyId = null, auditCtx = null) {
    // Look up the relationship locally first; fall back to Supabase for
    // cloud-created tenants that have no local mirror.
    let current = this.db.get(
      'SELECT cta.agency_id AS agency_id FROM customer_tenant_agencies cta WHERE cta.company_id = ?',
      [customerId],
    );
    if (!current) {
      try {
        const sb = await this._userScopedClient() || getSupabaseClient();
        const { data, error } = await sb
          .from('customer_tenant_agencies')
          .select('agency_id')
          .eq('company_id', customerId)
          .limit(1);
        if (!error && data && data[0]) current = { agency_id: data[0].agency_id };
      } catch { /* fall through to NotFoundError */ }
    }
    if (!current) throw new NotFoundError('Customer', customerId);
    await this.assertAgencyInScope(userId, current.agency_id, callerAgencyId);
    // Delete locally (best-effort)
    try {
      this.db.transaction(() => {
        this.db.run('DELETE FROM customer_tenant_agencies WHERE company_id = ?', [customerId]);
        this.db.run('DELETE FROM customer_tenant_agency_history WHERE company_id = ?', [customerId]);
      })();
    } catch { /* no local mirror — ok */ }
    // Delete from Supabase
    try {
      const sb = await this._userScopedClient() || getSupabaseClient();
      await sb.from('customer_tenant_agencies').delete().eq('company_id', customerId);
      await sb.from('customer_tenant_agency_history').delete().eq('company_id', customerId);
    } catch { /* best-effort */ }

    // Phase 1G: completed tenant removal (mapping deletion; companies row kept).
    await this._auditCustomerTenant({
      action: ACTIONS.REMOVED,
      ownerAgencyId: current.agency_id,
      actor: auditCtx && auditCtx.actor,
      entityId: customerId,
      oldValues: { agency_id: current.agency_id },
      req: auditCtx && auditCtx.req,
    });

    return { id: customerId, deleted: true };
  }

  /** Bulk access toggle for multiple customer tenants. Skips out-of-scope ids. */
  async bulkCustomerAccess(userId, { ids = [], status }, auditCtx = null) {
    if (!['ACTIVE', 'SUSPENDED'].includes(status)) {
      throw new ValidationError('Invalid access status.', { status: 'Access must be ACTIVE or SUSPENDED.' });
    }
    const valid = Array.isArray(ids) ? ids.filter(Boolean) : [];
    if (!valid.length) return { updated: 0 };
    const scoped = await this.scopedAgencyIds(userId);
    let updated = 0;
    for (const customerId of valid) {
      const current = this.db.get(
        'SELECT cta.agency_id AS agency_id FROM customer_tenant_agencies cta WHERE cta.company_id = ?',
        [customerId],
      );
      if (!current || !scoped.includes(current.agency_id)) continue;
      this.db.run('UPDATE companies SET status = ? WHERE id = ?', [status, customerId]);
      // Phase 1G: per-tenant status audit for each tenant actually updated.
      await this._auditCustomerTenant({
        action: ACTIONS.STATUS,
        ownerAgencyId: current.agency_id,
        actor: auditCtx && auditCtx.actor,
        entityId: customerId,
        oldValues: { status: null },
        newValues: { status, bulk: true },
        req: auditCtx && auditCtx.req,
      });
      updated += 1;
    }
    return { updated };
  }

  /** Bulk remove customer tenants (mapping + history only; companies kept). */
  async bulkRemoveCustomers(userId, { ids = [] }, auditCtx = null) {
    const valid = Array.isArray(ids) ? ids.filter(Boolean) : [];
    if (!valid.length) return { removed: 0 };
    const scoped = await this.scopedAgencyIds(userId);
    let removed = 0;
    for (const customerId of valid) {
      const current = this.db.get(
        'SELECT cta.agency_id AS agency_id FROM customer_tenant_agencies cta WHERE cta.company_id = ?',
        [customerId],
      );
      if (!current || !scoped.includes(current.agency_id)) continue;
      this.db.transaction(() => {
        this.db.run('DELETE FROM customer_tenant_agencies WHERE company_id = ?', [customerId]);
        this.db.run('DELETE FROM customer_tenant_agency_history WHERE company_id = ?', [customerId]);
      })();
      // Phase 1G: per-tenant removal audit.
      await this._auditCustomerTenant({
        action: ACTIONS.REMOVED,
        ownerAgencyId: current.agency_id,
        actor: auditCtx && auditCtx.actor,
        entityId: customerId,
        oldValues: { agency_id: current.agency_id, bulk: true },
        req: auditCtx && auditCtx.req,
      });
      removed += 1;
    }
    return { removed };
  }

  /** Create a login (users row) for a CUSTOMER TENANT company.
   *  The customer's company_id is the tenant boundary — the new user belongs
   *  to that company, mirroring how agency admins join the agency's own
   *  tenant. Role 'CUSTOMER_ADMIN' scopes them to their own tenant's data.
   *  No agency_administrators link (that table is agency-specific). */
  async addCustomerAdmin(userId, customerId, { fullName, email, username, password }, callerAgencyId = null, auditCtx = null) {
    // 1. Customer must exist and be in the caller's scope.
    let current = this.db.get(
      'SELECT cta.agency_id AS agency_id FROM customer_tenant_agencies cta WHERE cta.company_id = ?',
      [customerId],
    );
    if (!current) {
      try {
        const sb = await this._userScopedClient() || getSupabaseClient();
        const { data, error } = await sb.from('customer_tenant_agencies').select('agency_id').eq('company_id', customerId).limit(1);
        if (!error && data && data[0]) current = { agency_id: data[0].agency_id };
      } catch { /* fall through */ }
    }
    if (!current) throw new NotFoundError('Customer', customerId);
    await this.assertAgencyInScope(userId, current.agency_id, callerAgencyId);

    const clean = {
      fullName: String(fullName || '').trim(),
      email: String(email || '').trim(),
      username: String(username || '').trim(),
    };
    const passwordStr = String(password || '');
    const missing = {};
    if (!clean.fullName) missing.fullName = 'Full name is required.';
    if (!clean.email) missing.email = 'Email is required.';
    if (passwordStr.length < 10) missing.password = 'Password must be at least 10 characters.';
    if (Object.keys(missing).length) {
      throw new ValidationError('Admin validation failed.', missing);
    }

    // 2. Duplicate email/username check (covers ACTIVE and INACTIVE rows —
    // mirror of the sub-agency admin flow, but with its own error text).
    const dup = this.db.get(
      'SELECT id, status FROM users WHERE LOWER(email) = LOWER(?) OR username = ? LIMIT 1',
      [clean.email, clean.username || null],
    );
    if (dup) {
      throw new ValidationError('Admin validation failed.', { email: 'A user with this email/username already exists.' });
    }

    // 3. Hash + insert. The users.company_id FK must exist; the customer's
    // companies row was created by createCustomer, so it does.
    const passwordHash = await require('../auth/password').PasswordService.hash(passwordStr);
    const newUserId = generateId('usr');
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO users (id, company_id, username, email, password_hash, full_name, role, status)
         VALUES (?,?,?,?,?,?,?,?)`,
        [newUserId, customerId, clean.username || null, clean.email, passwordHash, clean.fullName, 'CUSTOMER_ADMIN', 'ACTIVE'],
      );
    })();

    // 4. Cloud sync — best-effort; supabase_users is a read-only mirror and
    // auth accounts are provisioned through Supabase Auth by the login flow,
    // so a silent skip is correct here (same policy as agency admins).

    // Phase 1G: completed administrator assignment for this tenant.
    await this._auditCustomerTenant({
      action: ACTIONS.ADMIN_ASSIGNED,
      ownerAgencyId: current.agency_id,
      actor: auditCtx && auditCtx.actor,
      entityId: customerId,
      newValues: { user_id: newUserId, email: clean.email, username: clean.username || null, role: 'CUSTOMER_ADMIN' },
      req: auditCtx && auditCtx.req,
    });

    return { id: newUserId, customerId, fullName: clean.fullName, email: clean.email, username: clean.username || null, role: 'CUSTOMER_ADMIN' };
  }

  /** List admins for a customer tenant (users joined on company_id). */
  listCustomerAdministrators(userId, customerId) {
    const current = this.db.get(
      'SELECT cta.agency_id AS agency_id FROM customer_tenant_agencies cta WHERE cta.company_id = ?',
      [customerId],
    );
    if (!current) throw new NotFoundError('Customer', customerId);
    const rows = this.db.all(
      `SELECT u.id, u.company_id, u.full_name, u.email, u.username, u.role, u.status
       FROM users u WHERE u.company_id = ? AND u.role = 'CUSTOMER_ADMIN'
       ORDER BY u.created_at DESC`,
      [customerId],
    );
    return rows.map((r) => ({ id: r.id, customerId: r.company_id, fullName: r.full_name, email: r.email, username: r.username, role: r.role, status: r.status }));
  }
}

module.exports = { AgencyControlService, AGENCY_CONTROL_STATUS_VALUES: STATUS_VALUES };

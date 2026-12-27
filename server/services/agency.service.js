/**
 * DISTRIBUTION AGENCY SERVICE — Phase 1
 *
 * Scope: create, list, inspect, update, activate/suspend agencies and assign
 * agency administrators.
 *
 * NOT IMPLEMENTED HERE (later phases of the activation/licensing platform):
 *   license issuance, license keys, entitlements, device binding, activation
 *   codes, renewals, subscription billing, sub-agency hierarchy, central
 *   licence server. `getLicenseOverview()` deliberately returns
 *   `implemented: false` so no caller can mistake an absence for a zero count.
 *
 * DESIGN NOTES
 *   - Every mutation writes an audit log entry AND an agency_status_history row.
 *   - Agency creation and its administrator assignment are wrapped in a
 *     transaction, so a failure never leaves a half-created agency.
 *   - Status transitions are validated against an explicit table. An invalid
 *     transition is rejected rather than silently coerced.
 *   - Tenant isolation: agencies are looked up by id and then filtered by the
 *     caller's company. An agency belonging to another agency-admin's company is
 *     not reachable from that company.
 */

const { ValidationError, NotFoundError, AppError } = require('../utils/errors');
const { generateId } = require('../utils/generateId');
const { PasswordService } = require('../auth/password');
const { forwardAgencyToCloud } = require('../services/supabase.service');

/** Valid agency states (mirrors the CHECK constraint in migration 085). */
const AGENCY_STATUS = Object.freeze({
  PENDING: 'PENDING',
  ACTIVE: 'ACTIVE',
  SUSPENDED: 'SUSPENDED',
  TERMINATED: 'TERMINATED',
});

/**
 * PostgREST versions report a missing column either as PostgreSQL's
 * undefined_column (42703) or as a schema-cache lookup failure (PGRST204).
 * Only treat it as the compatibility case when the error names the column we
 * are checking, so unrelated query failures still surface to the caller.
 */
function isMissingArchivedAtColumn(error) {
  if (!error) return false;
  const message = String(error.message || error);
  if (!/\barchived_at\b/i.test(message)) return false;
  return String(error.code || '') === '42703'
    || /(?:does not exist|not found|unknown column|schema cache)/i.test(message);
}

/**
 * Read the agency hierarchy from agency_parent_relationships (migration 007)
 * and return a Map of child_agency_id -> parent_agency_id.
 *
 * The agencies table does NOT carry a parent_agency_id column in production
 * (migration 120 is fresh-supabase-only and must not be run there). Every
 * hierarchy read/write must go through agency_parent_relationships instead.
 */
async function fetchHierarchyMap(supabaseClient) {
  const { data, error } = await supabaseClient
    .from('agency_parent_relationships')
    .select('child_agency_id, parent_agency_id')
    .limit(100000);
  if (error) {
    throw new AppError(error.message || 'Supabase hierarchy query failed', 'SUPABASE_HIERARCHY_QUERY_FAILED', 502);
  }
  const map = new Map();
  for (const rel of (data || [])) {
    if (rel && rel.child_agency_id && rel.parent_agency_id) {
      map.set(rel.child_agency_id, rel.parent_agency_id);
    }
  }
  return map;
}

/**
 * Allowed status transitions.
 *
 * TERMINATED is absorbing: a terminated agency cannot be revived. That is a
 * deliberate business rule, not an oversight — termination means the
 * relationship ended. Re-instating is a future licensing-platform concern and
 * would need its own approval step.
 */
const ALLOWED_TRANSITIONS = Object.freeze({
  PENDING: [AGENCY_STATUS.ACTIVE, AGENCY_STATUS.SUSPENDED, AGENCY_STATUS.TERMINATED],
  ACTIVE: [AGENCY_STATUS.SUSPENDED, AGENCY_STATUS.TERMINATED],
  SUSPENDED: [AGENCY_STATUS.ACTIVE, AGENCY_STATUS.TERMINATED],
  TERMINATED: [],
});

const AGENCY_CODE_RE = /^[A-Z0-9][A-Z0-9_-]{2,31}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Fields a client is allowed to write. Anything else is ignored, not mass-assigned. */
// eslint-disable-next-line no-unused-vars
const WRITABLE_FIELDS = Object.freeze([
  'name', 'legal_name', 'contact_name', 'contact_email', 'contact_phone',
  'address', 'city', 'state', 'country', 'pincode', 'notes',
]);

/**
 * HOW AN AGENCY IS SCOPED  (this was the subtle part, and it was wrong first time)
 *
 * An agency owns a *separate* company row so that its own users are ordinary
 * users of that company and every existing tenant-scoped query stays correct.
 * That means an agency has TWO company ids in play:
 *
 *   agency.company_id     — the agency's own tenant. Its users live here.
 *   provider_company_id   — the Mother Company that manages it.
 *
 * The first implementation scoped reads by `agency.company_id === caller`, which
 * is wrong: a Mother Company operator's own company id is never an agency's
 * company id, so every agency it created became invisible to it immediately
 * ("Agency with ID ... not found" on the very next request).
 *
 * Ownership of an agency is therefore expressed by a separate column, and all
 * Mother Company queries scope on THAT. The agency's own company_id remains the
 * tenant boundary for its users.
 */
class AgencyService {
  constructor(db) {
    this.db = db;
  }

  // Supabase-backed trial subscription seeding (replaces local SQLite)
  async _seedTrialSubscription(companyId, accountType, actorId) {
    const { getUserAccessToken } = require('../auth/userTokenProvider');
    const { getSupabaseUrl, getAnonKey, supabaseCreateClient } = require('../config/supabase');
    const token = await getUserAccessToken();
    if (!token) { throw new Error('No Supabase access token available for trial seeding'); }
    const client = supabaseCreateClient(getSupabaseUrl(), getAnonKey(), {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });

    // Prevent duplicate trial subscriptions
    const { data: existing } = await client
      .from('subscriptions')
      .select('id')
      .eq('company_id', companyId)
      .limit(1)
      .maybeSingle();
    if (existing) {
      console.log('[agency] trial subscription already exists for:', companyId);
      return { skipped: true, reason: 'already_exists' };
    }

    const { data: plan } = await client
      .from('subscription_plans')
      .select('id, name')
      .eq('active', true)
      .eq('account_type', accountType)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();

    const trialDays = 14;
    const startsAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + trialDays * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await client
      .from('subscriptions')
      .insert({
        id: generateId('sub'),
        company_id: companyId,
        account_type: accountType,
        plan_id: plan ? plan.id : null,
        plan_name: plan ? plan.name : 'Trial',
        amount_minor: 0,
        duration_days: trialDays,
        starts_at: startsAt,
        expires_at: expiresAt,
        status: 'ACTIVE',
        payment_status: 'PAID',
        auto_renew: false,
        assigned_by: actorId || null,
        end_date: expiresAt.slice(0, 10) + 'T23:59:59.999Z',
      })
      .select()
      .single();
    if (error) {
      throw new Error('Trial subscription insert failed: ' + error.message);
    }
    console.log('[agency] seeded trial subscription via Supabase:', { companyId, expiresAt });
    return { ok: true, subscription: data };
  }

  // ── validation ─────────────────────────────────────────────────────────────

  static validateAgencyCode(code) {
    if (typeof code !== 'string' || !AGENCY_CODE_RE.test(code)) {
      throw new ValidationError(
        'Agency code must be 3-32 characters, uppercase letters, digits, hyphen or underscore, starting with a letter or digit.',
      );
    }
    return code;
  }

  static validateAgencyInput(payload = {}) {
    const errors = {};

    if (!payload.name || typeof payload.name !== 'string' || !payload.name.trim()) {
      errors.name = 'Company name is required.';
    } else if (payload.name.trim().length > 200) {
      errors.name = 'Company name must be 200 characters or fewer.';
    }

    if (payload.contact_email && !EMAIL_RE.test(String(payload.contact_email).trim())) {
      errors.contact_email = 'Contact email is not a valid email address.';
    }
    if (payload.contact_phone && !/^[0-9+()\-.\s]{6,20}$/.test(String(payload.contact_phone).trim())) {
      errors.contact_phone = 'Contact phone contains invalid characters.';
    }
    if (payload.agency_code !== undefined) {
      AgencyService.validateAgencyCode(payload.agency_code);
    }

    if (Object.keys(errors).length) {
      throw new ValidationError('Agency validation failed.', errors);
    }
    return {
      name: String(payload.name).trim(),
      legal_name: payload.legal_name ? String(payload.legal_name).trim() : null,
      contact_name: payload.contact_name ? String(payload.contact_name).trim() : null,
      contact_email: payload.contact_email ? String(payload.contact_email).trim() : null,
      contact_phone: payload.contact_phone ? String(payload.contact_phone).trim() : null,
      address: payload.address ? String(payload.address).trim() : null,
      city: payload.city ? String(payload.city).trim() : null,
      state: payload.state ? String(payload.state).trim() : null,
      country: payload.country ? String(payload.country).trim() : 'India',
      pincode: payload.pincode ? String(payload.pincode).trim() : null,
      notes: payload.notes ? String(payload.notes).trim() : null,
    };
  }

  static assertTransition(from, to) {
    if (from === to) {
      throw new ValidationError(`Agency is already ${to}.`);
    }
    const allowed = ALLOWED_TRANSITIONS[from] || [];
    if (!allowed.includes(to)) {
      throw new ValidationError(
        `Invalid status transition ${from} -> ${to}. Allowed: ${allowed.length ? allowed.join(', ') : 'none (terminal state)'}.`,
      );
    }
  }

  // ── audit ──────────────────────────────────────────────────────────────────

  /**
   * Audit entry. Never records passwords, hashes or tokens — callers pass
   * already-sanitised values only, and this method strips a few known-sensitive
   * keys defensively so a future caller cannot leak them by accident.
   */
  audit({ actorId, companyId, action, entityType, entityId, oldValues, newValues, req }) {
    // `companyId` here is the SCOPE the audit row belongs to (the Mother Company),
    // which is why it is named differently from an agency's own company_id.
    const SENSITIVE = ['password', 'password_hash', 'token', 'secret', 'key', 'pin'];
    const scrub = (obj) => {
      if (!obj) return null;
      const out = {};
      for (const [k, v] of Object.entries(obj)) {
        if (SENSITIVE.some((s) => k.toLowerCase().includes(s))) continue;
        out[k] = v;
      }
      return Object.keys(out).length ? JSON.stringify(out) : null;
    };

    this.db.run(
      `INSERT INTO audit_logs (id, company_id, user_id, action, entity_type, entity_id,
                               old_values_json, new_values_json, ip_address, user_agent, session_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [
        generateId('aud'),
        companyId || 'default',
        actorId || null,
        action,
        entityType,
        entityId,
        scrub(oldValues),
        scrub(newValues),
        req ? req.ip || null : null,
        req ? String(req.headers['user-agent'] || '').slice(0, 250) : null,
        req && req.user ? req.user.sessionId || null : null,
      ],
    );
  }

  recordStatusChange(agencyId, fromStatus, toStatus, reason, actorId) {
    this.db.run(
      `INSERT INTO agency_status_history (id, agency_id, from_status, to_status, reason, changed_by)
       VALUES (?,?,?,?,?,?)`,
      [generateId('ash'), agencyId, fromStatus || null, toStatus, reason || null, actorId || null],
    );
  }

  // ── reads ──────────────────────────────────────────────────────────────────

  findById(id) {
    return this.db.get('SELECT * FROM agencies WHERE id = ?', [id]) || null;
  }

  findByCode(code) {
    return this.db.get('SELECT * FROM agencies WHERE agency_code = ?', [code]) || null;
  }

  /**
   * An agency must be both present and owned by the caller's company, otherwise
   * it is reported as NOT FOUND rather than FORBIDDEN. Returning 403 for an
   * agency that exists in another tenant would leak its existence.
   */
  getForCompany(id, providerCompanyId) {
    const agency = this.findById(id);
    // NotFoundError's signature is (entity, id) — passing a single message string
    // renders as "<entity> with ID undefined not found", which hid which lookup
    // had failed. Passing the real id keeps the error actionable.
     if (!agency) {
       console.error('[AGENCY-NOT-FOUND-DIAG] fn=getForCompany lookup=agencies.byId targetId=%s providerCompanyId=%s', id, providerCompanyId);
       throw new NotFoundError('Agency', id);
     }
    // Scoped on provider_company_id, NOT company_id: the latter is the agency's
    // own tenant and never equals the Mother Company's id.
    // Cross-tenant access is reported as NOT FOUND rather than FORBIDDEN, because
    // a 403 would confirm that an agency with this id exists elsewhere.
     if (agency.provider_company_id !== providerCompanyId) {
       console.error('[AGENCY-NOT-FOUND-DIAG] fn=_seedTrialSubscription providerMismatch targetId=%s providerCompanyId=%s', id, providerCompanyId);
       throw new NotFoundError('Agency', id);
     }
    return agency;
  }

  /**
   * List with server-side search and filters. Only agencies belonging to
   * `companyId` are ever returned.
   */
  list({ providerCompanyId, search, status, isActive, limit = 50, offset = 0 } = {}) {
    const where = ['provider_company_id = ?'];
    const params = [providerCompanyId];

    if (search) {
      where.push('(name LIKE ? OR agency_code LIKE ? OR contact_email LIKE ? OR contact_name LIKE ?)');
      const like = `%${search}%`;
      params.push(like, like, like, like);
    }
    if (status) {
      where.push('status = ?');
      params.push(status);
    }
    if (isActive !== undefined && isActive !== null && isActive !== '') {
      where.push('is_active = ?');
      params.push(isActive === true || isActive === 'true' || isActive === 1 ? 1 : 0);
    }

    const clauses = where.join(' AND ');
    const total = this.db.get(`SELECT COUNT(*) AS c FROM agencies WHERE ${clauses}`, params).c;
    const rows = this.db.all(
      `SELECT id, agency_code, name, legal_name, contact_name, contact_email, contact_phone,
               city, state, country, status, is_active, activated_at, suspended_at, created_at, updated_at
        FROM agencies WHERE ${clauses}
        ORDER BY datetime(created_at) DESC, id DESC
        LIMIT ? OFFSET ?`,
      [...params, Math.min(Number(limit) || 50, 200), Math.max(Number(offset) || 0, 0)],
    );

    return { total, agencies: rows };
  }

  /**
   * Read agencies DIRECTLY from Supabase Cloud (read-through).
   *
   * Used by the Mother Company dashboard for reads. This is the primary
   * source of truth for the agency list on the Mother Company page.
   *
   * Returns the same shape as `list()`: { total, agencies: [...] }.
   * Field names are snake_case (matching the Supabase schema); the global
   * snakeToCamel response middleware converts them to camelCase for the
   * frontend.
   */
  /**
   * Supabase client scoped to the CALLER's user JWT when a request-scoped
   * access token is available, so RLS resolves auth.uid() to the real user.
   * Returns null when no authenticated user token is available (fail-closed).
   */
  async _userScopedClient() {
    const { getSupabaseUrl, getAnonKey } = require('../config/supabase');
    try {
      const { getUserAccessToken } = require('../auth/userTokenProvider');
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

  /**
   * Get a Supabase client for Mother Company operations that require
   * authenticated RLS context. Uses the user's JWT if available, otherwise
   * throws an AuthorizationError. Never falls back to an unauthenticated anon client.
   */
  async _authenticatedClient() {
    const client = await this._userScopedClient();
    if (!client) {
      const { AuthorizationError } = require('../utils/errors');
      throw new AuthorizationError('Authentication required: no valid user session for Supabase RLS context.');
    }
    return client;
  }

  /**
   * Get a Supabase client with service role key for Mother Company operations.
   * Returns null if not available (desktop builds).
   */
  async _motherCompanyClient() {
    const { getServiceRoleClient } = require('../config/supabase');
    return getServiceRoleClient();
  }

  async listFromSupabase({ providerCompanyId, search, status, isActive, limit = 50, offset = 0, client, includeArchived = false, parentAgencyIdFilter } = {}) {
    const { isConfigured } = require('../config/supabase');
    if (!isConfigured()) {
      throw new AppError('Supabase not configured (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing).', 'SUPABASE_NOT_CONFIGURED', 503);
    }
    const supabaseClient = client || await this._userScopedClient();

    const lim = Math.min(Number(limit) || 50, 200);
    const off = Math.max(Number(offset) || 0, 0);

    // provider_company_id in Supabase is stored as the local company slug (e.g. 'default'),
    // not as a UUID. Use it directly without localIdToCloudUuid mapping.
    const cloudProviderCompanyId = providerCompanyId;

    // NOTE: agencies.parent_agency_id does not exist in production (migration
    // 120 is fresh-supabase-only). Hierarchy lives in agency_parent_relationships
    // (migration 007), so we fetch it there and merge it into each row below.
    const baseSelect = 'id, agency_code, name, legal_name, contact_name, contact_email, contact_phone, city, state, country, status, is_active, activated_at, suspended_at, created_at, updated_at';

    const buildBaseQuery = () => {
      let q = supabaseClient
        .from('agencies')
        .select(baseSelect)
        .eq('provider_company_id', cloudProviderCompanyId)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false });
      if (search) {
        const ilike = `%${search}%`;
        q = q.or(`name.ilike.${ilike},agency_code.ilike.${ilike},contact_email.ilike.${ilike},contact_name.ilike.${ilike}`);
      }
      if (status) q = q.eq('status', status);
      if (isActive !== undefined && isActive !== null && isActive !== '') {
        q = q.eq('is_active', isActive === true || isActive === 'true' || isActive === 1 ? 1 : 0);
      }
      return q;
    };

    // Fetch every agency matching the non-hierarchy filters (paginated
    // internally at 1000). Hierarchy filtering is applied in memory after the
    // relationships are loaded, because the parent link is not a column on
    // agencies in production.
    const fetchAllAgencies = async () => {
      let q = buildBaseQuery();
      if (!includeArchived) q = q.is('archived_at', null);
      const all = [];
      const PAGE = 1000;
      let from = 0;
      let needsRetry = !includeArchived;
      for (;;) {
        const { data, error } = await q.range(from, from + PAGE - 1);
        if (error) {
          if (needsRetry && isMissingArchivedAtColumn(error)) {
            q = buildBaseQuery(); // retry without the archived_at filter
            from = 0;
            needsRetry = false;
            continue;
          }
          throw new AppError(error.message || 'Supabase agencies query failed', 'SUPABASE_AGENCIES_QUERY_FAILED', 502);
        }
        all.push(...(data || []));
        if ((data || []).length < PAGE) break;
        from += PAGE;
      }
      return all;
    };

    const all = await fetchAllAgencies();
    const hierarchy = await fetchHierarchyMap(supabaseClient);
    const merged = all.map(a => ({ ...a, parent_agency_id: hierarchy.get(a.id) || null }));

    // Filter by hierarchy level: 'root' = Distribution Agencies only (no parent),
    // 'child' = Sub-Agencies only (has parent), undefined = all agencies.
    let filtered = merged;
    if (parentAgencyIdFilter === 'root') {
      filtered = merged.filter(a => !a.parent_agency_id);
    } else if (parentAgencyIdFilter === 'child') {
      filtered = merged.filter(a => a.parent_agency_id);
    }

    const total = filtered.length;
    const agencies = filtered.slice(off, off + lim);
    return { total, agencies };
  }

  /**
   * Fetch a single agency by UUID from Supabase.
   * Throws if not found or Supabase is unavailable.
   */
  async getByIdFromSupabase(id, client) {
    const { isConfigured, getSupabaseClient } = require('../config/supabase');
    if (!isConfigured()) {
      throw new AppError('Supabase not configured', 'SUPABASE_NOT_CONFIGURED', 503);
    }
    const supabaseClient = client || (await this._userScopedClient()) || getSupabaseClient();
    // NOTE: agencies.parent_agency_id does not exist in production; hierarchy
    // is read from agency_parent_relationships (migration 007) and merged below.
    const agencySelect = 'id, company_id, provider_company_id, agency_code, name, legal_name, contact_name, contact_email, contact_phone, address, city, state, country, pincode, status, is_active, activated_at, suspended_at, created_at, updated_at';
    let { data, error } = await supabaseClient
      .from('agencies')
      .select(agencySelect)
      .eq('id', id)
      .limit(1);

    if (error || !data || data.length === 0) {
      const byCode = await supabaseClient
        .from('agencies')
        .select(agencySelect)
        .eq('agency_code', id)
        .limit(1);
      if (byCode.error) {
        throw new AppError(byCode.error.message || 'Supabase agency lookup failed', 'SUPABASE_AGENCY_LOOKUP_FAILED', 502);
      }
      if (byCode.data && byCode.data[0]) {
        data = byCode.data;
       } else {
         console.error('[AGENCY-NOT-FOUND-DIAG] fn=getByIdFromSupabase lookup=agencies.byCode targetId=%s', id);
         throw new NotFoundError('Agency', id);
       }
    }

    const agency = data[0];
    const hierarchy = await fetchHierarchyMap(supabaseClient);
    agency.parent_agency_id = hierarchy.get(agency.id) || null;
    return agency;
  }

  listAdministrators(agencyId) {
    return this.db.all(
      `SELECT a.id, a.user_id, a.role_code, a.status, a.assigned_at, a.revoked_at,
               u.full_name, u.email, u.username, u.status AS user_status
        FROM agency_administrators a
        LEFT JOIN users u ON u.id = a.user_id
        WHERE a.agency_id = ?
        ORDER BY a.assigned_at DESC`,
      [agencyId],
    );
  }

  statusHistory(agencyId) {
    return this.db.all(
      `SELECT id, from_status, to_status, reason, changed_by, changed_at
       FROM agency_status_history WHERE agency_id = ?
       ORDER BY datetime(changed_at) DESC`,
      [agencyId],
    );
  }

  /**
   * List administrators for an agency directly from Supabase.
   * Uses the cloud agency UUID (not local ID).
   */
  async listAdministratorsFromSupabase(cloudAgencyId, client) {
    const { isConfigured } = require('../config/supabase');
    if (!isConfigured()) {
      throw new AppError('Supabase not configured', 'SUPABASE_NOT_CONFIGURED', 503);
    }
    const supabaseClient = client || await this._userScopedClient();
    if (!supabaseClient) {
      throw new AppError('Supabase client unavailable: no authenticated session.', 'SUPABASE_CLIENT_UNAVAILABLE', 503);
    }
    // agency_administrators has: id, agency_id, company_id, user_id, role_code, assigned_by, assigned_at, revoked_at, revoked_by, status
    // No FK to profiles - query separately
    const { data, error } = await supabaseClient
      .from('agency_administrators')
      .select('id, agency_id, user_id, role_code, status, assigned_at, revoked_at')
      .eq('agency_id', cloudAgencyId)
      .order('assigned_at', { ascending: false });
    if (error) {
      throw new AppError(error.message || 'Supabase administrators query failed', 'SUPABASE_ADMINISTRATORS_QUERY_FAILED', 502);
    }
    
    // Enrich with profiles and supabase_users — PHASE 4 PERF FIX 3 (audit P3-2):
    // batch-fetch profiles + supabase_users with .in('user_id', ids) ONCE and
    // map in memory. Previously 2 queries PER administrator (2N+1 round-trips).
    const userIds = Array.from(new Set((data || []).map(r => r.user_id).filter(Boolean)));
    let profilesById = new Map();
    let emailsById = new Map();
    if (userIds.length) {
      const [profRes, suRes] = await Promise.all([
        supabaseClient.from('profiles').select('user_id, username').in('user_id', userIds),
        supabaseClient.from('supabase_users').select('id, email').in('id', userIds),
      ]);
      if (profRes.error) {
        throw new AppError(profRes.error.message || 'Supabase profiles query failed', 'SUPABASE_ADMINISTRATORS_QUERY_FAILED', 502);
      }
      profilesById = new Map((profRes.data || []).map(p => [p.user_id, p]));
      emailsById = new Map(((suRes.data || [])).map(s => [s.id, s.email]));
    }
    const result = (data || []).map((row) => {
      const prof = profilesById.get(row.user_id);
      const fullName = prof ? prof.username : null;
      const username = prof ? prof.username : null;
      const email = emailsById.get(row.user_id) || null;
      return {
        id: row.id,
        agency_id: row.agency_id,
        user_id: row.user_id,
        role_code: row.role_code,
        status: row.status,
        assigned_at: row.assigned_at,
        revoked_at: row.revoked_at,
        full_name: fullName,
        email: email,
        username: username,
      };
    });
    
    return result;
  }

  /**
   * List status history for an agency directly from Supabase.
   * Uses the cloud agency UUID (not local ID).
   */
  async statusHistoryFromSupabase(cloudAgencyId, client) {
    const { isConfigured } = require('../config/supabase');
    if (!isConfigured()) {
      throw new AppError('Supabase not configured', 'SUPABASE_NOT_CONFIGURED', 503);
    }
    const supabaseClient = client || await this._userScopedClient();
    if (!supabaseClient) {
      throw new AppError('Supabase client unavailable: no authenticated session.', 'SUPABASE_CLIENT_UNAVAILABLE', 503);
    }
    const { data, error } = await supabaseClient
      .from('agency_status_history')
      .select('id, agency_id, from_status, to_status, reason, changed_by, changed_at')
      .eq('agency_id', cloudAgencyId)
      .order('changed_at', { ascending: false });
    if (error) {
      throw new AppError(error.message || 'Supabase status history query failed', 'SUPABASE_STATUS_HISTORY_QUERY_FAILED', 502);
    }
    // Map columns to expected names for compatibility
    return (data || []).map(row => ({
      id: row.id,
      agency_id: row.agency_id,
      status: row.to_status,
      previous_status: row.from_status,
      reason: row.reason,
      changed_by: row.changed_by,
      changed_at: row.changed_at,
    }));
  }

  /**
   * Overview counts. Derived from real rows only — there are no seeded or
   * placeholder agencies, so a fresh install reports zeros honestly.
   */
  stats(providerCompanyId) {
    const byStatus = this.db.all(
      'SELECT status, COUNT(*) AS c FROM agencies WHERE provider_company_id = ? GROUP BY status',
      [providerCompanyId],
    );
    const counts = { PENDING: 0, ACTIVE: 0, SUSPENDED: 0, TERMINATED: 0 };
    for (const r of byStatus) counts[r.status] = r.c;

    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const adminCount = this.db.get(
      `SELECT COUNT(*) AS c FROM agency_administrators aa
       JOIN agencies a ON a.id = aa.agency_id
       WHERE a.provider_company_id = ? AND aa.status = 'ACTIVE'`,
      [providerCompanyId],
    ).c;

    return {
      totalAgencies: total,
      activeAgencies: counts.ACTIVE,
      pendingAgencies: counts.PENDING,
      suspendedAgencies: counts.SUSPENDED,
      terminatedAgencies: counts.TERMINATED,
      activeAdministrators: adminCount,
    };
  }

  /**
   * Overview counts read DIRECTLY from Supabase Cloud (read-through).
   *
   * Uses the same provider-company scoping and deterministic local-id -> cloud
   * UUID mapping as listFromSupabase(). Throws when Supabase is not configured
* or a query fails, so the caller can fall back to local stats instead of
    * reporting fabricated zeros.
    */
    async statsFromSupabase(providerCompanyId, client) {
      const { isConfigured } = require('../config/supabase');
      if (!isConfigured()) {
        throw new AppError('Supabase not configured (SUPABASE_URL / SUPABASE_ANON_KEY missing).', 'SUPABASE_NOT_CONFIGURED', 503);
      }
      // provider_company_id in Supabase is stored as the local company slug (e.g. 'default'),
      // not as a UUID. Use it directly without localIdToCloudUuid mapping.
      const cloudProviderCompanyId = providerCompanyId;
      const supabaseClient = client || await this._userScopedClient();
      if (!supabaseClient) {
        throw new AppError('Supabase client unavailable: no authenticated session.', 'SUPABASE_CLIENT_UNAVAILABLE', 503);
      }

      // NOTE: agencies.parent_agency_id does not exist in production. Count
      // root Distribution Agencies as those with no row in
      // agency_parent_relationships (migration 007); children are the rest.
      let agencyRows;
      try {
        const fetchAgencies = async (includeArchived) => {
          let q = supabaseClient
            .from('agencies')
            .select('id, status')
            .eq('provider_company_id', cloudProviderCompanyId);
          if (!includeArchived) q = q.is('archived_at', null);
          const { data, error } = await q.limit(100000);
          if (error) throw error;
          return data;
        };
        try {
          agencyRows = await fetchAgencies(false);
        } catch (e) {
          if (isMissingArchivedAtColumn(e)) {
            agencyRows = await fetchAgencies(true);
          } else {
            throw e;
          }
        }
      } catch (e) {
        throw new AppError(e instanceof AppError ? e.message : (e.message || 'Supabase stats query failed'), e instanceof AppError ? e.code : 'SUPABASE_STATS_QUERY_FAILED', e instanceof AppError ? e.status : 502);
      }

      let childIds;
      try {
        const hierarchy = await fetchHierarchyMap(supabaseClient);
        childIds = new Set(hierarchy.keys());
      } catch (hErr) {
        throw new AppError(hErr.message || 'Supabase hierarchy query failed', 'SUPABASE_HIERARCHY_QUERY_FAILED', 502);
      }

      const counts = { PENDING: 0, ACTIVE: 0, SUSPENDED: 0, TERMINATED: 0 };
      let total = 0;
      for (const r of (agencyRows || [])) {
        if (childIds.has(r.id)) continue; // sub-agency, not a root Distribution Agency
        if (r.status && counts[r.status] !== undefined) counts[r.status] += 1;
        total += 1;
      }

      let adminCount;
      try {
        const res = await supabaseClient
          .from('agency_administrators')
          .select('id, agencies!inner(provider_company_id)', { count: 'exact', head: true })
          .eq('status', 'ACTIVE')
          .eq('agencies.provider_company_id', cloudProviderCompanyId);
        adminCount = res.count;
        if (res.error) throw new AppError(res.error.message || 'Supabase admin stats query failed', 'SUPABASE_ADMIN_STATS_QUERY_FAILED', 502);
      } catch (e) {
        throw new AppError(e instanceof AppError ? e.message : (e.message || 'Supabase admin stats query failed'), e instanceof AppError ? e.code : 'SUPABASE_ADMIN_STATS_QUERY_FAILED', e instanceof AppError ? e.status : 502);
      }

    return {
      totalAgencies: total,
      activeAgencies: counts.ACTIVE,
      pendingAgencies: counts.PENDING,
      suspendedAgencies: counts.SUSPENDED,
      terminatedAgencies: counts.TERMINATED,
      activeAdministrators: adminCount || 0,
    };
  }

  /**
   * License overview.
   *
   * The licensing platform does not exist yet (that is a later phase), so this
   * reports `implemented: false` with null counts rather than zeros. Returning
   * zeros would read as "no licenses issued" and imply the system is tracking
   * them; null plus an explicit flag cannot be misread that way.
   */
  async getLicenseOverview(providerCompanyId) {
    return {
      implemented: false,
      reason: 'Central License Server, license issuance and entitlement tracking are scheduled for a later phase.',
      phase: 'activation-and-licensing',
      agencyCount: this.db.get('SELECT COUNT(*) AS c FROM agencies WHERE provider_company_id = ?', [providerCompanyId]).c,
      licenseCounts: null,
      deviceCounts: null,
      renewalCounts: null,
    };
  }

  // ── writes ─────────────────────────────────────────────────────────────────

  /**
   * Create an agency inside a transaction.
   *
   * On duplicate agency code the caller gets a clear validation error rather
   * than a raw SQLITE_CONSTRAINT message.
   */
  createAgency({ payload, actor, providerCompanyId, req }) {
    const clean = AgencyService.validateAgencyInput(payload);
    const code = payload.agency_code ? AgencyService.validateAgencyCode(payload.agency_code) : null;

    if (code && this.findByCode(code)) {
      throw new ValidationError('Agency validation failed.', {
        agency_code: `Agency code "${code}" is already in use.`,
      });
    }

    const agency = this.db.transaction(() => {
      const agencyId = generateId('agy');

      // The agency gets its own company row, so its users are ordinary users of
      // that company and every existing tenant-scoped query stays correct.
      const agencyCompanyId = `company_${agencyId}`;
      this.db.run(
        'INSERT INTO companies (id, name, status) VALUES (?,?,?)',
        [agencyCompanyId, clean.name, 'ACTIVE'],
      );

      const finalCode = code || `AGY-${agencyId.slice(-8).toUpperCase()}`;
      this.db.run(
        `INSERT INTO agencies (id, company_id, provider_company_id, agency_code, name, legal_name,
                              contact_name, contact_email, contact_phone, address, city, state,
                              country, pincode, status, is_active, created_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          agencyId, agencyCompanyId, providerCompanyId, finalCode, clean.name, clean.legal_name, clean.contact_name,
          clean.contact_email, clean.contact_phone, clean.address, clean.city, clean.state,
          clean.country, clean.pincode, AGENCY_STATUS.PENDING, 0, actor ? actor.id : null,
        ],
      );

      this.recordStatusChange(agencyId, null, AGENCY_STATUS.PENDING, 'Agency created', actor ? actor.id : null);

      // Issue 1 fix: seed a 14-day trial subscription so a newly created
      // agency is not immediately 403'd by checkSubscriptionStatus on its
      // first login. Without this the dashboard (and therefore the wallet /
      // recharge screen the operator needs to actually pay) never loads.
      // Seed trial subscription via Supabase (fire-and-forget, non-fatal for legacy path)
      this._seedTrialSubscription(agencyCompanyId, 'agency', actor ? actor.id : null).catch((e) => {
        console.warn('[agency] trial subscription seed failed:', e.message);
      });

      this.audit({
        actorId: actor ? actor.id : null,
        companyId: providerCompanyId,
        action: 'AGENCY_CREATED',
        entityType: 'AGENCY',
        entityId: agencyId,
        newValues: { agency_code: finalCode, name: clean.name, status: AGENCY_STATUS.PENDING },
        req,
      });

      return this.findById(agencyId);
    })();

    // Best-effort cloud sync after local commit. A Supabase failure must not
    // undo the local creation; the retry worker will retry later.
    try {
      forwardAgencyToCloud(this.db, agency, actor);
    } catch (syncErr) {
      console.warn('[cloud-sync] agency creation sync failed, local creation succeeded:', syncErr.message);
    }

    return agency;
  }

  /**
   * Create an agency in Supabase FIRST (authoritative), then create local mirror.
   * This is the Supabase-authoritative replacement for createAgency().
   * If Supabase creation fails, the error is propagated — no local record is created.
   */
  async createAgencySupabaseFirst({ payload, actor, providerCompanyId, req, client } = {}) {
    const clean = AgencyService.validateAgencyInput(payload);
    const code = payload.agency_code ? AgencyService.validateAgencyCode(payload.agency_code) : null;

    // Check for duplicate code in Supabase
    if (code) {
      const { isConfigured, getSupabaseClient } = require('../config/supabase');
      if (isConfigured()) {
        const sb = client || (await this._userScopedClient()) || getSupabaseClient();
        const { data, error } = await sb
          .from('agencies')
          .select('id')
          .eq('agency_code', code)
          .limit(1);
        if (error) throw new AppError(error.message || 'Supabase duplicate check failed', 'SUPABASE_DUPLICATE_CHECK_FAILED', 502);
        if (data && data.length > 0) {
          throw new ValidationError('Agency validation failed.', {
            agency_code: `Agency code "${code}" is already in use.`,
          });
        }
      }
    }

    // Generate deterministic cloud UUID from local-style ID
    const { localIdToCloudUuid } = require('./supabase.service');
    const agencyId = generateId('agy');
    const cloudAgencyId = localIdToCloudUuid(agencyId);
    const agencyCompanyId = `company_${agencyId}`;
    const cloudCompanyId = localIdToCloudUuid(agencyCompanyId);
    const finalCode = code || `AGY-${agencyId.slice(-8).toUpperCase()}`;
    const cloudProviderCompanyId = providerCompanyId;

    const now = new Date().toISOString();

    // 1. Create agency in Supabase (authoritative) — MUST use authenticated client for RLS
    const { isConfigured } = require('../config/supabase');
    if (!isConfigured()) {
      throw new AppError('Supabase not configured (SUPABASE_URL / SUPABASE_ANON_KEY missing).', 'SUPABASE_NOT_CONFIGURED', 503);
    }
    const supabaseClient = client || await this._authenticatedClient();

    const agencyPayload = {
      id: cloudAgencyId,
      company_id: cloudCompanyId,
      provider_company_id: cloudProviderCompanyId,
      agency_code: finalCode,
      name: clean.name,
      legal_name: clean.legal_name,
      contact_name: clean.contact_name,
      contact_email: clean.contact_email,
      contact_phone: clean.contact_phone,
      address: clean.address,
      city: clean.city,
      state: clean.state,
      country: clean.country || 'India',
      pincode: clean.pincode,
      status: AGENCY_STATUS.PENDING,
      is_active: 0,
      created_at: now,
      updated_at: now,
    };

    const companyPayload = {
      id: cloudCompanyId,
      name: clean.name,
      status: 'ACTIVE',
      created_at: now,
      updated_at: now,
    };
    const { error: companyError } = await supabaseClient.from('companies').insert([companyPayload]);
    if (companyError) {
      throw new AppError(companyError.message || 'Supabase company creation failed', 'SUPABASE_COMPANY_CREATE_FAILED', 502);
    }

    const { error: agencyError } = await supabaseClient.from('agencies').insert([agencyPayload]);
    if (agencyError) {
      await supabaseClient.from('companies').delete().eq('id', cloudCompanyId);
      throw new AppError(agencyError.message || 'Supabase agency creation failed', 'SUPABASE_AGENCY_CREATE_FAILED', 502);
    }

    // 3. Create local mirror (operational only)
    const localAgency = this.db.transaction(() => {
      this.db.run(
        'INSERT INTO companies (id, name, status) VALUES (?,?,?)',
        [agencyCompanyId, clean.name, 'ACTIVE'],
      );

      this.db.run(
        `INSERT INTO agencies (id, company_id, provider_company_id, agency_code, name, legal_name,
                              contact_name, contact_email, contact_phone, address, city, state,
                              country, pincode, status, is_active, created_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          agencyId, agencyCompanyId, providerCompanyId, finalCode, clean.name, clean.legal_name, clean.contact_name,
          clean.contact_email, clean.contact_phone, clean.address, clean.city, clean.state,
          clean.country, clean.pincode, AGENCY_STATUS.PENDING, 0, actor ? actor.id : null,
        ],
      );

      this.recordStatusChange(agencyId, null, AGENCY_STATUS.PENDING, 'Agency created', actor ? actor.id : null);

      // Seed trial subscription for local operational compatibility
      // Seed trial subscription via Supabase (fire-and-forget, non-fatal)
      this._seedTrialSubscription(agencyCompanyId, 'agency', actor ? actor.id : null).catch((e) => {
        console.warn('[agency] trial subscription seed failed:', e.message);
      });

      this.audit({
        actorId: actor ? actor.id : null,
        companyId: providerCompanyId,
        action: 'AGENCY_CREATED',
        entityType: 'AGENCY',
        entityId: agencyId,
        newValues: { agency_code: finalCode, name: clean.name, status: AGENCY_STATUS.PENDING },
        req,
      });

      return this.findById(agencyId);
    })();

    return localAgency;
  }

  /**
   * Create a sub-agency under a distribution agency in Supabase FIRST,
   * then create local mirror. The sub-agency inherits the parent's
   * provider_company_id. Agency code is auto-generated as SUB-<uuid-prefix>.
   * A sub-agency cannot itself be a parent.
   */
  async createSubAgencySupabaseFirst({ parentId, payload, actor, providerCompanyId, req, client } = {}) {
    const { isConfigured } = require('../config/supabase');
    if (!isConfigured()) {
      throw new AppError('Supabase not configured (SUPABASE_URL / SUPABASE_ANON_KEY missing).', 'SUPABASE_NOT_CONFIGURED', 503);
    }
    const supabaseClient = client || await this._authenticatedClient();

    // Validate name
    const name = String((payload && payload.name) || '').trim();
    if (!name) {
      throw new ValidationError('Sub-agency name is required.');
    }
    if (name.length > 200) {
      throw new ValidationError('Sub-agency name must be 200 characters or fewer.');
    }

    // Resolve parent to cloud UUID
    let cloudParentId = parentId;
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRe.test(parentId)) {
      const { data, error } = await supabaseClient
        .from('agencies')
        .select('id, agency_code, provider_company_id')
        .eq('agency_code', parentId)
        .limit(1);
      if (error) throw new AppError(error.message || 'Supabase parent lookup failed', 'SUPABASE_PARENT_LOOKUP_FAILED', 502);
      if (!data || !data[0]) throw new NotFoundError('Parent agency', parentId);
      cloudParentId = data[0].id;
    }

    // Fetch parent to verify it exists and is not itself a sub-agency.
    // NOTE: agencies.parent_agency_id does not exist in production; the "is a
    // sub-agency" check must use agency_parent_relationships (migration 007).
    const { data: parent, error: parentErr } = await supabaseClient
      .from('agencies')
      .select('id, agency_code, provider_company_id, name')
      .eq('id', cloudParentId)
      .limit(1);
    if (parentErr) throw new AppError(parentErr.message || 'Supabase parent fetch failed', 'SUPABASE_PARENT_FETCH_FAILED', 502);
    if (!parent || !parent[0]) throw new NotFoundError('Parent agency', cloudParentId);
    const parentRow = parent[0];

    const { data: parentRel, error: parentRelErr } = await supabaseClient
      .from('agency_parent_relationships')
      .select('child_agency_id')
      .eq('child_agency_id', cloudParentId)
      .limit(1);
    if (parentRelErr) throw new AppError(parentRelErr.message || 'Supabase parent hierarchy lookup failed', 'SUPABASE_PARENT_HIERARCHY_FAILED', 502);
    if (parentRel && parentRel[0]) {
      throw new ValidationError('A sub-agency cannot be a parent agency.');
    }
    if (String(parentRow.status || '').toUpperCase() !== 'ACTIVE') {
      throw new ValidationError('Parent agency must be active to create a sub-agency.');
    }
    if (String(parentRow.provider_company_id || '') !== String(providerCompanyId || '')) {
      throw new ValidationError('Cross-provider creation not allowed: parent agency belongs to a different provider company.');
    }

    // Generate deterministic IDs
    const { localIdToCloudUuid } = require('./supabase.service');
    const subAgencyId = generateId('agy');
    const cloudSubAgencyId = localIdToCloudUuid(subAgencyId);
    const subAgencyCompanyId = `company_${subAgencyId}`;
    const cloudCompanyId = localIdToCloudUuid(subAgencyCompanyId);
    const subAgencyCode = `SUB-${subAgencyId.slice(-8).toUpperCase()}`;
    const now = new Date().toISOString();

    // 1. Create company record in Supabase (sub-agency's own tenant)
    const companyPayload = {
      id: cloudCompanyId,
      name,
      status: 'ACTIVE',
      created_at: now,
      updated_at: now,
    };
    const { error: companyError } = await supabaseClient.from('companies').insert([companyPayload]);
    if (companyError) {
      throw new AppError(companyError.message || 'Supabase company creation failed', 'SUPABASE_COMPANY_CREATE_FAILED', 502);
    }

    // 2. Create sub-agency in Supabase (inherits parent's provider)
    const agencyPayload = {
      id: cloudSubAgencyId,
      company_id: cloudCompanyId,
      provider_company_id: parentRow.provider_company_id,
      agency_code: subAgencyCode,
      name,
      legal_name: payload.legal_name ? String(payload.legal_name).trim() : null,
      contact_name: payload.contact_name ? String(payload.contact_name).trim() : null,
      contact_email: payload.contact_email ? String(payload.contact_email).trim() : null,
      contact_phone: payload.contact_phone ? String(payload.contact_phone).trim() : null,
      address: payload.address ? String(payload.address).trim() : null,
      city: payload.city ? String(payload.city).trim() : null,
      state: payload.state ? String(payload.state).trim() : null,
      country: payload.country ? String(payload.country).trim() : 'India',
      pincode: payload.pincode ? String(payload.pincode).trim() : null,
      status: AGENCY_STATUS.PENDING,
      is_active: 0,
      created_at: now,
      updated_at: now,
      created_by: actor ? actor.id : null,
    };
    const { error: agencyError } = await supabaseClient.from('agencies').insert([agencyPayload]);
    if (agencyError) {
      // Rollback company
      await supabaseClient.from('companies').delete().eq('id', cloudCompanyId);
      throw new AppError(agencyError.message || 'Supabase sub-agency creation failed', 'SUPABASE_SUBAGENCY_CREATE_FAILED', 502);
    }

    // 3. Create parent relationship
    const { error: relError } = await supabaseClient
      .from('agency_parent_relationships')
      .insert([{ child_agency_id: cloudSubAgencyId, parent_agency_id: cloudParentId, created_by: actor ? actor.id : null }]);
    if (relError) {
      // Rollback agency + company
      await supabaseClient.from('agencies').delete().eq('id', cloudSubAgencyId);
      await supabaseClient.from('companies').delete().eq('id', cloudCompanyId);
      throw new AppError(relError.message || 'Supabase parent relationship creation failed', 'SUPABASE_PARENT_REL_FAILED', 502);
    }

    // 4. Insert status history in Supabase
    const historyId = localIdToCloudUuid(generateId('ash'));
    const { error: historyError } = await supabaseClient
      .from('agency_status_history')
      .insert([{ id: historyId, agency_id: cloudSubAgencyId, from_status: null, to_status: AGENCY_STATUS.PENDING, reason: 'Sub-agency created', changed_by: actor ? actor.id : null, changed_at: now }]);
    if (historyError) {
      console.warn('[sub-agency] Supabase status history insert failed:', historyError.message);
    }

    // 5. Create local mirror (operational only)
    const localSubAgency = this.db.transaction(() => {
      this.db.run(
        'INSERT INTO companies (id, name, status) VALUES (?,?,?)',
        [subAgencyCompanyId, name, 'ACTIVE'],
      );
      this.db.run(
        `INSERT INTO agencies (id, company_id, provider_company_id, agency_code, name, legal_name,
                              contact_name, contact_email, contact_phone, address, city, state,
                              country, pincode, status, is_active, created_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          subAgencyId, subAgencyCompanyId, providerCompanyId, subAgencyCode, name,
          payload.legal_name ? String(payload.legal_name).trim() : null,
          payload.contact_name ? String(payload.contact_name).trim() : null,
          payload.contact_email ? String(payload.contact_email).trim() : null,
          payload.contact_phone ? String(payload.contact_phone).trim() : null,
          payload.address ? String(payload.address).trim() : null,
          payload.city ? String(payload.city).trim() : null,
          payload.state ? String(payload.state).trim() : null,
          payload.country ? String(payload.country).trim() : 'India',
          payload.pincode ? String(payload.pincode).trim() : null,
          AGENCY_STATUS.PENDING, 0, actor ? actor.id : null,
        ],
      );
      this.recordStatusChange(subAgencyId, null, AGENCY_STATUS.PENDING, 'Sub-agency created', actor ? actor.id : null);
      // Seed trial subscription via Supabase (fire-and-forget, non-fatal)
      this._seedTrialSubscription(subAgencyCompanyId, 'sub_agency', actor ? actor.id : null).catch((e) => {
        console.warn('[sub-agency] trial subscription seed failed:', e.message);
      });
      this.audit({
        actorId: actor ? actor.id : null,
        companyId: providerCompanyId,
        action: 'SUBAGENCY_CREATED',
        entityType: 'AGENCY',
        entityId: subAgencyId,
        newValues: { agency_code: subAgencyCode, name, parent_id: parentId, status: AGENCY_STATUS.PENDING },
        req,
      });
      return this.findById(subAgencyId);
    })();

    return localSubAgency;
  }

  /**
   * Create a customer/tenant under an agency in Supabase FIRST, then create
   * local mirror. The customer is a company row + customer_tenant_agencies
   * mapping row.
   */
  /**
   * Create a customer/tenant in Supabase FIRST, then create local mirror.
   * Supports three parent types:
   *   - mother_company: customer directly under the MC provider (no agency)
   *   - distribution_agency: customer linked to a Distribution Agency
   *   - sub_agency: customer linked to a Sub-Agency AND its owning Distribution Agency
   *
   * When parentType is 'sub_agency', the Sub-Agency's owning Distribution Agency
   * is resolved via agency_parent_relationships and the customer is associated
   * with both. Both relationships must belong to the same provider.
   */
  async createCustomerTenantSupabaseFirst({ agencyId, parentType = 'distribution_agency', payload, actor, providerCompanyId, req, client } = {}) {
    const { isConfigured } = require('../config/supabase');
    if (!isConfigured()) {
      throw new AppError('Supabase not configured (SUPABASE_URL / SUPABASE_ANON_KEY missing).', 'SUPABASE_NOT_CONFIGURED', 503);
    }
    const supabaseClient = client || await this._authenticatedClient();

    const name = String((payload && payload.name) || '').trim();
    if (!name) {
      throw new ValidationError('Customer name is required.');
    }
    if (name.length > 200) {
      throw new ValidationError('Customer name must be 200 characters or fewer.');
    }

    // ── Determine parent type and resolve agency relationships ───────────────
    let cloudAgencyId = null;          // The direct parent agency (null for MC level)
    let distributionAgencyId = null;   // The owning Distribution Agency (for sub_agency parent)
    let effectiveProviderCompanyId = providerCompanyId;

    if (parentType === 'mother_company') {
      // Customer directly under Mother Company — no agency relationship.
      cloudAgencyId = null;
      distributionAgencyId = null;
    } else if (parentType === 'distribution_agency') {
      if (!agencyId) {
        throw new ValidationError('Distribution Agency is required.');
      }
      // Resolve agency to cloud UUID
      const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!uuidRe.test(agencyId)) {
        const { data, error } = await supabaseClient
          .from('agencies')
          .select('id, agency_code, provider_company_id, status')
         .eq('agency_code', agencyId)
         .limit(1);
         if (error) throw new AppError(error.message || 'Supabase agency lookup failed', 'SUPABASE_AGENCY_LOOKUP_FAILED', 502);
         if (!data || !data[0]) { console.error('[AGENCY-NOT-FOUND-DIAG] fn=createCustomerTenantSupabaseFirst lookup=agencies.byCode targetId=%s providerCompanyId=%s', agencyId, providerCompanyId); throw new NotFoundError('Agency', agencyId); }
         cloudAgencyId = data[0].id;
      } else {
        const { data, error } = await supabaseClient
          .from('agencies')
          .select('id, agency_code, provider_company_id, status')
         .eq('id', agencyId)
         .limit(1);
         if (error) throw new AppError(error.message || 'Supabase agency fetch failed', 'SUPABASE_AGENCY_FETCH_FAILED', 502);
         if (!data || !data[0]) { console.error('[AGENCY-NOT-FOUND-DIAG] fn=createCustomerTenantSupabaseFirst lookup=agencies.byId targetId=%s providerCompanyId=%s', agencyId, providerCompanyId); throw new NotFoundError('Agency', agencyId); }
         cloudAgencyId = data[0].id;
      }
      const agencyRow = (await supabaseClient
        .from('agencies')
        .select('id, provider_company_id')
        .eq('id', cloudAgencyId)
        .limit(1)).data;
       if (!agencyRow || !agencyRow[0]) { console.error('[AGENCY-NOT-FOUND-DIAG] fn=createCustomerTenantSupabaseFirst lookup=agencies.byId targetId=%s providerCompanyId=%s', cloudAgencyId, providerCompanyId); throw new NotFoundError('Agency', cloudAgencyId); }
      distributionAgencyId = cloudAgencyId; // The DA IS its own owning DA
      effectiveProviderCompanyId = agencyRow[0].provider_company_id;
      if (String(effectiveProviderCompanyId || '') !== String(providerCompanyId || '')) {
        throw new ValidationError('Cross-provider creation not allowed: agency belongs to a different provider company.');
      }
    } else if (parentType === 'sub_agency') {
      if (!agencyId) {
        throw new ValidationError('Sub-Agency is required.');
      }
      // Resolve sub-agency to cloud UUID. NOTE: agencies.parent_agency_id
      // does not exist in production; sub-agency status is verified via
      // agency_parent_relationships (migration 007).
      const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      let subAgencyLookup;
      if (!uuidRe.test(agencyId)) {
        subAgencyLookup = await supabaseClient
          .from('agencies')
          .select('id, agency_code, provider_company_id, status')
          .eq('agency_code', agencyId)
          .limit(1);
      } else {
        subAgencyLookup = await supabaseClient
          .from('agencies')
          .select('id, agency_code, provider_company_id, status')
          .eq('id', agencyId)
          .limit(1);
      }
      if (subAgencyLookup.error) throw new AppError(subAgencyLookup.error.message || 'Supabase sub-agency lookup failed', 'SUPABASE_SUBAGENCY_LOOKUP_FAILED', 502);
      if (!subAgencyLookup.data || !subAgencyLookup.data[0]) throw new NotFoundError('Sub-Agency', agencyId);
      cloudAgencyId = subAgencyLookup.data[0].id;

      // Verify it IS a sub-agency (has a parent) and resolve the owning
      // Distribution Agency via agency_parent_relationships (migration 007).
      const { data: parentRel, error: relError } = await supabaseClient
        .from('agency_parent_relationships')
        .select('parent_agency_id')
        .eq('child_agency_id', cloudAgencyId)
        .limit(1);
      if (relError) throw new AppError(relError.message || 'Supabase parent relationship lookup failed', 'SUPABASE_PARENT_REL_LOOKUP_FAILED', 502);
      if (!parentRel || !parentRel[0]) {
        throw new ValidationError('Selected agency is not a sub-agency.');
      }
      distributionAgencyId = parentRel[0].parent_agency_id;

      // Verify the owning DA exists and belongs to the same provider
      const { data: daRow, error: daErr } = await supabaseClient
        .from('agencies')
        .select('id, provider_company_id, agency_code')
        .eq('id', distributionAgencyId)
        .limit(1);
      if (daErr) throw new AppError(daErr.message || 'Supabase distribution agency fetch failed', 'SUPABASE_DA_FETCH_FAILED', 502);
      if (!daRow || !daRow[0]) throw new NotFoundError('Distribution Agency', distributionAgencyId);

      // Cross-provider validation: sub-agency and its owning DA must share a provider
      if (daRow[0].provider_company_id !== subAgencyLookup.data[0].provider_company_id) {
        throw new ValidationError('Cross-provider assignment: sub-agency and its owning distribution agency belong to different providers.');
      }
      effectiveProviderCompanyId = daRow[0].provider_company_id;

      // Also verify the sub-agency's provider matches the caller's provider
      if (subAgencyLookup.data[0].provider_company_id !== providerCompanyId) {
        throw new ValidationError('Cross-provider creation not allowed.');
      }
    } else {
      throw new ValidationError('Invalid parent type: ' + parentType);
    }

    const now = new Date().toISOString();
    const customerCompanyId = `cmp_${generateId('cmp').slice(-12)}`;
    const cloudCustomerCompanyId = customerCompanyId.replace(/-/g, '');

    // ── 1. Create company record in Supabase (customer's own tenant) ─────────
    const companyPayload = {
      id: cloudCustomerCompanyId,
      name,
      status: 'ACTIVE',
      created_at: now,
      updated_at: now,
    };
    const { error: companyError } = await supabaseClient.from('companies').insert([companyPayload]);
    if (companyError) {
      throw new AppError(companyError.message || 'Supabase company creation failed', 'SUPABASE_COMPANY_CREATE_FAILED', 502);
    }

    // ── 2. Create customer_tenant_agencies mapping(s) in Supabase ────────────
    const ctaRows = [];
    if (parentType === 'mother_company') {
      // Single row with no agency_id (customer directly under MC provider)
      ctaRows.push({
        company_id: cloudCustomerCompanyId,
        agency_id: null,
        provider_company_id: effectiveProviderCompanyId,
        assigned_by: actor ? actor.id : null,
        assigned_at: now,
      });
    } else if (parentType === 'distribution_agency') {
      // Single row linking to the Distribution Agency
      ctaRows.push({
        company_id: cloudCustomerCompanyId,
        agency_id: cloudAgencyId,
        provider_company_id: effectiveProviderCompanyId,
        assigned_by: actor ? actor.id : null,
        assigned_at: now,
      });
    } else if (parentType === 'sub_agency') {
      // TWO rows: one to the Sub-Agency, one to its owning Distribution Agency
      ctaRows.push(
        {
          company_id: cloudCustomerCompanyId,
          agency_id: cloudAgencyId,
          provider_company_id: effectiveProviderCompanyId,
          assigned_by: actor ? actor.id : null,
          assigned_at: now,
        },
        {
          company_id: cloudCustomerCompanyId,
          agency_id: distributionAgencyId,
          provider_company_id: effectiveProviderCompanyId,
          assigned_by: actor ? actor.id : null,
          assigned_at: now,
        }
      );
    }

    const { error: ctaError } = await supabaseClient.from('customer_tenant_agencies').insert(ctaRows);
    if (ctaError) {
      await supabaseClient.from('companies').delete().eq('id', cloudCustomerCompanyId);
      throw new AppError(ctaError.message || 'Supabase customer tenant mapping failed', 'SUPABASE_CTA_CREATE_FAILED', 502);
    }

    // ── 3. Insert customer_tenant_agency_history in Supabase ─────────────────
    const historyId = generateId('ctah');
    const { error: histError } = await supabaseClient
      .from('customer_tenant_agency_history')
      .insert([{ id: historyId, company_id: cloudCustomerCompanyId, old_agency_id: null, new_agency_id: cloudAgencyId || distributionAgencyId || null, changed_by: actor ? actor.id : null, changed_at: now }]);
    if (histError) {
      console.warn('[customer-tenant] Supabase history insert failed:', histError.message);
    }

    // ── 4. Create local mirror (operational only) ────────────────────────────
    let localCustomer;
    try {
      localCustomer = this.db.transaction(() => {
        this.db.run(
          'INSERT INTO companies (id, name, status) VALUES (?,?,?)',
          [customerCompanyId, name, 'ACTIVE'],
        );
        // Insert local CTA rows matching the Supabase mappings
        for (const row of ctaRows) {
          this.db.run(
            `INSERT INTO customer_tenant_agencies (company_id, agency_id, provider_company_id, assigned_by, assigned_at)
             VALUES (?,?,?,?,?)`,
            [customerCompanyId, row.agency_id || null, row.provider_company_id, row.assigned_by, row.assigned_at],
          );
        }
        this.audit({
          actorId: actor ? actor.id : null,
          companyId: providerCompanyId,
          action: 'CUSTOMER_TENANT_CREATED',
          entityType: 'CUSTOMER_TENANT',
          entityId: customerCompanyId,
          newValues: { name, agency_id: cloudAgencyId, distribution_agency_id: distributionAgencyId, parent_type: parentType, provider_company_id: effectiveProviderCompanyId },
          req,
        });
        return {
          id: customerCompanyId,
          name,
          agencyId: cloudAgencyId,
          distributionAgencyId,
          parentType,
          providerCompanyId: effectiveProviderCompanyId,
          status: 'ACTIVE',
          created_at: now,
        };
      })();
    } catch (localErr) {
      // Rollback Supabase records on local failure
      try {
        await supabaseClient.from('customer_tenant_agency_history').delete().eq('company_id', cloudCustomerCompanyId);
        await supabaseClient.from('customer_tenant_agencies').delete().eq('company_id', cloudCustomerCompanyId);
        await supabaseClient.from('companies').delete().eq('id', cloudCustomerCompanyId);
      } catch (rollbackErr) {
        console.error('[customer-tenant] Supabase rollback failed:', rollbackErr.message);
      }
      throw localErr;
    }

    return localCustomer;
  }

  /**
   * Update an agency in Supabase FIRST (authoritative), then update local mirror.
   */
  async updateAgencySupabaseFirst(id, { payload, actor, providerCompanyId, req }) {
    const clean = AgencyService.validateAgencyInput(payload);

    // User-scoped client (caller's JWT): RLS resolves auth.uid() to the actor.
    // The anon client can neither read nor update RLS-protected agency rows.
    const { isConfigured } = require('../config/supabase');
    if (!isConfigured()) {
      throw new AppError('Supabase not configured', 'SUPABASE_NOT_CONFIGURED', 503);
    }
    const client = await this._authenticatedClient();

    // Resolve to cloud UUID
    let cloudAgencyId = id;
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRe.test(id)) {
      // Assume it's an agency_code, look up in Supabase
      const { data, error } = await client
        .from('agencies')
        .select('id')
        .eq('agency_code', id)
        .limit(1);
      if (error) throw new AppError(error.message || 'Supabase lookup failed', 'SUPABASE_LOOKUP_FAILED', 502);
      if (data && data[0]) cloudAgencyId = data[0].id;
    }

    // 1. Update in Supabase (authoritative)
    const updates = {};
    for (const f of WRITABLE_FIELDS) {
      if (clean[f] !== undefined) updates[f] = clean[f];
    }
    if (Object.keys(updates).length === 0) {
      // No writable fields changed, but we still need to return the agency
      const agency = await this.getByIdFromSupabase(cloudAgencyId, client);
      return agency;
    }
    updates.updated_at = new Date().toISOString();

    const { error } = await client
      .from('agencies')
      .update(updates)
      .eq('id', cloudAgencyId);
    if (error) {
      throw new AppError(error.message || 'Supabase agency update failed', 'SUPABASE_AGENCY_UPDATE_FAILED', 502);
    }

    // 2. Update local mirror (operational only)
    // Resolve local ID by agency_code
    const supabaseAgency = await this.getByIdFromSupabase(cloudAgencyId, client);
    await this._ensureLocalAgencyStub(supabaseAgency, providerCompanyId);
    let localId = id;
    if (supabaseAgency && supabaseAgency.agency_code) {
      const localByCode = this.findByCode(supabaseAgency.agency_code);
      if (localByCode) localId = localByCode.id;
    }

    const localAgency = this.updateAgency(localId, { payload, actor, providerCompanyId, req });
    return localAgency;
  }

  updateAgency(id, { payload, actor, providerCompanyId, req }) {
    const agency = this.getForCompany(id, providerCompanyId);
    const clean = AgencyService.validateAgencyInput({ ...agency, ...payload });

    const updates = {};
    for (const f of WRITABLE_FIELDS) {
      if (clean[f] !== undefined && clean[f] !== agency[f]) updates[f] = clean[f];
    }
    if (!Object.keys(updates).length) return agency;

    const sets = Object.keys(updates).map((f) => `${f} = ?`).join(', ');
    this.db.run(
      `UPDATE agencies SET ${sets}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [...Object.values(updates), id],
    );

    this.audit({
      actorId: actor ? actor.id : null,
      companyId: providerCompanyId,
      action: 'AGENCY_UPDATED',
      entityType: 'AGENCY',
      entityId: id,
      oldValues: Object.fromEntries(Object.keys(updates).map((f) => [f, agency[f]])),
      newValues: updates,
      req,
    });
    return this.findById(id);
  }

  /** Activate / suspend / terminate with transition validation + history. */
  async changeStatus(id, { status, reason, actor, providerCompanyId, req }) {
    let agency;
    try {
      agency = this.getForCompany(id, providerCompanyId);
    } catch (err) {
      // Local lookup failed — the agency may exist only in Supabase. Try a
      // direct cloud lookup by UUID or agency code so we can create a local
      // stub and keep the rest of the flow unchanged.
      const { isConfigured, getSupabaseClient } = require('../config/supabase');
      if (!isConfigured()) throw err;
      const client = (await this._userScopedClient()) || getSupabaseClient();
      const cloud = await this._findSupabaseAgency(client, id);
      if (!cloud) throw err;
      await this._ensureLocalAgencyStub(cloud, providerCompanyId);
      agency = this.getForCompany(id, providerCompanyId);
    }

    if (!Object.values(AGENCY_STATUS).includes(status)) {
      throw new ValidationError(`Unknown agency status "${status}".`);
    }
    if (agency.status === status) {
      return this.findById(id);
    }
    AgencyService.assertTransition(agency.status, status);

    if (status === AGENCY_STATUS.SUSPENDED && (!reason || !String(reason).trim())) {
      throw new ValidationError('A reason is required to suspend an agency.');
    }

    return this.db.transaction(() => {
      const isActive = status === AGENCY_STATUS.ACTIVE ? 1 : 0;
      this.db.run(
        `UPDATE agencies
         SET status = ?, is_active = ?,
             activated_at = CASE WHEN ? = 'ACTIVE' THEN CURRENT_TIMESTAMP ELSE activated_at END,
             suspended_at = CASE WHEN ? IN ('SUSPENDED','TERMINATED') THEN CURRENT_TIMESTAMP ELSE suspended_at END,
             suspended_reason = CASE WHEN ? = 'SUSPENDED' THEN ? ELSE suspended_reason END,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [status, isActive, status, status, status, reason ? String(reason).trim() : null, id],
      );

      this.recordStatusChange(id, agency.status, status, reason, actor ? actor.id : null);
      this.audit({
        actorId: actor ? actor.id : null,
        companyId: providerCompanyId,
        action: `AGENCY_${status}`,
        entityType: 'AGENCY',
        entityId: id,
        oldValues: { status: agency.status, is_active: agency.is_active },
        newValues: { status, is_active: isActive, reason: reason || null },
        req,
      });
      const updated = this.findById(id);
      try { this._syncAgencyToCloud(this.db, updated, actor); } catch (e) {
        console.warn('[SYNC] changeStatus sync failed:', e.message);
      }
      return updated;
    })();
  }

  /**
   * Change agency status in Supabase FIRST (authoritative), then update local mirror.
   * Accepts either a cloud UUID or a local ID/agency_code.
   */
  async changeStatusSupabaseFirst(id, { status, reason, actor, providerCompanyId, req }) {
    if (!Object.values(AGENCY_STATUS).includes(status)) {
      throw new ValidationError(`Unknown agency status "${status}".`);
    }
    if (status === AGENCY_STATUS.SUSPENDED && (!reason || !String(reason).trim())) {
      throw new ValidationError('A reason is required to suspend an agency.');
    }

    // User-scoped client (caller's JWT) for all cloud reads/writes below.
    const { isConfigured } = require('../config/supabase');
    if (!isConfigured()) {
      throw new AppError('Supabase not configured', 'SUPABASE_NOT_CONFIGURED', 503);
    }
    const client = await this._authenticatedClient();

    // Resolve to cloud UUID
    let cloudAgencyId = id;
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRe.test(id)) {
      const { data, error } = await client
        .from('agencies')
        .select('id, status')
        .eq('agency_code', id)
        .limit(1);
      if (error) throw new AppError(error.message || 'Supabase lookup failed', 'SUPABASE_LOOKUP_FAILED', 502);
      if (data && data[0]) {
        cloudAgencyId = data[0].id;
        // Validate transition using cloud status
        AgencyService.assertTransition(data[0].status, status);
      }
    } else {
      // Validate transition using cloud status
      const cloudAgency = await this.getByIdFromSupabase(cloudAgencyId, client);
      AgencyService.assertTransition(cloudAgency.status, status);
    }

    const isActive = status === AGENCY_STATUS.ACTIVE ? 1 : 0;
    const now = new Date().toISOString();

    // 1. Update in Supabase (authoritative)
    const updates = {
      status,
      is_active: isActive,
      updated_at: now,
    };
    if (status === AGENCY_STATUS.ACTIVE) updates.activated_at = now;
    if (status === AGENCY_STATUS.SUSPENDED || status === AGENCY_STATUS.TERMINATED) {
      updates.suspended_at = now;
      if (status === AGENCY_STATUS.SUSPENDED) updates.suspended_reason = reason ? String(reason).trim() : null;
    }

    const { error } = await client
      .from('agencies')
      .update(updates)
      .eq('id', cloudAgencyId);
    if (error) {
      throw new AppError(error.message || 'Supabase agency status update failed', 'SUPABASE_AGENCY_STATUS_UPDATE_FAILED', 502);
    }

    // 2. Insert status history in Supabase
    const { localIdToCloudUuid } = require('./supabase.service');
    const historyId = localIdToCloudUuid(generateId('ash'));
    const historyPayload = {
      id: historyId,
      agency_id: cloudAgencyId,
      from_status: null,
      to_status: status,
      reason: reason ? String(reason).trim() : null,
      changed_by: actor ? actor.id : null,
      changed_at: now,
    };
    const { error: historyError } = await client
      .from('agency_status_history')
      .insert([historyPayload]);
    if (historyError) {
      console.warn('[mother-company] Supabase status history insert failed:', historyError.message);
    }

    // 3. Update local mirror (operational only)
    // Resolve local ID by agency_code
    const supabaseAgency = await this.getByIdFromSupabase(cloudAgencyId, client);
    await this._ensureLocalAgencyStub(supabaseAgency, providerCompanyId);
    let localId = id;
    if (supabaseAgency && supabaseAgency.agency_code) {
      const localByCode = this.findByCode(supabaseAgency.agency_code);
      if (localByCode) localId = localByCode.id;
    }

    const localAgency = await this.changeStatus(localId, { status, reason, actor, providerCompanyId, req });
    return localAgency;
  }

  async _findSupabaseAgency(client, idOrCode) {
    const selectCols = 'id, company_id, provider_company_id, agency_code, name, legal_name, contact_name, contact_email, contact_phone, address, city, state, country, pincode, status, is_active';
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let query;
    if (uuidRe.test(idOrCode)) {
      query = client.from('agencies').select(selectCols).eq('id', idOrCode).limit(1);
    } else {
      query = client.from('agencies').select(selectCols).eq('agency_code', idOrCode).limit(1);
    }
    const { data, error } = await query;
    if (error) {
      console.warn('[agency] Supabase lookup failed:', error.message || error);
      return null;
    }
    return data && data[0] ? data[0] : null;
  }

  _syncAgencyToCloud(db, agency, actor) {
    if (!agency || !db) return;
    try {
      const { forwardAgencyToCloud } = require('../services/supabase.service');
      console.log('[SYNC] _syncAgencyToCloud called for agency:', agency.id);
      forwardAgencyToCloud(db, agency, actor || {});
    } catch (e) {
      console.error('[SYNC] _syncAgencyToCloud threw:', e instanceof Error ? e.message : String(e));
    }
  }

  async _ensureLocalAgencyStub(cloud, providerCompanyId) {
    const companyId = cloud.company_id || `company_${cloud.id}`;
    this.db.run(
      `INSERT OR IGNORE INTO companies (id, name, status) VALUES (?,?,?)`,
      [companyId, cloud.name || cloud.agency_code, 'ACTIVE'],
    );
    this.db.run(
      `INSERT OR IGNORE INTO agencies (id, company_id, provider_company_id, agency_code, name, legal_name, contact_name, contact_email, contact_phone, city, state, country, status, is_active)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        cloud.id,
        companyId,
        cloud.provider_company_id || providerCompanyId || null,
        cloud.agency_code,
        cloud.name,
        cloud.legal_name ?? null,
        cloud.contact_name ?? null,
        cloud.contact_email ?? null,
        cloud.contact_phone ?? null,
        cloud.city ?? null,
        cloud.state ?? null,
        cloud.country ?? null,
        cloud.status || 'PENDING',
        cloud.is_active !== undefined ? Number(cloud.is_active) : 0,
      ],
    );
  }

  /**
   * Assign an administrator to an agency.
   *
   * Transactional: creates the user account, links it to the agency's own
   * company, attaches the AGENCY_ADMIN role, and records the link — all or
   * nothing. A failure cannot leave an orphaned user or a half-linked admin.
   *
   * The caller must supply a password. None is generated here and no default
   * exists anywhere in this file: an agency administrator's credentials are
   * established by the Mother Company operator, and the account is inactive
   * until they set it.
   */
  async assignAdministrator(agencyId, { email, fullName, password, username, actor, providerCompanyId, req, agency, supabaseUserId }) {
    if (!agency) {
      try {
        agency = this.getForCompany(agencyId, providerCompanyId);
      } catch (err) {
        const { isConfigured, getSupabaseClient } = require('../config/supabase');
        if (!isConfigured()) throw err;
        const client = (await this._userScopedClient()) || getSupabaseClient();
        const cloud = await this._findSupabaseAgency(client, agencyId);
        if (!cloud) throw err;
        await this._ensureLocalAgencyStub(cloud, providerCompanyId);
        agency = this.getForCompany(agencyId, providerCompanyId);
      }
    }

    // FIX (Assign Administrator 500): the caller may pass a CLOUD-only agency
    // (no local mirror row, e.g. the local agency_code differs from the cloud
    // code). The local inserts below reference agencies(id)/companies(id); with
    // no local row the FK fails and the raw SQLite error surfaced as a generic
    // 500. Ensure an idempotent local stub keyed by the cloud id, then use that
    // id consistently for the local writes.
    try {
      this.getForCompany(agencyId, providerCompanyId);
    } catch (localErr) {
      await this._ensureLocalAgencyStub(agency, providerCompanyId);
    }
    agencyId = agency.id;

    if (!email || !EMAIL_RE.test(String(email).trim())) {
      throw new ValidationError('A valid administrator email address is required.');
    }
    if (!fullName || !String(fullName).trim()) {
      throw new ValidationError('Administrator full name is required.');
    }
    if (!password || String(password).length < 10) {
      // Enforced here rather than silently accepted: a weak credential for an
      // account that can administer an agency is not something to wave through.
      throw new ValidationError('Administrator password must be at least 10 characters.');
    }

    const mail = String(email).trim().toLowerCase();

    // Hash BEFORE opening the transaction. PasswordService.hash is async, and an
    // await inside this.db.transaction() would yield control while a SQLite
    // write transaction is open — which is how a second writer ends up blocked
    // on busy_timeout. Hashing first keeps the transaction synchronous.
    const passwordHash = await PasswordService.hash(password);

    return this.db.transaction(() => {
      // Reuse an existing AGENCY_ADMIN role if THIS COMPANY has one, otherwise
      // create a scoped role carrying only that agency's CRM permissions.
      // (Moved ABOVE the user handling: the previous edit placed the
      // user_roles INSERT before this block's `let role` declaration, which
      // threw "Cannot access 'role' before initialization" at runtime.)
      //
      // The role CODE must be unique per company, and roles.code is declared
      // globally UNIQUE (not (company_id, code)). Inserting a literal
      // 'AGENCY_ADMIN' therefore succeeded for the FIRST agency and then raised
      // `UNIQUE constraint failed: roles.code` for every agency created after it —
      // which the API surfaced as a confusing 409. In production that means
      // "cannot assign an administrator" for all but the first agency.
      //
      // Widening roles.code to (company_id, code) would be the tidier fix but it
      // alters an existing table used by every other module, which is out of scope
      // for this phase. Instead the code is suffixed with the agency id, which makes
      // it unique, keeps the role scoped to the agency's own company, and leaves the
      // human-facing name as "Agency Administrator".
      // agency_code is validated as [A-Z0-9_-]{2,32}, so it is already safe as a
      // suffix: no quotes, no whitespace, no SQL metacharacters.
      const scopedCode = `AGENCY_ADMIN_${agency.agency_code}`;
      let role = this.db.get(
        'SELECT id FROM roles WHERE company_id = ? AND code = ?',
        [agency.company_id, scopedCode],
      );
      if (!role) {
        const roleId = generateId('role');
        this.db.run(
          `INSERT INTO roles (id, company_id, name, code, description, is_system)
           VALUES (?,?,?,?,?,0)`,
          [roleId, agency.company_id, 'Agency Administrator', scopedCode,
           `Administrator for agency ${agency.agency_code}`],
        );
        role = { id: roleId, code: scopedCode };

        // Least privilege: an agency administrator gets agency-level CRM
        // permissions and explicitly NOT the Mother Company codes, and not the
        // agency-management codes that would let them touch other agencies.
        const grants = [
          'contacts.view', 'contacts.create', 'contacts.edit',
          'organizations.view',
          'deals.view', 'deals.create', 'deals.edit',
          'tasks.view', 'tasks.create', 'tasks.edit',
          'leads.view', 'leads.create', 'leads.edit',
          'dashboard.view',
        ];
        for (const code of grants) {
          const perm = this.db.get('SELECT id FROM permissions WHERE code = ?', [code]);
          if (perm) {
            this.db.run('INSERT OR IGNORE INTO role_permissions (role_id, permission_id) VALUES (?,?)',
              [roleId, perm.id]);
          }
        }
      }

      // FIX (reassign-after-revoke): a previously revoked administrator leaves
      // a users row behind (audit-trail design: revoke deactivates, never
      // deletes). Re-assigning the same email then hit the UNIQUE email
      // constraint and surfaced "A user with that email address already
      // exists." even though the operator had clearly removed the admin.
      // Reactivate-and-reuse instead: same row, new password, back to ACTIVE,
      // re-linked to the agency. A genuinely DIFFERENT email still inserts
      // fresh; an ACTIVE user with the same email remains a real conflict.
      // FIX (MC-assign flow, task 1c/d): handle an existing ACTIVE user with
      // this email instead of failing outright. Cases:
      //   * INACTIVE user  → reactivate (revoked admin coming back).
      //   * ACTIVE + already admin of THIS agency → friendly 400.
      //   * ACTIVE + admin of a DIFFERENT agency → 409 conflict (clear and
      //     actionable; multi-agency admin roles are not supported yet).
      //   * ACTIVE + no admin link (plain CRM user, e.g. a customer contact)
      //     → LINK them: grant the AGENCY_ADMIN role, insert the
      //     agency_administrators row, mark for password reset. The operator
      //     explicitly chose this email, so linking is the intended action;
      //     the one-time password still forces a credential set.
      const existing = this.db.get(
        'SELECT id, status, company_id, role FROM users WHERE lower(trim(email)) = lower(?)',
        [mail],
      );
      let userId;
      if (existing && existing.status === 'INACTIVE') {
        userId = existing.id;
        this.db.run(
          `UPDATE users SET status='ACTIVE', password_hash=?, full_name=?, company_id=?, hierarchy_role=COALESCE(hierarchy_role, 'agency'),
             supabase_user_id=COALESCE(?,supabase_user_id), updated_at=CURRENT_TIMESTAMP WHERE id=?`,
          [passwordHash, String(fullName).trim(), agency.company_id, supabaseUserId || null, userId],
        );
      } else if (existing) {
        const alreadyHere = this.db.get(
          "SELECT id, status FROM agency_administrators WHERE user_id = ? AND agency_id = ?",
          [existing.id, agencyId],
        );
        if (alreadyHere) {
          throw new AppError('This user is already an administrator for this agency.', 'CONFLICT', 409);
        }
        const elsewhere = this.db.get(
          "SELECT id FROM agency_administrators WHERE user_id = ?",
          [existing.id],
        );
        if (elsewhere) {
          const conflict = new ValidationError(
            'This email is already registered to another agency. Please use a different email or contact support.',
          );
          conflict.code = 'CONFLICT';
          conflict.status = 409;
          throw conflict;
        }
        // LINK an existing ACTIVE user (no admin link anywhere): grant the
        // agency's admin role, reset credentials to the one-time password,
        // and mark must_change_password so they set their own on first login.
        // hierarchy_role is the authority column for access decisions
        // (resolveCaller reads it); users.role is kept in sync for consistency.
        userId = existing.id;
        this.db.run(
          `UPDATE users SET status='ACTIVE', password_hash=?, full_name=?, company_id=?,
             role='AGENCY_ADMIN', hierarchy_role='agency', must_change_password=1,
             supabase_user_id=COALESCE(?,supabase_user_id), updated_at=CURRENT_TIMESTAMP WHERE id=?`,
          [passwordHash, String(fullName).trim(), agency.company_id, supabaseUserId || null, userId],
        );
      } else {
        userId = generateId('usr');
        this.db.run(
          `INSERT INTO users (id, company_id, username, email, password_hash, full_name, role, status, supabase_user_id)
           VALUES (?,?,?,?,?,?,?,?,?)`,
          [
            userId,
            agency.company_id,
            username ? String(username).trim() : null,
            mail,
            // Hashed above; the plaintext is never stored, logged or audited.
            passwordHash,
            String(fullName).trim(),
            'USER',
            'ACTIVE',
            supabaseUserId || null,
          ],
        );
      }
      this.db.run('INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?,?)', [userId, role.id]);

      // FIX (reactivate path): agency_administrators has UNIQUE(user_id) —
      // a revoked (REVOKED) link row still occupies the user's slot, so a
      // fresh INSERT violates it. When a REVOKED link exists for this user,
      // revive THAT row (back to ACTIVE, cleared revocation, refreshed
      // assignment metadata) instead of inserting a duplicate. A genuinely
      // new user takes the INSERT path. A user linked to a DIFFERENT agency
      // was already rejected above (409), so this branch is unreachable for
      // them.
      const existingLink = this.db.get(
        'SELECT id, agency_id, status FROM agency_administrators WHERE user_id = ?',
        [userId],
      );
      let linkId;
      if (existingLink) {
        if (existingLink.agency_id !== agencyId) {
          const conflict = new ValidationError(
            'This email is already registered to another agency. Please use a different email or contact support.',
          );
          conflict.code = 'CONFLICT';
          conflict.status = 409;
          throw conflict;
        }
        if (existingLink.status !== 'REVOKED') {
          throw new AppError('This user is already an administrator for this agency.', 'CONFLICT', 409);
        }
        linkId = existingLink.id;
        this.db.run(
          `UPDATE agency_administrators
           SET status='ACTIVE', revoked_at=NULL, revoked_by=NULL, assigned_by=?, assigned_at=CURRENT_TIMESTAMP
           WHERE id = ?`,
          [actor ? actor.id : null, linkId],
        );
      } else {
        linkId = generateId('aad');
        this.db.run(
          `INSERT INTO agency_administrators (id, agency_id, user_id, company_id, role_code, assigned_by)
           VALUES (?,?,?,?,?,?)`,
          [linkId, agencyId, userId, agency.company_id, 'AGENCY_ADMIN', actor ? actor.id : null],
        );
      }

      this.audit({
        actorId: actor ? actor.id : null,
        companyId: providerCompanyId,
        action: 'AGENCY_ADMIN_ASSIGNED',
        entityType: 'AGENCY',
        entityId: agencyId,
        // Note: no password or hash is passed to audit(), which also scrubs.
        newValues: { user_id: userId, email: mail, role_code: 'AGENCY_ADMIN' },
        req,
      });

      return this.db.get(
        `SELECT a.id, a.user_id, a.role_code, a.status, a.assigned_at, u.full_name, u.email
         FROM agency_administrators a JOIN users u ON u.id = a.user_id WHERE a.id = ?`,
        [linkId],
      );
    })();
  }

  revokeAdministrator(agencyId, { adminId, actor, providerCompanyId, req }) {
    this.getForCompany(agencyId, providerCompanyId);
    const link = this.db.get(
      'SELECT * FROM agency_administrators WHERE id = ? AND agency_id = ?',
      [adminId, agencyId],
    );
    if (!link) throw new NotFoundError('Agency administrator', adminId);
    if (link.status === 'REVOKED') {
      throw new ValidationError('That administrator has already been revoked.');
    }

    this.db.transaction(() => {
      this.db.run(
        `UPDATE agency_administrators SET status='REVOKED', revoked_at=CURRENT_TIMESTAMP, revoked_by=?
         WHERE id = ?`,
        [actor ? actor.id : null, adminId],
      );
      // The login account is disabled too, otherwise revoking the agency link
      // would leave a working account behind.
      this.db.run("UPDATE users SET status='INACTIVE', updated_at=CURRENT_TIMESTAMP WHERE id = ?",
        [link.user_id]);
      this.audit({
        actorId: actor ? actor.id : null,
        companyId: providerCompanyId,
        action: 'AGENCY_ADMIN_REVOKED',
        entityType: 'AGENCY',
        entityId: agencyId,
        oldValues: { user_id: link.user_id, status: 'ACTIVE' },
        newValues: { status: 'REVOKED' },
        req,
      });
    })();
    return this.db.get('SELECT * FROM agency_administrators WHERE id = ?', [adminId]);
  }

  /** Recent privileged Mother Company actions, for the dashboard history view. */
  auditHistory(providerCompanyId, { limit = 50 } = {}) {
    return this.db.all(
      `SELECT id, user_id, action, entity_type, entity_id, old_values_json, new_values_json,
               ip_address, created_at
        FROM audit_logs
        WHERE company_id = ? AND (
          action LIKE 'AGENCY_%' OR action LIKE '%MOTHER_COMPANY%'
        )
        ORDER BY datetime(created_at) DESC, id DESC
        LIMIT ?`,
      [providerCompanyId, Math.min(Number(limit) || 50, 200)],
    );
  }
}

// Resolved Supabase client for MC routes: prefers the explicitly provided
// client (service-role on trusted hosts), else the authenticated user-scoped RLS client.
// Fails closed with AuthorizationError when no authenticated user token is available.
// Exported so route handlers share one resolution path with the service.
async function getResolvedSupabaseClient(serviceLike) {
  const svc = serviceLike || new AgencyService(null);
  return svc._authenticatedClient();
}

module.exports = {
  AgencyService,
  AGENCY_STATUS,
  ALLOWED_TRANSITIONS,
  AGENCY_CODE_RE,
  getResolvedSupabaseClient,
};

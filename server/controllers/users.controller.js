const { getConn } = require('../utils/db');
const { generateId } = require('../utils/generateId');
const { PasswordService } = require('../auth/password');
const { NotFoundError, ValidationError, AuthorizationError } = require('../utils/errors');
const { successResponse, paginatedResponse } = require('../utils/response');
const { getPagination } = require('../utils/helpers');
const { getUserAccessToken } = require('../auth/userTokenProvider');
const { decodeUnsafe } = require('../auth/cloudSession');
const { getSupabaseUrl, getAnonKey, supabaseCreateClient } = require('../config/supabase');

/**
 * CLOUD-BACKED USER LIST (Phase 2).
 *
 * WHY: hierarchy accounts (agency / sub_agency / customer_tenant) have NO
 * meaningful local `users` mirror — the login flow never creates local rows
 * for them (cloudToLocalSync: "no local mirror writes"). Listing the SQLite
 * table for an agency returned its own orphan row at best, and cannot ever
 * show the agency's actual people. The authoritative roster lives in
 * Supabase: profiles × agencies subtree under the caller's OWN RLS token.
 * platform users keep the legacy local listing (the local admin mirror is
 * maintained for the Mother Company bootstrap).
 */
async function listCloudUsers({ requester, search, status, role, agencyIds, limit, offset }) {
  const token = await getUserAccessToken();
  if (!token) throw new AuthorizationError('Supabase session token unavailable.');
  const client = supabaseCreateClient(getSupabaseUrl(), getAnonKey(), {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let query = client.from('profiles')
    .select('user_id, username, role, agency_id, is_active, created_at', { count: 'exact' })
    .in('agency_id', agencyIds)
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);
  if (role) query = query.eq('role', String(role).toLowerCase());
  if (status) query = query.eq('is_active', String(status).toUpperCase() === 'ACTIVE');
  if (search) query = query.ilike('username', `%${search}%`);
  const { data, error, count } = await query;
  if (error) throw new Error('Cloud user list failed: ' + error.message);
  const { data: emails } = await client.from('supabase_users').select('id, email').in('id', (data || []).map(u => u.user_id));
  const emailById = new Map((emails || []).map(e => [e.id, e.email]));
  const items = (data || []).map(p => ({
    id: p.user_id,
    email: emailById.get(p.user_id) || '',
    full_name: p.username || '',
    role: String(p.role || '').toUpperCase(),
    status: (p.is_active === false || p.is_active === 0) ? 'INACTIVE' : 'ACTIVE',
    last_login_at: null,
    created_at: p.created_at,
    updated_at: null,
    agencyId: p.agency_id,
  }));
  return { items, total: count || items.length };
}

class UsersController {
  constructor() {
    this.conn = getConn();
  }

  isPlatformAdmin(userId) {
    return Boolean(this.conn.get(
      `SELECT 1 AS is_admin FROM users u
       LEFT JOIN user_roles ur ON ur.user_id = u.id
       WHERE u.id = ? AND (upper(u.role) = 'ADMIN' OR ur.role_id = 'role_admin')
       LIMIT 1`,
      [userId],
    ));
  }

  async list(req, res, next) {
    try {
      const { limit, offset, page } = getPagination(req);
      const { search, status, role } = req.query;

      // PHASE 2: hierarchy accounts read the roster from Supabase (RLS-scoped
      // subtree); platform keeps the local mirror listing.
      if (['agency', 'sub_agency', 'customer_tenant'].includes(req.user.hierarchyRole)) {
        const agencyIds = Array.isArray(req.user.visibleAgencyIds) && req.user.visibleAgencyIds.length
          ? req.user.visibleAgencyIds
          : (req.user.agencyId ? [req.user.agencyId] : []);
        if (!agencyIds.length) return res.json(paginatedResponse([], 0, page, limit));
        const { items, total } = await listCloudUsers({
          requester: req.user, search, status, role, agencyIds, limit, offset,
        });
        return res.json(paginatedResponse(items, total, page, limit));
      }

      const where = [];
      const params = [];
      where.push('company_id = ?');
      params.push(req.user.companyId);
      if (search) { where.push('(email LIKE ? OR full_name LIKE ?)'); const s = `%${search}%`; params.push(s, s); }
      if (status) { where.push('status = ?'); params.push(String(status).toUpperCase()); }
      if (role) { where.push('role = ?'); params.push(role); }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

      const items = this.conn.all(
        `SELECT id, email, full_name, role, status, last_login_at, created_at, updated_at FROM users ${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
        [...params, limit, offset]
      );
      const total = this.conn.get(`SELECT COUNT(*) as total FROM users ${whereSql}`, params).total;
      res.json(paginatedResponse(items, total, page, limit));
    } catch (err) { next(err); }
  }

  async getOne(req, res, next) {
    try {
      const item = this.conn.get('SELECT id, email, full_name, role, status, last_login_at, created_at, updated_at FROM users WHERE id = ? AND company_id = ? LIMIT 1', [req.params.id, req.user.companyId]);
      if (!item) throw new NotFoundError('User', req.params.id);
      res.json(successResponse(item));
    } catch (err) { next(err); }
  }

  async create(req, res, next) {
    try {
      const { email, password, full_name, role, status } = req.body;
      if (!email) throw new ValidationError('Email is required');
      if (!password || password.length < 8) throw new ValidationError('Password must be at least 8 characters');
      if (!full_name) throw new ValidationError('Full name is required');

      const existing = this.conn.get('SELECT id FROM users WHERE email = ? AND company_id = ?', [email.toLowerCase(), req.user.companyId]);
      if (existing) throw new ValidationError('Email already in use');

      const id = req.body.id ? undefined : generateId('usr');
      if (req.body.id) throw new ValidationError('id must not be supplied by the client');
      const hash = await PasswordService.hash(password);
      const now = new Date().toISOString();
      this.conn.run(`
        INSERT INTO users (id, company_id, email, password_hash, full_name, role, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [id, req.user.companyId, email.toLowerCase(), hash, full_name, role || 'USER', status || 'ACTIVE', now, now]);

      res.status(201).json(successResponse(this.conn.get('SELECT id, email, full_name, role, status, created_at FROM users WHERE id = ? AND company_id = ?', [id, req.user.companyId]), 201));
    } catch (err) { next(err); }
  }

  async update(req, res, next) {
    try {
      const existing = this.conn.get('SELECT id FROM users WHERE id = ? AND company_id = ?', [req.params.id, req.user.companyId]);
      if (!existing) throw new NotFoundError('User', req.params.id);
      if (req.body.status && String(req.body.status).toUpperCase() !== 'ACTIVE'
        && this.isPlatformAdmin(req.params.id)) {
        throw new AuthorizationError('Platform administrator accounts cannot be deactivated through User Management.');
      }

      const allowed = ['full_name', 'role', 'status', 'email'];
      const sets = [];
      const params = [];
      for (const f of allowed) {
        if (req.body[f] !== undefined) { sets.push(`${f} = ?`); params.push(f === 'email' ? req.body[f].toLowerCase() : req.body[f]); }
      }
      if (req.body.password) {
        if (req.body.password.length < 8) throw new ValidationError('Password must be at least 8 characters');
        sets.push('password_hash = ?');
        params.push(await PasswordService.hash(req.body.password));
      }
      if (!sets.length) throw new ValidationError('No fields to update');

      sets.push('updated_at = ?'); params.push(new Date().toISOString());
      params.push(req.params.id, req.user.companyId);
      this.conn.run(`UPDATE users SET ${sets.join(', ')} WHERE id = ? AND company_id = ?`, params);
      res.json(successResponse(this.conn.get('SELECT id, email, full_name, role, status, last_login_at, created_at, updated_at FROM users WHERE id = ? AND company_id = ?', [req.params.id, req.user.companyId])));
    } catch (err) { next(err); }
  }

  async remove(req, res, next) {
    try {
      const existing = this.conn.get('SELECT id FROM users WHERE id = ? AND company_id = ?', [req.params.id, req.user.companyId]);
      if (!existing) throw new NotFoundError('User', req.params.id);
      if (this.isPlatformAdmin(req.params.id)) {
        throw new AuthorizationError('Platform administrator accounts cannot be deactivated through User Management.');
      }
      const now = new Date().toISOString();
      this.conn.run(`UPDATE users SET status = ?, updated_at = ? WHERE id = ? AND company_id = ?`, ['INACTIVE', now, req.params.id, req.user.companyId]);
      // PHASE 4 PERF FIX 1: invalidate cached scope for the deactivated account
      // so no in-flight/TTL-cached authorization survives a deactivation.
      try {
        const target = this.conn.get('SELECT supabase_user_id FROM users WHERE id = ? AND company_id = ?', [req.params.id, req.user.companyId]);
        require('../auth/scopeCache').invalidate(target && target.supabase_user_id);
      } catch { /* non-fatal */ }
      res.json(successResponse({ id: req.params.id, deactivated: true }));
    } catch (err) { next(err); }
  }
}

module.exports = { UsersController };

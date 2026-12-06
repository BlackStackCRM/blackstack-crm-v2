const { BaseRepository } = require('./BaseRepository');
const { resolveIdentity } = require('../utils/identity');

class AuditRepository extends BaseRepository {
  constructor(conn) {
    super(conn, 'audit_logs');
  }

  async search(options = {}) {
    const limit = options.limit || 50;
    const offset = options.offset || 0;
    const where = ['company_id = ?'];
    const params = [options.companyId || 'default'];

    if (options.entityType) {
      where.push('entity_type = ?');
      params.push(options.entityType);
    }
    if (options.entityId) {
      where.push('entity_id = ?');
      params.push(options.entityId);
    }
    if (options.userId) {
      where.push('(user_id = ? OR supabase_user_id = ?)');
      params.push(options.userId, options.userId);
    }
    if (options.startDate) {
      where.push('created_at >= ?');
      params.push(options.startDate);
    }
    if (options.endDate) {
      where.push('created_at <= ?');
      params.push(options.endDate);
    }

    const whereStr = where.join(' AND ');
    const countSql = `SELECT COUNT(*) as total FROM audit_logs WHERE ${whereStr}`;
    const countRow = this.conn.get(countSql, params);
    const total = countRow?.total || 0;

    const listSql = `SELECT * FROM audit_logs WHERE ${whereStr} ORDER BY created_at DESC LIMIT ? OFFSET ?`;
    const items = this.conn.all(listSql, [...params, limit, offset]);

    return { items, total };
  }

  async log(entry) {
    const id = entry.id || require('../utils/generateId').generateId('aud');
    const ident = resolveIdentity(this.conn, entry.user_id ?? null);
    const values = [
      id,
      entry.company_id ?? 'default',
      ident.userId,
      ident.supabaseUserId,
      entry.action,
      entry.entity_type ?? null,
      entry.entity_id ?? null,
      entry.old_values_json ?? null,
      entry.new_values_json ?? null,
      entry.ip_address ?? null,
      entry.user_agent ?? null,
      entry.session_id ?? null,
      new Date().toISOString(),
    ];
    try {
      this.conn.run(
        `INSERT INTO audit_logs (id, company_id, user_id, supabase_user_id, action, entity_type, entity_id, old_values_json, new_values_json, ip_address, user_agent, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        values,
      );
    } catch (e) {
      // Pre-migration database (no supabase_user_id column): legacy insert.
      this.conn.run(
        `INSERT INTO audit_logs (id, company_id, user_id, action, entity_type, entity_id, old_values_json, new_values_json, ip_address, user_agent, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [values[0], values[1], values[2], values[4], values[5], values[6], values[7], values[8], values[9], values[10], values[11], values[12]],
      );
    }
    return { id };
  }
}

module.exports = { AuditRepository };

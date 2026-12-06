'use strict';

/**
 * IDENTITY RESOLUTION (Supabase-first).
 *
 * Maps an incoming identity string (a local users.id for legacy sessions, or a
 * Supabase Auth UUID for anchor-less sessions) to the pair of columns used by
 * operational FK tables:
 *   - user_id          — the LOCAL users.id when a local mirror row exists, else NULL
 *   - supabase_user_id — the Supabase Auth UUID when known, else NULL
 *
 * This lets a single `identity` value flow through existing call sites while
 * storing it in the correct column, so anchor-less cloud identities never
 * violate the users(id) foreign key and legacy rows keep their user_id.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(v) {
  return UUID_RE.test(String(v || ''));
}

/**
 * @param {{get:Function}} conn  adapter with .get(sql, params)
 * @param {string|null|undefined} identity
 * @returns {{userId: string|null, supabaseUserId: string|null}}
 */
function resolveIdentity(conn, identity) {
  const id = identity == null ? null : String(identity);
  if (!id) return { userId: null, supabaseUserId: null };

  // A UUID is treated as a Supabase Auth UID. Bind to a local row only if one
  // is already linked (legacy continuity); never create a row.
  if (isUuid(id)) {
    let localId = null;
    try {
      const row = conn.get('SELECT id FROM users WHERE supabase_user_id = ? LIMIT 1', [id]);
      if (row && row.id) localId = row.id;
    } catch { /* users table may not exist in a minimal test DB */ }
    return { userId: localId, supabaseUserId: id };
  }

  // Non-UUID: a legacy local users.id. Store it in user_id; look up its cloud
  // binding for supabase_user_id if present.
  let supabaseUserId = null;
  try {
    const row = conn.get('SELECT supabase_user_id FROM users WHERE id = ? LIMIT 1', [id]);
    if (row && row.supabase_user_id) supabaseUserId = row.supabase_user_id;
  } catch { /* ignore */ }
  return { userId: id, supabaseUserId };
}

module.exports = { resolveIdentity, isUuid };
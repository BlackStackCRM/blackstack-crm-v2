/**
 * SUPABASE CLOUD SYNC CLIENT
 *
 * ONE-WAY FORWARD: local SQLite (authority) -> Supabase (Cloud copy).
 *
 *   - The backend NEVER exposes a Supabase secret to the frontend. The JWT
 *     session remains the single admission control, and the service role key
 *     (server-side only) is what the sync worker uses to write.
 *   - A failed cloud send is NEVER allowed to invalidate a local agency. The
 *     local row is committed first; the cloud row is best-effort; and
 *     `cloud_sync_status` records the outcome + retry state for the
 *     server-side retry worker.
 *   - Idempotency is guaranteed by UNIQUE(agency_id) on cloud_sync_status and
 *     by the client's `upsert` on the Cloud agency table keyed on agency_id.
 *   - No secrets are logged. The service role key is read from environment
 *     only, and is never echoed, stored in the database, or returned to the
 *     caller.
 */

const { createClient } = require('@supabase/supabase-js');
const { getSupabaseUrl, getServiceRoleKey, isConfigured } = require('../config/supabase');

/** Fails open: local SQLite is authoritative; cloud send is best-effort. */
function supabaseCreateClient() {
  if (!isConfigured()) {
    throw new Error('Supabase not configured: no SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
  }
  return createClient(getSupabaseUrl(), getServiceRoleKey(), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/**
 * Deep-equals a Supabase error body for retry decisions.
 *
 * 400 = upsert returned a conflict (e.g. the id differs from the source row).
 * rate-limited / 429 = transient. Both are safe to retry after reading local
 * state fresh; both must rarely occur in practice because the backend issues
 * one write per agency at creation time.
 */
function isRetryableSupabaseError(err) {
  const body = err && err.body ? err.body : String(err.message || '');
  const code = err && err.code ? String(err.code) : '';
  const msg = String(body);
  return /^400$/.test(code) || /rate.*limit/i.test(code) || /too many requests/i.test(msg) || /429/.test(msg);
}

module.exports = {
  isRetryableSupabaseError,
  supabaseCreateClient,
};

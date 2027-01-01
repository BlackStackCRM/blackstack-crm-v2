/**
 * Trusted server-side Agency Administrator provisioning (Phase 73).
 *
 * The desktop is anon-only and CANNOT call Supabase Auth Admin APIs. When a
 * trusted provisioning endpoint (a Supabase Edge Function) is configured via
 * SUPABASE_PROVISION_URL, the desktop delegates the privileged Auth operation to
 * it, passing the caller's own JWT (never the service role). The endpoint
 * verifies the caller is a Mother Company admin, performs the Auth admin call with
 * the service role (server-side secret), and returns the REAL Auth user id.
 *
 * When SUPABASE_PROVISION_URL is NOT configured, isProvisioningConfigured()
 * returns false and the caller keeps its existing behaviour (no local-only
 * administrator is ever created as a substitute).
 */
const { AppError } = require('../utils/errors');

function isProvisioningConfigured() {
  const configured = Boolean(String(process.env.SUPABASE_PROVISION_URL || '').trim());
  if (!global.__provisionConfigLogged) {
    global.__provisionConfigLogged = true;
    try { console.log('[provision] isProvisioningConfigured=' + configured + ' SUPABASE_PROVISION_URL present=' + configured); } catch { /* noop */ }
  }
  return configured;
}

function endpoint() {
  return String(process.env.SUPABASE_PROVISION_URL || '').trim().replace(/\/+$/, '');
}

async function post(body, callerJwt) {
  const url = endpoint();
  if (!url) throw new AppError('Provisioning is not configured.', 'PROVISION_NOT_CONFIGURED', 503);
  const headers = { 'Content-Type': 'application/json' };
  if (callerJwt) headers.Authorization = callerJwt.startsWith('Bearer ') ? callerJwt : `Bearer ${callerJwt}`;
  const anon = String(process.env.SUPABASE_ANON_KEY || '').trim();
  if (anon) headers.apikey = anon;

  let res;
  try {
    res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  } catch (e) {
    throw new AppError('Could not reach the provisioning service.', 'PROVISION_UNREACHABLE', 502);
  }
  let payload = null;
  try { payload = await res.json(); } catch { /* non-JSON */ }
  if (!res.ok) {
    const code = (payload && payload.error && payload.error.code) || 'PROVISION_FAILED';
    const message = (payload && payload.error && payload.error.message) || 'Provisioning failed.';
    const status = res.status >= 400 && res.status < 600 ? res.status : 502;
    throw new AppError(message, code, status);
  }
  return payload || {};
}

/**
 * Create or link the Supabase Auth identity for an agency administrator.
 * Returns { user: { id, email }, created }.
 */
async function provisionAgencyAuthUser({ email, password, agencyId, callerJwt, fullName, username }) {
  return post({ action: 'create_agency_admin', email, password, agencyId, full_name: fullName || null, username: username || null }, callerJwt);
}

/**
 * Create or link the Supabase Auth identity for a SUB-AGENCY created by a
 * Distribution Agency. The parent agency is resolved server-side from the
 * CALLER'S own verified agency — never from the request body.
 * Returns { user: { id, email }, account: {...}, created }.
 */
async function provisionSubAgencyAuthUser({ email, password, callerJwt, fullName, username, name, parentAgencyId }) {
  return post({
    action: 'create_sub_agency',
    email,
    password,
    full_name: fullName || null,
    username: username || null,
    name: name || null,
    // For a Mother Company caller the parent is explicit; for agency/sub_agency
    // callers the Edge Function resolves the parent from the verified caller and
    // ignores this value. Never trust a client-supplied parent for non-platform.
    parent_agency_id: parentAgencyId || null,
  }, callerJwt);
}

/**
 * Create or link the Supabase Auth identity for a Customer/Tenant.
 * The provider company is resolved server-side from the caller's own agency
 * row (trusted Supabase data) — the desktop client can no longer supply it.
 * Returns { user: { id, email }, account: { id, role, parent_agency_id, provider_company_id }, created }.
 */
async function provisionCustomerAuthUser({ email, password, parentAgencyId, callerJwt, fullName, username, customerName, legal_name, address, city, state, country, pincode }) {
  return post({
    action: 'create_customer',
    email,
    password,
    parent_agency_id: parentAgencyId || null,
    full_name: fullName || null,
    username: username || null,
    name: customerName || null,
    legal_name: legal_name || null,
    address: address || null,
    city: city || null,
    state: state || null,
    country: country || null,
    pincode: pincode || null,
  }, callerJwt);
}

/**
 * Best-effort rollback of a freshly created Auth identity (no orphaned user).
 */
async function rollbackProvisionedUser({ userId, callerJwt }) {
  if (!userId) return { ok: false };
  try {
    return await post({ action: 'rollback', userId }, callerJwt);
  } catch (e) {
    console.error('[agency-admin-provision] rollback failed:', e && e.message ? e.message : String(e));
    return { ok: false };
  }
}

module.exports = { isProvisioningConfigured, provisionAgencyAuthUser, provisionSubAgencyAuthUser, provisionCustomerAuthUser, rollbackProvisionedUser };
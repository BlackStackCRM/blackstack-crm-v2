'use strict';

/**
 * ACCOUNT PROVISIONING CLIENT (Supabase-first).
 *
 * Calls the TRUSTED Edge Function `provision-agency-admin` for privileged Auth
 * Admin operations. The desktop uses ONLY the anon key + the caller's app JWT;
 * the service-role key never leaves the Edge Function.
 *
 * Configure SUPABASE_PROVISION_URL to the deployed function URL.
 */

const { getAnonKey } = require('../config/supabase');
const { getUserAccessToken } = require('../auth/userTokenProvider');

class AccountProvisioningService {
  constructor(deps = {}) {
    this.url = process.env.SUPABASE_PROVISION_URL || '';
    this.getToken = deps.getToken || getUserAccessToken;
  }

  async _call(_token, body) {
    if (!this.url) {
      throw new Error('Provisioning service is not configured (SUPABASE_PROVISION_URL).');
    }
    // The Edge Function authenticates the caller by the SUPABASE AUTH ACCESS
    // TOKEN (verified server-side), never the per-install desktop app JWT.
    const token = await this.getToken();
    if (!token) {
      const err = new Error('No Supabase access token available for provisioning.');
      err.status = 401;
      throw err;
    }
    const res = await fetch(this.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: getAnonKey(),
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = (data && data.error && data.error.message) || `Provisioning failed (${res.status})`;
      const err = new Error(msg);
      err.status = res.status;
      err.code = data && data.error && data.error.code;
      throw err;
    }
    return data;
  }

  createAgency(token, payload) { return this._call(token, { action: 'create_agency', ...payload }); }
  createSubAgency(token, payload) { return this._call(token, { action: 'create_sub_agency', ...payload }); }
  createCustomer(token, payload) { return this._call(token, { action: 'create_customer', ...payload }); }
  rollback(token, userId) { return this._call(token, { action: 'rollback', userId }); }
}

module.exports = { AccountProvisioningService };
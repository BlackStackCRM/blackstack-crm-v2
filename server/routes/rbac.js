/**
 * AUTH PASSWORD + ACCOUNT CREATION ROUTES — /api/accounts + /api/auth/password
 *
 * CREATION (POST /api/accounts/create) — RESTORED (DA sub-agency/customer
 *   creation workflow). The caller's role and agency scope come from the
 *   verified session claims (never the request body); the child identity is
 *   provisioned through the trusted Supabase Edge Function via
 *   rbac.createChildAccount (see services/rbac.service.js). Creation matrix:
 *     agency          → sub_agency | customer_tenant (under its own agency)
 *     sub_agency      → customer_tenant (under ITSELF only)
 *     customer_tenant → nothing (403)
 *
 * PASSWORD CHANGE (POST /api/auth/password/change)
 *   Verifies the current password in Supabase Auth and writes the new one
 *   THERE (Supabase is the sole credential authority). Clears the local
 *   must_change_password flag atomically.
 */
const express = require('express');
const { body } = require('express-validator');
const { authMiddleware } = require('../middleware/auth');
const { getConn } = require('../utils/db');
const { successResponse } = require('../utils/response');
const { ValidationError, AuthorizationError, NotFoundError } = require('../utils/errors');
const rbac = require('../services/rbac.service');
const { requirePermission } = require('../middleware/rbac');

const router = express.Router();

// FIX (backend authorization parity): the My Hierarchy creation workflow is
// guarded server-side by the same agency_control.* permission codes the UI
// checks. The codes arrive deterministically from the cloud hierarchy role
// (auth/rolePermissions agency baseline), so every authorized Distribution
// Agency Administrator passes without per-agency grants; Sub-Agencies fail
// the subagencies.create check (403) and Customer/Tenants fail both.
const DA_SUBAGENCY_CREATE = 'agency_control.subagencies.create';
const DA_CUSTOMER_MANAGE = 'agency_control.customers.manage';

const db = () => getConn();

// ── POST /api/accounts/create ──────────────────────────────────────────────
router.post('/accounts/create',
  authMiddleware,
  requirePermission((req) => (
    // Role decides which capability code guards this creation attempt; an
    // unknown/forbidden role fails closed on both codes.
    req.body && req.body.role === 'sub_agency' ? DA_SUBAGENCY_CREATE : DA_CUSTOMER_MANAGE
  )),
  [
    body('email').isString().trim().isLength({ max: 254 }).withMessage('Email must be 254 characters or fewer.'),
    body('role').isIn(['sub_agency', 'customer_tenant']).withMessage('Invalid role.'),
    body('password').optional({ values: 'falsy' }).isString().isLength({ min: 10 }).withMessage('Password must be at least 10 characters.'),
    body('displayName').optional({ values: 'falsy' }).isString().trim().isLength({ max: 200 }),
  ],
  async (req, res, next) => {
    try {
      const b = req.body || {};
      // The caller is re-derived from the SIGNED SESSION claims — the same
      // claims authMiddleware verifies against the live Supabase profile on
      // every request. The request body can never claim a role or a parent.
      const caller = {
        role: req.user.hierarchyRole,
        localAgencyId: req.user.agencyId || null,
        localCompanyId: req.user.companyId || null,
        supabaseUserId: req.user.supabaseUserId || req.user.userId,
      };
      const targetRole = b.role;
      const password = b.password || rbac.generatePassword();
      const displayName = (b.displayName || b.display_name || b.full_name || b.fullname
        || String(b.email || '').split('@')[0]).trim();
      // A client-supplied parentAgencyId must equal the caller's own agency
      // (assertCanCreate enforces this); the Edge Function re-verifies anyway.
      const requestedParent = b.parentAgencyId || b.parent_agency_id || null;
      const account = await rbac.createChildAccount(caller, {
        email: b.email,
        password,
        targetRole,
        displayName,
        parentAgencyId: requestedParent,
        legal_name: b.legal_name,
        address: b.address,
        city: b.city,
        state: b.state,
        country: b.country,
        pincode: b.pincode,
      });
      // assertCanCreate already rejects a parent outside the caller's scope;
      // for agency/sub_agency callers the effective parent is their own agency;
      // only a Mother Company caller may pass an explicit parent.
      res.status(201).json(successResponse({
        account: {
          username: account.username,
          email: account.email,
          role: account.role,
          parentAgencyId: account.parentAgencyId,
          supabaseUserId: account.supabaseUserId,
        },
        // one-time password — returned only to the creating parent, never logged
        oneTimePassword: password,
        mustChangePassword: true,
      }, 201));
    } catch (err) { next(err); }
  });

// ── POST /api/auth/password/change ───────────────────────────────────────────
router.post('/auth/password/change',
  authMiddleware,
  [
    body('currentPassword').isString().notEmpty().withMessage('Current password is required.'),
    body('newPassword').isString().isLength({ min: 10 }).withMessage('New password must be at least 10 characters.'),
  ],
  async (req, res, next) => {
    try {
      const dbi = db();
      const b = req.body || {};
      // camelToSnake middleware rewrites currentPassword -> current_password
      // (and newPassword -> new_password); accept both conventions.
      const currentPassword = b.currentPassword || b.current_password;
      const newPassword = b.newPassword || b.new_password;
      // SUPABASE-FIRST: the authenticated cloud identity is authoritative. No
      // local users row is required (anchor-less sessions have no local id).
      const email = String(req.user.email || '').trim().toLowerCase();
      if (!email) throw new NotFoundError('User', req.user.userId);
      if (currentPassword === newPassword) {
        throw new ValidationError('Password change failed.', { newPassword: 'New password must differ from the current password.' });
      }
      // SUPABASE-ONLY password change: verify the current password IN the cloud
      // (signInWithPassword — this also yields the access token the self-update
      // needs) and write the new password THERE. No local hash is computed or
      // stored; `users.password_hash` is not a credential in this architecture.
      const { isConfigured, getSupabaseClient, getSupabaseUrl, getAnonKey, supabaseCreateClient } = require('../config/supabase');
      if (!isConfigured()) {
        throw new Error('Cannot change password: the authentication service is not configured on this machine.');
      }
      const sb = getSupabaseClient();
      const { data: signIn, error: signInErr } = await sb.auth.signInWithPassword({ email, password: currentPassword });
      if (signInErr || !signIn || !signIn.session) {
        throw new AuthorizationError('Current password is incorrect.');
      }
      const { error: updErr } = await sb.auth.updateUser(
        { password: newPassword },
        { token: signIn.session.access_token }
      );
      if (updErr) throw new Error('Cloud password update failed: ' + updErr.message);
      // FIX (first-login deadlock): the flag MUST be cleared under the caller's
      // own authenticated session. The bare getSupabaseClient() has no user
      // JWT attached, so the profiles UPDATE previously failed RLS
      // (profiles_no_update deny-all) with "new row violates row-level
      // security policy", the flag never cleared and the app bounced back to
      // the change-password screen forever. We now re-authenticate AS the user
      // with the NEW password and issue the self-update under that JWT — the
      // profiles_self_update policy (migration 132) permits exactly this
      // must_change_password: true -> false transition on the caller's row.
      // Failure here is NOT swallowed: without a cleared flag the user stays
      // locked out, so the client must see the real error.
      const { data: reauth, error: reauthErr } = await sb.auth.signInWithPassword({ email, password: newPassword });
      if (reauthErr || !reauth || !reauth.session) {
        throw new Error('Password updated but the session could not be refreshed: ' + (reauthErr && reauthErr.message));
      }
      const profileClient = supabaseCreateClient(getSupabaseUrl(), getAnonKey(), {
        global: { headers: { Authorization: 'Bearer ' + reauth.session.access_token } },
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { error: flagErr } = await profileClient
        .from('profiles')
        .update({ must_change_password: false })
        .eq('user_id', reauth.user.id);
      if (flagErr) {
        throw new Error('Password updated but clearing the first-login flag failed: ' + flagErr.message);
      }
      // Legacy local mirror flag clear only when a local row exists.
      if (req.user.supabaseUserId === undefined || req.user.supabaseUserId === null) {
        dbi.run('UPDATE users SET must_change_password = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
          [req.user.userId]);
      }
      res.json(successResponse({ changed: true, mustChangePassword: false }));
    } catch (err) { next(err); }
  });

module.exports = router;
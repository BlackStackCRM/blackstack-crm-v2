/**
 * AUTH PASSWORD ROUTES — /api/auth/password
 *
 * PHASE 1 (old account architecture removal): the account-creation endpoint
 * POST /api/accounts/create has been retired with the old Mother Company /
 * Agency / Sub-Agency / Customer hierarchy. Only the Supabase-backed password
 * change endpoint remains here — it is part of the protected authentication
 * surface (used by the change-password screen).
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

const router = express.Router();

const db = () => getConn();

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
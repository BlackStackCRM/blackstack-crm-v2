const express = require('express');
const { validationResult } = require('express-validator');
const { AuthController } = require('../controllers/auth.controller');
const { authMiddleware } = require('../middleware/auth');
const { errorResponse, successResponse } = require('../utils/response');
const { loginValidation, changePasswordValidation } = require('../validators/auth.validator');

const router = express.Router();
const controller = new AuthController();

const requireAuth = (req, res, next) => {
  Promise.resolve(authMiddleware(req, res, next)).catch(next);
};

const handleValidation = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json(errorResponse('VALIDATION_ERROR', errors.array().map(e => e.msg).join('; ')));
  }
  next();
};

router.post('/login', loginValidation, handleValidation, controller.login.bind(controller));
router.post('/logout', requireAuth, controller.logout.bind(controller));
router.get('/profile', requireAuth, controller.getProfile.bind(controller));
// Compatibility alias for clients that refer to the current identity as /me.
router.get('/me', requireAuth, controller.getProfile.bind(controller));
router.put('/profile', requireAuth, controller.updateProfile.bind(controller));
router.put('/profile/password', requireAuth, changePasswordValidation, handleValidation, controller.changePassword.bind(controller));

// SETUP/REGISTRATION ENDPOINTS RETIRED (customer-facing).
//
// Customer accounts are provisioned centrally by the Agency through Supabase;
// after a Supabase-authenticated login the account and its company are synced
// down into the local SQLite database automatically. A customer must never be
// able to create the first user, register a company or activate a licence on
// their own machine, so these endpoints are disabled at the router:
//
//   GET  /api/auth/setup-status        -> always mode 'login'
//   POST /api/auth/setup/first-user    -> 403 SETUP_DISABLED
//
// The setup-status probe stays (login.js polls it on page load; a 404 would
// disable the login form entirely), but it now reports that the login screen
// is always the entry point.
router.get('/setup-status', (req, res) => {
  res.json(successResponse({ mode: 'login', userCount: -1, setupDisabled: true }));
});

router.post('/setup/first-user', (req, res) => {
  res.status(403).json(errorResponse(
    'SETUP_DISABLED',
    'Local account registration is disabled. Your account is created by the Agency — please sign in with the credentials you were provided.'
  ));
});

// SUPABASE-FIRST PASSWORD RECOVERY.
//
// Sends the Supabase Auth reset email. The link opens Supabase's hosted reset
// page (or the app's deep link if configured); setting the new password happens
// in Supabase Auth, and the next login syncs the credential into the local
// cache. Always responds with success:true regardless of whether the address
// exists, so the endpoint cannot be used to enumerate accounts.
router.post('/recover', async (req, res) => {
  const email = String((req.body && req.body.email) || '').trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return res.status(400).json(errorResponse('VALIDATION', 'A valid email address is required.'));
  }
  try {
    const { isConfigured, getSupabaseClient } = require('../config/supabase');
    if (!isConfigured()) {
      return res.status(503).json(errorResponse('CLOUD_UNCONFIGURED', 'Password recovery is unavailable: cloud authentication is not configured on this machine.'));
    }
    const sb = getSupabaseClient();
    const redirectTo = process.env.SUPABASE_RESET_REDIRECT_URL || undefined;
    const { error } = await sb.auth.resetPasswordForEmail(email, redirectTo ? { redirectTo } : {});
    if (error) {
      console.warn('[auth] recovery email failed:', error.message);
      return res.status(502).json(errorResponse('CLOUD_ERROR', 'Could not send the recovery email. Please try again shortly.'));
    }
    return res.json(successResponse({ sent: true }));
  } catch (e) {
    console.warn('[auth] recovery endpoint threw:', e.message);
    return res.status(502).json(errorResponse('CLOUD_ERROR', 'Could not send the recovery email. Please try again shortly.'));
  }
});

module.exports = router;

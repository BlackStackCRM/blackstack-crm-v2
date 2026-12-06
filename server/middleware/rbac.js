const { Authorizer } = require('../auth/authorizer');
const { AuthorizationError } = require('../utils/errors');
const { resolveCallerCloud } = require('../services/rbac.service');
const { getUserAccessToken } = require('../auth/userTokenProvider');
const { decodeUnsafe } = require('../auth/cloudSession');
const { getSupabaseUrl, getAnonKey, supabaseCreateClient } = require('../config/supabase');

function requirePermission(permissionCode) {
  return async (req, res, next) => {
    if (!req.user) {
      throw new AuthorizationError('Authentication required');
    }

    // Hierarchy permissions are role boundaries, not ordinary grants. Do not
    // let '*' or stale role_permissions rows restore forbidden controls.
    // PHASE 1 (old account architecture removal): the agency_control.* branch
    // has been retired with the old hierarchy. The users.*/settings.manage
    // administrative boundary below is preserved.
    if (permissionCode.startsWith('users.') || permissionCode === 'settings.manage') {
      let caller = null;
      
      // Cloud-based resolution only (uses Supabase RLS) — no local fallback
      if (req.user.hierarchyRole !== undefined && req.user.hierarchyRole !== null) {
        try {
          caller = await resolveCallerCloud({
            getUserAccessToken,
            createAuthedClient: (t) => supabaseCreateClient(getSupabaseUrl(), getAnonKey(), {
              global: { headers: { Authorization: `Bearer ${t}` } },
              auth: { persistSession: false, autoRefreshToken: false },
            }),
            decodeToken: decodeUnsafe,
            timeoutMs: 5000,
            log: console,
          });
        } catch (e) {
          console.warn('[rbac] cloud caller resolution failed:', e.message);
        }
      }
      
      if (!caller) {
        throw new AuthorizationError('Supabase authorization unavailable');
      }
      
      const allowedRoles = permissionCode === 'settings.manage'
        ? ['platform', 'agency', 'customer_tenant']
        : ['platform', 'agency'];
      if (!caller || !allowedRoles.includes(caller.role)) {
        throw new AuthorizationError('This administrative feature is not available for your role');
      }
    }

    Authorizer.assertPermission(req.user, permissionCode);
    next();
  };
}

function optionalAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const { SessionManager } = require('../auth/session');
    const token = authHeader.split(' ')[1];
    const session = SessionManager.verifyToken(token);
    if (session) {
      req.user = session;
    }
  }
  next();
}

module.exports = { requirePermission, optionalAuth };

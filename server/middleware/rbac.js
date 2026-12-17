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
      // PHASE 2 FIX (Users page 301s hang): the previous implementation called
      // resolveCallerCloud() here — the FULL wallet-scope chain (profile +
      // visible_agency_ids + visible_company_ids + per-company N+1 reads).
      // For an agency user whose readable company set resolves through the
      // shared 'default' company this chain could take minutes, which made
      // GET /api/users never respond inside the client's 30s timeout. The role
      // boundary check only needs the CALLER'S ROLE, which is already proven:
      // the JWT hierarchyRole claim was verified against the live Supabase
      // profile by authMiddleware on EVERY request (assertUserStillValid +
      // refreshSessionAuthorization run before this middleware). Re-deriving
      // it from the token claim is therefore NOT a privilege escalation — the
      // claim cannot be present without having passed the cloud check.
      const allowedRoles = permissionCode === 'settings.manage'
        ? ['platform', 'agency', 'customer_tenant']
        : ['platform', 'agency'];
      const callerRole = req.user.hierarchyRole;
      if (!callerRole || !allowedRoles.includes(callerRole)) {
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

const { getUserAccessToken } = require('../auth/userTokenProvider');
const { getSupabaseUrl, getAnonKey, supabaseCreateClient } = require('../config/supabase');

const BYPASS_PREFIXES = ['/auth/', '/wallet/'];

// Issue 1 fix: a newly created Distribution Agency has no ACTIVE subscription
// row yet — it cannot pay before it can log in and see the dashboard. The
// dashboard summary endpoint stays readable while blocked so the agency can at
// least load the dashboard and reach the wallet/recharge UI.
const BLOCKED_READ_ALLOWED = ['/dashboard', '/dashboard/summary', '/dashboard/metrics'];

function diagnosticLoggingEnabled() {
  return String(process.env.SUBSCRIPTION_DEBUG || '').trim() !== '';
}

function isSubscriptionBypassPath(pathname = '') {
  const path = String(pathname).split('?')[0];
  return path === '/auth' || path === '/wallet'
    || path === '/payments/webhook' || path.startsWith('/payments/webhook/')
    || BYPASS_PREFIXES.some((prefix) => path.startsWith(prefix));
}

function defaultGetSupabaseClient() {
  // Returns the RLS-scoped client for the caller's own token, or null when
  // unavailable (fail closed).
  return (async () => {
    const token = await getUserAccessToken();
    if (!token) return null;
    const url = getSupabaseUrl();
    const key = getAnonKey();
    if (!url || !key) return null;
    return supabaseCreateClient(url, key, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
  })();
}

function createCheckSubscriptionStatus(getClient = defaultGetSupabaseClient) {
  return async function checkSubscriptionStatus(req, res, next) {
    try {
      const role = req.user && req.user.hierarchyRole;
      if (role === 'platform') return next();

      const companyId = req.user && (req.user.companyId || req.user.company_id);
      if (!role || !companyId) {
        return res.status(403).json({
          error: 'SUBSCRIPTION_INACTIVE', reason: 'NONE',
          message: 'Your subscription is not active. Please recharge your wallet immediately to continue using the software.',
        });
      }

      const client = await getClient();
      if (!client) {
        return res.status(403).json({
          error: 'SUBSCRIPTION_INACTIVE', reason: 'NONE',
          message: 'Your subscription is not active. Please recharge your wallet immediately to continue using the software.',
        });
      }

      const { data: latest, error } = await client
        .from('subscriptions')
        .select('status, end_date, expires_at')
        .eq('company_id', companyId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) {
        console.error('[subscription] Supabase query error:', error.message);
        return res.status(403).json({
          error: 'SUBSCRIPTION_INACTIVE', reason: 'NONE',
          message: 'Your subscription is not active. Please recharge your wallet immediately to continue using the software.',
        });
      }

      const endDate = latest ? (latest.end_date || latest.expires_at) : null;
      const now = new Date();
      const active = latest && String(latest.status).toUpperCase() === 'ACTIVE'
        && endDate
        && new Date(endDate) >= now;
      if (active) return next();

      const expired = latest && (String(latest.status).toUpperCase() === 'EXPIRED'
        || (endDate && new Date(endDate) < now));

      if (req.method === 'GET' && BLOCKED_READ_ALLOWED.includes(req.path)) {
        if (diagnosticLoggingEnabled()) {
          console.warn('[subscription] blocked company allowed through for dashboard:', {
            companyId, reason: expired ? 'EXPIRED' : 'NONE', path: req.path,
          });
        }
        return next();
      }

      if (diagnosticLoggingEnabled()) {
        console.warn('[subscription] blocking request with SUBSCRIPTION_INACTIVE:', {
          companyId,
          method: req.method,
          path: req.path,
          reason: expired ? 'EXPIRED' : 'NONE',
          latestStatus: latest ? latest.status : null,
          latestEndDate: endDate,
        });
      }
      return res.status(403).json({
        error: 'SUBSCRIPTION_INACTIVE',
        reason: expired ? 'EXPIRED' : 'NONE',
        message: 'Your subscription is not active. Please recharge your wallet immediately to continue using the software.',
      });
    } catch (error) {
      return next(error);
    }
  };
}

const checkSubscriptionStatus = createCheckSubscriptionStatus();
module.exports = { checkSubscriptionStatus, createCheckSubscriptionStatus, isSubscriptionBypassPath };
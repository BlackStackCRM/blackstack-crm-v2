const express = require('express');
const { authMiddleware } = require('../middleware/auth');
const { getConn } = require('../utils/db');
const { successResponse } = require('../utils/response');
const { WalletSubscriptionService } = require('../services/walletSubscription.service');
const { requirePlatform, MOTHER_COMPANY_PERMISSIONS: P } = require('../middleware/motherCompany');
const { snakeToCamel } = require('../utils/caseConverter');
const { readWalletScope } = require('../auth/cloudWalletScope');

const router = express.Router();
router.use((req, res, next) => {
  Promise.resolve(authMiddleware(req, res, next)).catch(next);
});
// Phase 1N-A: attach the Supabase-backed wallet scope for non-platform accounts.
// Mother Company / platform keeps claim-based role checks (no scope required) and
// fails closed for wallet listing until migration 108 is deployed.
router.use(async (req, res, next) => {
  try {
    const role = req.user && req.user.hierarchyRole;
    if (role === 'platform') { req.user.walletScope = null; return next(); }
    const { getUserAccessToken } = require('../auth/userTokenProvider');
    const { decodeUnsafe } = require('../auth/cloudSession');
    const { getSupabaseUrl, getAnonKey, supabaseCreateClient } = require('../config/supabase');
    const scope = await readWalletScope({
      claimRole: role,
      getUserAccessToken,
      createAuthedClient: (t) => supabaseCreateClient(getSupabaseUrl(), getAnonKey(), {
        global: { headers: { Authorization: `Bearer ${t}` } },
        auth: { persistSession: false, autoRefreshToken: false },
      }),
      decodeToken: decodeUnsafe,
    });
    if (!scope || !scope.ok) return res.status(403).json({ error: 'WALLET_SCOPE_UNAVAILABLE', reason: scope && scope.reason });
    req.user.walletScope = scope;
    next();
  } catch (e) { next(e); }
});
const service = () => new WalletSubscriptionService(getConn());

const platformGuard = (permission) => (req,res,next) => {
  try {
    const caller=service().caller(req.user);
    if (caller.role === 'platform') return requirePlatform(permission)(req,res,next);
    return next();
  } catch (e) { next(e); }
};
router.get('/', platformGuard(P.WALLETS_VIEW), (req,res,next) => {
  try { res.json(successResponse(service().listWallets(req.user))); } catch (e) { next(e); }
});
router.get('/subscription', (req,res,next) => {
  try { res.json(successResponse(service().ownSubscription(req.user))); } catch (e) { next(e); }
});
router.get('/subscription/plans', (req,res,next) => {
  try { res.json(successResponse({ plans: service().ownPlans(req.user) })); } catch (e) { next(e); }
});
router.post('/subscription/plans', platformGuard(P.SUBSCRIPTIONS_MANAGE), (req,res,next) => {
  try {
    const body = snakeToCamel(req.body || {});
    res.status(201).json(successResponse(service().createPlan(req.user, body)));
  } catch (e) { next(e); }
});
router.post('/subscription/pending', (req,res,next) => {
  try {
    const body = snakeToCamel(req.body || {});
    res.status(201).json(successResponse(service().createOwnPendingSubscription(req.user, body.planId)));
  } catch (e) { next(e); }
});
router.post('/subscription/pending/:companyId', platformGuard(P.SUBSCRIPTIONS_MANAGE), (req,res,next) => {
  try {
    const body = snakeToCamel(req.body || {});
    res.status(201).json(successResponse(service().assignSubscription(req.user, req.params.companyId, body)));
  } catch (e) { next(e); }
});
router.get('/:companyId', platformGuard(P.WALLETS_VIEW), (req,res,next) => {
  try { res.json(successResponse(service().walletDetails(req.user,req.params.companyId))); } catch (e) { next(e); }
});
router.post('/credit', platformGuard(P.WALLETS_CREDIT), (req,res,next) => {
  try {
    const body=snakeToCamel(req.body);
    const result=service().credit(req.user,body.companyId,body.amount,req.get('Idempotency-Key'),body.description);
    res.status(201).json(successResponse(result));
  } catch (e) { next(e); }
});
router.post('/subscription/pay', (req,res,next) => {
  try { res.json(successResponse(service().payOwnSubscription(req.user))); } catch (e) { next(e); }
});

module.exports = router;

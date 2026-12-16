const express = require('express');
const { authMiddleware } = require('../middleware/auth');
const { requirePlatform, MOTHER_COMPANY_PERMISSIONS: P } = require('../middleware/motherCompany');
const { successResponse } = require('../utils/response');
const { WalletSubscriptionService } = require('../services/walletSubscription.service');
const { snakeToCamel } = require('../utils/caseConverter');

const router = express.Router();
router.use(authMiddleware);
router.use(requirePlatform(P.SUBSCRIPTIONS_MANAGE));
const service = () => new WalletSubscriptionService();

router.get('/', async (req,res,next) => {
  try {
    const svc = service();
    const [subs, plans] = await Promise.all([svc.subscriptions(), svc.plans()]);
    const client = await svc._getClient();
    const { data: renewals } = await client
      .from('subscription_renewal_attempts')
      .select('*, companies(name)')
      .order('attempted_at', { ascending: false })
      .limit(500);
    const renewalRows = (renewals || []).map((r) => ({ ...r, account_name: r.companies?.name || r.company_id }));
    res.json(successResponse({ subscriptions: subs, plans: plans, renewals: renewalRows }));
  } catch(e) { next(e); }
});
router.get('/:id', async (req,res,next) => {
  try { res.json(successResponse(await service().subscriptionDetails(req.user,req.params.id))); } catch(e) { next(e); }
});
router.patch('/:id/expiry', async (req,res,next) => {
  try { res.json(successResponse(await service().manuallyExtendSubscription(req.user,req.params.id,snakeToCamel(req.body)))); } catch(e) { next(e); }
});
router.patch('/:id/status', async (req,res,next) => {
  try { res.json(successResponse(await service().manuallyChangeSubscriptionStatus(req.user,req.params.id,snakeToCamel(req.body).status))); } catch(e) { next(e); }
});
router.delete('/:id', async (req,res,next) => {
  try { res.json(successResponse(await service().deleteSubscription(req.user,req.params.id))); } catch(e) { next(e); }
});
router.post('/plans', async (req,res,next) => {
  try { res.status(201).json(successResponse(await service().createPlan(req.user,snakeToCamel(req.body)))); } catch(e) { next(e); }
});
router.patch('/plans/:id', async (req,res,next) => {
  try { res.json(successResponse(await service().updatePlan(req.user,req.params.id,snakeToCamel(req.body)))); } catch(e) { next(e); }
});
router.post('/:companyId/assign', async (req,res,next) => {
  try { res.status(201).json(successResponse(await service().assignSubscription(req.user,req.params.companyId,snakeToCamel(req.body)))); } catch(e) { next(e); }
});
router.patch('/:id', async (req,res,next) => {
  try { res.json(successResponse(await service().updateSubscription(req.user,req.params.id,snakeToCamel(req.body)))); } catch(e) { next(e); }
});

module.exports = router;

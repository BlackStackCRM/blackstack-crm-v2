/**
 * PROVISIONING ROUTES — /api/provision
 *
 * Supabase-first account creation for the four hierarchy levels. Every route is
 * behind authMiddleware (cloud identity + active status + hierarchy/permission
 * claims). Privileged Auth Admin creation happens in the trusted Edge Function;
 * this desktop layer only forwards the caller's app JWT.
 */
const express = require('express');
const { authMiddleware } = require('../middleware/auth');
const { successResponse } = require('../utils/response');
const { AccountProvisioningService } = require('../services/accountProvisioning.service');

const router = express.Router();
const service = new AccountProvisioningService();

function tokenOf(req) {
  return (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
}

router.post('/agency', authMiddleware, async (req, res, next) => {
  try { res.status(201).json(successResponse(await service.createAgency(tokenOf(req), req.body || {}), 201)); }
  catch (err) { next(err); }
});

router.post('/sub-agency', authMiddleware, async (req, res, next) => {
  try { res.status(201).json(successResponse(await service.createSubAgency(tokenOf(req), req.body || {}), 201)); }
  catch (err) { next(err); }
});

router.post('/customer', authMiddleware, async (req, res, next) => {
  try { res.status(201).json(successResponse(await service.createCustomer(tokenOf(req), req.body || {}), 201)); }
  catch (err) { next(err); }
});

module.exports = router;
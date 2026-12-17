const express = require('express');
const { AIController } = require('../controllers/ai.controller');
const { authMiddleware } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');

const router = express.Router();
const controller = new AIController();

// PHASE 5 P1 (audit finding): these endpoints previously required only
// authentication. Recommendation payloads expose lead/deal records, so they
// now enforce the same view permissions as their source modules. The
// action-center aggregate is gated on ANY of the underlying view permissions.
router.get('/leads/:id/recommendations', authMiddleware, requirePermission('leads.view'), controller.getLeadRecommendations.bind(controller));
router.get('/deals/:id/recommendations', authMiddleware, requirePermission('deals.view'), controller.getDealRecommendations.bind(controller));
router.get('/action-center', authMiddleware, requirePermission('leads.view'), controller.getActionCenter.bind(controller));

module.exports = router;

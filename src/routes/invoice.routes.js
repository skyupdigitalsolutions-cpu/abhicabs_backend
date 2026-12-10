'use strict';

/**
 * src/routes/invoice.routes.js   — Day 8
 *   -> /api/v1/admin/invoices
 *
 * Read-only. Invoices are generated automatically when a booking completes
 * (see billing.service via lifecycle.completeTrip); there is no manual create.
 */

const express = require('express');

const ctrl = require('../controllers/invoice.controller');
const { validate } = require('../middlewares/validate');
const { requireAuth, requirePermission } = require('../middlewares/auth');
const s = require('../validators/payment.schemas');

const router = express.Router();

router.use(requireAuth);

/*
 * The LIST, and it must be declared before '/:id'.
 *
 * Express matches in order. Registered after, a request for '/' would still
 * work, but any future static segment added below /:id would be swallowed by
 * the uuid param — the same trap the /booking routes above avoid.
 */
router.get(
  '/',
  requirePermission('PAYMENT_VIEW'),
  validate({ query: s.listInvoicesQuerySchema }),
  ctrl.list
);

// Static segments before /:id so they are not captured as a uuid.
router.get(
  '/booking/:bookingId/ledger',
  requirePermission('PAYMENT_VIEW'),
  validate({ params: s.bookingIdParamSchema }),
  ctrl.ledgerForBooking
);

/**
 * POST /admin/invoices/booking/:bookingId/generate
 * Issues the tax invoice for a COMPLETED trip if completion did not already
 * (it normally does). Returns the existing invoice when there is one — never
 * a second number for the same booking. Refused before completion: the final
 * fare is only known once the trip has run.
 */
router.post(
  '/booking/:bookingId/generate',
  requirePermission('PAYMENT_MANAGE'),
  validate({ params: s.bookingIdParamSchema }),
  ctrl.generateForBooking
);

router.get(
  '/booking/:bookingId',
  requirePermission('PAYMENT_VIEW'),
  validate({ params: s.bookingIdParamSchema }),
  ctrl.getForBooking
);

router.get(
  '/:id',
  requirePermission('PAYMENT_VIEW'),
  validate({ params: s.idParamSchema }),
  ctrl.getOne
);

module.exports = router;
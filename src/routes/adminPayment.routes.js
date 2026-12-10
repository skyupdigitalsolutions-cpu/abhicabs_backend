'use strict';

/**
 * src/routes/adminPayment.routes.js   ->  /api/v1/admin/payments
 *
 * Business-wide payments listing, and the instruments an admin uses to ask a
 * customer for money outside the rider app.
 */

const express = require('express');

const ctrl = require('../controllers/adminPayment.controller');
const { validate } = require('../middlewares/validate');
const { requireAuth, requirePermission } = require('../middlewares/auth');
const { idempotent } = require('../middlewares/idempotency');
const s = require('../validators/adminPayment.schemas');

const router = express.Router();

router.use(requireAuth);

router.get(
  '/',
  requirePermission('PAYMENT_VIEW'),
  validate({ query: s.listPaymentsQuerySchema }),
  ctrl.list
);

/* ------------------------------------------------------------------ *
 * Collecting money without the rider app
 *
 * PAYMENT_MANAGE, not PAYMENT_VIEW. Creating a payment link is asking a real
 * customer for real money and sending them a message about it — a materially
 * different act from reading the payments list, and one that should not come
 * free with a read-only role.
 *
 * Every creating route is idempotency-keyed. Without it a double-clicked
 * "Create link" sends the customer two messages with two payable links, and
 * the second one survives after the first is paid. The in-service reuse check
 * catches most of that; the key catches the concurrent case it cannot.
 *
 * ROUTE ORDER: the literal paths are declared before the ':id' ones. Express
 * matches in declaration order, and '/links' would otherwise be swallowed by
 * nothing today but by the first ':id' route somebody adds tomorrow.
 * ------------------------------------------------------------------ */

/* ---- No booking required ---- */

/**
 * POST /admin/payments/links
 *
 * The booking is frequently the LAST thing to exist: a customer calls, agrees
 * a fare, and pays the advance before anyone has entered a trip. This takes
 * the amount and the payer directly, stores the payment with a null bookingId,
 * and captures through exactly the same webhook path as everything else.
 */
router.post(
  '/links',
  requirePermission('PAYMENT_MANAGE'),
  idempotent('POST /admin/payments/links'),
  validate({ body: s.createStandaloneLinkSchema }),
  ctrl.createStandaloneLink
);

/** POST /admin/payments/qr — the same, as a fixed-amount UPI QR. */
router.post(
  '/qr',
  requirePermission('PAYMENT_MANAGE'),
  idempotent('POST /admin/payments/qr'),
  validate({ body: s.createStandaloneQrSchema }),
  ctrl.createStandaloneQr
);

/**
 * GET /admin/payments/collections
 *
 * Every link and QR, with a booking or without. Read-only, so the lighter
 * permission is right. `scope=standalone` is the important filter: those rows
 * are reachable from nowhere else in the panel, because they have no booking
 * screen to live on.
 */
router.get(
  '/collections',
  requirePermission('PAYMENT_VIEW'),
  validate({ query: s.listCollectionsQuerySchema }),
  ctrl.listAllCollections
);

/* ---- Against an existing booking ---- */

router.post(
  '/bookings/:bookingId/link',
  requirePermission('PAYMENT_MANAGE'),
  idempotent('POST /admin/payments/bookings/:bookingId/link'),
  validate({ params: s.bookingIdParamSchema, body: s.createLinkSchema }),
  ctrl.createLink
);

router.post(
  '/bookings/:bookingId/qr',
  requirePermission('PAYMENT_MANAGE'),
  idempotent('POST /admin/payments/bookings/:bookingId/qr'),
  validate({ params: s.bookingIdParamSchema, body: s.createQrSchema }),
  ctrl.createQr
);

/**
 * POST /admin/payments/bookings/:bookingId/manual
 * Money taken directly (cash, UPI, bank transfer, card) — partial or full.
 * Idempotent on the Idempotency-Key header, so a double click records once.
 */
router.post(
  '/bookings/:bookingId/manual',
  requirePermission('PAYMENT_MANAGE'),
  idempotent('POST /admin/payments/bookings/:bookingId/manual'),
  validate({ params: s.bookingIdParamSchema, body: s.manualPaymentSchema }),
  ctrl.recordManual
);

/** GET /admin/payments/bookings/:bookingId/payments — the booking's payment history. */
router.get(
  '/bookings/:bookingId/payments',
  requirePermission('PAYMENT_VIEW'),
  validate({ params: s.bookingIdParamSchema }),
  ctrl.listBookingPayments
);

/** Read-only, so the lighter permission is right here. */
router.get(
  '/bookings/:bookingId/collections',
  requirePermission('PAYMENT_VIEW'),
  validate({ params: s.bookingIdParamSchema }),
  ctrl.listCollections
);

/* ---- Cash handovers ---- */

/**
 * GET /admin/payments/cash-handovers
 *
 * Every captured CASH payment (purpose != REFUND), enriched with the booking
 * and reconciliation status. The admin cash-handover tab reads this instead
 * of assembling it from three separate endpoints.
 */
router.get(
  '/cash-handovers',
  requirePermission('PAYMENT_VIEW'),
  validate({ query: s.listPaymentsQuerySchema }),
  ctrl.listCashHandovers
);

/**
 * POST /admin/payments/:id/reconcile
 *
 * Confirm that cash collected by a driver has been handed over to the office.
 * Records who confirmed and when, with an optional note. Idempotent: a
 * second call on an already-reconciled payment returns the existing record
 * without error.
 */
router.post(
  '/:id/reconcile',
  requirePermission('PAYMENT_MANAGE'),
  idempotent('POST /admin/payments/:id/reconcile'),
  validate({ params: s.paymentIdParamSchema, body: s.reconcileSchema }),
  ctrl.reconcileCash
);

/* ---- Refunds ---- */

/**
 * POST /admin/payments/refunds
 *
 * Issue a refund against a booking's captured payments. The amount is capped
 * at (totalCaptured - alreadyRefunded) and a REFUND-purpose payment record
 * is created. If a payment gateway is configured, the refund is initiated
 * there; otherwise it is recorded as a manual refund for offline processing.
 */
router.post(
  '/refunds',
  requirePermission('PAYMENT_REFUND'),
  idempotent('POST /admin/payments/refunds'),
  validate({ body: s.createRefundSchema }),
  ctrl.createRefund
);

/* ---- Acting on one instrument ---- */

/**
 * POST /admin/payments/:id/whatsapp
 *
 * Distinct from /resend, which asks RAZORPAY to deliver the link again over
 * SMS or email. This one goes out from us: through our own bot when it is
 * configured, otherwise as a wa.me deep link the admin taps to send from
 * their own WhatsApp.
 *
 * PAYMENT_MANAGE even though it creates nothing, because it puts a message on
 * a customer's phone. Idempotency-keyed for the same reason the creates are:
 * a double click must not send the same person the same link twice.
 */
router.post(
  '/:id/whatsapp',
  requirePermission('PAYMENT_MANAGE'),
  idempotent('POST /admin/payments/:id/whatsapp'),
  validate({ params: s.paymentIdParamSchema, body: s.whatsappShareSchema }),
  ctrl.shareOnWhatsApp
);

router.post(
  '/:id/cancel',
  requirePermission('PAYMENT_MANAGE'),
  validate({ params: s.paymentIdParamSchema }),
  ctrl.cancelCollection
);

router.post(
  '/:id/resend',
  requirePermission('PAYMENT_MANAGE'),
  idempotent('POST /admin/payments/:id/resend'),
  validate({ params: s.paymentIdParamSchema, body: s.resendSchema }),
  ctrl.resendLink
);

module.exports = router;
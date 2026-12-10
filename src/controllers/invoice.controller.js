'use strict';

/**
 * src/controllers/invoice.controller.js   — Day 8
 */

const fs = require('fs');
const path = require('path');

const billing = require('../services/billing.service');
const bookingService = require('../services/booking.service');
const { prisma } = require('../config/prisma');
const { asyncHandler, ApiError } = require('../utils/helpers');
const { buildInvoiceHtml } = require('../services/invoiceTemplate');
const {
  buildPaymentReceiptHtml,
  receiptNumber,
} = require('../services/paymentReceiptTemplate');
const gstService = require('../services/gst.service');
const env = require('../config/env');

/**
 * The AbhiCabs logo as a data: URI, for DOWNLOADED documents (website, ERP,
 * rider app). Embedded so the real logo always prints — offline, and whether
 * or not LOGO_URL / PUBLIC_API_URL is set on the server (without them the
 * documents fell back to a text wordmark). Read once, then cached.
 *
 * `undefined` means "not tried yet"; `null` means "tried and there is no
 * logo", which is a real answer and must be cached too, or every request
 * re-reads a file that is not there.
 */
let LOGO_DATA_URI;
function logoDataUri() {
  if (LOGO_DATA_URI !== undefined) return LOGO_DATA_URI;
  try {
    const file = path.join(__dirname, '..', 'assets', 'abhicabs-logo.png');
    LOGO_DATA_URI = `data:image/png;base64,${fs.readFileSync(file).toString('base64')}`;
  } catch (err) {
    // Not fatal — brandMark falls back to LOGO_URL, then to a text wordmark.
    // Logged once (this runs once) so a missing asset is not invisible.
    console.warn('[documents] logo asset unreadable, using fallback:', err?.message);
    LOGO_DATA_URI = null;
  }
  return LOGO_DATA_URI;
}

/* ---------------- admin ---------------- */

/**
 * GET /admin/invoices — the paginated list the admin Invoices screen reads.
 *
 * Kept in the same envelope as the other admin lists so the ERP's shared
 * unwrap helper needs no special case.
 */
exports.list = asyncHandler(async (req, res) => {
  const data = await billing.listInvoices(req.validatedQuery || req.query || {});
  res.json({ success: true, data });
});

exports.getOne = asyncHandler(async (req, res) => {
  const invoice = await billing.getInvoice(req.params.id);
  res.json({ success: true, data: { invoice } });
});

exports.getForBooking = asyncHandler(async (req, res) => {
  const invoice = await billing.getInvoiceForBooking(req.params.bookingId);
  res.json({ success: true, data: { invoice } });
});

/**
 * POST /admin/invoices/booking/:bookingId/generate — the ERP's "Generate
 * Invoice" on a COMPLETED trip that has none (completion normally issues it).
 * finaliseBooking returns the existing invoice if there is one, so this can
 * never issue a second number for the same booking.
 */
exports.generateForBooking = asyncHandler(async (req, res) => {
  const booking = await prisma.booking.findUnique({
    where: { id: req.params.bookingId },
    select: { id: true, status: true, bookingNumber: true },
  });
  if (!booking) throw ApiError.notFound('Booking not found');
  if (booking.status !== 'COMPLETED') {
    throw ApiError.conflict(
      'The invoice can be generated once the trip is completed. Until then, download the ticket or the payment receipt.',
      'NOT_COMPLETED'
    );
  }
  const meta = { ip: req.ip, userAgent: req.get('user-agent') || null, source: 'admin' };
  const result = await prisma.$transaction((tx) => billing.finaliseBooking(tx, booking.id, req.user, meta));
  res.status(result.reused ? 200 : 201).json({
    success: true,
    message: result.reused
      ? `Invoice ${result.invoice.invoiceNumber} already exists for ${booking.bookingNumber}`
      : `Invoice ${result.invoice.invoiceNumber} generated for ${booking.bookingNumber}`,
    data: { invoice: result.invoice, reused: result.reused },
  });
});

exports.ledgerForBooking = asyncHandler(async (req, res) => {
  const [ledger, balance] = await Promise.all([
    billing.listLedgerForBooking(req.params.bookingId),
    billing.deriveBookingBalance(req.params.bookingId),
  ]);
  res.json({ success: true, data: { ledger, balance } });
});

/* ---------------- customer ---------------- */

/**
 * A customer's own invoice for one of their bookings. Ownership is enforced by
 * loading the booking through the service first — findById throws if the
 * caller is not the owner (or an admin) — so a customer cannot read someone
 * else's invoice by guessing a booking id.
 */
exports.myInvoice = asyncHandler(async (req, res) => {
  await bookingService.findById(req.params.id, req.user); // ownership gate
  const invoice = await billing.getInvoiceForBooking(req.params.id);
  res.json({ success: true, data: { invoice } });
});

/**
 * The invoice as rendered HTML, for the app to turn into a PDF.
 *
 * Returned as a JSON string rather than as text/html on purpose: the app is
 * fetching markup to feed to expo-print, not navigating to a page, and every
 * other endpoint it calls speaks the same envelope. A raw HTML response would
 * need special-casing in the API client for one route.
 *
 * The SAME template the invoice email uses. That is the point of this
 * endpoint — a rider who downloads the invoice and a finance team reading the
 * emailed copy must be looking at identical documents, and two renderers would
 * drift the first time either was touched.
 */
exports.myInvoiceHtml = asyncHandler(async (req, res) => {
  const booking = await bookingService.findById(req.params.id, req.user);
  const invoice = await billing.getInvoiceForBooking(req.params.id);

  if (!invoice) {
    throw ApiError.notFound('This trip has no invoice yet', 'NO_INVOICE');
  }

  // Seller details come from the INVOICE's own snapshot first. An invoice must
  // render as it was issued, even if the registration has changed since.
  const gstConfig = await gstService.resolveConfig(invoice.placeOfSupply).catch(() => null);

  const html = buildInvoiceHtml({
    invoice,
    booking,
    customer: booking.customer?.user ?? null,
    seller: {
      logoSrc: logoDataUri(),
      address: invoice.sellerAddress || gstConfig?.address || null,
      gstin: invoice.sellerGstin || gstConfig?.gstin || null,
      // Printed in the Company Details column. The invoice snapshot has no
      // phone column, so this is the live config only — an older invoice
      // re-rendered today shows today's number, which is the one a rider
      // should call anyway.
      legalName: invoice.sellerLegalName || gstConfig?.legalName || null,
      phone: env.company?.phone || null,
      phoneAlt: env.company?.phoneAlt || null,
      supportEmail: env.company?.supportEmail || env.mail?.replyTo || 'support@abhicabs.in',
      website: env.company?.website || null,
    },
  });

  res.json({
    success: true,
    data: {
      html,
      // So the app can name the file without parsing the markup.
      fileName: `AbhiCabs-${String(invoice.invoiceNumber).replace(/\//g, '-')}.pdf`,
      invoiceNumber: invoice.invoiceNumber,
    },
  });
});
/**
 * GET /bookings/:id/confirmation/html
 *
 * The BOOKING CONFIRMATION as HTML, for the app to render to a PDF — the
 * sibling of myInvoiceHtml above.
 *
 * ---------------------------------------------------------------------------
 * WHY A SECOND DOCUMENT
 * ---------------------------------------------------------------------------
 * An invoice only exists once the trip COMPLETES (lifecycle.completeTrip ->
 * billing.finaliseBooking). Between booking and drop-off there is nothing for
 * a rider to download, which is precisely the window in which they need
 * something to show: a hotel, an employer's travel desk, a security gate at
 * the pickup. The confirmation covers it.
 *
 * Available from the moment the booking exists and for the whole life of it,
 * including after completion — a rider who wants the originally quoted fare
 * after an invoice has superseded it should still be able to get it.
 *
 * Same template as the emailed confirmation, for the same reason the invoice
 * route shares its own: one renderer, so the copy in the inbox and the copy on
 * the phone cannot drift.
 */
exports.myConfirmationHtml = asyncHandler(async (req, res) => {
  // Ownership gate. findById throws for a booking the caller does not own.
  const booking = await bookingService.findById(req.params.id, req.user);

  const { buildBookingConfirmationHtml } = require('../services/bookingConfirmationTemplate');

  const html = buildBookingConfirmationHtml({
    booking,
    name: booking.customer?.user?.name || booking.guestName || null,
    /*
     * Only the fields that differ from the template's own defaults are passed.
     * `seller` is merged OVER them, so a null here would blank out a perfectly
     * good built-in — hence the || null on each, never an empty string.
     */
    seller: {
      logoSrc: logoDataUri(),
      phone: env.company?.phone || null,
      phoneAlt: env.company?.phoneAlt || null,
      email: env.company?.supportEmail || env.mail?.replyTo || null,
      website: env.company?.website || null,
    },
  });

  res.json({
    success: true,
    data: {
      html,
      fileName: `AbhiCabs-Booking-${booking.bookingNumber}.pdf`,
      bookingNumber: booking.bookingNumber,
    },
  });
});

/**
 * GET /bookings/:id/receipt/html
 *
 * The PAYMENT RECEIPT as HTML — what a rider downloads right after paying,
 * before the trip has happened and so before any tax invoice exists.
 *
 * Built only from the Payment rows the gateway confirmed. 404 NO_PAYMENT when
 * nothing has been received yet, so the website never offers an empty receipt.
 * Ownership: the same findById gate as the confirmation and the invoice.
 */
exports.myReceiptHtml = asyncHandler(async (req, res) => {
  const booking = await bookingService.findById(req.params.id, req.user); // ownership gate

  const payments = await prisma.payment.findMany({
    where: { bookingId: booking.id, status: { in: ['CAPTURED', 'PARTIALLY_PAID', 'REFUNDED'] } },
    select: {
      id: true, amount: true, status: true, method: true, provider: true,
      providerPaymentId: true, purpose: true, paidAt: true, createdAt: true,
    },
    orderBy: { createdAt: 'asc' },
  });

  if (!payments.some((p) => p.status === 'CAPTURED' || p.status === 'PARTIALLY_PAID')) {
    throw ApiError.notFound('No payment has been received for this booking yet', 'NO_PAYMENT');
  }

  /*
   * Which GSTIN heads the receipt is decided by the PICKUP STATE, the same way
   * billing.service decides it for the invoice. pickupState is not in
   * BOOKING_SELECT (it is a billing field, not a rider-facing one), so it
   * takes its own read.
   *
   * Both lookups fall back rather than fail — a receipt for money already
   * taken must not 500 because a GST row is missing — but neither is silent.
   * A bare .catch(() => null) here meant a lookup that was failing for a real
   * reason resolved the GSTIN from the wrong state with nothing in the logs.
   */
  let pickupState = null;
  try {
    const extra = await prisma.booking.findUnique({
      where: { id: booking.id },
      select: { pickupState: true },
    });
    pickupState = extra?.pickupState ?? null;
  } catch (err) {
    console.warn('[receipt] could not read pickupState for', booking.bookingNumber, err?.message);
  }

  let gstConfig = null;
  try {
    gstConfig = await gstService.resolveConfig(pickupState || booking.city?.state || null);
  } catch (err) {
    console.warn('[receipt] GST config lookup failed for', booking.bookingNumber, err?.message);
  }

  const html = buildPaymentReceiptHtml({
    booking,
    payments,
    name: booking.customer?.user?.name || booking.guestName || null,
    seller: {
      logoSrc: logoDataUri(),
      legalName: gstConfig?.legalName || null,
      address: gstConfig?.address || null,
      gstin: gstConfig?.gstin || null,
      phone: env.company?.phone || null,
      phoneAlt: env.company?.phoneAlt || null,
      email: env.company?.supportEmail || env.mail?.replyTo || null,
      website: env.company?.website || null,
    },
  });

  // One number per booking, stable across downloads — see receiptNumber.
  const number = receiptNumber(booking.bookingNumber);

  res.json({
    success: true,
    data: { html, fileName: `AbhiCabs-Receipt-${number}.pdf`, receiptNumber: number },
  });
});
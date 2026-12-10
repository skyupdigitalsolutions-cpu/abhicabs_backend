'use strict';

/**
 * src/routes/index.js   — UPDATED for Day 5
 */

const express = require('express');
const { apiLimiter, contactLimiter } = require('../middlewares/rateLimit');

const router = express.Router();

router.get('/', (req, res) => {
  res.json({
    success: true,
    message: 'API v1',
    endpoints: {
      auth: '/api/v1/auth',
      users: '/api/v1/users',
      customers: '/api/v1/customers',
      deviceTokens: '/api/v1/device-tokens',
      fares: '/api/v1/fares',
      bookings: '/api/v1/bookings',
      payments: '/api/v1/payments',
      contact: '/api/v1/contact',
      drivers: '/api/v1/admin/drivers',
      vehicles: '/api/v1/admin/vehicles',
      fleet: '/api/v1/admin/fleet',
      adminPayments: '/api/v1/admin/payments',
      invoices: '/api/v1/admin/invoices',
      reports: '/api/v1/admin/reports',
      fareConfigs: '/api/v1/admin/fare-configs',
      cities: '/api/v1/admin/cities',
      surge: '/api/v1/admin/surge',
      gstConfigs: '/api/v1/admin/gst-configs',
      temporaryDrivers: '/api/v1/admin/temporary-drivers',
      discounts: '/api/v1/admin/discounts',
      guest: '/api/v1/guest',
      vehicles: '/api/v1/vehicles',
      dispatch: '/api/v1/admin/dispatch',
      location: '/api/v1/admin/location',
      driverLocation: '/api/v1/driver/location',
      webhooks: '/api/v1/webhooks/:provider',
      admin: '/api/v1/admin',
    },
  });
});

// /auth has its own tighter limiters (login, OTP).
router.use('/auth', require('./auth.routes'));

router.use('/users', apiLimiter, require('./user.routes'));
router.use('/customers', apiLimiter, require('./customer.routes'));
router.use('/device-tokens', apiLimiter, require('./deviceToken.routes'));
router.use('/fares', apiLimiter, require('./fare.routes'));
router.use('/bookings', apiLimiter, require('./booking.routes'));
router.use('/payments', apiLimiter, require('./payment.routes'));

// Public website contact form (no auth) + the staff inbox that reads it.
const contactRoutes = require('./contact.routes');
router.use('/contact', contactLimiter, contactRoutes.publicRoutes);
router.use('/admin/contacts', apiLimiter, contactRoutes.adminRoutes);
// The ERP's WhatsApp page (bot stats, conversations, handoffs, WhatsApp tickets) with staff JWT auth.
router.use('/admin/whatsapp', apiLimiter, require('./whatsappAdmin.routes'));

router.use('/admin', apiLimiter, require('./admin.routes'));
router.use('/admin/customers', apiLimiter, require('./adminCustomer.routes'));
router.use('/admin/corporate', apiLimiter, require('./corporate.routes'));
router.use('/admin/bookings', apiLimiter, require('./adminBooking.routes'));
router.use('/admin/drivers', apiLimiter, require('./driver.routes'));
router.use('/admin/vehicles', apiLimiter, require('./vehicle.routes'));
router.use('/admin/fleet', apiLimiter, require('./fleet.routes'));
router.use('/admin/payments', apiLimiter, require('./adminPayment.routes'));
router.use('/admin/invoices', apiLimiter, require('./invoice.routes'));
router.use('/admin/reports', apiLimiter, require('./report.routes'));

// Rate cards. Mounted BEFORE the bare '/admin' router would matter if that one
// had a catch-all; it does not, but keeping the admin mounts grouped is what
// stops the next one from being forgotten the way this one was.
router.use('/admin/fare-configs', apiLimiter, require('./fareConfig.routes'));

// Cities. The rate-card screen READS its city dropdown from
// /admin/fare-configs/cities; these are the writes, which had no home at all
// until now — the only city endpoint in the API was that lookup, so "add city"
// fell through every mount to the 404 handler.
router.use('/admin/cities', apiLimiter, require('./city.routes'));

/*
 * PUBLIC, read-only list of the cities we serve — GET /api/v1/cities.
 *
 * The website (src/api/cities.js) loads this to resolve a pickup to its city
 * and to know each city's limits. It had no public endpoint — only the staff
 * /admin/cities above — so every page load logged a 404 and the website fell
 * back to its bundled list, which goes stale the moment a city is added in the
 * ERP. Active cities only, no admin fields. Cached for five minutes.
 */
let PUBLIC_CITIES = { at: 0, rows: null };
router.get('/cities', apiLimiter, async (req, res, next) => {
  try {
    if (!PUBLIC_CITIES.rows || Date.now() - PUBLIC_CITIES.at > 5 * 60 * 1000) {
      const { prisma } = require('../config/prisma');
      const rows = await prisma.city.findMany({
        where: { isActive: true },
        select: { id: true, name: true, state: true, centreLat: true, centreLng: true, radiusKm: true, localRadiusKm: true },
        orderBy: { name: 'asc' },
      });
      PUBLIC_CITIES = {
        at: Date.now(),
        rows: rows.map((c) => ({ ...c, centreLat: Number(c.centreLat), centreLng: Number(c.centreLng), isActive: true })),
      };
    }
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ success: true, data: { cities: PUBLIC_CITIES.rows, total: PUBLIC_CITIES.rows.length } });
  } catch (err) {
    next(err);
  }
});

// Area tiers and surge percentages. Same permission as rate cards — both
// change what a customer pays.
router.use('/admin/surge', apiLimiter, require('./surge.routes'));

/*
 * GST registrations. Same permission as rate cards, and for the same reason:
 * flipping is_inclusive on one of these rows moves every corporate fare by
 * the tax rate.
 *
 * This table shipped with a migration and NO API — which is why the Telangana
 * registration the client holds was never added and a Hyderabad pickup
 * silently issued a bill of supply with no GSTIN on it.
 */
router.use('/admin/gst-configs', apiLimiter, require('./gstConfig.routes'));

// Hired-in drivers and their vehicles, for when demand outruns the fleet.
router.use('/admin/temporary-drivers', apiLimiter, require('./temporaryDriver.routes'));

// Promo codes. Admin manages them; riders check one against a live quote.
const discounts = require('./discount.routes');
router.use('/admin/discounts', apiLimiter, discounts.adminRouter);
router.use('/discounts', apiLimiter, discounts.riderRouter);

// Guest checkout. PUBLIC — no auth, which is the point. See the route file.
router.use('/guest', require('./guest.routes'));

// Vehicle catalogue. The browse side is PUBLIC — see the route file for why —
// so it is mounted outside the /admin tree, next to the other rider routes.
const vehicleCatalog = require('./vehicleCatalog.routes');
router.use('/vehicles', apiLimiter, vehicleCatalog.publicRouter);
router.use('/admin/vehicles', apiLimiter, vehicleCatalog.adminRouter);

// Out-of-area enquiries. Three audiences, three routers — see the route file.
const bookingRequestRoutes = require('./bookingRequest.routes');
router.use('/', bookingRequestRoutes.pub);
router.use('/booking-requests', apiLimiter, bookingRequestRoutes.customer);
router.use('/admin/booking-requests', apiLimiter, bookingRequestRoutes.ops);

// The state allowlist. Public READ is on /service-states above; these are the
// admin writes.
router.use('/admin/service-states', apiLimiter, require('./serviceState.routes'));

const dispatchRoutes = require('./dispatch.routes');
router.use('/admin/dispatch', apiLimiter, dispatchRoutes.ops);
router.use('/driver/offers', apiLimiter, dispatchRoutes.driver);
router.use('/driver/bookings', apiLimiter, require('./driverBooking.routes'));
// Driver self-service: own profile, documents, vehicle registration/claims.
router.use('/driver/me', apiLimiter, require('./driverSelf.routes'));

const locationRoutes = require('./location.routes');
router.use('/driver/location', apiLimiter, locationRoutes.driver);
router.use('/admin/location', apiLimiter, locationRoutes.ops);
router.use('/location', apiLimiter, locationRoutes.rider);
router.use('/blog', require('./blogAuth.routes'));
router.use('/admin/notifications', apiLimiter, require('./notification.routes'));
router.use('/admin/audit', apiLimiter, require('./audit.routes'));

// The in-app help bot. apiLimiter on top of the route's own writeLimiter,
// because every call costs money upstream at OpenAI.
router.use('/assistant', apiLimiter, require('./assistant.routes'));

module.exports = router;
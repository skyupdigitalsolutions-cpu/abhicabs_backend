'use strict';

/**
 * src/controllers/fare.controller.js
 */

const quote = require('../services/quote.service');
const customerService = require('../services/customer.service');
const { isStaffActor } = require('../lib/accountRoles');
const fare = require('../services/fare.service');
const maps = require('../services/maps.service');
const { prisma } = require('../config/prisma');
const { asyncHandler } = require('../utils/helpers');

/** POST /fares/estimate — one trip, one class, one price. */
exports.estimate = asyncHandler(async (req, res) => {
  /*
   * accountType from the SESSION, exactly as /fares/options does it.
   *
   * This endpoint returned no tax information at all until now, so the
   * omission did not show. It does now: without this every estimate resolves
   * as retail and reports `applies: false`, including for a corporate rider
   * who is then billed GST on the invoice they never saw it on.
   */
  const accountType = await customerService.accountTypeFor(req.user?.id);
  /*
   * PAN-INDIA PICKUPS FOR STAFF, the four service states for everyone else.
   *
   * From the SESSION, like accountType above and for the same reason: a flag
   * that widens where a booking may start must never be settable from the
   * request body, or any client could send it.
   *
   * isStaffActor reads baseRole first, so a driver browsing as a rider — whose
   * effective role requireAuth has rewritten to 'USER' — correctly does NOT
   * get the bypass. Corporate accounts are self-service too and keep the gate.
   */
  const allowAnyPickupState = isStaffActor(req.user);
  const data = await quote.getQuote({ ...req.body, accountType, allowAnyPickupState });
  res.json({ success: true, data });
});

/** POST /fares/compare — the same trip priced one-way AND round trip. */
exports.compare = asyncHandler(async (req, res) => {
  const data = await quote.compareTripTypes({
    ...req.body,
    allowAnyPickupState: isStaffActor(req.user),
  });
  res.json({ success: true, data });
});

/** POST /fares/options — every vehicle class, cheapest first. */
exports.options = asyncHandler(async (req, res) => {
  /*
   * accountType comes from the SESSION, never from the request body.
   *
   * It decides whether GST is charged, so a client that could name its own
   * account type could name its way out of tax — or, just as bad, into it.
   * Read from the customer record attached to the authenticated user.
   *
   * Absent or unknown reads as retail, which is the untaxed case.
   */
  const accountType = await customerService.accountTypeFor(req.user?.id);
  // Session-derived, never from the body — see the note in estimate above.
  const allowAnyPickupState = isStaffActor(req.user);
  const data = await quote.quoteAllClasses({ ...req.body, accountType, allowAnyPickupState });
  res.json({ success: true, data });
});

/** GET /fares/rental-packages — local-rental packages for the hourly picker. */
exports.rentalPackages = asyncHandler(async (req, res) => {
  const q = req.validatedQuery || req.query;
  const packages = await quote.listRentalPackages({
    cityId: q.cityId,
    vehicleClass: q.vehicleClass || null,
  });
  res.json({ success: true, data: { packages } });
});

/** POST /fares/cancellation-fee — what a cancellation would cost right now. */
exports.cancellationFee = asyncHandler(async (req, res) => {
  const { cityId, vehicleClass, tripType, pickupAt, fareTotal } = req.body;
  const config = await quote.getFareConfig(cityId, vehicleClass, tripType);
  const result = fare.computeCancellationFee({ pickupAt, fareTotal, config });
  res.json({ success: true, data: { cancellation: result } });
});

/* ---------------- maps passthroughs ---------------- */

exports.geocode = asyncHandler(async (req, res) => {
  const result = await maps.geocode(req.body.address);
  res.json({ success: true, data: { location: result } });
});

exports.reverseGeocode = asyncHandler(async (req, res) => {
  const q = req.validatedQuery || req.query;
  const result = await maps.reverseGeocode(q.lat, q.lng);
  res.json({ success: true, data: { location: result } });
});

exports.autocomplete = asyncHandler(async (req, res) => {
  const q = req.validatedQuery || req.query;
  const suggestions = await maps.autocomplete(q.q, {
    lat: q.lat,
    lng: q.lng,
    sessionToken: q.sessionToken,
  });
  res.json({ success: true, data: { suggestions } });
});

/**
 * Airports and terminals for the Airport tab's picker.
 *
 * Location comes from cityId when given — the rider's GPS is the wrong centre
 * for this, since someone booking an airport drop from 60 km outside the city
 * still wants that city's airport. An explicit lat/lng wins if supplied, and
 * a bare `q` searches nationally.
 */
exports.airports = asyncHandler(async (req, res) => {
  const q = req.validatedQuery || req.query;

  let { lat, lng } = q;
  if ((!lat || !lng) && q.cityId) {
    const city = await prisma.city.findUnique({
      where: { id: Number(q.cityId) },
      select: { centreLat: true, centreLng: true, radiusKm: true },
    });
    if (city) {
      lat = Number(city.centreLat);
      lng = Number(city.centreLng);
    }
  }

  const airports = await maps.airports({
    q: q.q,
    lat,
    lng,
    radiusKm: q.radiusKm,
    limit: q.limit,
  });

  res.json({ success: true, data: { count: airports.length, airports } });
});

exports.distance = asyncHandler(async (req, res) => {
  const origin = await quote.resolveLocation(req.body.origin, 'origin');
  const destination = await quote.resolveLocation(req.body.destination, 'destination');
  const route = await maps.getDistance(origin, destination, { fresh: req.body.fresh });
  res.json({ success: true, data: { origin, destination, route } });
});

/** Road route geometry (the polyline that follows streets) for drawing on a map. */
exports.route = asyncHandler(async (req, res) => {
  const origin = await quote.resolveLocation(req.body.origin, 'origin');
  const destination = await quote.resolveLocation(req.body.destination, 'destination');
  const route = await maps.getRoute(origin, destination, { fresh: req.body.fresh });
  res.json({ success: true, data: { origin, destination, route } });
});

/** Maps cache hit rates and breaker state — useful for watching the bill. */
exports.mapsHealth = asyncHandler(async (req, res) => {
  res.json({ success: true, data: maps.health() });
});
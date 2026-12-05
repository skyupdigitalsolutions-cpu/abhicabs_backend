'use strict';

/**
 * src/controllers/location.controller.js   — Day 11
 */

const location = require('../services/location.service');
const trip = require('../services/trip.service');
const lifecycle = require('../services/lifecycle.service');
const { prisma } = require('../config/prisma');
const geo = require('../lib/geo');
const { asyncHandler, ApiError } = require('../utils/helpers');

// Best-effort live broadcast of a driver's position over the Day 10 sockets.
// Loaded lazily and guarded so the ping path never fails because realtime is
// unavailable — a ping is a Redis write first, a broadcast second.
function broadcastPosition(driverId, bookingId, body) {
  try {
    const { getIO, rooms } = require('../realtime');
    const io = getIO();
    if (bookingId) {
      io.to(rooms.booking(bookingId)).emit('trip:location', { driverId, bookingId, ...body });
    }
    io.to(rooms.DISPATCH).emit('driver:location', { driverId, ...body });
  } catch (_) {
    /* realtime not initialised, or no listeners — ignore */
  }
}

/**
 * How close two points have to be before they count as the same place.
 *
 * 150 m, not zero: pickup and drop pins dropped at opposite ends of one
 * apartment complex are the same place for this purpose, and a quote pipeline
 * that copies one coordinate to the other will not always copy it exactly.
 */
const SAME_POINT_M = 150;

/**
 * Can the drop geofence decide this trip's arrival?
 *
 * A LOCAL RENTAL HAS NO DESTINATION. quote.service stores drop = pickup for
 * HOURLY so the rest of the system has coordinates to work with (see the
 * comment on assertDistinctEndpoints there). Left alone, the geofence below
 * then fires on the FIRST PING AFTER THE TRIP STARTS — the driver is still at
 * the rider's door, which is also the recorded "drop" — and an eight-hour
 * rental is ARRIVED, and the rider asked to pay, within seconds of setting off.
 *
 * So: never for HOURLY, and never when the drop is effectively the pickup
 * whatever the trip type says. Those trips end when the driver says they end,
 * via POST /driver/bookings/:id/arrived.
 */
function canAutoArrive(bkg) {
  if (!bkg) return false;
  if (bkg.tripType === 'HOURLY') return false;
  if (bkg.dropLat == null || bkg.dropLng == null) return false;
  if (bkg.pickupLat == null || bkg.pickupLng == null) return false;

  try {
    const apartM =
      geo.haversineKm(
        Number(bkg.pickupLat),
        Number(bkg.pickupLng),
        Number(bkg.dropLat),
        Number(bkg.dropLng),
      ) * 1000;
    return apartM > SAME_POINT_M;
  } catch (_e) {
    // A non-numeric coordinate means we cannot judge; leave it to the driver.
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * Driver ping — the hot path. Redis only; no Postgres on the happy path.
 * ------------------------------------------------------------------ */

exports.ping = asyncHandler(async (req, res) => {
  const driverId = req.user.id;
  const { lat, lng, speed, heading, bookingId, at } = req.body;

  const result = await location.ingestPing(driverId, { lat, lng, speed, heading, at });

  if (!result.accepted) {
    // A rejected ping (teleport / implausible speed) is a 202 with a reason, not
    // a hard error — the client keeps pinging, and one bad fix should not look
    // like a failed request.
    return res.status(202).json({ success: false, data: result });
  }

  // If the driver is on a trip, add the durable throttled checkpoint. Almost
  // every call here is a no-op against Postgres (inside the throttle window).
  let checkpoint = null;
  let autoArrived = false;
  if (bookingId) {
    checkpoint = await trip.onTripPing(bookingId, { lat, lng, speed, heading });

    // Auto-arrive: when an ONGOING trip's driver gets within ARRIVE_RADIUS of the
    // drop, transition the booking to ARRIVED automatically. The driver can
    // also do it by hand (POST /driver/bookings/:id/arrived) for the trips this
    // cannot judge — see canAutoArrive, which keeps rentals out of it.
    // Wrapped so a lifecycle hiccup never fails the ping itself.
    try {
      const bkg = await prisma.booking.findUnique({
        where: { id: bookingId },
        select: {
          status: true,
          tripType: true,
          pickupLat: true,
          pickupLng: true,
          dropLat: true,
          dropLng: true,
        },
      });
      if (bkg && bkg.status === 'ONGOING' && canAutoArrive(bkg)) {
        const metres =
          geo.haversineKm(lat, lng, Number(bkg.dropLat), Number(bkg.dropLng)) * 1000;
        const ARRIVE_RADIUS_M = Number(process.env.GPS_ARRIVE_RADIUS_M || 80);
        if (metres <= ARRIVE_RADIUS_M) {
          await lifecycle.markArrived(bookingId, req.user, { via: 'auto-gps' }, { lat, lng });
          autoArrived = true;
        }
      }
    } catch (e) {
      // Non-fatal: log and let the ping succeed. Ops can still /arrive manually.
      console.error('[auto-arrive] skipped:', e && e.message);
    }
  }

  // Fire the live broadcast after the write so watchers see the new position.
  broadcastPosition(driverId, bookingId, { lat, lng, speed: speed ?? null, heading: heading ?? null, at: at || new Date().toISOString() });

  res.json({
    success: true,
    data: { accepted: true, speedKmph: result.speedKmph, jumpKm: result.jumpKm, checkpoint, autoArrived },
  });
});

/* ------------------------------------------------------------------ *
 * Online / offline
 * ------------------------------------------------------------------ */

exports.goOnline = asyncHandler(async (req, res) => {
  const out = await location.markOnline(req.user.id);
  res.json({ success: true, message: 'You are online', data: out });
});

exports.goOffline = asyncHandler(async (req, res) => {
  const out = await location.markOffline(req.user.id);
  res.json({ success: true, message: 'You are offline', data: out });
});

/* ------------------------------------------------------------------ *
 * Dispatch reads
 * ------------------------------------------------------------------ */

exports.nearby = asyncHandler(async (req, res) => {
  const q = req.validatedQuery || req.query;
  const vehicles = await location.nearbyVehicles({
    lat: q.lat,
    lng: q.lng,
    radiusKm: q.radiusKm || 5,
    limit: q.limit || 20,
  });
  res.json({ success: true, data: { count: vehicles.length, drivers: vehicles } });
});

/**
 * Rider-facing "cars near me" for the home map. Same GEO lookup, but privacy-
 * stripped: no driverId, no distance, just anonymous {lat,lng} dots so the map
 * can show "cabs are around" without exposing who or where a specific driver is.
 */
exports.nearbyForRider = asyncHandler(async (req, res) => {
  const q = req.validatedQuery || req.query;
  const vehicles = await location.nearbyVehicles({
    lat: q.lat,
    lng: q.lng,
    radiusKm: q.radiusKm || 5,
    limit: q.limit || 15,
  });
  const cars = vehicles
    .filter((v) => Number.isFinite(v.lat) && Number.isFinite(v.lng))
    .map((v) => ({ lat: v.lat, lng: v.lng }));
  res.json({ success: true, data: { count: cars.length, cars } });
});

exports.driverLocation = asyncHandler(async (req, res) => {
  const loc = await location.driverLocation(req.params.driverId);
  if (!loc) throw ApiError.notFound('No live location for this driver');
  res.json({ success: true, data: { location: loc } });
});

exports.tripTrail = asyncHandler(async (req, res) => {
  const events = await trip.trail(req.params.bookingId);
  res.json({ success: true, data: { count: events.length, trail: events } });
});

exports.sweepStale = asyncHandler(async (req, res) => {
  const result = await location.sweepStaleDrivers();
  res.json({ success: true, message: 'Stale drivers swept', data: result });
});
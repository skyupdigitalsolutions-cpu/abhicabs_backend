'use strict';

/**
 * src/validators/fare.schemas.js
 * 
 *
 * Note what the client never sends: an amount. It supplies WHERE and WHEN; the
 * server decides WHAT IT COSTS. A client-supplied fare would be trivially
 * tampered with, so the field simply does not exist.
 */

const { z } = require('zod');

const latitude = z.coerce.number().min(-90).max(90);
const longitude = z.coerce.number().min(-180).max(180);

/**
 * Either coordinates or an address. Coordinates cost nothing; an address costs
 * a geocode (cached 30 days).
 */
const location = z
  .object({
    lat: latitude.optional(),
    lng: longitude.optional(),
    address: z.string().trim().min(3).max(500).optional(),
  })
  .refine(
    (v) => (v.lat != null && v.lng != null) || (v.address && v.address.length >= 3),
    'Provide either lat and lng, or an address'
  );

const vehicleClass = z.string().trim().min(2).max(24);

/**
 * Surge is accepted but CLAMPED server-side to the band in fare_configs
 * (MVAG caps it between 0.5x and 2x). A caller asking for 10x gets 2x, silently
 * corrected rather than trusted or rejected.
 */
const surge = z.coerce.number().min(0.1).max(10).default(1);

const baseQuote = {
  cityId: z.coerce.number().int().positive(),
  vehicleClass,
  pickup: location,
  // Optional so HOURLY (local rental) can quote with no drop. The quote service
  // defaults it to pickup for HOURLY and skips the distance leg.
  drop: location.optional().nullable(),
  /*
   * INTERMEDIATE STOPS.
   *
   * These were absent, and Zod strips unknown keys — so the app sent them,
   * validate() silently deleted them, and quote.service received
   * `input.stops === undefined` no matter what the rider had entered. The fare
   * screen priced pickup → drop direct while booking creation (which uses
   * booking.schemas, where stops ARE declared) priced the real route.
   *
   * Hebbal → Gulbarga → Hubli quoted at 398 km and was booked at 948 km. The
   * rider agreed to Rs 15,111 and was charged against Rs 36,019.
   *
   * max(10) matches booking.schemas so a route that quotes cannot then be
   * refused at booking for having too many stops.
   */
  stops: z.array(location).max(10).optional(),
  /*
   * How km are counted. GARAGE_TO_GARAGE adds the run from the city's garage
   * to the pickup and from the drop back to the garage (quote.service
   * garageLegs). Omitted = POINT_TO_POINT, as every booking was before.
   */
  kmBasis: z.enum(['POINT_TO_POINT', 'GARAGE_TO_GARAGE']).optional(),
  pickupAt: z.string().datetime({ offset: true }).or(z.string().min(10)),
  returnAt: z.string().datetime({ offset: true }).or(z.string().min(10)).optional().nullable(),
  waitingMinutes: z.coerce.number().int().min(0).max(10080).default(0),
  surge,
  // HOURLY: a fixed package id OR a flexible hours commitment.
  rentalPackageId: z.coerce.number().int().positive().optional().nullable(),
  rentalHours: z.coerce.number().int().min(1).max(24).optional().nullable(),

  /*
   * The recipient's GSTIN, so a checkout screen can preview the tax split
   * for the number the customer just typed.
   *
   * ZOD STRIPS UNKNOWN KEYS, which is why this has to be declared rather
   * than simply passed: without it the field is deleted before quote.service
   * sees it, and the response looks identical whether a GSTIN was sent or
   * not. That is the same failure mode that silently dropped `stops` above.
   *
   * It CANNOT turn tax on. Whether GST applies is decided by the account
   * type, which the controller reads from the session and never from the
   * body. This only feeds resolveSplitKind, and only when a registration has
   * splitByRecipientGstin switched on — so a client sending an arbitrary
   * GSTIN can at most change CGST+SGST to IGST in the preview, never the
   * amount payable.
   *
   * Loosely validated on purpose: a half-typed number should return a quote
   * with no split change, not a 400 on every keystroke.
   */
  gstin: z.string().trim().toUpperCase().max(15).optional().nullable(),
};

const estimateSchema = z
  .object({
    ...baseQuote,
    tripType: z.enum(['ONE_WAY', 'ROUND_TRIP', 'AIRPORT', 'HOURLY']),
  })
  .refine(
    (v) => v.tripType !== 'ROUND_TRIP' || Boolean(v.returnAt),
    { message: 'A round trip needs a return date', path: ['returnAt'] }
  )
  .refine(
    (v) => v.tripType !== 'HOURLY' || Boolean(v.rentalPackageId) || Boolean(v.rentalHours),
    { message: 'An hourly rental needs a package or a number of hours', path: ['rentalHours'] }
  );

/** Prices the same trip both ways so a customer can compare. */
const compareSchema = z.object(baseQuote);

/** Every vehicle class for one trip — powers the class picker. */
const allClassesSchema = z.object({
  ...baseQuote,
  // /fares/options prices EVERY vehicle class, so a single class is not required
  // here (quoteAllClasses ignores it). Override baseQuote's required field.
  vehicleClass: vehicleClass.optional(),
  tripType: z.enum(['ONE_WAY', 'ROUND_TRIP', 'AIRPORT', 'HOURLY']).default('ONE_WAY'),
});

/** GET /fares/rental-packages?cityId=1&vehicleClass=sedan */
const rentalPackagesSchema = z.object({
  cityId: z.coerce.number().int().positive(),
  vehicleClass: vehicleClass.optional(),
});

const geocodeSchema = z.object({
  address: z.string().trim().min(3).max(500),
});

const reverseGeocodeSchema = z.object({
  lat: latitude,
  lng: longitude,
});

const autocompleteSchema = z.object({
  q: z.string().trim().min(3).max(120),
  lat: latitude.optional(),
  lng: longitude.optional(),
  sessionToken: z.string().trim().max(64).optional(),
});

/**
 * GET /fares/airports
 *
 * `q` is optional here, unlike autocomplete: with no query the endpoint
 * answers "what airports are near this city", which is what fills the dropdown
 * before the rider types anything. Either q or cityId/lat+lng must be present,
 * and the service returns [] rather than erroring when neither is.
 */
const airportsQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  cityId: z.coerce.number().int().positive().optional(),
  lat: latitude.optional(),
  lng: longitude.optional(),
  radiusKm: z.coerce.number().positive().max(300).default(80),
  limit: z.coerce.number().int().positive().max(25).default(12),
});

const distanceSchema = z.object({
  origin: location,
  destination: location,
  fresh: z.coerce.boolean().default(false),
});

const cancellationSchema = z.object({
  cityId: z.coerce.number().int().positive(),
  vehicleClass,
  tripType: z.enum(['ONE_WAY', 'ROUND_TRIP', 'AIRPORT', 'HOURLY']).default('ONE_WAY'),
  pickupAt: z.string().min(10),
  fareTotal: z.coerce.number().min(0).optional(),
});

module.exports = {
  location,
  estimateSchema,
  compareSchema,
  allClassesSchema,
  rentalPackagesSchema,
  geocodeSchema,
  reverseGeocodeSchema,
  autocompleteSchema,
  airportsQuerySchema,
  distanceSchema,
  cancellationSchema,
};
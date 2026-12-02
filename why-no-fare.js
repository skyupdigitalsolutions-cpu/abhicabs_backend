'use strict';

/**
 * why-no-fare.js — run the rider's fare screen from the command line and
 * print the error the app only shows you a sentence of.
 *
 * WHY THIS EXISTS
 * ---------------
 * "No hourly fares are configured for Hyderabad, Telangana" is one line of a
 * much larger answer. The API attaches `details` to that error carrying the
 * scope keys it queried, how many rate cards matched BEFORE the catalogue
 * filter, whether the operating city was switched, and the trip type it
 * actually priced. The app shows none of it, and the server log records only
 * "400 FARE_CONFIG_MISSING".
 *
 * This calls quote.quoteAllClasses directly — the same function the fare
 * screen calls — so there is no HTTP and no auth token to find, and prints
 * the whole error.
 *
 * Usage:
 *   node why-no-fare.js 12 HOURLY 17.3850 78.4867      Hyderabad
 *   node why-no-fare.js 1 ONE_WAY 12.9716 77.5946 12.2958 76.6394
 *
 *   args: cityId tripType pickupLat pickupLng [dropLat dropLng]
 *
 * COSTS A MAPS CALL OR TWO. A local rental skips the distance leg, so HOURLY
 * is the cheap one; ONE_WAY and ROUND_TRIP will route.
 */

require('dotenv').config();

const quote = require('./src/services/quote.service');
const { prisma } = require('./src/config/prisma');

(async () => {
  const cityId = Number(process.argv[2] || 1);
  const tripType = String(process.argv[3] || 'HOURLY').toUpperCase();
  const lat = Number(process.argv[4]);
  const lng = Number(process.argv[5]);
  const dropLat = process.argv[6] ? Number(process.argv[6]) : null;
  const dropLng = process.argv[7] ? Number(process.argv[7]) : null;

  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    console.error('Usage: node why-no-fare.js <cityId> <tripType> <pickupLat> <pickupLng> [dropLat dropLng]');
    process.exit(2);
  }

  const city = await prisma.city.findUnique({ where: { id: cityId } });
  console.log(`City      ${city ? `${city.name}, ${city.state} (id ${city.id})` : `id ${cityId} NOT FOUND`}`);
  console.log(`Trip type ${tripType}`);
  console.log(`Pickup    ${lat}, ${lng}\n`);

  const input = {
    cityId,
    tripType,
    pickup: { lat, lng },
    ...(dropLat != null && dropLng != null ? { drop: { lat: dropLat, lng: dropLng } } : {}),
    pickupAt: new Date(Date.now() + 3 * 3600 * 1000).toISOString(),
    // A representative rental selection, so the package-label rule is exercised
    // the same way the app exercises it.
    ...(tripType === 'HOURLY' ? { rentalHours: 8 } : {}),
  };

  try {
    const out = await quote.quoteAllClasses(input);
    const options = out.options || [];
    console.log(`OK — ${options.length} option(s):`);
    for (const o of options) {
      console.log(`  ${String(o.vehicleClass).padEnd(20)} ${o.total ?? ''}`);
    }
    if (out.notice) console.log(`\nnotice: ${JSON.stringify(out.notice)}`);
  } catch (err) {
    console.log(`FAILED  ${err.status || ''} ${err.code || err.name}`);
    console.log(`message ${err.message}`);
    if (err.details !== undefined) {
      console.log('\ndetails:');
      console.log(JSON.stringify(err.details, null, 2));
      console.log(
        '\nHow to read it:\n' +
        '  scopeKeys                  the scopes searched for a rate card\n' +
        '  cardsBeforeCatalogFilter   cards that matched BEFORE the catalogue\n' +
        '                             filter. 0 means no rate card at all;\n' +
        '                             non-zero means the cards exist and the\n' +
        '                             CLASSES are retired or blocked for this\n' +
        '                             trip type — a different fix entirely.\n' +
        '  tripType vs requestedTripType   a local switch may have changed it\n' +
        '  switchedCity               the pickup was priced by another city',
      );
    }
  }

  await prisma.$disconnect();
})().catch(async (err) => {
  console.error(err.stack || err.message);
  try { await prisma.$disconnect(); } catch {}
  process.exit(1);
});
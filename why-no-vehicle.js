'use strict';

/**
 * why-no-vehicle.js — why a vehicle class is, or is not, on the fare screen.
 *
 * WHY THIS EXISTS
 * ---------------
 * "Swift Dzire is missing from local rental" has five possible causes and the
 * API reports none of them: a class that fails any one of the checks is simply
 * absent from the list, with no error anywhere. Working it out by hand means
 * joining vehicle_catalog, fare_configs and rental_packages in a database
 * client and remembering which column means what.
 *
 * This prints the same checks quote.service applies, per class, with the
 * verdict and the reason.
 *
 * Usage:
 *   node why-no-vehicle.js                      # Bengaluru, HOURLY
 *   node why-no-vehicle.js Bengaluru HOURLY
 *   node why-no-vehicle.js Mysuru ONE_WAY
 *
 * THE RULES IT CHECKS, in the order quote.service applies them:
 *   1. vehicle_catalog.is_active        — on sale at all
 *   2. vehicle_catalog.booking_enabled  — bookable by a rider
 *   3. vehicle_catalog.trip_types       — EMPTY MEANS ALL; otherwise must list
 *                                         this trip type
 *   4. an active fare_configs row for (scope, class, trip_type) with
 *      effective_from in the past — the rate card
 *   5. HOURLY only: a rental_packages row whose LABEL matches the package the
 *      rider picked. A class with no package at that label is dropped from the
 *      list silently, which is the subtlest way to lose one vehicle and keep
 *      the rest.
 */

require('dotenv').config();

const { prisma } = require('./src/config/prisma');
const fareLookup = require('./src/services/fareLookup.service');
const vehicleCatalog = require('./src/services/vehicleCatalog.service');

const TRIP_TYPES = ['ONE_WAY', 'ROUND_TRIP', 'AIRPORT', 'HOURLY'];

(async () => {
  const cityName = process.argv[2] || 'Bengaluru';
  const tripType = (process.argv[3] || 'HOURLY').toUpperCase();

  if (!TRIP_TYPES.includes(tripType)) {
    console.error(`Trip type must be one of ${TRIP_TYPES.join(', ')}`);
    process.exit(2);
  }

  const city = await prisma.city.findFirst({
    where: { name: { equals: cityName, mode: 'insensitive' } },
  });
  if (!city) {
    const all = await prisma.city.findMany({ select: { name: true }, orderBy: { name: 'asc' } });
    console.error(`No city named "${cityName}". Known: ${all.map((c) => c.name).join(', ')}`);
    process.exit(1);
  }

  // Both scopes, exactly as quote.service does: a city priced only by its
  // state's cards returns nothing when filtered on the city alone.
  const scopeKeys = [fareLookup.cityScopeKey(city.id)];
  if (city.state) scopeKeys.push(fareLookup.stateScopeKey(city.state));

  const [catalog, configs, packages] = await Promise.all([
    prisma.vehicleCatalog.findMany({ orderBy: { sortOrder: 'asc' } }),
    prisma.fareConfig.findMany({
      where: {
        scopeKey: { in: scopeKeys },
        tripType,
        isActive: true,
        effectiveFrom: { lte: new Date() },
      },
      select: { vehicleClass: true, scopeKey: true, effectiveFrom: true },
    }),
    tripType === 'HOURLY'
      ? prisma.rentalPackage.findMany({
          where: { cityId: city.id, isActive: true },
          select: { vehicleClass: true, label: true },
          orderBy: { sortOrder: 'asc' },
        })
      : Promise.resolve([]),
  ]);

  const cardFor = new Map();
  for (const c of configs) if (!cardFor.has(c.vehicleClass)) cardFor.set(c.vehicleClass, c);

  const labelsFor = new Map();
  for (const p of packages) {
    if (!labelsFor.has(p.vehicleClass)) labelsFor.set(p.vehicleClass, []);
    labelsFor.get(p.vehicleClass).push(p.label);
  }

  console.log(`City      ${city.name} (id ${city.id}, state ${city.state || '—'})`);
  console.log(`Trip type ${tripType}`);
  console.log(`Scopes    ${scopeKeys.join(', ')}\n`);

  const shown = [];
  const hidden = [];

  for (const row of catalog) {
    const reasons = [];
    if (!row.isActive) reasons.push('is_active = false');
    if (row.bookingEnabled === false) reasons.push('booking_enabled = false');
    if (!vehicleCatalog.allowsTripType(row, tripType)) {
      reasons.push(`trip_types = ${JSON.stringify(row.tripTypes)} (excludes ${tripType})`);
    }
    if (!cardFor.has(row.key)) reasons.push(`no active ${tripType} rate card in ${scopeKeys.join(' or ')}`);

    const labels = labelsFor.get(row.key) || [];
    if (tripType === 'HOURLY' && !labels.length) {
      reasons.push('no rental packages in this city');
    }

    const line =
      `  ${row.key.padEnd(20)} ${String(row.name).slice(0, 22).padEnd(24)}` +
      (tripType === 'HOURLY' ? ` packages: ${labels.join(' | ') || 'NONE'}` : '');

    if (reasons.length) hidden.push(`${line}\n      ✗ ${reasons.join('\n      ✗ ')}`);
    else shown.push(line);
  }

  console.log(`SHOWN on the ${tripType} screen (${shown.length}):`);
  console.log(shown.join('\n') || '  (none)');
  console.log(`\nHIDDEN (${hidden.length}):`);
  console.log(hidden.join('\n') || '  (none)');

  if (tripType === 'HOURLY') {
    const all = [...new Set(packages.map((p) => p.label))];
    console.log(`\nPackage labels in ${city.name}: ${all.join(' | ') || 'none'}`);
    console.log(
      'A class is dropped from the list when the rider picks a package label\n' +
      'that class does not offer — compare the per-class lists above.',
    );
  }

  await prisma.$disconnect();
})().catch(async (err) => {
  console.error(err.message);
  try { await prisma.$disconnect(); } catch {}
  process.exit(1);
});
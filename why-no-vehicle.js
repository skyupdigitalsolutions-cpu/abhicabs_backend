'use strict';

/**
 * why-no-vehicle.js — why a vehicle class is, or is not, on the fare screen.
 *
 * WHY THIS EXISTS
 * ---------------
 * "Swift Dzire is missing from local rental" has several possible causes and
 * the API reports none of them: a class that fails any one check is simply
 * absent from the list, with no error anywhere. This prints the same checks
 * quote.service applies, per class, with the verdict and the reason.
 *
 * Usage:
 *   node why-no-vehicle.js                              Bengaluru, HOURLY
 *   node why-no-vehicle.js Bengaluru HOURLY
 *   node why-no-vehicle.js ALL HOURLY swift-dzire       one class, every city
 *   node why-no-vehicle.js ALL HOURLY                   every city, summary
 *
 * THE RULES IT CHECKS, in the order quote.service applies them:
 *   1. vehicle_catalog.is_active        on sale at all
 *   2. vehicle_catalog.booking_enabled  bookable by a rider
 *   3. vehicle_catalog.trip_types       EMPTY MEANS ALL; otherwise must list
 *                                       this trip type
 *   4. an active fare_configs row for (scope, class, trip_type) with
 *      effective_from in the past. Rate cards fall back CITY -> STATE, so a
 *      state card covers every city in that state.
 *   5. HOURLY only: rental_packages rows for the class IN THAT CITY. Packages
 *      are city-scoped with NO state fallback, so a city with no package rows
 *      can show no rentals at all, however good its rate cards are.
 */

require('dotenv').config();

const { prisma } = require('./src/config/prisma');
const fareLookup = require('./src/services/fareLookup.service');
const vehicleCatalog = require('./src/services/vehicleCatalog.service');

const TRIP_TYPES = ['ONE_WAY', 'ROUND_TRIP', 'AIRPORT', 'HOURLY'];
const iso = (d) => new Date(d).toISOString().slice(0, 10);

(async () => {
  const cityArg = process.argv[2] || 'Bengaluru';
  const tripType = (process.argv[3] || 'HOURLY').toUpperCase();
  const classKey = process.argv[4] || null;

  if (!TRIP_TYPES.includes(tripType)) {
    console.error(`Trip type must be one of ${TRIP_TYPES.join(', ')}`);
    process.exit(2);
  }

  const everyCity = cityArg.toUpperCase() === 'ALL';
  const cities = everyCity
    ? await prisma.city.findMany({ where: { isActive: true }, orderBy: { name: 'asc' } })
    : await prisma.city.findMany({ where: { name: { equals: cityArg, mode: 'insensitive' } } });

  if (!cities.length) {
    const all = await prisma.city.findMany({ select: { name: true }, orderBy: { name: 'asc' } });
    console.error(`No city named "${cityArg}". Known: ${all.map((c) => c.name).join(', ')}`);
    process.exit(1);
  }

  const catalog = await prisma.vehicleCatalog.findMany({ orderBy: { sortOrder: 'asc' } });

  /*
   * EVERY card for this trip type, ignoring scope, isActive and effectiveFrom.
   *
   * "No active rate card" has four quite different causes and one of them is
   * not a missing row at all:
   *   - no row anywhere              -> it has to be created
   *   - is_active = false            -> an admin retired it
   *   - effective_from in the FUTURE -> saved with a start date that has not
   *                                     arrived, invisible on the fare screen
   *   - a scope_key we did not query -> priced for another city or state
   * The remedy differs in each case, so the diagnosis has to separate them.
   */
  const anyCards = await prisma.fareConfig.findMany({
    where: { tripType },
    select: { vehicleClass: true, scopeKey: true, isActive: true, effectiveFrom: true },
    orderBy: { effectiveFrom: 'desc' },
  });
  const anyCardFor = new Map();
  for (const c of anyCards) {
    if (!anyCardFor.has(c.vehicleClass)) anyCardFor.set(c.vehicleClass, []);
    anyCardFor.get(c.vehicleClass).push(c);
  }

  function cardDiagnosis(key, scopeKeys) {
    const rows = anyCardFor.get(key) || [];
    if (!rows.length) return `no ${tripType} rate card exists for this class, in ANY scope`;
    const now = new Date();
    const parts = rows.slice(0, 4).map((r) => {
      const why = [];
      if (!scopeKeys.includes(r.scopeKey)) why.push('other scope');
      if (!r.isActive) why.push('is_active = false');
      if (new Date(r.effectiveFrom) > now) why.push(`effective_from ${iso(r.effectiveFrom)} is in the FUTURE`);
      return `${r.scopeKey} ${iso(r.effectiveFrom)} [${why.join(', ') || 'usable'}]`;
    });
    return `${rows.length} ${tripType} card(s) exist, none usable here: ${parts.join(' ; ')}`;
  }

  /** The shown/hidden split for one city. */
  async function examine(city) {
    const scopeKeys = [fareLookup.cityScopeKey(city.id)];
    if (city.state) scopeKeys.push(fareLookup.stateScopeKey(city.state));

    const [configs, packages] = await Promise.all([
      prisma.fareConfig.findMany({
        where: {
          scopeKey: { in: scopeKeys },
          tripType,
          isActive: true,
          effectiveFrom: { lte: new Date() },
        },
        select: { vehicleClass: true },
      }),
      tripType === 'HOURLY'
        ? prisma.rentalPackage.findMany({
            where: { cityId: city.id, isActive: true },
            select: { vehicleClass: true, label: true },
            orderBy: { sortOrder: 'asc' },
          })
        : Promise.resolve([]),
    ]);

    const hasCard = new Set(configs.map((c) => c.vehicleClass));
    const labelsFor = new Map();
    for (const p of packages) {
      if (!labelsFor.has(p.vehicleClass)) labelsFor.set(p.vehicleClass, []);
      labelsFor.get(p.vehicleClass).push(p.label);
    }

    const rows = catalog.map((row) => {
      const reasons = [];
      if (!row.isActive) reasons.push('is_active = false');
      if (row.bookingEnabled === false) reasons.push('booking_enabled = false');
      if (!vehicleCatalog.allowsTripType(row, tripType)) {
        reasons.push(`trip_types = ${JSON.stringify(row.tripTypes)} excludes ${tripType}`);
      }
      if (!hasCard.has(row.key)) reasons.push(cardDiagnosis(row.key, scopeKeys));
      const labels = labelsFor.get(row.key) || [];
      if (tripType === 'HOURLY' && !labels.length) reasons.push('no rental packages in this city');
      return { row, reasons, labels };
    });

    return { scopeKeys, rows, labels: [...new Set(packages.map((p) => p.label))] };
  }

  /* ---------------- output ---------------- */

  if (everyCity) {
    console.log(`Trip type ${tripType}${classKey ? `   class ${classKey}` : ''}\n`);
    for (const city of cities) {
      const { rows } = await examine(city);
      const shown = rows.filter((r) => !r.reasons.length);
      const head = `${city.name} (city:${city.id}, ${city.state})`.padEnd(38);
      if (!classKey) {
        console.log(`${head} shown ${String(shown.length).padStart(2)} : ${shown.map((r) => r.row.key).join(', ') || '(none)'}`);
      } else {
        const hit = rows.find((r) => r.row.key === classKey);
        if (!hit) console.log(`${head} no such class in vehicle_catalog`);
        else if (!hit.reasons.length) console.log(`${head} SHOWN`);
        else console.log(`${head} HIDDEN\n      ✗ ${hit.reasons.join('\n      ✗ ')}`);
      }
    }
    await prisma.$disconnect();
    return;
  }

  const city = cities[0];
  const { scopeKeys, rows, labels } = await examine(city);

  console.log(`City      ${city.name} (id ${city.id}, state ${city.state || '—'})`);
  console.log(`Trip type ${tripType}`);
  console.log(`Scopes    ${scopeKeys.join(', ')}\n`);

  const line = (r) =>
    `  ${r.row.key.padEnd(20)} ${String(r.row.name).slice(0, 22).padEnd(24)}` +
    (tripType === 'HOURLY' ? ` packages: ${r.labels.join(' | ') || 'NONE'}` : '');

  const shown = rows.filter((r) => !r.reasons.length);
  const hidden = rows.filter((r) => r.reasons.length);

  console.log(`SHOWN on the ${tripType} screen (${shown.length}):`);
  console.log(shown.map(line).join('\n') || '  (none)');
  console.log(`\nHIDDEN (${hidden.length}):`);
  console.log(hidden.map((r) => `${line(r)}\n      ✗ ${r.reasons.join('\n      ✗ ')}`).join('\n') || '  (none)');

  if (tripType === 'HOURLY') {
    console.log(`\nPackage labels in ${city.name}: ${labels.join(' | ') || 'none'}`);
  }

  await prisma.$disconnect();
})().catch(async (err) => {
  console.error(err.message);
  try { await prisma.$disconnect(); } catch {}
  process.exit(1);
});
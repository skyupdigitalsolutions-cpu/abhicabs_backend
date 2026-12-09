-- ============================================================================
--  seed-kia-carnival-statewide.sql
--  Makes the Kia Carnival Limousine Plus bookable from EVERY city, not just
--  Bengaluru. Run AFTER seed-kia-carnival.sql.
--
--     psql "$DATABASE_URL" -f prisma/seed-kia-carnival-statewide.sql
--     npx prisma db execute --file prisma/seed-kia-carnival-statewide.sql \
--       --schema prisma/schema.prisma
--
--  Idempotent: every insert is guarded, so re-running is safe.
--
--  ---------------------------------------------------------------------------
--  WHY TWO DIFFERENT SHAPES IN ONE FILE
--  ---------------------------------------------------------------------------
--  "Bookable from every city" needs two unrelated things, because the two
--  tables are scoped differently and neither alone is enough:
--
--    rental_packages   city_id is NOT NULL, so a package is a per-city row.
--                      One clone per active city.
--    fare_configs      supports a STATE scope. One card per state covers every
--                      city in it, now and any added later.
--
--  Packages without cards: the rental finds a package and no rate card to
--  price it against, and quoteAllClasses drops the class — the same silent
--  disappearance this file exists to fix.
--
--  Cards without packages: the 8-hour tier has nothing to resolve by label,
--  and the class is dropped by the guard in quoteAllClasses:
--      if (input.rentalPackageId && !rentalPackage) return null;
--
--  ---------------------------------------------------------------------------
--  ONE PACKAGE, DELIBERATELY
--  ---------------------------------------------------------------------------
--  The Carnival is sold as 8 hrs / 80 km and nothing else. The other classes
--  carry 4 hrs / 40 km and 12 hrs / 120 km as well, and this file does NOT
--  invent those for the Carnival — a derived fare is a price nobody approved.
--
--  The consequence is worth stating plainly, because it will look like a bug
--  later: a rider who picks the 4-hour or 12-hour tier will not see the
--  Carnival at all. quoteAllClasses matches packages BY LABEL across classes
--  and drops any class without that label, with no reason attached, and the
--  admin panel renders that as a greyed "Not offered for this trip". That is
--  correct behaviour for a product that is not sold, not a fault to chase.
--  If 4-hour and 12-hour Carnival rentals are ever priced, add them here.
-- ============================================================================


/* ------------------------------------------------------------------ *
 * 1. The package, in every active city.
 *
 * Values copied from seed-kia-carnival.sql rather than SELECTed from the
 * Bengaluru row, so this file states the price it is inserting instead of
 * silently propagating whatever that row happens to hold today. If someone
 * edits Bengaluru's fare on the Rate Cards screen, re-running this will not
 * quietly spread the change to ten other cities.
 *
 * Guarded on (city, class, label) — the same triple seed-airport-hourly.sql
 * guards on, and the one that decides whether a rider sees this tier.
 * ------------------------------------------------------------------ */

INSERT INTO "rental_packages"
  ("city_id","vehicle_class","label","included_hours","included_km",
   "package_fare","extra_per_hour","extra_per_km","sort_order","is_active")
SELECT c."id",'kia-carnival','8 hrs / 80 km',8,80,
       9500.00,950.00,95.00,10,true
FROM "cities" c
WHERE c."is_active" = true
  AND NOT EXISTS (
    SELECT 1 FROM "rental_packages" rp
    WHERE rp."city_id" = c."id"
      AND rp."vehicle_class" = 'kia-carnival'
      AND rp."label" = '8 hrs / 80 km'
  );


/* ------------------------------------------------------------------ *
 * 2. STATE-scoped HOURLY card.
 *
 * scope_key is built EXACTLY as fareLookup.stateScopeKey builds it —
 * trimmed, inner whitespace collapsed, lowercased. A key normalised any
 * other way is never matched by the lookup, and the card sits in the table
 * doing nothing, which is the worst kind of wrong: present, plausible, inert.
 *
 * The existing city:1 rows from seed-kia-carnival.sql are left alone. CITY
 * outranks STATE in the ranked lookup (quote.service sorts scope === 'CITY'
 * first), so Bengaluru keeps using its own card, and the numbers are
 * identical either way.
 * ------------------------------------------------------------------ */

INSERT INTO "fare_configs"
  ("scope","state","scope_key","vehicle_class","trip_type",
   "base_fare","per_km","per_minute","minimum_fare","cancellation_fee",
   "hourly_rate","hourly_km_per_hour",
   "driver_allowance","night_allowance","night_charge_pct",
   "night_start_hour","night_start_minute","night_end_hour","night_end_minute",
   "min_surge","max_surge","effective_from","is_active")
SELECT 'STATE', s.norm, 'state:' || s.norm, 'kia-carnival','HOURLY',
       0, 95.00, 0, 0, 0,
       950.00, 10,
       900.00, 900.00, 0,
       22, 0, 5, 0,
       1.00, 2.00, TIMESTAMP '2020-01-01 00:00:00', true
FROM (
  SELECT DISTINCT lower(regexp_replace(btrim("state"), '\s+', ' ', 'g')) AS norm
  FROM "cities"
  WHERE "is_active" = true AND "state" IS NOT NULL AND btrim("state") <> ''
) s
WHERE NOT EXISTS (
  SELECT 1 FROM "fare_configs" f
  WHERE f."scope_key" = 'state:' || s.norm
    AND f."vehicle_class" = 'kia-carnival'
    AND f."trip_type" = 'HOURLY'
    AND f."effective_from" = TIMESTAMP '2020-01-01 00:00:00'
);


/* ------------------------------------------------------------------ *
 * 3. STATE-scoped ROUND_TRIP (outstation) card.
 *
 * min_km_per_day 250 is the daily guarantee and is ROUND_TRIP-only, which is
 * why it appears here and not on the hourly card above.
 *
 * return_empty_pct stays 0: the return leg is already inside a round trip,
 * and billing it again would charge the same kilometres twice.
 * ------------------------------------------------------------------ */

INSERT INTO "fare_configs"
  ("scope","state","scope_key","vehicle_class","trip_type",
   "base_fare","per_km","per_minute","minimum_fare","cancellation_fee",
   "min_km_per_day","return_empty_pct",
   "driver_allowance","night_allowance","night_charge_pct",
   "night_start_hour","night_start_minute","night_end_hour","night_end_minute",
   "min_surge","max_surge","effective_from","is_active")
SELECT 'STATE', s.norm, 'state:' || s.norm, 'kia-carnival','ROUND_TRIP',
       0, 95.00, 0, 0, 0,
       250, 0,
       900.00, 900.00, 0,
       22, 0, 5, 0,
       1.00, 2.00, TIMESTAMP '2020-01-01 00:00:00', true
FROM (
  SELECT DISTINCT lower(regexp_replace(btrim("state"), '\s+', ' ', 'g')) AS norm
  FROM "cities"
  WHERE "is_active" = true AND "state" IS NOT NULL AND btrim("state") <> ''
) s
WHERE NOT EXISTS (
  SELECT 1 FROM "fare_configs" f
  WHERE f."scope_key" = 'state:' || s.norm
    AND f."vehicle_class" = 'kia-carnival'
    AND f."trip_type" = 'ROUND_TRIP'
    AND f."effective_from" = TIMESTAMP '2020-01-01 00:00:00'
);


/* ------------------------------------------------------------------ *
 * 4. What landed.
 * ------------------------------------------------------------------ */

SELECT 'packages' AS what,
       COUNT(*)::text AS rows,
       string_agg(DISTINCT c."name", ', ' ORDER BY c."name") AS detail
FROM "rental_packages" rp
JOIN "cities" c ON c."id" = rp."city_id"
WHERE rp."vehicle_class" = 'kia-carnival' AND rp."is_active" = true
UNION ALL
SELECT 'rate cards',
       COUNT(*)::text,
       string_agg(f."trip_type"::text || ' @ ' || f."scope_key", ', ' ORDER BY f."scope_key")
FROM "fare_configs" f
WHERE f."vehicle_class" = 'kia-carnival' AND f."is_active" = true;
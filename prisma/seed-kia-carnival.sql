-- ============================================================================
--  seed-kia-carnival.sql
--  Adds the Kia Carnival Limousine Plus as a bookable LUXURY class:
--  catalogue row, local-rental package, and HOURLY + ROUND_TRIP rate cards.
--
--  Run once against your database, e.g.:
--     psql "$DATABASE_URL" -f prisma/seed-kia-carnival.sql
--
--  Idempotent: every insert is guarded, so re-running is safe.
--
--  ---------------------------------------------------------------------------
--  THE PRICES, AS GIVEN BY THE BUSINESS
--  ---------------------------------------------------------------------------
--    LOCAL     8 hrs / 80 km        Rs 9,500
--              extra km             Rs 95
--              extra hour           Rs 950
--    OUTSTATION  per km             Rs 95
--              minimum per day      250 km
--    BOTH      driver allowance     Rs 900 per day
--              night charge         Rs 900, 10pm - 5am
--              toll / parking / state tax  on actual receipt, NOT in the card
--
--  Toll, parking and state tax are deliberately absent. They are collected on
--  actual receipt and already stated as exclusions in the quote copy; putting
--  them in a rate card would quote a number the driver then collects again.
--
--  THIS FILE DOES NOT PUT THE CAR IN THE LUXURY TAB. That list is hardcoded
--  in the rider app (LUXURY_KEYS in VehiclesScreen.tsx) and needs an app
--  release. Until then the class is live and bookable under Standard.
-- ============================================================================


/* ------------------------------------------------------------------ *
 * 1. The catalogue row — THIS is what creates the class.
 *
 * vehicleCatalog.service builds its list from this table and then looks the
 * key up in src/data/vehicleModels.json for photos. Without this row the JSON
 * block is never read and nothing appears anywhere.
 *
 * sort_order 47 puts it directly after fortuner (45) and mercedes-e (46).
 *
 * trip_types is left at the default [] — EMPTY MEANS ALL. Narrow it to
 * '["HOURLY","ROUND_TRIP"]'::jsonb if the Carnival should not be offered for
 * one-way or airport runs.
 * ------------------------------------------------------------------ */

INSERT INTO "vehicle_catalog"
  ("key","name","seats","blurb","detail","luggage","glyph",
   "transmission","fuel","sort_order","is_active","booking_enabled","updated_at")
VALUES
  ('kia-carnival','Kia Carnival Limousine Plus',7,
   'Luxury MPV, chauffeur driven',
   'Chauffeur-driven luxury MPV with VIP second-row recliners and powered sliding doors. For airport VIP transfers, weddings and client travel where the car is part of the impression.',
   '4 large bags','🚘','Automatic','Diesel',47,true,true, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;


/* ------------------------------------------------------------------ *
 * 2. The local-rental package — 8 hrs / 80 km at Rs 9,500.
 *
 * rental_packages is city-scoped (city_id is NOT NULL), so this is seeded
 * for Bengaluru. Duplicate the block per city as the Carnival is offered
 * further afield.
 *
 * extra_per_km / extra_per_hour are charged only on overage past the
 * included 80 km and 8 hours, which is why the quote equals the package fare
 * at booking time and the extras surface at trip end.
 * ------------------------------------------------------------------ */

INSERT INTO "rental_packages"
  ("city_id","vehicle_class","label","included_hours","included_km",
   "package_fare","extra_per_hour","extra_per_km","sort_order","is_active")
SELECT c."id",'kia-carnival','8 hrs / 80 km',8,80,
       9500.00,950.00,95.00,10,true
FROM "cities" c
WHERE c."name" = 'Bengaluru'
  AND NOT EXISTS (
    SELECT 1 FROM "rental_packages" rp
    WHERE rp."city_id" = c."id"
      AND rp."vehicle_class" = 'kia-carnival'
      AND rp."included_hours" = 8
      AND rp."included_km" = 80
  );


/* ------------------------------------------------------------------ *
 * 3. The HOURLY rate card.
 *
 * A package covers the normal case, but the card still has to exist:
 * quoteAllClasses filters fare_configs by (scope, vehicle_class, trip_type)
 * and DROPS a class with no row, silently. The Carnival would simply never
 * appear on the rental fare screen, with no error saying why.
 *
 * hourly_rate / hourly_km_per_hour serve the flexible "any hours" path, which
 * prices hours x rate plus distance beyond hours x km_per_hour. Set to the
 * same Rs 950/hr and the package's 10 km/hr so the two paths agree.
 *
 * NIGHT WINDOW: the column defaults are 21:55 to 06:00. The business says
 * 10pm to 5am, so all four parts are written explicitly — leaving them alone
 * would charge from five to nine minutes before ten and an hour past five.
 *
 * SURGE BAND: 1.00 to 2.00. A card born at max_surge 1.00 can never carry a
 * demand premium no matter what surge_rules says, because fare.service
 * clamps the multiplier to this band after the tier rule has decided it.
 * ------------------------------------------------------------------ */

INSERT INTO "fare_configs"
  ("scope","city_id","state","scope_key","vehicle_class","trip_type",
   "base_fare","per_km","per_minute","minimum_fare","cancellation_fee",
   "hourly_rate","hourly_km_per_hour",
   "driver_allowance","night_allowance","night_charge_pct",
   "night_start_hour","night_start_minute","night_end_hour","night_end_minute",
   "min_surge","max_surge","effective_from","is_active")
SELECT 'CITY', c."id", c."state", 'city:' || c."id", 'kia-carnival','HOURLY',
       0, 95.00, 0, 0, 0,
       950.00, 10,
       900.00, 900.00, 0,
       22, 0, 5, 0,
       1.00, 2.00, TIMESTAMP '2020-01-01 00:00:00', true
FROM "cities" c
WHERE c."name" = 'Bengaluru'
  AND NOT EXISTS (
    SELECT 1 FROM "fare_configs" f
    WHERE f."scope_key" = 'city:' || c."id"
      AND f."vehicle_class" = 'kia-carnival'
      AND f."trip_type" = 'HOURLY'
      AND f."effective_from" = TIMESTAMP '2020-01-01 00:00:00'
  );


/* ------------------------------------------------------------------ *
 * 4. The ROUND_TRIP (outstation) rate card.
 *
 * min_km_per_day = 250 is the daily guarantee: a two-day hire that covers
 * 300 km bills 500 km. The column is ROUND_TRIP-only by design, which is why
 * it appears here and not on the hourly card.
 *
 * return_empty_pct stays 0 — the return leg is already inside a round trip
 * and billing it again would double-charge the same kilometres.
 * ------------------------------------------------------------------ */

INSERT INTO "fare_configs"
  ("scope","city_id","state","scope_key","vehicle_class","trip_type",
   "base_fare","per_km","per_minute","minimum_fare","cancellation_fee",
   "min_km_per_day","return_empty_pct",
   "driver_allowance","night_allowance","night_charge_pct",
   "night_start_hour","night_start_minute","night_end_hour","night_end_minute",
   "min_surge","max_surge","effective_from","is_active")
SELECT 'CITY', c."id", c."state", 'city:' || c."id", 'kia-carnival','ROUND_TRIP',
       0, 95.00, 0, 0, 0,
       250, 0,
       900.00, 900.00, 0,
       22, 0, 5, 0,
       1.00, 2.00, TIMESTAMP '2020-01-01 00:00:00', true
FROM "cities" c
WHERE c."name" = 'Bengaluru'
  AND NOT EXISTS (
    SELECT 1 FROM "fare_configs" f
    WHERE f."scope_key" = 'city:' || c."id"
      AND f."vehicle_class" = 'kia-carnival'
      AND f."trip_type" = 'ROUND_TRIP'
      AND f."effective_from" = TIMESTAMP '2020-01-01 00:00:00'
  );


/* ------------------------------------------------------------------ *
 * 5. ONE_WAY — DELIBERATELY NOT SEEDED.
 *
 * The brief gives one outstation rate (Rs 95/km with a 250 km daily minimum),
 * and a daily minimum is a round-trip idea: a one-way drop has no days to
 * apply it to. Pricing a one-way Carnival needs a return-empty decision the
 * business has not made — the other classes carry return_empty_pct 40, which
 * bills 40% of the distance back.
 *
 * Uncomment and set the percentage once that is agreed. Until then the
 * Carnival is simply not offered for one-way trips, which is honest; the
 * alternative is quoting a number nobody signed off.
 * ------------------------------------------------------------------ */

-- INSERT INTO "fare_configs"
--   ("scope","city_id","state","scope_key","vehicle_class","trip_type",
--    "base_fare","per_km","per_minute","minimum_fare","cancellation_fee",
--    "return_empty_pct","driver_allowance","night_allowance","night_charge_pct",
--    "night_start_hour","night_start_minute","night_end_hour","night_end_minute",
--    "min_surge","max_surge","effective_from","is_active")
-- SELECT 'CITY', c."id", c."state", 'city:' || c."id", 'kia-carnival','ONE_WAY',
--        0, 95.00, 0, 0, 0,
--        40.00, 900.00, 900.00, 0,
--        22, 0, 5, 0,
--        1.00, 2.00, TIMESTAMP '2020-01-01 00:00:00', true
-- FROM "cities" c
-- WHERE c."name" = 'Bengaluru'
--   AND NOT EXISTS (
--     SELECT 1 FROM "fare_configs" f
--     WHERE f."scope_key" = 'city:' || c."id"
--       AND f."vehicle_class" = 'kia-carnival'
--       AND f."trip_type" = 'ONE_WAY'
--       AND f."effective_from" = TIMESTAMP '2020-01-01 00:00:00'
--   );


/* ------------------------------------------------------------------ *
 * 6. What you should see.
 * ------------------------------------------------------------------ */

SELECT 'catalogue' AS what, vc."key", vc."name", vc."seats",
       vc."sort_order"::text AS detail, vc."is_active"
FROM "vehicle_catalog" vc WHERE vc."key" = 'kia-carnival'
UNION ALL
SELECT 'package', rp."vehicle_class", rp."label",
       rp."included_km", rp."package_fare"::text, rp."is_active"
FROM "rental_packages" rp WHERE rp."vehicle_class" = 'kia-carnival'
UNION ALL
SELECT 'rate card', f."trip_type"::text, f."scope_key",
       f."min_km_per_day", f."per_km"::text, f."is_active"
FROM "fare_configs" f WHERE f."vehicle_class" = 'kia-carnival';
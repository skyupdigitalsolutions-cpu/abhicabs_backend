-- ---------------------------------------------------------------------------
-- LOCAL RENTAL EVERYWHERE, NOT JUST BENGALURU
-- ---------------------------------------------------------------------------
--
--   *** THE OUT-OF-BENGALURU FARES BELOW ARE COPIED, NOT SUPPLIED BY THE   ***
--   *** CLIENT. ADMIN MUST REVIEW THEM. SEE "WHAT IS COPIED" BELOW.        ***
--
-- THE SYMPTOM
-- "Swift Dzire does not appear on local rental." Diagnosis across all eleven
-- active cities showed something wider:
--
--   swift-dzire / swift-dzire-cng / fortuner   no HOURLY rate card in ANY
--                                              scope, so hidden even in
--                                              Bengaluru, which is where the
--                                              report started
--   every city except Bengaluru                no HOURLY rate card AND no
--                                              rental packages, so local
--                                              rental offered nothing at all
--
-- WHY A CLASS VANISHES SILENTLY
-- quote.service builds the rental list as (active HOURLY rate cards for this
-- scope) INTERSECT (catalogue classes bookable for HOURLY), then prices each
-- from its rental package. A class missing from either side is absent from the
-- list with no error — the rider is told "no rides available for this route",
-- a sentence about geography for what is always a configuration gap.
--
-- 1. RATE CARDS, AT STATE SCOPE
-- Rate cards resolve city first, then state (fareLookup.cityScopeKey /
-- stateScopeKey), so ONE row per state covers every city in it, including
-- cities added later. That fallback is exactly what the statewide rate-card
-- work was for, and city rows would have to be written again for every new
-- branch.
--
-- hourly_rate is the class's published extra-HOUR rate and per_km its
-- extra-KM rate, so the flexible "any hours" option and the overage on a fixed
-- package price consistently. minimum_fare is one extra hour: a floor, never
-- the trip price. Same derivation as 20260922140000_fleet_models, which is
-- where the surviving thirteen classes got theirs.
--
-- Existing CITY cards still win — a state card is a fallback, never an
-- override, so Bengaluru's own pricing is untouched.
--
-- 2. RENTAL PACKAGES, PER CITY
-- Packages have NO state fallback: the lookup is `where: { cityId, isActive }`
-- and nothing else. Every city therefore needs its own rows, and the honest
-- way to get eleven cities live today is to copy Bengaluru's.
--
-- WHAT IS COPIED, AND WHY THAT IS A DECISION FOR ADMIN
-- A Mysuru or Nizamabad rental almost certainly should not cost exactly what a
-- Bengaluru one does. Copying is the safe failure: visibly uniform, obviously
-- provisional, and fixed in one admin screen. Inventing a per-city multiplier
-- here would put a guessed number on a real booking and nobody would spot it.
--
-- HOW ADMIN FIXES A FARE
--   UPDATE "rental_packages" SET "package_fare" = <real>
--    WHERE "city_id" = <city> AND "vehicle_class" = 'swift-dzire'
--      AND "label" = '8 hrs / 80 km';
--
-- Both statements are NOT EXISTS guarded, so re-running changes nothing.
-- ---------------------------------------------------------------------------

/* --- 1. HOURLY rate cards, one per (state, class) ------------------------ */

INSERT INTO "fare_configs"
  ("scope", "state", "scope_key", "vehicle_class", "trip_type",
   "base_fare", "per_km", "minimum_fare",
   "hourly_rate", "hourly_km_per_hour", "effective_from")
SELECT 'STATE', s.norm, 'state:' || s.norm, v.cls, 'HOURLY',
       0, v.extra_km, v.extra_hour,
       v.extra_hour, 10, TIMESTAMP '2020-01-01 00:00:00'
FROM (
  -- Normalised exactly as fareLookup.stateScopeKey does it: trimmed, inner
  -- whitespace collapsed, lowercased. A key built any other way would never
  -- be matched by the lookup and the card would sit there unused.
  SELECT DISTINCT lower(regexp_replace(btrim("state"), '\s+', ' ', 'g')) AS norm
  FROM "cities"
  WHERE "is_active" = true AND "state" IS NOT NULL AND btrim("state") <> ''
) s
CROSS JOIN (VALUES
  --  class,              extra_hour, extra_km
  ('swift-dzire',         150.00,  14.00),
  ('swift-dzire-cng',     150.00,  14.00),
  ('ertiga',              200.00,  18.00),
  ('innova',              200.00,  18.00),
  ('innova-crysta',       250.00,  20.00),
  ('innova-hycross',      300.00,  25.00),
  ('fortuner',            450.00,  55.00),
  ('mercedes-e',          700.00,  95.00),
  ('tempo-12',            250.00,  27.00),
  ('tempo-17',            300.00,  33.00),
  ('urbania-13',          300.00,  35.00),
  ('urbania-16',          350.00,  40.00),
  ('urbania-maharaja',    400.00,  40.00),
  ('benz-22',             400.00,  50.00),
  ('benz-28',             500.00,  55.00),
  ('benz-33',             500.00,  58.00)
) AS v(cls, extra_hour, extra_km)
-- Only vehicles still on sale, so a retired class cannot be revived by this.
WHERE EXISTS (
  SELECT 1 FROM "vehicle_catalog" vc
  WHERE vc."key" = v.cls AND vc."is_active" = true
)
AND NOT EXISTS (
  SELECT 1 FROM "fare_configs" fc
  WHERE fc."scope_key" = 'state:' || s.norm
    AND fc."vehicle_class" = v.cls
    AND fc."trip_type" = 'HOURLY'
);

/* --- 2. Rental packages for every active city ---------------------------- */
-- Bengaluru is the source because it is the only city with a complete set.
-- It is included in the target list and guarded out by NOT EXISTS, so this
-- cannot duplicate its own rows.

INSERT INTO "rental_packages"
  ("city_id", "vehicle_class", "label", "included_hours", "included_km",
   "package_fare", "extra_per_hour", "extra_per_km", "sort_order", "is_active")
SELECT c."id", src."vehicle_class", src."label",
       src."included_hours", src."included_km",
       src."package_fare", src."extra_per_hour", src."extra_per_km",
       src."sort_order", true
FROM "cities" c
CROSS JOIN "rental_packages" src
WHERE c."is_active" = true
  AND src."is_active" = true
  AND src."city_id" = (
    SELECT "id" FROM "cities" WHERE "name" = 'Bengaluru' ORDER BY "id" LIMIT 1
  )
  -- Do not revive a class the catalogue has retired.
  AND EXISTS (
    SELECT 1 FROM "vehicle_catalog" vc
    WHERE vc."key" = src."vehicle_class" AND vc."is_active" = true
  )
  AND NOT EXISTS (
    SELECT 1 FROM "rental_packages" rp
    WHERE rp."city_id" = c."id"
      AND rp."vehicle_class" = src."vehicle_class"
      AND rp."label" = src."label"
  );
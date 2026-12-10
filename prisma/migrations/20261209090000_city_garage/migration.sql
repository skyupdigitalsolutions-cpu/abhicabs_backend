-- ---------------------------------------------------------------------------
-- GARAGE-TO-GARAGE BOOKINGS
-- ---------------------------------------------------------------------------
-- Each city gets an optional garage location. A booking made "garage to
-- garage" is charged for the km from this garage to the pickup and from the
-- drop back to it, on top of the trip (see quote.service garageLegs). The km
-- basis and the garage legs are frozen into the booking's fare_basis, so no
-- booking column is needed. Nullable: cities without a garage simply cannot
-- take garage-to-garage bookings until one is set in the ERP.
ALTER TABLE "cities" ADD COLUMN "garage_address" VARCHAR(255);
ALTER TABLE "cities" ADD COLUMN "garage_lat" DECIMAL(10,7);
ALTER TABLE "cities" ADD COLUMN "garage_lng" DECIMAL(10,7);

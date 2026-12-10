'use strict';
/**
 * src/services/kmBasis.js
 *
 * How a booking's km were counted, in words, for the ticket, the invoice and
 * the payment receipt — one wording so the three documents cannot disagree.
 *
 *   POINT_TO_POINT    pickup → (stops →) drop, twice for a round trip.
 *                     Every booking made before garage-to-garage existed has
 *                     no kmBasis in its fare_basis and is point to point.
 *   GARAGE_TO_GARAGE  the city's garage → pickup, the trip, and drop → garage
 *                     (pickup → garage for a round trip). The legs were
 *                     measured at booking time and frozen into fare_basis by
 *                     quote.service garageLegs.
 *
 * Local rentals (HOURLY) are priced by package, so they get no km basis line.
 * Read-only: formats what the booking already stores.
 */

function km(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return `${(Math.round(n * 10) / 10).toLocaleString('en-IN')} km`;
}

function kmBasisInfo(booking) {
  if (!booking || booking.tripType === 'HOURLY') return null;
  const fb = booking.fareBasis && typeof booking.fareBasis === 'object' ? booking.fareBasis : {};
  const roundTrip = booking.tripType === 'ROUND_TRIP';

  if (fb.kmBasis !== 'GARAGE_TO_GARAGE') {
    return {
      code: 'POINT_TO_POINT',
      label: 'Point to Point',
      detail: roundTrip
        ? 'Km counted from the pickup point to the destination and back'
        : 'Km counted from the pickup point to the drop point',
      garageAddress: null,
    };
  }

  const g = fb.garage && typeof fb.garage === 'object' ? fb.garage : {};
  const back = g.backFrom === 'pickup' ? 'pickup' : 'drop';
  const total = booking.distanceKm != null ? booking.distanceKm : (Number(fb.tripKm || 0) + Number(fb.garageKm || 0));
  const parts = [
    km(g.toPickupKm) && `${km(g.toPickupKm)} garage → pickup`,
    km(fb.tripKm) && `${km(fb.tripKm)} trip`,
    km(g.backToGarageKm) && `${km(g.backToGarageKm)} ${back} → garage`,
  ].filter(Boolean);
  return {
    code: 'GARAGE_TO_GARAGE',
    label: 'Garage to Garage',
    detail: parts.length === 3
      ? `${parts.join(' + ')} = ${km(total)}`
      : 'Km counted from our garage to the pickup, through the trip, and back to the garage',
    garageAddress: g.address || null,
  };
}

module.exports = { kmBasisInfo };

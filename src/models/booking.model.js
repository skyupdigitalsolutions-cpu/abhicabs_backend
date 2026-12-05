'use strict';

/**
 * src/models/booking.model.js
 *
 * Select shapes and constants for bookings. Allowlists, so a newly added
 * sensitive column is excluded by default rather than accidentally exposed.
 */

const BOOKING_SELECT = {
  id: true,
  bookingNumber: true,
  customerId: true,
  corporateAccountId: true,
  cityId: true,
  tripType: true,
  status: true,
  vehicleClass: true,
  pickupAddress: true,
  pickupLat: true,
  pickupLng: true,
  dropAddress: true,
  dropLat: true,
  dropLng: true,
  stops: true,
  pickupAt: true,
  returnAt: true,
  dropAt: true,
  // Trip-type extras — app shows package/hours (HOURLY).
  rentalPackageId: true,
  rentalHours: true,
  distanceKm: true,
  durationMinutes: true,
  estimatedFare: true,
  finalFare: true,
  advancePaid: true,
  balanceDue: true,
  cancellationFee: true,
  refundAmount: true,
  paymentMode: true,
  paymentMethod: true,
  fareBasis: true,
  surgeMultiplier: true,
  driverSharePct: true,
  cancelledAt: true,
  cancelledByType: true,
  cancellationReason: true,
  specialRequests: true,
  /*
   * Who is actually travelling, when that is not the account holder.
   *
   * Set from the app's "I'm booking for someone else" switch. Without these in
   * the select the columns were written on create and then never read back, so
   * the rider could not check what they had entered and — the part that
   * matters — no screen could show the driver who to call at the kerb.
   *
   * Null on a booking made for oneself, where the customer record is the
   * source of truth.
   */
  guestName: true,
  guestPhone: true,
  confirmedAt: true,
  reachedAt: true,
  startedAt: true,
  // Start-of-trip odometer and its dashboard photo — shown on the admin
  // booking detail. Not sensitive: it is a photo of a speedometer.
  startOdometerKm: true,
  startOdometerPhotoUrl: true,
  endOdometerKm: true,
  endOdometerPhotoUrl: true,
  arrivedAt: true,
  completedAt: true,
  createdAt: true,
  updatedAt: true,
  customer: {
    select: {
      userId: true,
      accountType: true,
      user: { select: { id: true, name: true, phone: true, email: true } },
    },
  },
  corporate: { select: { id: true, companyName: true, gstin: true, billingCycle: true } },
  city: { select: { id: true, name: true, state: true } },
  /*
   * WHAT WAS PAID, AND HOW.
   *
   * advancePaid / balanceDue above are counters moved by the capture webhook;
   * these rows are the captures themselves. The receipt prints "Paid by UPI on
   * 29 Nov 2026 · Ref pay_…" from them, and paymentState reads them as a
   * second opinion when a capture has landed but the counter has not caught up.
   *
   * Deliberately NOT the whole Payment row: no rawResponse (a full gateway
   * payload), no payer contact, no share URL. Only what a receipt prints.
   */
  payments: {
    select: {
      amount: true,
      status: true,
      method: true,
      provider: true,
      providerPaymentId: true,
      paidAt: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'desc' },
  },
};

/**
 * List shape omits fareBasis deliberately — it is a large JSON blob, and
 * returning it for fifty rows would make a list response many times bigger than
 * it needs to be.
 */
const BOOKING_LIST_SELECT = {
  id: true,
  bookingNumber: true,
  customerId: true,
  tripType: true,
  status: true,
  vehicleClass: true,
  pickupAddress: true,
  dropAddress: true,
  pickupAt: true,
  returnAt: true,
  dropAt: true,
  distanceKm: true,
  estimatedFare: true,
  finalFare: true,
  paymentMode: true,
  createdAt: true,
  customer: { select: { userId: true, user: { select: { name: true, phone: true } } } },
  corporate: { select: { id: true, companyName: true } },
};

/**
 * The lifecycle is FORWARD-ONLY. Each status lists what may follow it.
 * Day 6 enforces these transitions; defining them here keeps the rule in one
 * place rather than scattered through controllers.
 */
const STATUS_FLOW = Object.freeze({
  PENDING:   ['CONFIRMED', 'CANCELLED', 'EXPIRED'],
  CONFIRMED: ['ALLOCATED', 'CANCELLED'],
  ALLOCATED: ['EN_ROUTE', 'CANCELLED'],
  /*
   * REACHED — the driver is AT THE PICKUP — is a real status. It is in the
   * BookingStatus enum, lifecycle.service has a transition for it, and the
   * driver app sets it with POST /driver/bookings/:id/reached. It was missing
   * from this table, and because availableActions() and explainRejection()
   * both read STATUS_FLOW rather than the transition table, the consequences
   * landed on the driver:
   *
   *   - EN_ROUTE listed only ONGOING, so "Arrived at pickup" was never offered
   *     as an available action;
   *   - REACHED had no key here at all, so a booking in it read as TERMINAL
   *     (nextStatuses: [], isTerminal: true, isActive: false) and the Start
   *     Trip button vanished the moment the driver marked arrival;
   *   - explainRejection told a driver whose start failed "A REACHED booking
   *     cannot change status", which is untrue — start is allowed from there.
   *
   * This table must mirror lifecycle.service TRANSITIONS. Change one, change
   * the other.
   */
  EN_ROUTE:  ['REACHED', 'ONGOING', 'CANCELLED'],
  REACHED:   ['ONGOING'],            // at the pickup; see cancellation.service
  ONGOING:   ['ARRIVED'],            // a trip in progress cannot be cancelled
  ARRIVED:   ['COMPLETED'],          // at destination; awaiting payment, then finalise
  COMPLETED: [],                     // terminal
  CANCELLED: [],                     // terminal
  EXPIRED:   [],                     // terminal
});

/**
 * Statuses that still occupy a vehicle or await action.
 *
 * REACHED belongs here for the same reason it belongs above: a driver waiting
 * at the pickup is holding a car. Without it, availableActions() reported
 * isActive: false for a trip that had not even started.
 */
const ACTIVE_STATUSES = [
  'PENDING', 'CONFIRMED', 'ALLOCATED', 'EN_ROUTE', 'REACHED', 'ONGOING', 'ARRIVED',
];

const SORTABLE = ['createdAt', 'pickupAt', 'estimatedFare', 'status'];

module.exports = {
  BOOKING_SELECT,
  BOOKING_LIST_SELECT,
  STATUS_FLOW,
  ACTIVE_STATUSES,
  SORTABLE,
};
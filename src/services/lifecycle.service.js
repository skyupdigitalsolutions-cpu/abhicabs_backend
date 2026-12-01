'use strict';

/**
 * src/services/lifecycle.service.js
 *
 * The booking status machine.
 *
 * ---------------------------------------------------------------------------
 * EVERY TRANSITION IS A CONDITIONAL UPDATE
 * ---------------------------------------------------------------------------
 * The naive implementation reads the booking, checks its status, then writes:
 *
 *     const b = await findBooking(id);
 *     if (b.status !== 'CONFIRMED') throw ...;     // <-- gap
 *     await update(id, { status: 'ALLOCATED' });
 *
 * Two ops staff clicking Allocate at the same instant both read CONFIRMED, both
 * pass the check, and both write. The second silently overwrites the first, and
 * two allocations exist for one booking.
 *
 * Instead every transition is ONE statement that names the expected current
 * status in its WHERE clause:
 *
 *     UPDATE bookings SET status = 'ALLOCATED'
 *      WHERE id = ? AND status = 'CONFIRMED'
 *
 * The database serialises it. The winner affects one row; the loser affects
 * ZERO. Checking the affected-row count is what turns "probably fine" into a
 * guarantee — and it is the reason every function here inspects `count`.
 */

const { prisma } = require('../config/prisma');
const { ApiError } = require('../utils/helpers');
const audit = require('./audit.service');
const { emit, EVENTS } = require('../lib/events');
const billing = require('./billing.service');
const allocationService = require('./allocation.service');
const discountService = require('./discount.service');
const tripService = require('./trip.service');
const tripOtpService = require('./tripOtp.service');
const fare = require('./fare.service');
const maps = require('./maps.service');
const M = require('../lib/money');
const { BOOKING_SELECT, STATUS_FLOW, ACTIVE_STATUSES } = require('../models/booking.model');
const bookingStopService = require('./bookingStop.service');
const email = require('./email.service');
const gstService = require('./gst.service');
const env = require('../config/env');

/* ------------------------------------------------------------------ *
 * Transition table
 * ------------------------------------------------------------------ */

/**
 * Which statuses may precede each target, plus the timestamp column that
 * transition stamps and who is allowed to perform it.
 *
 * Keeping this as data rather than a chain of if-statements means the rules can
 * be read in one place, and a new status is a table entry rather than a hunt
 * through controllers.
 */
const TRANSITIONS = Object.freeze({
  CONFIRMED: {
    from: ['PENDING'],
    stamp: 'confirmedAt',
    permission: 'BOOKING_MANAGE',
    event: EVENTS.BOOKING_CONFIRMED,
    label: 'confirmed',
  },
  ALLOCATED: {
    from: ['CONFIRMED'],
    stamp: null,                    // Day 9 writes the allocation row itself
    permission: 'DISPATCH_MANAGE',
    event: EVENTS.ALLOCATION_MADE,
    label: 'allocated a vehicle',
  },
  EN_ROUTE: {
    from: ['ALLOCATED'],
    stamp: null,
    permission: 'DISPATCH_MANAGE',
    allowDriver: true,              // the driver marks themselves en route
    label: 'marked en route',
  },
  REACHED: {
    from: ['EN_ROUTE'],
    stamp: 'reachedAt',            // <-- driver arrived AT THE PICKUP point
    permission: 'DISPATCH_MANAGE',
    allowDriver: true,             // the driver marks arrival at the pickup
    label: 'reached the pickup point',
  },
  ONGOING: {
    from: ['EN_ROUTE', 'REACHED'], // reaching the pickup first is optional but recorded
    stamp: 'startedAt',
    permission: 'DISPATCH_MANAGE',
    allowDriver: true,
    label: 'started',
  },
  ARRIVED: {
    from: ['ONGOING'],
    stamp: 'arrivedAt',
    permission: 'DISPATCH_MANAGE',
    allowDriver: true,              // the driver marks arrival at the destination
    label: 'arrived at the destination',
  },
  COMPLETED: {
    from: ['ARRIVED'],              // only after arrival (and payment) can it finalise
    stamp: 'completedAt',
    permission: 'DISPATCH_MANAGE',
    allowDriver: true,
    label: 'completed',
  },
  EXPIRED: {
    from: ['PENDING'],
    stamp: null,
    permission: 'BOOKING_MANAGE',
    label: 'expired',
  },
});

/** Human-readable reason a transition is not allowed. */
function explainRejection(current, target) {
  if (current === target) {
    return `Booking is already ${target}`;
  }
  if (['COMPLETED', 'CANCELLED', 'EXPIRED'].includes(current)) {
    return `Booking is ${current} and cannot change status`;
  }
  const allowed = STATUS_FLOW[current] || [];
  if (!allowed.includes(target)) {
    return allowed.length
      ? `A ${current} booking can only move to ${allowed.join(' or ')}`
      : `A ${current} booking cannot change status`;
  }
  return `Booking is no longer ${target === 'CONFIRMED' ? 'PENDING' : 'in the expected state'}`;
}

/* ------------------------------------------------------------------ *
 * The core transition
 * ------------------------------------------------------------------ */

/**
 * Moves a booking to `target`, but only if it is currently in an allowed
 * preceding status.
 *
 * @param {string} bookingId
 * @param {string} target      a key of TRANSITIONS
 * @param {object} actor       req.user
 * @param {object} opts        extraData, meta, reason
 */
async function transition(bookingId, target, actor, opts = {}) {
  const rule = TRANSITIONS[target];
  if (!rule) throw new Error(`[lifecycle] Unknown target status: ${target}`);

  const { extraData = {}, meta = {}, reason = null, hook = null } = opts;

  return prisma.$transaction(async (tx) => {
    // ONE statement that both checks and writes. `from` is a list because some
    // targets are reachable from more than one status.
    const { count } = await tx.booking.updateMany({
      where: { id: bookingId, status: { in: rule.from } },
      data: {
        status: target,
        ...(rule.stamp ? { [rule.stamp]: new Date() } : {}),
        ...extraData,
      },
    });

    if (count === 0) {
      // Zero rows means either the booking does not exist or it was not in an
      // allowed status. Re-read ONLY to produce a precise message — the
      // decision has already been made by the database.
      const current = await tx.booking.findUnique({
        where: { id: bookingId },
        select: { id: true, status: true, bookingNumber: true },
      });

      if (!current) throw ApiError.notFound('Booking not found');

      throw ApiError.conflict(
        explainRejection(current.status, target),
        'INVALID_STATUS_TRANSITION'
      );
    }

    const booking = await tx.booking.findUnique({
      where: { id: bookingId },
      select: BOOKING_SELECT,
    });

    await audit.record(tx, {
      actor,
      action: `BOOKING_${target}`,
      entityType: 'booking',
      entityId: bookingId,
      before: { status: rule.from.join('|') },
      after: { status: target, ...(reason ? { reason } : {}) },
      meta,
    });

    // Optional post-transition work that MUST commit atomically with the status
    // change — e.g. Day 8 invoice + ledger generation on COMPLETED. Runs inside
    // this same transaction, so a booking is never COMPLETED without its books.
    if (typeof hook === 'function') {
      await hook(tx, booking);
    }

    return booking;
  });
}

/* ------------------------------------------------------------------ *
 * Named transitions
 * ------------------------------------------------------------------ */

/**
 * PENDING -> CONFIRMED.
 *
 * On Day 7 this becomes the callback from a successful payment rather than a
 * manual action. The guard is identical either way.
 */
/**
 * PENDING -> CONFIRMED. ADMIN ONLY — this is now the ONLY way a booking is
 * confirmed.
 *
 * Bookings used to confirm themselves: pay-later at creation, prepaid on the
 * first payment capture. Both are gone (see booking.service.create and
 * payment.service.applyCapture). A booking waits in PENDING, visible to the
 * rider as awaiting confirmation, until someone with BOOKING_MANAGE confirms
 * it from the admin panel via PATCH /admin/bookings/:id/confirm.
 */
async function confirm(bookingId, actor, meta) {
  const booking = await transition(bookingId, 'CONFIRMED', actor, { meta });

  // The customer's "Booking confirmed" push/WhatsApp. Now fires only here,
  // so the rider hears "confirmed" exactly when an admin has confirmed.
  emit(EVENTS.BOOKING_CONFIRMED, {
    bookingId: booking.id,
    bookingNumber: booking.bookingNumber,
    customerId: booking.customerId,
    pickupAt: booking.pickupAt,
  });

  // And the live status, so the rider's trip screen flips from "Awaiting
  // confirmation" to "Confirmed" the moment it happens instead of on the
  // next 15-second poll. BOOKING_CONFIRMED alone reaches the notification
  // queue but not the booking's socket room.
  emit(EVENTS.BOOKING_STATUS_CHANGED, {
    bookingId: booking.id,
    bookingNumber: booking.bookingNumber,
    status: 'CONFIRMED',
  });

  return booking;
}

async function markAllocated(bookingId, actor, meta) {
  return transition(bookingId, 'ALLOCATED', actor, { meta });
}

async function markEnRoute(bookingId, actor, meta) {
  return transition(bookingId, 'EN_ROUTE', actor, { meta });
}

/**
 * EN_ROUTE -> REACHED. The driver has arrived AT THE PICKUP point (distinct from
 * ARRIVED, which is the destination). Stamps bookings.reached_at and writes a
 * durable `reached` TripEvent with the pickup-arrival location + time.
 */
async function markReached(bookingId, actor, meta, { lat = null, lng = null } = {}) {
  const booking = await transition(bookingId, 'REACHED', actor, { meta });

  try {
    await tripService.recordReached(bookingId, { lat, lng });
  } catch (err) {
    console.error('[trip] failed to record reached event:', err.message);
  }

  emit(EVENTS.BOOKING_STATUS_CHANGED, {
    bookingId,
    bookingNumber: booking.bookingNumber,
    status: 'REACHED',
  });

  return booking;
}

async function startTrip(
  bookingId,
  actor,
  meta,
  {
    lat = null,
    lng = null,
    odometerKm = null,
    startOtp = null,
    odometerPhotoUrl = null,
    odometerPhotoPublicId = null,
    vehicleId = null,
  } = {},
) {
  /*
   * A DRIVER must supply the start odometer and a photo of it.
   *
   * Checked here, not only in the controller, so no other route that reaches
   * startTrip can skip it. Ops starting a trip from the console are exempt for
   * the same reason they are exempt from the OTP below: they are overriding,
   * usually on the phone to someone, and have no dashboard to photograph.
   */
  const reading = odometerKm != null && odometerKm !== '' ? Number(odometerKm) : null;
  if (actor.role === 'DRIVER') {
    if (reading == null || !Number.isInteger(reading) || reading < 0) {
      throw ApiError.badRequest(
        'Enter the odometer reading before starting the trip',
        'START_ODOMETER_REQUIRED',
      );
    }
    if (!odometerPhotoUrl) {
      throw ApiError.badRequest(
        'Upload a photo of the odometer before starting the trip',
        'START_ODOMETER_PHOTO_REQUIRED',
      );
    }
  }

  /**
   * The rider's code gates the DRIVER, not ops.
   *
   * A driver has to prove the rider is in the car. An ops user starting a trip
   * from the console is already exercising a privileged override — they are on
   * the phone to someone — and demanding a code they cannot see would only
   * teach them to ask the rider to read it out, which is the same trust with
   * more steps.
   */
  if (actor.role === 'DRIVER') {
    await tripOtpService.verify(bookingId, startOtp);
  }

  /*
   * The reading, the photo and the status change commit TOGETHER.
   *
   * The start event used to be written after the transition in a try/catch
   * that swallowed failures. That was fine while the reading was optional;
   * now that it is mandatory, a trip must never be ONGOING with its start
   * reading missing. So the columns ride on the transition's own UPDATE and
   * the trip_event is written by its hook, inside the same transaction.
   */
  const booking = await transition(bookingId, 'ONGOING', actor, {
    meta,
    extraData:
      reading != null
        ? {
            startOdometerKm: reading,
            startOdometerPhotoUrl: odometerPhotoUrl,
            startOdometerPhotoPublicId: odometerPhotoPublicId,
          }
        : {},
    hook: async (tx) => {
      if (reading != null && vehicleId) {
        const vehicle = await tx.vehicle.findUnique({
          where: { id: vehicleId },
          select: { odometerKm: true },
        });
        // Re-checked inside the transaction: the controller's pre-check ran
        // before the photo upload, and the vehicle may have moved since.
        if (vehicle && reading < vehicle.odometerKm) {
          throw ApiError.conflict(
            `Reading ${reading} km is below the vehicle's last recorded odometer (${vehicle.odometerKm} km)`,
            'ODOMETER_BELOW_CURRENT',
          );
        }
        // Forward only — an odometer never runs backwards.
        if (vehicle && reading > vehicle.odometerKm) {
          await tx.vehicle.update({ where: { id: vehicleId }, data: { odometerKm: reading } });
        }
      }

      await tripService.recordStart(
        bookingId,
        {
          lat,
          lng,
          odometerKm: reading,
          photoUrl: odometerPhotoUrl,
          photoPublicId: odometerPhotoPublicId,
          actorId: actor?.id ?? null,
        },
        tx,
      );
    },
  });

  /*
   * Open a progress row for each intermediate stop, now that the trip is
   * actually running.
   *
   * At START rather than at booking, so a booking that is cancelled leaves no
   * stop rows behind, and — more usefully — a booking with NO rows reads as
   * "predates stop tracking" rather than "stalled at the first stop". Those
   * two look identical if rows are created when the booking is made.
   *
   * Never allowed to fail the start. A driver with a passenger in the car must
   * not be blocked from beginning the trip because a bookkeeping insert threw;
   * the rows can be created by the first arrive() instead, which upserts.
   */
  try {
    await bookingStopService.initialiseForTrip(booking.id);
  } catch (err) {
    console.warn('[lifecycle] could not initialise stop progress', booking.bookingNumber, err?.message);
  }

  /*
   * Tell the rider to check the start reading.
   *
   * Now, not later: the rider is beside the car and the dial is still visible.
   * A dispute about the starting number after the trip is one nobody can
   * settle, because the evidence drove away.
   *
   * Emitted alongside the status change rather than folded into it — a
   * notification saying "your trip started" and one saying "check this number"
   * are different asks, and a rider who dismisses the first should still get
   * the second.
   */
  emit(EVENTS.ODOMETER_START_RECORDED, {
    bookingId: booking.id,
    bookingNumber: booking.bookingNumber,
    odometerKm: booking.startOdometerKm ?? null,
    photoUrl: booking.startOdometerPhotoUrl ?? null,
  });

  emit(EVENTS.BOOKING_STATUS_CHANGED, {
    bookingId: booking.id,
    bookingNumber: booking.bookingNumber,
    status: 'ONGOING',
  });

  return booking;
}

/**
 * ONGOING -> ARRIVED.
 *
 * The driver has reached the destination. The trip is not COMPLETED yet: this
 * is the point at which the rider is asked to pay. completeTrip() will refuse
 * to finalise until the balance is settled (see the payment gate there), so
 * ARRIVED is a real waiting state, not a cosmetic label.
 */
async function markArrived(bookingId, actor, meta, { lat = null, lng = null } = {}) {
  const booking = await transition(bookingId, 'ARRIVED', actor, { meta });

  emit(EVENTS.BOOKING_STATUS_CHANGED, {
    bookingId: booking.id,
    bookingNumber: booking.bookingNumber,
    status: 'ARRIVED',
  });

  return booking;
}

/**
 * ONGOING -> COMPLETED.
 *
 * `finalFare` is captured here. Until Day 11 measures actual distance it equals
 * the estimate, but the column is separate from `estimatedFare` on purpose: the
 * quote and the charge are different facts, and conflating them would make a
 * dispute impossible to answer.
 */
/**
 * Reconcile a trip against the distance ACTUALLY travelled.
 *
 * The assigned driver (or ops) reports the real distance at trip end. If it
 * exceeds the distance the fare was quoted on, the surplus km are charged at the
 * booking's FROZEN per-km rate (see fare.computeExtraDistanceCharge) and the
 * final fare is raised by that surcharge. The breakdown is stored on
 * `booking.meta.extraDistance` so the invoice can show it as its own line.
 *
 * This does NOT complete the trip — it records the distance and updates the
 * payable amount. Completion (which finalises the invoice) reads the stored
 * surcharge. Call this before completeTrip, or pass actualKm to completeTrip
 * which calls this for you.
 *
 * Idempotent: re-reporting the same actualKm recomputes from the ORIGINAL quoted
 * distance (not the already-inflated fare), so it never compounds.
 */
async function recordTripDistance(bookingId, actor, meta, { actualKm, odometerKm = null } = {}) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true, status: true, estimatedFare: true, advancePaid: true,
      distanceKm: true, fareBasis: true, meta: true,
    },
  });
  if (!booking) throw ApiError.notFound('Booking not found');

  // The distance the fare was quoted on. The quote is nested under
  // fareBasis.components (see booking.service.js). computeExtraDistanceCharge
  // also resolves this, but we compute a sensible fallback here too.
  const quote = (booking.fareBasis && booking.fareBasis.components) || booking.fareBasis || {};
  const quotedKm =
    (quote.meta && quote.meta.actualKm != null ? quote.meta.actualKm : null) ??
    booking.distanceKm ??
    0;

  const calc = fare.computeExtraDistanceCharge({
    fareBasis: booking.fareBasis,
    quotedKm,
    actualKm,
  });

  // Base fare = the original estimate. Extra charge is always computed from the
  // ORIGINAL quoted distance, so re-reporting is idempotent (never compounds).
  const baseFare = M.dec(booking.estimatedFare);
  const newFinal = M.round2(M.add(baseFare, M.dec(calc.extraCharge)));
  const balance = M.round2(M.sub(newFinal, M.dec(booking.advancePaid)));

  const extraDistanceMeta = calc.hasExtra
    ? {
        quotedKm: calc.quotedKm,
        actualKm: calc.actualKm,
        extraKm: calc.extraKm,
        perKm: calc.perKm,
        extraCharge: calc.extraCharge,
        odometerKm: odometerKm ?? null,
        recordedAt: new Date().toISOString(),
        recordedById: actor?.id ?? null,
      }
    : null;

  const updated = await prisma.booking.update({
    where: { id: bookingId },
    data: {
      finalFare: newFinal.toFixed(2),
      balanceDue: (balance.greaterThan(0) ? balance : M.dec(0)).toFixed(2),
      meta: {
        ...(booking.meta && typeof booking.meta === 'object' ? booking.meta : {}),
        // Store (or clear) the extra-distance breadcrumb the invoice reads.
        ...(extraDistanceMeta ? { extraDistance: extraDistanceMeta } : { extraDistance: null }),
      },
    },
    select: { id: true, finalFare: true, balanceDue: true, meta: true },
  });

  audit.recordAsync({
    actor,
    action: 'TRIP_DISTANCE_RECORDED',
    entityType: 'booking',
    entityId: bookingId,
    after: {
      actualKm: calc.actualKm,
      quotedKm: calc.quotedKm,
      extraKm: calc.extraKm,
      extraCharge: calc.extraCharge,
      finalFare: updated.finalFare.toString(),
    },
    meta,
  });

  return { booking: updated, extra: calc };
}

/**
 * Assert that `userId` is the driver actively allocated to this booking. Used to
 * scope the driver-facing distance endpoint: a driver may only reconcile a trip
 * they actually drove. Ops/admin bypass this via the permissioned admin route.
 */
async function assertAssignedDriver(bookingId, userId) {
  const allocation = await prisma.allocation.findFirst({
    where: { bookingId, driverId: userId, status: 'ACTIVE' },
    select: { id: true },
  });
  if (!allocation) {
    throw ApiError.forbidden(
      'You are not the assigned driver for this trip.',
      'NOT_ASSIGNED_DRIVER'
    );
  }
}

/**
 * Driver-facing wrapper: verify the caller is the assigned driver, that the trip
 * is in a state where distance can be recorded (ONGOING or just COMPLETED), then
 * reconcile the distance.
 */
async function recordTripDistanceAsDriver(bookingId, driverUser, meta, payload) {
  await assertAssignedDriver(bookingId, driverUser.id);

  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { status: true },
  });
  if (!booking) throw ApiError.notFound('Booking not found');
  if (!['ONGOING', 'COMPLETED'].includes(booking.status)) {
    throw ApiError.badRequest(
      'Distance can only be recorded once the trip is underway.',
      'INVALID_STATE_FOR_DISTANCE'
    );
  }

  return recordTripDistance(bookingId, driverUser, meta, payload);
}

/**
 * How far the drop can be from the pickup before the return leg is charged.
 *
 * Not zero, and that matters. The end coordinate comes from a phone's GPS in a
 * moving vehicle, often under trees or beside buildings, and it is routinely
 * 100–300 m from where the car actually stopped. A zero tolerance would bill
 * every single rental a few hundred metres of "return", which reads to the
 * customer as a made-up charge and is impossible to argue with.
 */
const RENTAL_RETURN_TOLERANCE_KM = 1;

/**
 * For a LOCAL RENTAL, add the drive back to the pickup when the rider ends the
 * trip somewhere else.
 *
 * A rental is sold as a car and driver for a block of hours, starting and
 * finishing at the rider's own door. If they finish across town, the driver
 * still has to bring the vehicle home, and those kilometres are as real as the
 * ones with a passenger in the seat.
 *
 * Only HOURLY. A one-way is sold as a one-way and already charges its return
 * through returnEmptyPct; a round trip already counts both legs in its
 * distance. Applying this to either would bill the same return twice.
 *
 * Returns the distance to ADD, in km, and never throws: if the maps lookup
 * fails we bill the trip as driven rather than block a completion the driver
 * is standing at the kerb waiting for. A missed charge is recoverable; a
 * driver who cannot end a trip is not.
 */
async function rentalReturnLegKm(booking, endLat, endLng) {
  if (booking.tripType !== 'HOURLY') return null;
  if (endLat == null || endLng == null) return null;
  if (booking.pickupLat == null || booking.pickupLng == null) return null;

  const pickup = { lat: Number(booking.pickupLat), lng: Number(booking.pickupLng) };
  const end = { lat: Number(endLat), lng: Number(endLng) };

  try {
    const back = await maps.getDistance(end, pickup);
    const km = Number(back.distanceKm);
    if (!Number.isFinite(km) || km <= RENTAL_RETURN_TOLERANCE_KM) return null;

    return {
      km,
      // Kept so the invoice can say WHY, and so a dispute can be answered with
      // the coordinates rather than with "the system calculated it".
      from: end,
      to: pickup,
      estimated: back.estimated === true,
    };
  } catch {
    return null;
  }
}

async function completeTrip(bookingId, actor, meta, { finalFare = null, odometerKm = null, actualKm = null, lat = null, lng = null } = {}) {
  /*
   * A DRIVER cannot complete without the END odometer reading and photo.
   *
   * Checked FIRST — before the distance reconciliation below writes a new
   * finalFare — so a refused completion changes nothing. The reading itself
   * is written by trip.recordOdometer (via /odometer, or by /complete just
   * before calling this); here we only require that it exists. Ops completing
   * from the console are exempt, as they are from the start reading.
   *
   * NOTE the fare is NOT derived from end - start. actualKm is still what the
   * driver reports. Billing from the odometer is a pricing decision, not a
   * side effect of recording it.
   */
  const endReading = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { endOdometerKm: true, endOdometerPhotoUrl: true },
  });
  if (!endReading) throw ApiError.notFound('Booking not found');
  if (actor.role === 'DRIVER' && (endReading.endOdometerKm == null || !endReading.endOdometerPhotoUrl)) {
    throw ApiError.badRequest(
      'Enter the end odometer reading and upload its photo before completing the trip',
      'END_ODOMETER_REQUIRED',
    );
  }
  // The trip_event at the end of this function records the reading on file,
  // unless the caller passed one explicitly (ops).
  if (odometerKm == null) odometerKm = endReading.endOdometerKm;

  /*
   * A rental that ends away from its pickup owes the drive home.
   *
   * Folded into actualKm BEFORE recordTripDistance rather than added as a
   * separate charge afterwards, because recordTripDistance always recomputes
   * from the ORIGINAL quoted distance — that is what makes re-reporting
   * idempotent. A separate top-up would compound on a second report.
   */
  let returnLeg = null;
  let billableKm = actualKm;

  if (actualKm != null && lat != null && lng != null) {
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      select: { tripType: true, pickupLat: true, pickupLng: true },
    });

    if (booking) {
      returnLeg = await rentalReturnLegKm(booking, lat, lng);
      if (returnLeg) billableKm = Number(actualKm) + returnLeg.km;
    }
  }

  // If the caller reported an actual distance, reconcile the fare FIRST so the
  // surcharge is baked into finalFare before the invoice is finalised.
  if (billableKm != null) {
    await recordTripDistance(bookingId, actor, meta, { actualKm: billableKm, odometerKm });
  }

  // Record the return leg separately from the charge it produced. The invoice
  // needs to itemise it, and "extra distance" alone does not tell a customer
  // that the kilometres were the drive back from where they got out.
  if (returnLeg) {
    const current = await prisma.booking.findUnique({
      where: { id: bookingId },
      select: { meta: true },
    });
    await prisma.booking.update({
      where: { id: bookingId },
      data: {
        meta: {
          ...(current?.meta && typeof current.meta === 'object' ? current.meta : {}),
          rentalReturnLeg: {
            km: returnLeg.km,
            drivenKm: Number(actualKm),
            from: returnLeg.from,
            to: returnLeg.to,
            estimated: returnLeg.estimated,
            reason: 'Trip ended away from the pickup point; driver returned the vehicle',
            recordedAt: new Date().toISOString(),
          },
        },
      },
    });
  }

  const existing = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { estimatedFare: true, finalFare: true, advancePaid: true, paymentMode: true },
  });
  if (!existing) throw ApiError.notFound('Booking not found');

  // finalFare precedence: explicit arg > a finalFare already set (e.g. by the
  // distance reconciliation above) > the original estimate.
  const settled =
    finalFare ??
    (existing.finalFare != null ? existing.finalFare.toString() : existing.estimatedFare.toString());
  const balance = Number(settled) - Number(existing.advancePaid);

  // ---------------------------------------------------------------------------
  // PAYMENT GATE
  // ---------------------------------------------------------------------------
  // A trip cannot be finalised while money is still owed on it, UNLESS the
  // booking is explicitly a pay-after-ride / cash booking (paymentMode ZERO),
  // where collection happens off-app. For every other mode the rider must have
  // paid at the ARRIVED step first. This is what makes ARRIVED a genuine gate
  // rather than a label: complete is refused with a clear, actionable error the
  // app can turn into a "Pay ₹X to finish" prompt.
  const PAY_LATER = existing.paymentMode === 'ZERO';
  if (!PAY_LATER && balance > 0.009) {
    throw ApiError.conflict(
      `Outstanding balance of ₹${balance.toFixed(2)} must be paid before the trip can be completed`,
      'PAYMENT_REQUIRED'
    );
  }

  const booking = await transition(bookingId, 'COMPLETED', actor, {
    meta,
    extraData: {
      finalFare: settled,
      balanceDue: balance > 0 ? balance.toFixed(2) : '0.00',
    },
    // Invoice + balanced ledger set AND vehicle release, atomic with the
    // COMPLETED write — the vehicle returns to the pool the instant the trip is
    // finalised rather than staying held forever.
    hook: async (tx) => {
      await billing.finaliseBooking(tx, bookingId, actor, meta);
      await allocationService.releaseVehicleForBooking(tx, bookingId, 'completed', meta);
    },
  });

  /*
   * Email the invoice.
   *
   * After the transaction, deliberately. finaliseBooking wrote the invoice
   * inside the COMPLETED transition; sending mail from inside that transaction
   * would hold a database lock open for the length of an SMTP round trip, and a
   * provider timeout would roll back a completed trip.
   *
   * Not awaited for the same reason a rider should not watch a spinner while a
   * mail server thinks. sendInvoiceEmail never throws, so a failure here cannot
   * reach the driver completing the trip — it is logged, and the invoice is
   * still downloadable in the app.
   */
  void (async () => {
    try {
      const inv = await billing.getInvoiceForBooking(bookingId).catch(() => null);
      if (!inv) return;

      const full = await prisma.booking.findUnique({
        where: { id: bookingId },
        select: {
          bookingNumber: true, tripType: true, vehicleClass: true,
          pickupAddress: true, dropAddress: true, pickupAt: true,
          distanceKm: true, finalFare: true, estimatedFare: true,
          /*
           * The receipt's Trip Detail, Km Limit, Inclusion and Payment Terms
           * rows are all read off the booking's FROZEN fareBasis — the rates
           * and allowances this trip was actually sold on. Without these the
           * rows silently vanish from the emailed copy while the one the app
           * downloads (which goes through BOOKING_SELECT) still shows them.
           */
          stops: true, returnAt: true, dropAt: true, fareBasis: true, meta: true,
          /*
           * The receipt now prints Invoice Amount / Amount Paid / Balance Due.
           * Without these four the block renders a zero against the full fare
           * and tells a rider who settled at ARRIVED that they still owe the
           * trip — the same failure the confirmation email had.
           */
          advancePaid: true, balanceDue: true, paymentMode: true,
          payments: {
            select: {
              amount: true, status: true, method: true,
              provider: true, providerPaymentId: true,
              paidAt: true, createdAt: true,
            },
            orderBy: { createdAt: 'desc' },
          },
          customer: { select: { user: { select: { name: true, email: true, phone: true } } } },
        },
      });
      if (!full) return;

      const gstConfig = await gstService
        .resolveConfig(inv.placeOfSupply)
        .catch(() => null);

      await email.sendInvoiceEmail({
        to: full.customer?.user?.email ?? null,
        name: full.customer?.user?.name ?? null,
        invoice: inv,
        booking: full,
        customer: full.customer?.user ?? null,
        seller: {
          address: inv.sellerAddress ?? gstConfig?.address ?? null,
          gstin: inv.sellerGstin ?? gstConfig?.gstin ?? null,
          legalName: inv.sellerLegalName ?? gstConfig?.legalName ?? null,
          phone: env.company?.phone || null,
          phoneAlt: env.company?.phoneAlt || null,
          supportEmail: env.company?.supportEmail || env.mail?.replyTo || 'support@abhicabs.in',
          website: env.company?.website || null,
        },
      });
    } catch (err) {
      console.error('[lifecycle] invoice email failed:', err.message);
    }
  })();

  // Day 11: one durable TripEvent marking the trip end. Lifecycle-boundary
  // write, not part of the ping firehose.
  try {
    await tripService.recordEnd(bookingId, { lat, lng, odometerKm });
  } catch (err) {
    console.error('[trip] failed to record end:', err.message);
  }

  emit(EVENTS.BOOKING_STATUS_CHANGED, {
    bookingId: booking.id,
    bookingNumber: booking.bookingNumber,
    status: 'COMPLETED',
    finalFare: settled,
  });

  return booking;
}

/**
 * PENDING -> EXPIRED.
 *
 * For the Day 12 sweeper: an unpaid booking whose pickup time has passed is
 * dead, but it is NOT a cancellation — nobody chose to cancel it, so no
 * cancellation fee applies and it should not appear in cancellation reporting.
 */
async function expire(bookingId, actor, meta) {
  return transition(bookingId, 'EXPIRED', actor, {
    meta,
    reason: 'Pickup time passed without confirmation',
    /*
     * An expired booking is an unpaid PENDING one — typically a rider who
     * applied a code, chose to pay upfront, and never completed the payment.
     * Without this the redemption made at create stays behind and the rider
     * is told the code is used on a trip that was never confirmed. Runs in
     * the transition's own transaction.
     */
    hook: (tx) => discountService.release(tx, bookingId),
  });
}

/* ------------------------------------------------------------------ *
 * Introspection
 * ------------------------------------------------------------------ */

/**
 * What can happen to this booking next, and who may do it.
 *
 * Lets the app and dispatch console render only the buttons that would actually
 * work, instead of showing an action that returns 409 when pressed.
 */
async function availableActions(bookingId, actor) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { id: true, status: true, customerId: true, pickupAt: true },
  });
  if (!booking) throw ApiError.notFound('Booking not found');

  if (actor.role === 'USER' && booking.customerId !== actor.id) {
    throw ApiError.notFound('Booking not found');
  }

  const next = STATUS_FLOW[booking.status] || [];
  const actions = next
    .filter((s) => s !== 'CANCELLED')
    .map((s) => ({
      status: s,
      label: TRANSITIONS[s]?.label || s.toLowerCase(),
      permission: TRANSITIONS[s]?.permission || null,
      availableToDriver: !!TRANSITIONS[s]?.allowDriver,
    }));

  return {
    bookingId: booking.id,
    currentStatus: booking.status,
    isActive: ACTIVE_STATUSES.includes(booking.status),
    isTerminal: next.length === 0,
    // Cancellation is deliberately separate: it is not a normal forward step,
    // it carries a fee, and it is available from several statuses at once.
    canCancel: ['PENDING', 'CONFIRMED', 'ALLOCATED', 'EN_ROUTE'].includes(booking.status),
    nextStatuses: actions,
  };
}

module.exports = {
  TRANSITIONS,
  transition,
  confirm,
  markAllocated,
  markEnRoute,
  markReached,
  startTrip,
  markArrived,
  completeTrip,
  recordTripDistance,
  recordTripDistanceAsDriver,
  expire,
  availableActions,
  explainRejection,
};
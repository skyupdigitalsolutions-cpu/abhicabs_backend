'use strict';

/**
 * src/queues/producers.js   — Day 12
 *
 * Bridges the in-process event bus to durable queue jobs. Same shape as the
 * Day 10 realtime bridge, but where that fans events out to WebSocket rooms
 * (ephemeral), this enqueues DURABLE background work.
 *
 *   booking.confirmed  -> notifications: booking confirmed to the customer
 *   allocation.made    -> notifications: driver assigned
 *   booking.cancelled  -> notifications: cancellation (+ refund line)
 *   booking.created    -> notifications: new-booking alert to admin numbers
 *   booking.vehicle_changed -> notifications: booking update to the customer
 *   payment.received   -> payments: post-capture side-effects
 *
 * One-way and fire-and-forget: an enqueue failure is logged, never thrown, so a
 * background-work hiccup cannot break the booking/payment path that emitted the
 * event. Wired once, from the API process, at boot.
 */

const { bus, EVENTS } = require('../lib/events');
const { QUEUE, enqueue } = require('./index');

/**
 * How long the confirmation email waits for a prepaid booking's capture.
 *
 * Three minutes covers an unhurried Razorpay checkout plus webhook delivery.
 * It is only a ceiling — the PAYMENT_RECEIVED trigger releases the email the
 * moment the money is confirmed, so the rider who pays in twenty seconds has
 * their mail in twenty seconds. The delay is what protects the rider who is
 * still typing their UPI PIN, and the one who abandons checkout entirely.
 *
 * Read from the environment so tuning it is not a deploy of changed code.
 */
const RECEIPT_EMAIL_DELAY_MS = Number(process.env.BOOKING_RECEIPT_EMAIL_DELAY_MS || 180000);

let wired = false;

function wire() {
  if (wired) return;
  wired = true;

  /*
   * "We've received your booking" — sent the moment a booking is created.
   *
   * Bookings used to confirm themselves at creation, so the BOOKING_CONFIRMED
   * push below fired on every booking and the rider always heard something.
   * Now every booking waits for an admin to confirm it, BOOKING_CONFIRMED only
   * fires then, and a rider who had just booked heard NOTHING — which read as
   * "notifications are broken". This fills that gap with honest wording: the
   * booking is received, not yet confirmed.
   */
  bus.on(EVENTS.BOOKING_CREATED, (p) => {
    add(QUEUE.NOTIFICATIONS, 'booking-received', {
      type: 'BOOKING_RECEIVED',
      bookingId: p.bookingId,
      to: null,
    });

    // ABHI_CABS_NEW_BOOKING_ALERT_ADMIN — to the admin numbers, once per
    // booking (runOnce key notif:ADMIN_NEW_BOOKING:<bookingId>).
    add(QUEUE.NOTIFICATIONS, 'admin-new-booking', {
      type: 'ADMIN_NEW_BOOKING',
      bookingId: p.bookingId,
      to: null,
    });

    /*
     * The confirmation EMAIL, deliberately behind the push and the SMS.
     *
     * A prepaid booking must exist before Razorpay checkout can open, so this
     * event always fires BEFORE the rider pays. Composing the email now reads
     * advancePaid=0 and mails a paid customer a demand for the full fare —
     * the bug this delay exists to close.
     *
     * ZERO (pay after the ride) has nothing to wait for and goes immediately.
     * Everything else waits out the window in which the capture webhook
     * normally lands; a rider who pays faster than that is covered by the
     * PAYMENT_RECEIVED trigger below, and runOnce guarantees only one of the
     * two actually sends.
     *
     * If the rider abandons checkout the delay simply expires and the email
     * goes out saying what is payable, which is the correct message.
     */
    add(
      QUEUE.NOTIFICATIONS,
      'booking-receipt',
      { type: 'BOOKING_RECEIPT', bookingId: p.bookingId, to: null },
      { delay: p.paymentMode === 'ZERO' ? 0 : RECEIPT_EMAIL_DELAY_MS },
    );
  });

  bus.on(EVENTS.BOOKING_CONFIRMED, (p) => {
    add(QUEUE.NOTIFICATIONS, 'booking-confirmed', {
      type: 'BOOKING_CONFIRMED',
      bookingId: p.bookingId,
      to: p.customerPhone || null,
    });
  });

  bus.on(EVENTS.ALLOCATION_MADE, (p) => {
    add(QUEUE.NOTIFICATIONS, 'driver-assigned', {
      type: 'DRIVER_ASSIGNED',
      bookingId: p.bookingId,
      to: p.customerPhone || null,
      // One driver SMS per allocation, not per booking: a re-assignment after
      // a release is new news for the rider; a redelivered job is not.
      dedupeKey: p.allocationId || null,
      extra: { vehicle: p.vehicleId || '', allocationId: p.allocationId || null },
    });
  });

  /*
   * ABHI_CABS_BOOKING_UPDATE_NOTIFICATION. A vehicle-class change or a fare
   * edit — the booking modifications the backend supports. Emitted by
   * bookingVehicle.service only after its transaction commits.
   *
   * dedupeKey is the event's own timestamp: each real change gets its own
   * SMS; BullMQ redelivering the same job does not. (The HTTP routes are
   * idempotency-keyed too, so a double-tapped button emits once.)
   */
  bus.on(EVENTS.BOOKING_VEHICLE_CHANGED, (p) => {
    add(QUEUE.NOTIFICATIONS, 'booking-updated', {
      type: 'BOOKING_UPDATED',
      bookingId: p.bookingId,
      to: null,
      dedupeKey: p.at || null,
      extra: { update: { from: p.from, to: p.to, total: p.total != null ? String(p.total) : null } },
    });
  });

  bus.on(EVENTS.BOOKING_CANCELLED, (p) => {
    add(QUEUE.NOTIFICATIONS, 'booking-cancelled', {
      type: 'BOOKING_CANCELLED',
      bookingId: p.bookingId,
      to: p.customerPhone || null,
      extra: { refund: p.refundAmount || '0.00' },
    });
  });

  bus.on(EVENTS.PAYMENT_RECEIVED, (p) => {
    add(QUEUE.PAYMENTS, 'post-capture', {
      paymentId: p.paymentId,
      bookingId: p.bookingId,
      purpose: p.purpose,
      amount: p.amount,
    });

    /*
     * The money has landed — no reason to keep the rider waiting for the
     * delayed copy above. Same type, same booking, so the same runOnce key:
     * this one wins the claim and the delayed job finds it taken and skips.
     *
     * A standalone collection has no booking behind it and nothing to mail.
     */
    if (p.bookingId) {
      add(QUEUE.NOTIFICATIONS, 'booking-receipt', {
        type: 'BOOKING_RECEIPT',
        bookingId: p.bookingId,
        to: null,
      });
    }
  });

  console.log('[queues] producers wired to event bus');
}

function add(queueName, jobName, data, opts = {}) {
  // Fire-and-forget. A failed enqueue must not break the emitting request.
  enqueue(queueName, jobName, data, opts).catch((err) => {
    console.error(`[queues] enqueue ${queueName}:${jobName} failed: ${err.message}`);
  });
}

module.exports = { wire };
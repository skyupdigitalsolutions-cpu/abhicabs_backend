'use strict';

/**
 * src/jobs/notification.job.js   — Day 12
 *
 * Handles the notifications queue: WhatsApp/SMS for booking confirmed, driver
 * assigned, and cancellation, the FCM push, and — for BOOKING_CONFIRMED — the
 * confirmation email carrying the fare.
 *
 * Idempotent via runOnce: the DURABLE record ("this notification was issued")
 * is written exactly once, keyed by (type, bookingId). The actual send is fired
 * after that record commits — at-least-once, which for an SMS is the right
 * trade (a rare duplicate text beats a silently dropped confirmation). Killing
 * the worker mid-job and letting BullMQ redeliver therefore produces exactly
 * one notification record, not two.
 */

const { prisma } = require('../config/prisma');
const env = require('../config/env');
const { runOnce } = require('./runOnce');
const notifyProvider = require('../services/providers/notify.provider');
const pushService = require('../services/push.service');
const emailService = require('../services/email.service');
const smsTemplateVars = require('../services/smsTemplateVars');

/** Message templates by notification type. Params fill the template. */
/* ---------------- formatting for reminder copy ---------------- */

/** "5:04 pm" in India time. The worker runs in UTC on Railway. */
function istTime(date) {
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}

/** "SKYUP Digital Solutions LLP, Dasarahalli Main Road, ..." -> "SKYUP Digital Solutions LLP" */
function placeName(address) {
  if (!address) return null;
  const head = String(address).split(',')[0].trim();
  return head.length > 1 ? head : String(address);
}

/* ---------------- formatting for the DLT SMS copy ---------------- */

/**
 * An SMS variable as DLT and the GSM-7 alphabet will actually accept it.
 *
 * TWO CONSTRAINTS, BOTH SILENT WHEN BROKEN:
 *
 *   1. One non-GSM character anywhere in the body — "₹", a curly quote, an
 *      en dash, a Kannada or Devanagari place name — flips the whole message
 *      to UCS-2. That halves the per-part length to 70 characters and bills
 *      accordingly, and some operators drop the message rather than re-encode
 *      it. So everything here is stripped to plain ASCII.
 *   2. Operators reject or truncate a variable longer than 30 characters.
 *      Truncating HERE, deliberately, is better than having the gateway do it
 *      somewhere mid-word or refuse the send outright.
 */
function smsVar(value, max = env.msg91.smsVarMax) {
  if (value == null) return '';
  const ascii = String(value)
    .normalize('NFKD')
    // Curly quotes / dashes that sneak in from addresses and admin input.
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2010-\u2015]/g, '-')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return ascii.length > max ? `${ascii.slice(0, max - 1).trim()}.` : ascii;
}

/**
 * Segments that carry no information for a rider reading a text: the country,
 * the state, and a six-digit PIN. Dropping them is what makes room for the
 * parts that identify the place — "Dasarahalli, Sahakar Nagar" beats
 * "Bengaluru, Karnataka, India" in the same number of characters.
 */
const ADDRESS_NOISE = /^(india|bharat|karnataka|ka|\d{6}|[a-z .]*\s\d{6})$/i;

/**
 * As much of an address as will fit in one SMS variable.
 *
 * placeName (used by the push copy) keeps only the text before the first
 * comma, which turned "SKYUP Digital Solutions, Dasarahalli Main Road,
 * Sahakar Nagar, Bengaluru" into just the company name. This keeps adding
 * comma-separated segments while they fit, so the rider gets the road and the
 * locality too.
 *
 * WHOLE SEGMENTS, NOT A HARD CUT. Truncating the joined string mid-word gives
 * "SKYUP Digital Solutions, Dasarahal." — the half-word reads like a bug. An
 * address that overflows simply stops at the last segment that fit.
 */
function addressForSms(raw, max = env.msg91.smsVarMax) {
  if (!raw) return '';

  const seen = new Set();
  const segments = [];
  for (const part of String(raw).split(',')) {
    // A trailing PIN rides along inside a segment ("Bengaluru 560092") as
    // often as it gets one of its own.
    const clean = smsVar(part, max).replace(/\s*\b\d{6}\b\s*$/, '').trim();
    if (!clean || ADDRESS_NOISE.test(clean)) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;   // "Bengaluru, Bengaluru Urban"
    seen.add(key);
    segments.push(clean);
  }
  if (!segments.length) return '';

  let out = segments[0];
  for (const segment of segments.slice(1)) {
    const next = `${out}, ${segment}`;
    if (next.length > max) break;
    out = next;
  }
  return out;
}

/** "28 Oct 9:00 am" in India time — short, because it shares a variable. */
function istShort(date) {
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return null;
  return d
    .toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    })
    .replace(/,/g, '');
}

/**
 * "2,450.00" — the same number emailService.formatAmount produces, WITHOUT the
 * rupee sign. The approved template already prints "Rs.", and "₹" is not in
 * GSM-7 (see smsVar).
 */
function plainAmount(value) {
  const formatted = emailService.formatAmount(value);
  return formatted ? formatted.replace(/^₹/, '') : null;
}

/**
 * The four variables of the approved booking-confirmed template, in order:
 *
 *   Booking ID: ##var1##
 *   Trip details: ##var2##
 *   Scheduled date and vehicle: ##var3##
 *   Estimated fare: Rs. ##var4##
 *
 * Returns null when the fare cannot be read — a confirmation SMS quoting a
 * blank or "NaN" fare is worse than no SMS, and the push and email still go.
 */
/**
 * The variable NAMES this template uses, in the order the message reads them.
 *
 * MSG91 matches variables BY NAME, not by position — a name that is not in the
 * approved template substitutes nothing, which is why the first live message
 * arrived with every field blank while the fixed text came through intact.
 *
 * The names belong to whatever MSG91 generated when the DLT template was
 * imported, not to this code, so they are an env var: open the template in
 * MSG91 -> SMS -> Templates, read the six names off the body, and set
 * MSG91_BOOKING_VARS to them in this order:
 *
 *   booking id, pickup, drop, date, vehicle, fare
 */
const BOOKING_SMS_VARS = () => env.msg91.bookingVars;

/**
 * The six values of the approved booking-confirmed template:
 *
 *   Booking ID: ##1##
 *   Trip: ##2## to ##3##
 *   Date: ##4##
 *   Vehicle: ##5##
 *   Estimated fare: Rs. ##6##
 *
 * Each sits in its OWN variable, so each gets the full 30-character DLT
 * allowance — the pickup and drop no longer have to share one.
 *
 * Returns null when the fare cannot be read: a confirmation quoting a blank
 * fare is worse than no SMS, and the push and email still go out.
 */
function bookingConfirmedSmsVars(b) {
  const amount = plainAmount(b.finalFare ?? b.estimatedFare);
  if (!amount) return null;

  /*
   * A place name can come back empty — smsVar strips non-ASCII, so an address
   * stored entirely in Kannada or Devanagari reduces to "". The fallbacks keep
   * the line readable rather than printing "Trip:  to Mysuru".
   *
   * A local rental has no destination; its drop is the pickup again, so the
   * template's "to" slot says so instead of sitting empty.
   */
  const from = addressForSms(b.pickupAddress) || 'pickup point';
  const to =
    b.tripType === 'HOURLY'
      ? 'local rental'
      : addressForSms(b.dropAddress) || 'drop point';

  const values = [
    smsVar(b.bookingNumber),
    from,
    to,
    smsVar(istShort(b.pickupAt)),
    smsVar(b.vehicleClass),
    smsVar(amount),
  ];

  // Zipped against the configured names. A short MSG91_BOOKING_VARS silently
  // dropping the last fields is the one failure mode worth shouting about.
  const names = BOOKING_SMS_VARS();
  if (names.length < values.length) {
    console.error(
      `[notification] MSG91_BOOKING_VARS has ${names.length} names but the ` +
        `template needs ${values.length} — the SMS will arrive incomplete`,
    );
  }

  return Object.fromEntries(values.map((value, i) => [names[i] || `var${i + 1}`, value]));
}

const TEMPLATES = {
  // Sent ~1 hour before pickup by the trip-reminder sweeper (jobs/scheduled).
  // Push-only today — the sweeper sends no phone number.
  TRIP_REMINDER: {
    channel: 'whatsapp',
    template: 'trip_reminder',
    render: (b) => ({
      bookingNumber: b.bookingNumber,
      time: istTime(b.pickupAt),
      pickup: placeName(b.pickupAddress),
      // A local rental has no destination — its "drop" is the pickup again.
      drop: b.tripType === 'HOURLY' ? null : placeName(b.dropAddress),
    }),
  },

  /*
   * THE RIDER'S CONFIRMATION — SENT AT BOOKING, NOT AT ADMIN CONFIRM.
   *
   * This type fires from BOOKING_CREATED, the moment the rider finishes
   * booking in the app. It carries the "Your booking is confirmed!" DLT SMS.
   *
   * The admin's confirm step is INTERNAL DISPATCH WORK: it decides which car
   * goes, not whether the trip is happening. Making the rider wait for it
   * meant someone could book at 11pm and hear nothing until morning, which
   * reads as a failed booking. So the rider is told immediately, and
   * BOOKING_CONFIRMED below has become the internal event.
   *
   * `amount` is pre-formatted here rather than in the push copy so the
   * channels can never quote the rider different numbers. `sms` carries the
   * DLT template's four variables, already ASCII-clean and length-capped —
   * the provider substitutes them by name and reformats nothing.
   */
  BOOKING_RECEIVED: {
    channel: 'sms',
    template: 'booking_confirmed',
    render: (b) => ({
      bookingNumber: b.bookingNumber,
      pickup: b.pickupAddress,
      amount: emailService.formatAmount(b.finalFare ?? b.estimatedFare),
      sms: bookingConfirmedSmsVars(b),
    }),
  },

  /*
   * The admin's confirm step. NO SMS — the rider already got one at booking,
   * and a second identical text would read as a duplicate send.
   *
   * `booking_confirmed_internal` is deliberately NOT mapped in
   * notify.provider's SMS_KIND, so this logs rather than sends. Leaving the
   * type in place keeps the push, the email and the notification record that
   * ops and the app's notification list rely on.
   */
  BOOKING_CONFIRMED: {
    channel: 'whatsapp',
    template: 'booking_confirmed_internal',
    render: (b) => ({
      bookingNumber: b.bookingNumber,
      pickup: b.pickupAddress,
      amount: emailService.formatAmount(b.finalFare ?? b.estimatedFare),
    }),
  },
  /*
   * ABHI_CABS_DRIVER_CONFIRMED. Sent once per ALLOCATION (dedupeKey =
   * allocationId), so a booking that is released and assigned again tells the
   * rider about the new driver, while a redelivered job still sends once.
   * The driver, phone and car are loaded from that allocation (loadAssignment).
   */
  DRIVER_ASSIGNED: {
    channel: 'sms',
    template: 'driver_assigned',
    load: loadAssignment,
    render: (b) => ({
      bookingNumber: b.bookingNumber,
      vehicle: b.vehicle || '',
      ...smsBlock(smsTemplateVars.driverConfirmed(b)),
    }),
  },
  // ABHI_CABS_BOOKING_CANCELLATION_CONFIRMATION — after the cancel commits.
  BOOKING_CANCELLED: {
    channel: 'sms',
    template: 'booking_cancelled',
    render: (b) => ({
      bookingNumber: b.bookingNumber,
      refund: b.refund || '0.00',
      ...smsBlock(smsTemplateVars.cancellation(b)),
    }),
  },
  /*
   * ABHI_CABS_NEW_BOOKING_ALERT_ADMIN — to MSG91_ADMIN_ALERT_PHONES, not to the
   * rider (audience: 'admins'). No push: PUSH has no entry for it, so the
   * rider's devices are never touched by this type.
   */
  ADMIN_NEW_BOOKING: {
    channel: 'sms',
    template: 'admin_new_booking',
    audience: 'admins',
    render: (b) => ({
      bookingNumber: b.bookingNumber,
      ...smsBlock(smsTemplateVars.adminNewBooking(b)),
    }),
  },
  /*
   * ABHI_CABS_BOOKING_UPDATE_NOTIFICATION — after a vehicle-class change or a
   * fare edit commits (BOOKING_VEHICLE_CHANGED). One per change: dedupeKey is
   * the event's timestamp, so two genuine edits send two texts and a
   * redelivered job sends one. No push here: bookingVehicle.service already
   * pushes the rider for this change itself.
   */
  BOOKING_UPDATED: {
    channel: 'sms',
    template: 'booking_updated',
    render: (b) => ({
      bookingNumber: b.bookingNumber,
      ...smsBlock(smsTemplateVars.bookingUpdate(b)),
    }),
  },
};

/**
 * A builder result -> the params the notify provider reads. `sms` stays null
 * when the variables could not be built, and the provider then refuses to
 * send (status SKIPPED) rather than send ##var## placeholders.
 */
function smsBlock(result) {
  return {
    sms: result.vars || null,
    smsError: result.error || null,
    smsCompacted: result.compacted && result.compacted.length ? result.compacted : undefined,
  };
}

/**
 * The driver, their phone and the car for ABHI_CABS_DRIVER_CONFIRMED.
 *
 * From the allocation the event names. An allocation made with no driver
 * means the vehicle's own regular driver takes the trip (as the admin panel
 * says when the driver field is left empty), so that driver is used.
 */
async function loadAssignment(tx, booking, data) {
  const allocationId = data.extra?.allocationId || data.dedupeKey || null;
  const allocation = await tx.allocation.findFirst({
    where: allocationId ? { id: allocationId } : { bookingId: data.bookingId, status: 'ACTIVE' },
    orderBy: { createdAt: 'desc' },
    select: {
      vehicle: {
        select: {
          registrationNumber: true,
          makeModel: true,
          drivers: { select: { user: { select: { name: true, phone: true } } }, take: 1 },
        },
      },
      driver: { select: { user: { select: { name: true, phone: true } } } },
    },
  });
  if (!allocation) return { assignment: null };
  const driverUser = allocation.driver?.user || allocation.vehicle?.drivers?.[0]?.user || null;
  return {
    assignment: {
      driverName: driverUser?.name || null,
      driverPhone: driverUser?.phone || null,
      vehicleModel: allocation.vehicle?.makeModel || null,
      registrationNumber: allocation.vehicle?.registrationNumber || null,
    },
  };
}

/** Push (FCM) copy by notification type — title/body shown in the tray. */
const PUSH = {
  // "In an hour you have a trip from here to here."
  TRIP_REMINDER: (b) => {
    const p = b.params || {};
    const route = p.drop ? `from ${p.pickup} to ${p.drop}` : `from ${p.pickup}`;
    return {
      title: 'Your trip is in an hour',
      body: p.time
        ? `Pickup at ${p.time} ${route}. Please be ready at the pickup point.`
        : `Your trip ${route} starts in about an hour.`,
    };
  },
  /*
   * Fires at booking, alongside the confirmation SMS.
   *
   * The old copy said "we'll notify you as soon as it's confirmed" — written
   * when the rider genuinely was waiting on the admin. It cannot stay now
   * that a text saying "Your booking is confirmed!" lands in the same second;
   * two channels contradicting each other is worse than either alone.
   *
   * The fare goes in the tray so the rider sees the number without opening
   * anything. A booking with no readable fare gets the shorter line rather
   * than a push that trails off.
   */
  BOOKING_RECEIVED: (b) => {
    const amount = b.params?.amount || null;
    return {
      title: 'Booking confirmed',
      body: amount
        ? `Your booking ${b.bookingNumber} is confirmed. Estimated fare ${amount}.`
        : `Your booking ${b.bookingNumber} is confirmed.`,
    };
  },

  /*
   * The admin's confirm step, now INTERNAL. No push — the rider was told at
   * booking, and a second "Booking confirmed" an hour later invites the
   * question of which one was real. The trip screen still flips live via
   * BOOKING_STATUS_CHANGED, and ops still get the notification record.
   */
  BOOKING_CONFIRMED: null,
  DRIVER_ASSIGNED: (b) => ({
    title: 'Driver assigned',
    body: `A driver has been assigned to booking ${b.bookingNumber}.`,
  }),
  BOOKING_CANCELLED: (b) => ({
    title: 'Booking cancelled',
    body: `Booking ${b.bookingNumber} was cancelled.`,
  }),
};

/**
 * Types that also get an email. Keyed so adding one is a line, not a branch.
 *
 * Moved from BOOKING_CONFIRMED to BOOKING_RECEIVED with the SMS. The three
 * rider-facing channels now leave together at booking and say the same thing;
 * leaving the email on the admin's confirm would have had the rider read
 * "Booking confirmed" twice, hours apart, with the fare breakdown arriving
 * long after the text that quoted the fare.
 */
/*
 * ---------------------------------------------------------------------------
 * WHY THE EMAIL IS NO LONGER PART OF BOOKING_RECEIVED
 * ---------------------------------------------------------------------------
 * The push and the SMS want to go out the instant the rider finishes booking.
 * The EMAIL does not, and that difference is the second half of the
 * "paid in full, but the mail says payment due" bug.
 *
 * A prepaid booking has to exist before Razorpay checkout can open — payment
 * .service.createOrder takes a bookingId — so BOOKING_CREATED always fires
 * BEFORE the rider pays. An email composed at that moment reads advancePaid=0
 * and balanceDue=total, which is true for about a minute and wrong for the
 * rest of the booking's life. The push says "booking confirmed" and needs no
 * payment figures; the email is the durable fare record and needs them right.
 *
 * So BOOKING_RECEIPT is its own email-only type, enqueued twice on purpose:
 *
 *   - on BOOKING_CREATED, DELAYED (immediately for a pay-after-ride booking,
 *     which has nothing to wait for);
 *   - on PAYMENT_RECEIVED, immediately, so someone who pays in twenty seconds
 *     is not kept waiting for the delay to expire.
 *
 * Both carry the same runOnce key, so whichever arrives first sends and the
 * other is skipped. Exactly one email, composed after the money has landed in
 * the overwhelming majority of cases, and never two.
 */
const EMAIL_TYPES = new Set(['BOOKING_RECEIPT']);

/** Types that have no SMS/WhatsApp leg and no push — the email IS the job. */
const EMAIL_ONLY_TYPES = new Set(['BOOKING_RECEIPT']);

/**
 * The confirmation email.
 *
 * A SECOND QUERY, DELIBERATELY. The runOnce transaction selects only what the
 * SMS/push templates need, and widening it would make every notification type
 * pay for columns one of them uses. This runs outside the transaction — a mail
 * round trip must not hold a database lock, exactly as the invoice email at
 * COMPLETED does not.
 *
 * Never throws: sendBookingConfirmedEmail swallows provider errors, and the
 * catch here covers the query. A failed email must not fail the job, because a
 * BullMQ retry would find the runOnce record already written, skip to this
 * point, and re-send a push the rider has already seen.
 */
async function sendConfirmationEmail(bookingId) {
  try {
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        bookingNumber: true,
        tripType: true,
        vehicleClass: true,
        pickupAddress: true,
        dropAddress: true,
        pickupAt: true,
        returnAt: true,
        distanceKm: true,
        estimatedFare: true,
        finalFare: true,
        advancePaid: true,
        balanceDue: true,
        paymentMode: true,
        fareBasis: true,
        guestName: true,
        /*
         * THE PAYMENTS, not just the counters.
         *
         * advancePaid / balanceDue are moved by the capture webhook, which can
         * land after this email is composed — that gap is why a rider who paid
         * through Razorpay was mailed a document saying the full fare was
         * still due. paymentState reads these rows as a second opinion and
         * takes whichever figure is higher, so a capture that has been written
         * but not yet rolled into the counter still reads as paid.
         *
         * Also supplies the method, date and gateway reference printed under
         * "Amount Paid" — the line a rider matches against their statement.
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
        customer: { select: { user: { select: { name: true, email: true } } } },
      },
    });
    if (!booking) return null;

    return await emailService.sendBookingConfirmedEmail({
      to: booking.customer?.user?.email ?? null,
      name: booking.customer?.user?.name ?? null,
      booking,
    });
  } catch (err) {
    console.error(`[notification] confirmation email failed for ${bookingId}: ${err.message}`);
    return { failed: true, error: err.message };
  }
}

/**
 * @param {import('bullmq').Job} job  data: { type, bookingId, to, extra }
 */
async function handle(job) {
  const { type, bookingId, to, extra = {} } = job.data;

  /*
   * EMAIL-ONLY TYPES SHORT-CIRCUIT HERE.
   *
   * They have no TEMPLATES entry — no DLT template, no channel, no push copy —
   * so the lookup below would throw. The runOnce claim is still taken, on the
   * type's own key, which is what makes the two producers of BOOKING_RECEIPT
   * (the delayed one from booking, the immediate one from the capture)
   * collapse into a single send.
   */
  if (EMAIL_ONLY_TYPES.has(type)) {
    const outcome = await runOnce(
      `notif:${type}:${bookingId}`,
      'notifications',
      async (tx) => {
        const exists = await tx.booking.findUnique({
          where: { id: bookingId },
          select: { bookingNumber: true },
        });
        if (!exists) throw new Error(`[notification] booking ${bookingId} not found`);
        return { bookingNumber: exists.bookingNumber, recordedAt: new Date().toISOString() };
      },
      job.data,
    );

    if (outcome.skipped) {
      console.log(`[notification] ${type} for booking …${String(bookingId).slice(-6)} already sent — skipped`);
      return { skipped: true };
    }

    // After the claim committed, exactly as the main path does. The send is
    // best-effort: sendBookingConfirmedEmail never throws, so a provider
    // outage cannot fail the job and have BullMQ redeliver it into a skip.
    const emailResult = await sendConfirmationEmail(bookingId);
    console.log(
      `[notification] ${type} ${outcome.result.bookingNumber} -> email ` +
        (emailResult?.skipped ? emailResult.reason : emailResult?.failed ? 'FAILED' : 'sent'),
    );
    return {
      emailed: !!(emailResult && !emailResult.skipped && !emailResult.failed),
      bookingNumber: outcome.result.bookingNumber,
    };
  }

  const tpl = TEMPLATES[type];
  if (!tpl) throw new Error(`[notification] unknown type "${type}"`);

  // Dedupe key: one notification of a given type per booking. A redelivered job
  // with the same key is a no-op.
  //
  // dedupeKey narrows it for types that can legitimately happen more than once
  // per booking: one driver SMS per allocation, one update SMS per change.
  const key = `notif:${type}:${bookingId}${job.data.dedupeKey ? `:${job.data.dedupeKey}` : ''}`;

  const outcome = await runOnce(
    key,
    'notifications',
    async (tx) => {
      // The durable effect: read the booking (for template params) and record
      // the intent inside the transaction. We do not send here — the send is a
      // non-transactional external call fired after commit.
      const booking = await tx.booking.findUnique({
        where: { id: bookingId },
        // dropAddress / pickupAt / tripType: the trip reminder names the
        // route and the pickup time.
        // estimatedFare / finalFare: BOOKING_CONFIRMED quotes the amount in
        // the push and the WhatsApp params.
        // vehicleClass / guestPhone / customer.user.phone: the confirmation
        // SMS names the vehicle and needs somewhere to send the text.
        select: {
          bookingNumber: true,
          pickupAddress: true,
          dropAddress: true,
          pickupAt: true,
          tripType: true,
          vehicleClass: true,
          estimatedFare: true,
          finalFare: true,
          customerId: true,
          guestPhone: true,
          // Variable 1 of the four newer DLT templates is "booking id +
          // customer name".
          guestName: true,
          customer: { select: { user: { select: { phone: true, name: true } } } },
        },
      });
      if (!booking) throw new Error(`[notification] booking ${bookingId} not found`);

      // The class's display name ("Swift Dzire CNG") for the SMS copy, and
      // anything a type needs beyond the booking (the driver's allocation).
      const catalog = await tx.vehicleCatalog.findUnique({
        where: { key: booking.vehicleClass },
        select: { name: true },
      });
      const loaded = tpl.load ? await tpl.load(tx, booking, job.data) : {};

      /*
       * THE PHONE IS RESOLVED HERE, NOT TAKEN FROM THE JOB.
       *
       * Producers pass `to: p.customerPhone`, and nothing emits customerPhone —
       * lifecycle.confirm emits bookingId / bookingNumber / customerId /
       * pickupAt and no number. So `to` was always null and the SMS leg below
       * never ran, for any type. Reading the number from the booking makes
       * every notification type work regardless of what its producer happens
       * to put on the event; a producer that DOES send one still wins.
       *
       * guestPhone first: on a guest booking the user row deliberately has no
       * phone, and the booking is the only place the rider's number exists.
       */
      const phone = to || booking.guestPhone || booking.customer?.user?.phone || null;

      return {
        bookingNumber: booking.bookingNumber,
        customerId: booking.customerId, // == User.id — the push target
        to: phone,
        channel: tpl.channel,
        template: tpl.template,
        params: tpl.render({ ...booking, vehicleName: catalog?.name || null, ...loaded, ...extra }),
        recordedAt: new Date().toISOString(),
      };
    },
    job.data
  );

  if (outcome.skipped) {
    // Already recorded (and, on the happy path, already sent) by a prior
    // delivery. Do nothing — this is the "one effect, not two" branch.
    console.log(`[notification] ${type} for booking …${String(bookingId).slice(-6)} already sent — skipped`);
    return { skipped: true };
  }

  // Fire the actual send AFTER the record committed. If this throws, the job
  // fails and BullMQ retries — but the record already exists, so the retry's
  // runOnce SKIPS the effect and (below) we still attempt the send. A rare
  // double-send is acceptable; a dropped confirmation is not.
  const rec = outcome.result;

  // 1) WhatsApp/SMS. Only when a phone number is present.
  //
  //    CAUGHT. This used to be a bare await, so a provider failure threw
  //    before the push below ever ran — and on retry runOnce reports the
  //    record as done and the handler returns early, so the push was lost for
  //    good, not merely delayed. The msg91 provider is a stub that ALWAYS
  //    throws, so NOTIFY_PROVIDER=msg91 plus an auth key (now set for login
  //    SMS) would have silently killed every push. A failure here is logged
  //    and the push still goes out.
  //
  //    Recipients: the rider's number for every type except the admin alert,
  //    which goes to each configured admin number instead. Each send is
  //    caught on its own, so one bad admin number does not stop the others.
  const recipients = tpl.audience === 'admins'
    ? env.msg91.adminAlertPhones
    : (rec.to ? [rec.to] : []);

  if (rec.params?.smsError) {
    // Not sendable as built (missing driver, over-long value, ...). The
    // provider will refuse it too; this line says WHY.
    console.error(`[notification] ${type} ${rec.bookingNumber}: SMS not sent — ${rec.params.smsError}`);
  } else if (rec.params?.smsCompacted) {
    console.warn(
      `[notification] ${type} ${rec.bookingNumber}: shorter wording used for ` +
        `${rec.params.smsCompacted.join(', ')} to stay within ${env.msg91.smsVarMax} chars`,
    );
  }

  let sendResult = null;
  let sendCount = 0;
  if (recipients.length) {
    const provider = notifyProvider.getProvider();
    for (const recipient of recipients) {
      try {
        sendResult = await provider.send({
          to: recipient,
          channel: rec.channel,
          template: rec.template,
          params: rec.params,
        });
        if (sendResult?.status === 'SENT') sendCount += 1;
      } catch (err) {
        console.error(`[notification] ${rec.channel} failed for ${type} ${bookingId}: ${err.message}`);
      }
    }
  } else if (tpl.audience === 'admins') {
    console.warn(`[notification] ${type} ${rec.bookingNumber}: MSG91_ADMIN_ALERT_PHONES is empty — admin SMS skipped`);
  } else {
    console.warn(`[notification] ${type} ${rec.bookingNumber}: no phone on the booking — ${rec.channel} skipped`);
  }

  // 2) FCM push to the customer's devices. Independent of the phone channel and
  //    best-effort: a push failure must NOT fail the job (a retry would only be
  //    skipped by runOnce, and push is a lossy-tolerable channel). The SMS/
  //    WhatsApp path above remains the durable one.
  const pushTpl = PUSH[type];
  let pushResult = null;
  if (rec.customerId && pushTpl) {
    try {
      const { title, body } = pushTpl(rec);
      pushResult = await pushService.pushToUser(rec.customerId, {
        title,
        body,
        data: {
          type,
          bookingId: String(bookingId),
          bookingNumber: String(rec.bookingNumber),
        },
      });
    } catch (err) {
      console.error(`[notification] push failed for ${type} ${bookingId}: ${err.message}`);
    }
  }

  // 3) Email, for the types that have one. Same best-effort contract as the
  //    push: it sits inside the runOnce'd branch, so it goes out once per
  //    booking, and it cannot fail the job.
  let emailResult = null;
  if (EMAIL_TYPES.has(type)) {
    emailResult = await sendConfirmationEmail(bookingId);
  }

  // One line per notification, in production too. Completed jobs are not
  // logged there (workers/index.js), so without this a notification that ran
  // and one that never ran looked identical in the worker log.
  console.log(
    `[notification] ${type} ${rec.bookingNumber} -> ` +
      (sendResult
        ? `${rec.channel} ${sendResult.status}${sendResult.messageId ? ` (${sendResult.messageId})` : ''}` +
          (recipients.length > 1 ? ` [${sendCount}/${recipients.length} recipients]` : '') + ' | '
        : recipients.length ? `${rec.channel} FAILED | ` : '') +
      (pushResult ? `push ${JSON.stringify(pushResult)}` : 'no push for this type') +
      (emailResult
        ? ` | email ${emailResult.skipped ? emailResult.reason : emailResult.failed ? 'FAILED' : 'sent'}`
        : ''),
  );

  return {
    sent: sendCount > 0,
    pushed: !!(rec.customerId && pushTpl),
    emailed: !!(emailResult && !emailResult.skipped && !emailResult.failed),
    bookingNumber: rec.bookingNumber,
  };
}

module.exports = { handle };
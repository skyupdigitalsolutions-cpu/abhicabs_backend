'use strict';

/**
 * src/services/smsTemplateVars.js
 *
 * The VARIABLES for the four DLT templates added on top of the existing MSG91
 * integration:
 *
 *   ABHI_CABS_BOOKING_CANCELLATION_CONFIRMATION  -> cancellation()
 *   ABHI_CABS_NEW_BOOKING_ALERT_ADMIN            -> adminNewBooking()
 *   ABHI_CABS_BOOKING_UPDATE_NOTIFICATION        -> bookingUpdate()
 *   ABHI_CABS_DRIVER_CONFIRMED                   -> driverConfirmed()
 *
 * Only the variables. The fixed text, support numbers, email, website and
 * sender id live in the approved template inside MSG91 (flow API) and are
 * never built or altered here, so they cannot drift from what DLT approved.
 *
 * Pure: no database, no network. notification.job loads the rows and calls
 * these; tests call them directly with sample bookings.
 *
 * ---------------------------------------------------------------------------
 * NO SILENT TRUNCATION
 * ---------------------------------------------------------------------------
 * The booking-confirmed SMS (notification.job -> smsVar) cuts an over-long
 * value with a ".". These templates do not. Each variable is offered as a
 * list of CANDIDATES, most detailed first — "Ravi Kumar Shetty", then "Ravi";
 * a full address, then the locality, then the city. The first candidate that
 * fits the limit is used, and when it is not the first one the result says so
 * (`compacted`) so the job can log it. If no candidate fits, the result is an
 * error and the SMS is NOT sent: a message with half a booking number or a
 * cut-off phone number is worse than none.
 *
 * Every builder returns either
 *   { vars: { var1: '...', ... }, compacted: ['var2'] }
 * or
 *   { error: 'why it cannot be sent' }
 */

const env = require('../config/env');

/* ------------------------------------------------------------------ *
 * Text helpers
 * ------------------------------------------------------------------ */

/**
 * Plain ASCII, single-spaced — same character rules as notification.job's
 * smsVar (one non-GSM character flips the whole SMS to UCS-2), but WITHOUT
 * the length cut. Length is decided by pick() below.
 */
function ascii(value) {
  if (value == null) return '';
  return String(value)
    .normalize('NFKD')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2010-\u2015]/g, '-')
    .replace(/₹/g, 'Rs ')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** "swift-dzire" -> "Swift Dzire". Fallback when the catalogue has no name. */
function titleCase(value) {
  return ascii(String(value || '').replace(/[-_]+/g, ' '))
    .toLowerCase()
    .replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

/** Unique, non-empty, in order. */
function uniq(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const v = ascii(item);
    if (!v || seen.has(v.toLowerCase())) continue;
    seen.add(v.toLowerCase());
    out.push(v);
  }
  return out;
}

/**
 * "Ravi Kumar Shetty" -> ["Ravi Kumar Shetty", "Ravi S", "Ravi"].
 * First name plus last initial before first name alone: still tells two
 * Ravis apart.
 */
function nameCandidates(name) {
  const full = ascii(name);
  if (!full) return [];
  const words = full.split(' ');
  const first = words[0];
  const lastInitial = words.length > 1 ? words[words.length - 1][0] : null;
  return uniq([full, lastInitial ? `${first} ${lastInitial}` : null, first].filter(Boolean));
}

/** Any Indian mobile -> its 10 digits, or null. Same rule as sms.service. */
function mobile10(raw) {
  if (raw == null) return null;
  const digits = String(raw).replace(/\D/g, '').slice(-10);
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

/** 3560 -> "3,560.00" (no rupee sign: "₹" is not GSM-7). */
function amount(value) {
  const n = Number(value);
  if (value == null || value === '' || !Number.isFinite(n)) return null;
  return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** 3560 -> "3,560"; 3999.5 -> "3,999.50". Paise only when there are any. */
function amountShort(value) {
  const full = amount(value);
  return full ? full.replace(/\.00$/, '') : null;
}

/* ------------------------------------------------------------------ *
 * Dates — always India time; the worker runs in UTC.
 * ------------------------------------------------------------------ */

function istParts(date) {
  const d = new Date(date);
  if (date == null || Number.isNaN(d.getTime())) return null;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    })
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  );
  const period = String(parts.dayPeriod || '').toUpperCase();
  return {
    day: parts.day,
    month: parts.month,
    year: parts.year,
    hour: parts.hour,
    minute: parts.minute,
    period,
  };
}

/** "22 Nov 7 PM" / "22 Nov 9:30 AM" — template 1 and 3 examples. */
function whenShort(date) {
  const p = istParts(date);
  if (!p) return null;
  const time = p.minute === '00' ? `${p.hour} ${p.period}` : `${p.hour}:${p.minute} ${p.period}`;
  return `${p.day} ${p.month} ${time}`;
}

/**
 * The same moment, shorter each time — for the 30-character DLT limit:
 *   "22 Nov 7 PM" -> "22 Nov 7PM" -> "22/11 7PM"
 * Never loses the day, the month or the time.
 */
function whenVariants(date) {
  const p = istParts(date);
  if (!p) return [];
  const time = p.minute === '00' ? `${p.hour}` : `${p.hour}:${p.minute}`;
  const month = String(new Date(date).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', month: 'numeric' }));
  return uniq([`${p.day} ${p.month} ${time} ${p.period}`, `${p.day} ${p.month} ${time}${p.period}`, `${p.day}/${month} ${time}${p.period}`]);
}

/** "27 Nov 2026, 7:00 PM" — template 2 example. */
function whenLong(date) {
  const p = istParts(date);
  if (!p) return null;
  return `${p.day} ${p.month} ${p.year}, ${p.hour}:${p.minute} ${p.period}`;
}

/* ------------------------------------------------------------------ *
 * Places
 * ------------------------------------------------------------------ */

/** Country, state, PIN — no use to someone reading a text. */
const ADDRESS_NOISE = /^(india|bharat|karnataka|ka|\d{6}|[a-z .]*\s\d{6})$/i;

/**
 * Candidates for ONE address, most informative first. For
 * "Kempegowda Intl Airport T2, Devanahalli, Bengaluru, Karnataka 560300":
 *
 *   1. first segment + city    "Kempegowda Intl Airport T2 Bengaluru"
 *   2. first segment           "Kempegowda Intl Airport T2"
 *   3. locality + city         "Devanahalli Bengaluru"
 *   4. locality                "Devanahalli"
 *   5. city                    "Bengaluru"
 *
 * The locality (the segment before the city) is what keeps a long in-city
 * trip from collapsing to "Bengaluru to Bengaluru".
 */
function placeCandidates(raw) {
  if (!raw) return [];
  const segments = uniq(
    String(raw)
      .split(',')
      .map((s) => ascii(s).replace(/\s*\b\d{6}\b\s*$/, '').trim())
      .filter((s) => s && !ADDRESS_NOISE.test(s)),
  );
  if (!segments.length) return [];
  if (segments.length === 1) return segments;
  const first = segments[0];
  const city = segments[segments.length - 1];
  const locality = segments.length > 2 ? segments[segments.length - 2] : null;
  return uniq([
    `${first} ${city}`,
    first,
    locality && `${locality} ${city}`,
    locality,
    city,
  ].filter(Boolean));
}

/**
 * Every "pickup to drop" wording, most detailed first. A local (HOURLY)
 * rental has no destination, so it reads "Local rental from X".
 */
function routeCandidates(b) {
  const from = placeCandidates(b.pickupAddress);
  if (!from.length) return [];
  if (b.tripType === 'HOURLY') return from.map((f) => `Local rental from ${f}`);

  const to = placeCandidates(b.dropAddress);
  if (!to.length) return [];

  // Pairs ordered by total detail lost, so "A1 to B1" beats "A1 to B3" beats
  // "A3 to B3".
  // "Bengaluru to Bengaluru" says nothing, so a pair whose two ends read the
  // same is dropped — unless the trip really is within one named place.
  const pairs = [];
  from.forEach((f, i) => to.forEach((t, j) => {
    if (f.toLowerCase() === t.toLowerCase() && !(i === 0 && j === 0)) return;
    pairs.push({ text: `${f} to ${t}`, rank: i + j });
  }));
  return uniq(pairs.sort((a, c) => a.rank - c.rank).map((p) => p.text));
}

/**
 * Destination alone — "To Kalaburagi". The rider knows where they are being
 * picked up; where they are going is the part that identifies the trip.
 */
function destinationCandidates(b) {
  if (b.tripType === 'HOURLY') return ['Local rental'];
  return placeCandidates(b.dropAddress).map((t) => `To ${t}`);
}

/**
 * "Bengaluru to Mysuru, 22 Nov 9 AM" and every shorter wording, most
 * detailed first (templates 1 and 3).
 *
 * DLT allows 30 characters per variable, and a route plus a date and time
 * rarely fits in 30 — the approved example "Bengaluru to Kalaburagi, 22 Nov
 * 7 PM" is itself 36. So the date and time are NEVER dropped, and the route
 * gives way first: full route -> shorter route -> destination only
 * ("To Kalaburagi, 22 Nov 7 PM") -> the date and time alone. Whichever is
 * used, the job logs that shorter wording was needed.
 */
function routeAndWhenCandidates(b) {
  const whens = whenVariants(b.pickupAt);
  if (!whens.length) return [];
  const out = [];
  const join = (r) => whens.forEach((w) => out.push(`${r}, ${w}`, `${r} ${w}`));
  routeCandidates(b).forEach(join);
  destinationCandidates(b).forEach(join);
  out.push(...whens);
  return uniq(out);
}

/* ------------------------------------------------------------------ *
 * Assembly
 * ------------------------------------------------------------------ */

const maxLen = () => env.msg91.smsVarMax;

/**
 * Fit each variable to the limit, in the template's own order, and name it
 * with the template's own variable names (MSG91 substitutes BY NAME).
 *
 * @param {string}   label      template label, for error text
 * @param {string[]} names      MSG91 variable names, in order
 * @param {Array<{label: string, candidates: string[]}>} slots
 */
function assemble(label, names, slots) {
  if (names.length < slots.length) {
    return {
      error: `${label}: ${names.length} variable names configured, template needs ${slots.length}`,
    };
  }
  const max = maxLen();
  const vars = {};
  const compacted = [];
  for (let i = 0; i < slots.length; i += 1) {
    const { label: what, candidates } = slots[i];
    const options = uniq(candidates || []);
    if (!options.length) return { error: `${label}: ${what} is missing` };
    const fit = options.find((o) => o.length <= max);
    if (!fit) {
      return {
        error: `${label}: ${what} is ${options[options.length - 1].length} chars, limit is ${max} — not sending rather than cutting it`,
      };
    }
    if (fit !== options[0]) compacted.push(names[i]);
    vars[names[i]] = fit;
  }
  return { vars, compacted };
}

/**
 * "ABH-2026-001245 Rahul Sharma" — variable 1 of all four templates.
 *
 * guestName first: when someone books for another person, the SMS goes to
 * the traveller (guestPhone), so the name should be theirs too.
 */
function bookingAndName(b) {
  const number = ascii(b.bookingNumber);
  if (!number) return [];
  const name = b.guestName || b.customer?.user?.name;
  return withNumber(number, nameCandidates(name));
}

/**
 * "ABH-2026-001245 Rahul" candidates. The booking number (16 characters with
 * its space) is never shortened; on the 30-character limit that leaves 14 for
 * the name, so a first name longer than that is shortened as the very last
 * option — the booking number is what identifies the booking.
 */
function withNumber(number, names) {
  if (!number || !names.length) return [];
  const out = names.map((n) => `${number} ${n}`);
  const room = maxLen() - number.length - 1;
  const shortest = names[names.length - 1];
  if (room >= 3 && shortest.length > room) out.push(`${number} ${shortest.slice(0, room)}`);
  return out;
}

/** Display name of the booked class, e.g. "Swift Dzire CNG". */
function vehicleName(b) {
  const full = uniq([b.vehicleName, titleCase(b.vehicleClass)]);
  // "Toyota Innova Crysta 7+1 Captain Seats" -> "Toyota Innova" as a last
  // resort for the 30-character limit.
  const short = full.map((n) => n.split(' ').slice(0, 2).join(' '));
  return uniq([...full, ...short]);
}

/* ------------------------------------------------------------------ *
 * The four templates
 * ------------------------------------------------------------------ */

/** Template 1 — booking cancelled (to the customer). */
function cancellation(b) {
  return assemble('BOOKING_CANCELLATION', env.msg91.cancellationVars, [
    { label: 'booking id + customer name', candidates: bookingAndName(b) },
    { label: 'route + date + time', candidates: routeAndWhenCandidates(b) },
    { label: 'vehicle name', candidates: vehicleName(b) },
  ]);
}

/**
 * Template 2 — new booking alert (to the admin numbers).
 *
 * The CUSTOMER'S number is a variable here, not the recipient. The account
 * holder's number first — that is who ops call back — then the traveller's
 * on a guest booking, where the account has none.
 */
function adminNewBooking(b) {
  const customerMobile = mobile10(b.customer?.user?.phone) || mobile10(b.guestPhone);
  const name = b.customer?.user?.name && !/^guest\b/i.test(b.customer.user.name)
    ? b.customer.user.name
    : b.guestName || b.customer?.user?.name;
  const number = ascii(b.bookingNumber);
  return assemble('NEW_BOOKING_ALERT_ADMIN', env.msg91.adminNewBookingVars, [
    {
      label: 'booking id + customer name',
      candidates: withNumber(number, nameCandidates(name)),
    },
    { label: 'customer mobile', candidates: customerMobile ? [customerMobile] : [] },
    {
      label: 'pickup + destination',
      candidates: [...routeCandidates(b), ...destinationCandidates(b)],
    },
    { label: 'travel date + time', candidates: [whenLong(b.pickupAt)].filter(Boolean) },
  ]);
}

/**
 * Template 3 — booking updated (to the customer).
 *
 * The only modifications the backend supports today come through
 * bookingVehicle.service: a vehicle-class change (fare moves with it) or a
 * fare edit with the class unchanged. Both emit BOOKING_VEHICLE_CHANGED with
 * `from`, `to` and `total`, which the producer passes on as `b.update`.
 */
function updateCandidates(b) {
  const u = b.update || {};
  const fare = amount(u.total);
  const fareS = amountShort(u.total);
  const fareOnly = u.from && u.to && String(u.from) === String(u.to);
  if (fareOnly) {
    return fare ? uniq([`Fare revised to Rs ${fare}`, `Fare revised to Rs ${fareS}`, `New fare Rs ${fareS}`]) : [];
  }
  const names = uniq([vehicleName(b)[0], titleCase(u.to)]);
  if (!names.length) return [];
  const out = [];
  names.forEach((to) => {
    if (fare) out.push(`Vehicle changed to ${to}, fare now Rs ${fare}`, `Vehicle changed to ${to}, Rs ${fareS}`, `Vehicle now ${to}, Rs ${fareS}`, `Now ${to}, fare Rs ${fareS}`, `Now ${to}, Rs ${fareS}`);
  });
  names.forEach((to) => out.push(`Vehicle changed to ${to}`, `Vehicle now ${to}`, `Now ${to}`));
  // A class name too long for 30 characters: still say what happened and
  // what it costs now — the new class is on the trip screen in the app.
  if (fare) out.push(`Vehicle changed, fare Rs ${fareS}`, `Vehicle changed, Rs ${fareS}`);
  out.push('Your vehicle was changed');
  return uniq(out);
}

function bookingUpdate(b) {
  return assemble('BOOKING_UPDATE', env.msg91.bookingUpdateVars, [
    { label: 'booking id + customer name', candidates: bookingAndName(b) },
    { label: 'route + date + time', candidates: routeAndWhenCandidates(b) },
    { label: 'latest update', candidates: updateCandidates(b) },
  ]);
}

/**
 * Template 4 — driver confirmed (to the customer).
 *
 * `b.assignment` is loaded by notification.job from the allocation:
 *   { driverName, driverPhone, vehicleModel, registrationNumber }
 */
function driverConfirmed(b) {
  const a = b.assignment || {};
  const driverMobile = mobile10(a.driverPhone);
  const reg = ascii(a.registrationNumber);
  const models = uniq([a.vehicleModel, ...vehicleName(b)]);
  return assemble('DRIVER_CONFIRMED', env.msg91.driverConfirmedVars, [
    { label: 'booking id + customer name', candidates: bookingAndName(b) },
    { label: 'driver name', candidates: nameCandidates(a.driverName) },
    { label: 'driver contact number', candidates: driverMobile ? [driverMobile] : [] },
    {
      label: 'vehicle model + registration',
      candidates: reg ? [...models.map((m) => `${m} ${reg}`), reg] : [],
    },
  ]);
}

module.exports = {
  cancellation,
  adminNewBooking,
  bookingUpdate,
  driverConfirmed,
  // exported for tests
  _internal: { ascii, whenShort, whenLong, placeCandidates, routeCandidates, mobile10 },
};

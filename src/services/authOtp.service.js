'use strict';

/**
 * src/services/authOtp.service.js
 *
 * OTP login. Kept separate from auth.service.js so the password flow and the
 * OTP flow can evolve independently — customers and drivers use OTP, staff use
 * passwords.
 *
 * ---------------------------------------------------------------------------
 * THE IDENTIFIER: PHONE (SMS), OR EMAIL
 * ---------------------------------------------------------------------------
 * Riders sign in with their MOBILE NUMBER and receive the code by SMS. Email
 * is still accepted, for clients not yet updated (the driver app) and for
 * accounts with no phone; the code then goes to that inbox.
 *
 * Phone lookups used to be avoided because users.phone was not unique. It is
 * now (20260924140000_unique_phone) — but uniqueness is on the STORED STRING,
 * and registration historically stored numbers exactly as typed. The same
 * person can therefore be on file as "+91 98765 43210", "09876543210" or
 * "9876543210", and an exact-match lookup would tell them they have no
 * account. findAccountByPhone compares the last ten DIGITS instead, which
 * matches every one of those spellings without rewriting stored data.
 *
 * If that comparison finds TWO accounts — one number spelled two ways on two
 * rows — the login refuses rather than guessing. Sending one person's code to
 * a session for someone else's account is the failure this whole design
 * exists to prevent.
 *
 * ---------------------------------------------------------------------------
 * ACCOUNT-CREATION POLICY
 * ---------------------------------------------------------------------------
 * Receiving a code proves control of a mailbox and nothing more, so an OTP
 * login can only ever authenticate an existing USER or DRIVER. It never creates
 * an account, and staff roles are assigned by an admin — never earned by
 * receiving a message.
 *
 * ---------------------------------------------------------------------------
 * AUDIENCE: WHICH APP IS ASKING
 * ---------------------------------------------------------------------------
 * One account can hold a rider profile and a driver profile, so "does this
 * number have an account" is no longer the whole question — the driver app
 * needs to know whether it has a DRIVER account.
 *
 * Callers may send audience: 'DRIVER'. The login then requires a driver
 * profile on the account and answers NOT_REGISTERED without one, so the driver
 * app can send the person to registration instead of handing them a session
 * that every /driver/* route will reject.
 *
 * Checked at REQUEST as well as at verify: refusing before the SMS goes out
 * saves the message, and means the dead end is caught on the first screen
 * rather than after the person has typed a code.
 *
 * audience never grants anything. It can only narrow which accounts count as
 * registered; it cannot turn a rider into a driver. That still takes
 * /auth/driver/claim or /driver/me/apply.
 */

const otpService = require('./otp.service');
const smsService = require('./sms.service');
const tokens = require('../utils/tokens');
const { prisma } = require('../config/prisma');
const { ApiError, publicUser } = require('../utils/helpers');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');

/* ------------------------------------------------------------------ *
 * Guest bookings → the rider's own account
 *
 * A website guest checkout books under a throwaway account (guest.service.js)
 * whose token lasts 15 minutes. After that the guest's own booking link said
 * "Booking not found", and there was no way back to it.
 *
 * The way back is signing in with the mobile number the booking was made
 * with. The SMS code is what proves the person owns that number, so:
 *   - requestOtp: a number with NO account but WITH guest bookings gets a
 *     phone-first account (the same shape as phone signup) so a code can be
 *     sent — instead of "please register first";
 *   - verifyAndLogin: once the code checks out, every guest booking made with
 *     that number moves onto the account.
 * Nothing moves before the code is verified, and only bookings whose owner is
 * a guest account (customers.is_guest) — a signed-in customer who booked for
 * someone else keeps their booking even though guest_phone is that person's.
 * ------------------------------------------------------------------ */

async function guestBookingsForMobile(mobile) {
  if (!mobile) return [];
  return prisma.$queryRaw`
    SELECT b.id, b.customer_id AS "customerId", b.guest_name AS "guestName"
    FROM bookings b
    JOIN customers c ON c.user_id = b.customer_id
    WHERE c.is_guest = true
      AND b.guest_phone IS NOT NULL
      AND right(regexp_replace(b.guest_phone, '[^0-9]', '', 'g'), 10) = ${mobile}
    ORDER BY b.created_at DESC
    LIMIT 500
  `;
}

async function createPhoneAccountForGuest(mobile, name) {
  try {
    return await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          name: String(name || '').trim().slice(0, 120) || 'Customer',
          email: `phone_${mobile}@placeholder.local`,
          phone: mobile,
          password: await bcrypt.hash(crypto.randomBytes(48).toString('hex'), 10),
          role: 'USER',
        },
      });
      await tx.customer.create({ data: { userId: user.id } });
      return user;
    });
  } catch (err) {
    if (err?.code === 'P2002') return null; // raced another request; treated as not registered
    throw err;
  }
}

async function claimGuestBookings(user) {
  const mobile = smsService.indianMobile(user.phone);
  const rows = await guestBookingsForMobile(mobile);
  if (!rows.length) return 0;

  const ids = rows.map((r) => r.id);
  const guestIds = [...new Set(rows.map((r) => r.customerId))];

  await prisma.$transaction([
    // The booking's customer_id references customers.user_id.
    prisma.customer.upsert({ where: { userId: user.id }, create: { userId: user.id }, update: {} }),
    prisma.booking.updateMany({ where: { id: { in: ids } }, data: { customerId: user.id } }),
    prisma.tripReview.updateMany({ where: { bookingId: { in: ids } }, data: { customerId: user.id } }),
    prisma.discountRedemption.updateMany({ where: { bookingId: { in: ids } }, data: { customerId: user.id } }),
    prisma.invoice.updateMany({
      where: { customerId: { in: guestIds }, lines: { some: { bookingId: { in: ids } } } },
      data: { customerId: user.id },
    }),
  ]);
  return ids.length;
}

/* ------------------------------------------------------------------ *
 * App Review / demo login bypass
 * ------------------------------------------------------------------ *
 * App Review (Apple/Google) can't receive an SMS OTP, so a reviewer can't sign
 * in to an SMS-only app. This lets whitelisted demo numbers log in with a FIXED
 * code and no SMS, so reviewers can access the app (App Store Guideline 2.1(a)).
 * It is fully inert unless configured, applies only to those exact numbers, and
 * changes nothing for any real user. Set it only while a store review is in
 * flight, and clear it afterwards.
 *
 * The SAME shared OTP service backs BOTH apps, so configure one number per app:
 *   - a demo DRIVER (must be an APPROVED driver) for the ABHI CABS Driver app
 *   - a demo CUSTOMER for the ABHI CABS (rider) app
 *
 * Config (either form; both are merged):
 *   REVIEW_OTP_PHONE / REVIEW_OTP_CODE            single pair (back-compat)
 *   REVIEW_OTP_ACCOUNTS="9000000000:246810,9000000001:135791"   phone:code list
 */
function parseReviewAccounts() {
  const map = new Map();
  const add = (phone, code) => {
    const p = phone ? smsService.indianMobile(phone) : null;
    const c = code ? String(code).trim() : null;
    if (p && c) map.set(p, c);
  };
  add(process.env.REVIEW_OTP_PHONE, process.env.REVIEW_OTP_CODE);
  String(process.env.REVIEW_OTP_ACCOUNTS || '')
    .split(',')
    .forEach((pair) => {
      const [phone, code] = pair.split(':');
      add(phone, code);
    });
  return map;
}
const REVIEW_ACCOUNTS = parseReviewAccounts();

/** The fixed code for a whitelisted review number, or null if not one. */
function reviewCodeFor(user) {
  if (!REVIEW_ACCOUNTS.size || !user || !user.phone) return null;
  return REVIEW_ACCOUNTS.get(smsService.indianMobile(user.phone)) || null;
}
function isReviewAccount(user) {
  return reviewCodeFor(user) !== null;
}

/* ------------------------------------------------------------------ *
 * Account lookup
 * ------------------------------------------------------------------ */

/** Generated by phone-first signup to satisfy UNIQUE(email). Cannot receive mail. */
const isPlaceholderEmail = (email) =>
  String(email || '').toLowerCase().endsWith('@placeholder.local');

/**
 * Resolve the login identifier to an account.
 *
 * Both steps of the flow go through here so they cannot disagree. If request
 * and verify resolved differently, a code could be mailed to one account and a
 * session issued for another — a broken login at best, account takeover at
 * worst.
 *
 * The address is lower-cased defensively. The zod schema already does this, but
 * this service is also reachable from scripts and future callers, and a
 * case-sensitive UNIQUE column turns a missed toLowerCase() into "your account
 * does not exist".
 */
async function findAccountByEmail(rawEmail) {
  const email = String(rawEmail || '').trim().toLowerCase();
  if (!email) return null;

  return prisma.user.findFirst({
    where: { email, role: { in: ['USER', 'DRIVER'] } },
  });
}

/**
 * Resolve a mobile number to exactly one USER/DRIVER account, matching on the
 * last ten digits of what is stored (see the header for why).
 *
 * @returns {Promise<object|null>} the user, or null when none match
 * @throws PHONE_AMBIGUOUS when more than one account matches
 */
async function findAccountByPhone(rawPhone) {
  const mobile = smsService.indianMobile(rawPhone);
  if (!mobile) return null;

  // Raw SQL because the comparison is on a NORMALISED column value, which
  // Prisma's query builder cannot express. `mobile` is a bound parameter.
  // LIMIT 2: all we need to know is "one" or "more than one".
  const rows = await prisma.$queryRaw`
    SELECT id FROM users
    WHERE phone IS NOT NULL
      AND right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = ${mobile}
      AND role IN ('USER', 'DRIVER')
    LIMIT 2
  `;

  if (rows.length === 0) return null;
  if (rows.length > 1) {
    throw ApiError.conflict(
      'This mobile number is linked to more than one account. Please contact support.',
      'PHONE_AMBIGUOUS',
    );
  }
  return prisma.user.findUnique({ where: { id: rows[0].id } });
}

/**
 * Enforce the audience against the account that was found.
 *
 * Reported as NOT_REGISTERED rather than a bespoke code because, from the
 * driver app's point of view, that is exactly what it is: no driver account on
 * this number. The app already handles NOT_REGISTERED by opening signup, so
 * this needs no new branch on the client.
 *
 * There is deliberately no RIDER counterpart. A driver booking a cab for
 * themselves is ordinary, the customer row is created on demand at first
 * booking, and refusing them from the rider app would lock out the very
 * dual-role case the profile rows exist to support.
 */
async function assertAudience(user, audience) {
  if (!user || audience !== 'DRIVER') return;

  const driver = await prisma.driver.findUnique({
    where: { userId: user.id },
    select: { userId: true },
  });

  // Fallback for any legacy DRIVER-role account whose profile row predates it.
  if (!driver && user.role !== 'DRIVER') {
    throw ApiError.notFound(
      'This number is not registered as a driver. Please register to continue.',
      'NOT_REGISTERED',
    );
  }
}

/** Phone wins when both are sent — it is the identifier the rider app uses. */
async function findAccount({ phone, email } = {}) {
  if (phone) return findAccountByPhone(phone);
  if (email) return findAccountByEmail(email);
  return null;
}

/* ------------------------------------------------------------------ *
 * Request
 * ------------------------------------------------------------------ */

/**
 * Sends a code — but ONLY to addresses that already have an account. This app
 * is registration-gated: an unknown address is refused with NOT_REGISTERED so
 * the client can send the person to sign up first. (This deliberately reveals
 * whether an address is registered, which is the intended product behaviour
 * here. If that ever changes, return a generic reply the way
 * passwordReset.service.js does.)
 */
async function requestOtp({ phone, email, audience } = {}) {
  const byPhone = Boolean(phone);
  let existing = await findAccount({ phone, email });

  // A website guest with bookings on this number but no account yet: give
  // them a phone-first account so they can sign in and see those bookings.
  // Nothing is attached to it until the code is verified (verifyAndLogin).
  if (!existing && byPhone && audience !== 'DRIVER') {
    const mobile = smsService.indianMobile(phone);
    const guestRows = await guestBookingsForMobile(mobile);
    if (guestRows.length) existing = await createPhoneAccountForGuest(mobile, guestRows[0].guestName);
  }

  if (!existing) {
    throw ApiError.notFound(
      byPhone
        ? 'No account found for this mobile number. Please register first.'
        : 'No account found for this email. Please register first.',
      'NOT_REGISTERED',
    );
  }

  if (!existing.isActive) {
    throw ApiError.forbidden('Your account has been deactivated', 'ACCOUNT_INACTIVE');
  }

  // Before the SMS, not after: no point spending a message on a login that
  // cannot complete.
  await assertAudience(existing, audience);

  // App Review demo number: don't send anything; the fixed code is accepted at
  // verify. Reply looks identical to a normal request so the client proceeds.
  if (isReviewAccount(existing)) {
    return { channel: 'review', sentTo: null, message: 'A verification code has been sent' };
  }

  // A phone-first account carries a generated phone_<number>@placeholder.local
  // address. It can never receive mail, so it is never offered as a channel.
  const realEmail = isPlaceholderEmail(existing.email) ? null : existing.email;

  // An EMAIL login must have a deliverable address — that is where the rider
  // is looking for the code. A PHONE login does not need one: the code goes
  // by SMS, and a real address is only the fallback if SMS fails.
  if (!byPhone && !realEmail) {
    throw ApiError.badRequest(
      'This account has no usable email address. Sign in with your mobile number instead.',
      'NO_EMAIL_ON_ACCOUNT',
    );
  }

  // Keyed by ACCOUNT ID, not by the typed identifier: the Redis attempt
  // counter, cooldown and daily cap follow the account, and cannot be reset by
  // switching between phone and email or by respelling either.
  const result = await otpService.requestOtp(existing.id, {
    // Only a phone login is delivered by SMS. An email login keeps going to
    // the inbox the person just typed, which is where they are looking.
    phone: byPhone ? existing.phone : null,
    email: realEmail,
    name: existing.name,
  });

  let message = 'A verification code has been sent';
  if (result.channel === 'sms') message = `A verification code has been sent by SMS to ${result.sentTo}`;
  else if (result.sentTo) message = `A verification code has been sent to ${result.sentTo}`;

  return { ...result, message };
}

/* ------------------------------------------------------------------ *
 * Verify → log in
 * ------------------------------------------------------------------ */

async function verifyAndLogin({ phone, email, code, audience }, meta = {}) {
  let user;
  try {
    user = await findAccount({ phone, email });
  } catch (err) {
    // An ambiguous number never had a code issued (requestOtp refused it),
    // so report it the same way as any other code that cannot match.
    if (err?.code === 'PHONE_AMBIGUOUS') user = null;
    else throw err;
  }

  // Resolved BEFORE the code is checked, because the code is stored under the
  // account id. No account means there is no bucket to check against, so this
  // is reported as an invalid code rather than a missing account — otherwise
  // this step would fail differently for registered and unregistered addresses
  // and become a way to test which ones exist.
  if (!user) {
    throw ApiError.unauthorized('Code is invalid or has expired', 'OTP_INVALID');
  }

  // App Review demo number: accept the fixed code directly (no SMS was sent, so
  // there is nothing stored in the normal OTP bucket to check). Any other code
  // fails exactly like a wrong real code.
  const reviewCode = reviewCodeFor(user);
  if (reviewCode !== null) {
    if (String(code).trim() !== reviewCode) {
      throw ApiError.unauthorized('Code is invalid or has expired', 'OTP_INVALID');
    }
  } else {
    // Throws on wrong/expired/locked. Consumes the code on success.
    await otpService.verifyOtp(user.id, code);
  }

  if (!user.isActive) {
    throw ApiError.forbidden('Your account has been deactivated', 'ACCOUNT_INACTIVE');
  }

  // Re-checked here as well as at request: the two calls are independent HTTP
  // requests, and a client that skipped the audience on the first one must not
  // be able to collect a driver session on the second.
  await assertAudience(user, audience);

  // The code proves this person owns the number: bring their website guest
  // bookings onto the account. Never blocks the sign-in if it fails.
  if (byPhoneLogin(phone) && audience !== 'DRIVER' && user.role === 'USER') {
    try {
      await claimGuestBookings(user);
    } catch (err) {
      console.error('[authOtp] claiming guest bookings failed:', err?.message || err);
    }
  }

  const accessToken = tokens.signAccessToken({ userId: user.id, role: user.role });
  const refreshToken = tokens.signRefreshToken({ userId: user.id });

  await prisma.refreshToken.create({
    data: {
      userId: user.id,
      tokenHash: tokens.hashToken(refreshToken),
      expiresAt: tokens.refreshExpiryDate(),
      userAgent: (meta.userAgent || '').slice(0, 255) || null,
      ip: (meta.ip || '').slice(0, 45) || null,
    },
  });

  return { user: publicUser(user), accessToken, refreshToken };
}

function byPhoneLogin(phone) { return Boolean(phone); }

module.exports = { requestOtp, verifyAndLogin, findAccountByPhone, claimGuestBookings };
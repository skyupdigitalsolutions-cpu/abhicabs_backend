'use strict';

/**
 * src/services/paymentState.js
 *
 * ONE answer to "how much of this booking has been paid, and how much is
 * still owed" — used by the booking confirmation email, the receipt/invoice
 * email, and the app's download endpoint.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS EXISTS
 * ---------------------------------------------------------------------------
 * Two templates were each deciding, from raw columns, what to say about money.
 * Both got it wrong, in different ways, and the rider saw the result:
 *
 *   1. The confirmation printed "₹17,950.00 paid in advance. ₹0.00 is due at
 *      the end of the trip." The guard was `due ? ... : ...` on a FORMATTED
 *      string — and money(0) is "₹0.00", which is truthy. A fully paid
 *      booking took the "still owed" branch every single time.
 *
 *   2. The receipt had no payment block at all. It printed a Final Amount and
 *      stopped, so a rider who had already paid through Razorpay was handed a
 *      document that looked exactly like a bill.
 *
 * Deriving the state once, as NUMBERS, and letting the templates render it is
 * the only way those two documents cannot contradict each other — or the bank.
 *
 * ---------------------------------------------------------------------------
 * WHERE THE PAID FIGURE COMES FROM
 * ---------------------------------------------------------------------------
 * `booking.advancePaid` is the authoritative counter: payment.service moves it
 * inside the capture transaction, atomically, and the refund path moves it
 * back. It is what we trust.
 *
 * But it is updated by the WEBHOOK, and a confirmation email can be composed
 * in the gap between the rider finishing Razorpay checkout and that webhook
 * landing. So when the booking's own `payments` rows are available they are
 * summed as a second opinion and the LARGER of the two is used. A capture that
 * has been written to the payments table but not yet rolled into the counter
 * still counts as paid — which is the honest answer, since the money is in the
 * bank either way.
 *
 * Refunded payments are subtracted from that sum, so the second opinion cannot
 * overstate a booking whose money has since gone back.
 *
 * Nothing here writes. This is a read-only view over rows the caller already
 * loaded.
 */

/* ------------------------------------------------------------------ *
 * Numbers
 * ------------------------------------------------------------------ */

/** Prisma serialises Decimal as a string far more often than as a number. */
function num(v) {
  if (v == null || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * Money is compared with a tolerance, never with `=== 0`.
 *
 * Decimal(12,2) arithmetic that has passed through Number() can land on
 * 0.004999 where the ledger says zero. A half-paisa window is below anything
 * that can be charged, so it cannot hide a real debt.
 */
const EPSILON = 0.009;

/* ------------------------------------------------------------------ *
 * Labels
 * ------------------------------------------------------------------ */

const METHOD_LABEL = {
  UPI: 'UPI',
  CARD: 'Card',
  NETBANKING: 'Net banking',
  WALLET: 'Wallet',
  CASH: 'Cash',
};

/** "UPI" / "Card" / null. Never invents a method that was not recorded. */
function methodLabel(method) {
  if (!method) return null;
  return METHOD_LABEL[String(method).toUpperCase()] || null;
}

/** Statuses that mean money actually moved in. */
const MONEY_IN = new Set(['CAPTURED', 'PARTIALLY_PAID']);

/** "29 Nov 2026" in IST. Workers run in UTC. */
function istDate(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

/* ------------------------------------------------------------------ *
 * The state
 * ------------------------------------------------------------------ */

/**
 * @param {object} booking  a booking row. `payments` is optional — include it
 *                          (id, amount, status, method, paidAt, provider,
 *                          providerPaymentId) and the capture-lag fallback and
 *                          the "paid by UPI on 29 Nov" line become available.
 *
 * @returns {{
 *   total: number, paid: number, due: number,
 *   settled: boolean, partlyPaid: boolean, unpaid: boolean, payLater: boolean,
 *   status: 'PAID'|'PART_PAID'|'UNPAID'|'PAY_LATER'|'NO_FARE',
 *   method: string|null, paidOn: string|null, reference: string|null,
 *   gateway: string|null,
 * }}
 */
function paymentState(booking = {}) {
  const total = round2(num(booking.finalFare ?? booking.estimatedFare));

  /* ---- counter, the authoritative figure ---- */
  const counter = round2(num(booking.advancePaid));

  /* ---- second opinion, for the webhook-lag window ---- */
  const payments = Array.isArray(booking.payments) ? booking.payments : [];
  let captured = 0;
  for (const p of payments) {
    const status = String(p?.status || '').toUpperCase();
    if (MONEY_IN.has(status)) captured += num(p.amount);
    else if (status === 'REFUNDED') captured -= num(p.amount);
  }
  captured = round2(Math.max(captured, 0));

  const paid = round2(Math.max(counter, captured));

  /*
   * Derived, NOT read from booking.balanceDue.
   *
   * balanceDue is written at booking creation as the whole total and only
   * corrected when a capture lands, so during the gap it says the rider owes
   * everything while advancePaid already says they paid. Recomputing from
   * total - paid means the two figures on the document can never disagree.
   * Floored at zero: an overpayment is a refund question, not a negative bill.
   */
  const due = round2(Math.max(total - paid, 0));

  const payLater = booking.paymentMode === 'ZERO';
  const settled = total > EPSILON && due <= EPSILON;
  const partlyPaid = paid > EPSILON && !settled;
  const unpaid = paid <= EPSILON;

  /* ---- how and when, from the most recent money-in payment ---- */
  const lastIn = payments
    .filter((p) => MONEY_IN.has(String(p?.status || '').toUpperCase()))
    .sort((a, b) => new Date(b?.paidAt || b?.createdAt || 0) - new Date(a?.paidAt || a?.createdAt || 0))[0] || null;

  let status = 'UNPAID';
  if (total <= EPSILON) status = 'NO_FARE';
  else if (settled) status = 'PAID';
  else if (partlyPaid) status = 'PART_PAID';
  else if (payLater) status = 'PAY_LATER';

  return {
    total,
    paid,
    due,
    settled,
    partlyPaid,
    unpaid,
    payLater,
    status,
    method: methodLabel(lastIn?.method || booking.paymentMethod),
    paidOn: istDate(lastIn?.paidAt || lastIn?.createdAt),
    reference: lastIn?.providerPaymentId || null,
    gateway: lastIn?.provider ? String(lastIn.provider) : null,
  };
}

/* ------------------------------------------------------------------ *
 * Copy
 * ------------------------------------------------------------------ */

/**
 * "Paid online by UPI on 29 Nov 2026" — the parenthetical that goes beside a
 * paid amount. Every part is optional; an unrecorded method simply drops out
 * rather than printing "by null".
 */
function paidVia(state) {
  const bits = [];
  if (state.method) bits.push(`by ${state.method}`);
  if (state.paidOn) bits.push(`on ${state.paidOn}`);
  return bits.length ? ` ${bits.join(' ')}` : '';
}

/**
 * The one-sentence payment line, in the two documents' own voice.
 *
 * @param {object} state   from paymentState()
 * @param {(n:number)=>string} fmt  a money formatter, so each template keeps
 *                                  its own currency styling
 * @param {'CONFIRMATION'|'RECEIPT'} tone
 */
function paymentSentence(state, fmt, tone = 'CONFIRMATION') {
  const total = fmt(state.total);
  const paid = fmt(state.paid);
  const due = fmt(state.due);

  if (state.status === 'NO_FARE') return 'Payment pending.';

  if (state.settled) {
    return tone === 'RECEIPT'
      ? `Paid in full. ${paid} received${paidVia(state)}. No balance is outstanding on this booking.`
      : `Paid in full. ${paid} received${paidVia(state)} — nothing further is payable to the driver, apart from the extras listed below.`;
  }

  if (state.partlyPaid) {
    return `${paid} received${paidVia(state)}. ${due} is due at the end of the trip, plus any extras below.`;
  }

  if (state.payLater) {
    return `Pay ${total} to the driver at the end of the trip, plus any extras below.`;
  }

  return `${due} is payable for this booking. You can pay in the AbhiCabs app, or to the driver at the end of the trip.`;
}

/** "Paid" / "Partly paid" / "Payment pending" — for the Status row. */
function statusLabel(state) {
  if (state.settled) return 'Paid';
  if (state.partlyPaid) return 'Partly paid';
  if (state.payLater) return 'Pay after the trip';
  return 'Payment pending';
}

module.exports = {
  paymentState,
  paymentSentence,
  statusLabel,
  methodLabel,
  paidVia,
  EPSILON,
};
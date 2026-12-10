'use strict';
const { kmBasisInfo } = require('./kmBasis');

/**
 * src/services/bookingConfirmationTemplate.js
 *
 * The booking confirmation, as HTML and as plain text.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS LEFT email.service.js
 * ---------------------------------------------------------------------------
 * The confirmation used to be a two-table inline template inside the send
 * function. It is now a sectioned document — booking details, a line-by-line
 * fare breakdown, payment, the extras that can still move the number, and the
 * terms those extras are governed by — which is more layout than a send
 * function should carry. Same split, same reasons, as invoiceTemplate.js.
 *
 * ---------------------------------------------------------------------------
 * EVERY NUMBER COMES FROM THE FROZEN QUOTE
 * ---------------------------------------------------------------------------
 * booking.fareBasis.components is the quote the rider agreed to, frozen at
 * create time by booking.service. Its `breakdown` array is already a list of
 * {label, amount} rows written by fare.service — the same rows the fare screen
 * showed. This template RENDERS that array rather than recomputing anything:
 * a confirmation that disagrees with the quote screen is worse than no
 * confirmation.
 *
 * The same goes for the terms. The extra-distance rate, the night window, the
 * driver allowance and a rental package's included hours and overage rates are
 * all read from `components.configSnapshot` and `components.meta` — the values
 * actually applied to THIS booking. A term quoting a rate card that has since
 * been edited is a term we cannot stand behind in a dispute.
 *
 * Anything not present in the snapshot is OMITTED. An empty section beats an
 * invented figure.
 *
 * ---------------------------------------------------------------------------
 * CONSTRAINTS
 * ---------------------------------------------------------------------------
 * Inline styles, table layout, no external images or fonts — Gmail strips
 * <style> blocks, Outlook ignores flexbox, and a remote logo is blocked by
 * default in most clients. Section headers use the brand amber with dark ink
 * on top; amber with white text is unreadable, which is why the dark-ink logo
 * variant exists.
 */

/*
 * The box, the fare table and the words helper are SHARED with the invoice.
 * The confirmation and the invoice are the same document in two states — one
 * before the trip with an estimate, one after with the final fare and the tax
 * — so they must not be two layouts that merely resemble each other today.
 */
const {
  kv,
  fareRow,
  amountInWords,
  brandMark,
  classLabel,
  LINE: BOX_LINE,
} = require('./invoiceTemplate');

/*
 * Payment truth is derived in ONE place, shared with the receipt. See
 * paymentState.js: the old inline logic here guarded on a FORMATTED string,
 * and money(0) is "₹0.00" — truthy — so a booking paid in full through
 * Razorpay printed "₹0.00 is due at the end of the trip".
 */
const { paymentState, paymentSentence, statusLabel } = require('./paymentState');

const AMBER = '#FFC007';
const INK = '#1a1a1a';
const MUTED = '#6b6b6b';
const RULE = '#e9eaee';
const PANEL = '#f7f7f9';

/**
 * Support contact printed in the footer.
 *
 * DUPLICATED FROM THE APP's src/config/company.ts, which is a drift risk and
 * is called out there too. The right home for these is the gst_config row the
 * invoice already snapshots its seller block from; until that exists, a change
 * here has to be mirrored in the app. `seller` on the call overrides all of it.
 */
const SUPPORT = {
  email: 'contact@abhicab.com',
  phone: '+91 80960 00182',
  phoneAlt: '+91 80960 00183',
  website: 'abhicabs24x7.com',
};

const TRIP_TYPE_LABEL = {
  ONE_WAY: 'One way',
  ROUND_TRIP: 'Round trip',
  HOURLY: 'Local rental',
  AIRPORT: 'Airport transfer',
};

/* ------------------------------------------------------------------ *
 * Primitives
 * ------------------------------------------------------------------ */

function esc(v) {
  if (v == null) return '';
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** "14526" -> "₹14,526.00". Null for anything unparseable, so callers can omit. */
function money(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Bare number, for inline use in a sentence: "₹15.00/km". */
function rate(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** "7:00 am, 12 Oct 2026" in IST. Workers run in UTC. */
function istDateTime(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const time = d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
  const date = d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
  return `${time}, ${date}`;
}

/** "14 Oct 2026" — a return date has no meaningful time of day at booking. */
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

/*
 * classLabel ("swift-dzire-cng" -> "Maruti Swift Dzire CNG") is imported from
 * invoiceTemplate above, not defined here. It briefly lived in this file,
 * which meant the confirmation named the car from the fleet catalogue while
 * the invoice and the receipt each title-cased the raw key their own way —
 * three names for one booking's vehicle. One definition, three documents.
 */

/**
 * fare.service writes the rate inside the label: "Distance (148.08 km x 19.00/km)".
 * Split it so the quantity stays in Particulars and the rate goes in the Rate
 * column: { label: "Distance (148.08 km)", rate: "₹19.00/km" }.
 */
function splitRate(label) {
  const m = String(label || '').match(/^(.*?)\s*\(\s*([^()]*?)\s*[x×]\s*₹?\s*([\d,]+(?:\.\d+)?)\s*(?:\/\s*([a-z]+))?\s*\)\s*$/i);
  if (!m) return { label, rate: '' };
  const [, name, qty, amount, unit] = m;
  return {
    label: qty ? `${name} (${qty})` : name,
    rate: `₹${amount}${unit ? `/${unit}` : ''}`,
  };
}

/* ------------------------------------------------------------------ *
 * Model
 * ------------------------------------------------------------------ */

/**
 * Everything the two renderers need, derived once.
 *
 * Both the HTML and the text version are built from this, so they cannot say
 * different things — which is exactly what happened the last time the fare
 * summary was written twice.
 */
function model({ booking = {}, name, seller }) {
  const fareBasis = booking.fareBasis || {};
  const quote = fareBasis.components || {};
  const meta = quote.meta || {};
  const snap = quote.configSnapshot || {};

  /*
   * Merge the caller's seller block over SUPPORT, but IGNORE null, undefined
   * and '' rather than letting them through.
   *
   * This used to be a plain `{ ...SUPPORT, ...(seller || {}) }`, and a plain
   * spread treats null as a VALUE: a caller passing `phone: null` did not fall
   * back to the default, it erased it. invoice.controller.myConfirmationHtml
   * builds its seller as `env.company?.phone || null`, and env.company.phone
   * defaults to '' when COMPANY_PHONE is unset — so '' || null => null, and
   * every support field on the DOWNLOADED confirmation came out blank while
   * the emailed one (which passes no seller at all) kept the defaults.
   *
   * The visible result was a PDF with no Phone/Email/Website rows in Company
   * Details and a footer reading "Questions? Call  ·  Email" with nothing
   * between them, against an email that showed all of it.
   *
   * Only a real value overrides a default now, which is what every caller
   * already assumed it did.
   */
  const support = { ...SUPPORT };
  for (const [k, v] of Object.entries(seller || {})) {
    if (v != null && v !== '') support[k] = v;
  }

  // finalFare only exists once the trip is settled. At confirmation the number
  // is the frozen quote, and the copy has to say so.
  const isFinal = booking.finalFare != null;
  const total = money(booking.finalFare ?? booking.estimatedFare);

  const discount = fareBasis.discount || null;

  /*
   * WHAT HAS ACTUALLY BEEN PAID, as numbers.
   *
   * Replaces three inline branches that read booking.paymentMode,
   * booking.advancePaid and booking.balanceDue directly. Two of them were
   * wrong: the "paid in advance" branch tested a formatted string for
   * truthiness (money(0) === "₹0.00"), and nothing recomputed the balance, so
   * a booking whose capture had landed but whose balanceDue column had not yet
   * been corrected told the rider they still owed the whole fare.
   */
  const pay = paymentState(booking);

  /* ---- route ---- */

  const stops = Array.isArray(booking.stops) ? booking.stops : [];
  const stopNames = stops.map((s) => s && s.address).filter(Boolean);

  /* ---- booking rows ---- */

  const kmb = kmBasisInfo(booking);

  const bookingRows = [
    ['Booking ID', booking.bookingNumber],
    ['Trip Type', TRIP_TYPE_LABEL[booking.tripType] || booking.tripType],
    ['Pickup Location', booking.pickupAddress],
    stopNames.length ? ['Via', stopNames.join(' → ')] : null,
    booking.dropAddress ? ['Drop Location', booking.dropAddress] : null,
    ['Pickup Time', istDateTime(booking.pickupAt)],
    booking.returnAt ? ['Return Date', istDate(booking.returnAt)] : null,
    booking.distanceKm != null ? ['Distance', `${booking.distanceKm} km`] : null,
    kmb ? ['Km Basis', kmb.label] : null,
    kmb ? ['Km Counted', kmb.detail] : null,
    kmb?.garageAddress ? ['Garage', kmb.garageAddress] : null,
    meta.packageLabel ? ['Package', meta.packageLabel] : null,
    ['Car Type', classLabel(booking.vehicleClass)],
    booking.guestName ? ['Traveller', booking.guestName] : null,
    booking.guestPhone ? ['Traveller Phone', booking.guestPhone] : null,
    booking.specialRequests ? ['Special Instructions', booking.specialRequests] : null,
  ].filter((r) => r && r[1]);

  /* ---- billing rows ---- */

  // fare.service already labelled every component. Render its array rather
  // than re-deriving: it is the same list the rider saw on the fare screen.
  /*
   * fare.service attaches a "Both ways: X km there + X km back" note to the
   * distance line on a round trip. It is dropped here.
   *
   * Filtered at RENDER rather than removed from fare.service, for two
   * reasons: bookings already taken have that note frozen inside their
   * fareBasis snapshot, so only a render-time filter cleans those up too; and
   * the app's fare screen still wants it, where a rider comparing quotes is
   * the audience it was written for. The label already states the billed
   * distance, so nothing is lost on the email.
   */
  const lines = Array.isArray(quote.breakdown)
    ? quote.breakdown
        .map((b) => ({
          label: b.label,
          amount: money(b.amount),
          note: /^both ways\b/i.test(b.note || '') ? null : b.note || null,
        }))
        .filter((b) => b.label && b.amount)
    : [];

  // `total` on the booking is NET of the promo; grossTotal is what the card
  // produced. Showing both answers "why is this less than my screenshot".
  const discountRow = discount
    ? {
        label: discount.code ? `Discount (${discount.code})` : 'Discount',
        amount: money(discount.amount) ? `− ${money(discount.amount)}` : null,
        note: discount.description || null,
      }
    : null;

  /*
   * A fare set by staff (fareBasis.manualFare — at creation or via Edit fare /
   * a class change). The breakdown above is still the rate card's, so without
   * this row the lines would add up to one figure and the total say another.
   * The gap is shown as one neutral line; staff's internal reason is NOT shown
   * to the customer.
   */
  let adjustmentRow = null;
  if (!isFinal && fareBasis.manualFare && quote && quote.total != null) {
    const gross = Number(quote.total);
    const less = discount ? Number(discount.amount || 0) : 0;
    const net = Number(booking.estimatedFare ?? 0);
    const adj = Math.round((net - (gross - less)) * 100) / 100;
    if (Number.isFinite(adj) && Math.abs(adj) >= 0.01) {
      adjustmentRow = {
        label: 'Price adjustment',
        amount: adj < 0 ? `− ${money(Math.abs(adj))}` : `+ ${money(adj)}`,
      };
    }
  }

  /* ---- payment ---- */

  const paymentLine = paymentSentence(pay, (n) => money(n) || '₹0.00', 'CONFIRMATION');

  /*
   * The three figures, as fare-table rows under the total.
   *
   * The sentence above is the human version; these are the ones a rider
   * scans for. Shown only once money has moved or is owed on a priced
   * booking — on a pay-after-ride booking with nothing captured, "Paid ₹0.00"
   * adds a row and no information, and the sentence already says to pay the
   * driver.
   */
  const showPaymentRows = pay.total > 0 && (pay.paid > 0 || !pay.payLater);

  /* ---- extras ---- */

  // Only what this booking's own frozen snapshot can justify.
  const extras = [];

  const perKm = rate(snap.perKm);
  const billableKm = meta.billableKm || booking.distanceKm;
  if (perKm && billableKm && !meta.rental) {
    extras.push(
      `Distance beyond the booked ${billableKm} km is charged at ${perKm}/km.`,
    );
  }

  if (meta.rental) {
    const extraHr = rate(snap.rentalExtraPerHour) || rate(snap.hourlyRate);
    const extraKmRate = rate(snap.rentalExtraPerKm) || rate(snap.perKm);
    if (meta.includedHours && meta.includedKm) {
      extras.push(
        `This package covers ${meta.includedHours} hours and ${meta.includedKm} km.`,
      );
    }
    if (extraHr) extras.push(`Each additional hour is charged at ${extraHr}.`);
    if (extraKmRate) extras.push(`Each additional kilometre is charged at ${extraKmRate}.`);
  }

  const nightAllowance = rate(snap.nightAllowance);
  const nightWindow = snap.nightWindow || meta.nightWindow;
  if (nightAllowance && nightWindow && !meta.allowancesExempt && !meta.isNight) {
    extras.push(
      `Driving between ${nightWindow} attracts a night allowance of ${nightAllowance} per night.`,
    );
  }

  extras.push(
    'Tolls, parking charges, state permits and entry fees are paid at actuals and are not included in the fare above.',
  );

  if (booking.tripType !== 'AIRPORT') {
    extras.push('Airport entry charges, where applicable, are not included and are charged extra.');
  }

  /* ---- terms ---- */

  // Written from how this booking was actually priced. Nothing here states a
  // rule the frozen snapshot does not support.
  const terms = [];

  if (meta.usedMinimumKmGuarantee && meta.minimumKm) {
    terms.push(
      `This fare is billed on a minimum of ${meta.minimumKm} km, which is more than the road distance for this route.`,
    );
  }

  if (!isFinal) {
    terms.push(
      'The amount above is the fare quoted when you booked. Extras listed above, and any distance or hours beyond what the booking covers, are settled at the end of the trip. Your invoice will carry the final amount.',
    );
  }

  if (Number(quote.surgeAmount ?? 0) > 0 && meta.surgeMultiplier) {
    terms.push(
      `Demand pricing of ${meta.surgeMultiplier}x applied to this booking and is already included in the total.`,
    );
  }

  terms.push(
    'Cancellation is free up to a point, after which a fee applies. The app shows the exact fee before you confirm a cancellation.',
    'Your driver will need periodic tea and meal breaks, which you can coordinate directly with them.',
    'You can suggest a route, though the driver will take the one best suited to conditions on the day.',
    'Please check you have all your belongings before the driver leaves.',
    'Raise any query about this booking with us within 24 hours of your invoice.',
  );

  if (booking.tripType === 'ROUND_TRIP') {
    terms.push(
      'Please make sure every city you plan to visit is in your itinerary — adding one mid-trip may not be possible.',
    );
  }

  return {
    greeting: name ? `Hi ${name},` : 'Hi,',
    bookingNumber: booking.bookingNumber || '',
    isFinal,
    total,
    bookingRows,
    lines,
    discountRow,
    adjustmentRow,
    pay,
    paymentLine,
    showPaymentRows,
    extras,
    terms,
    support,
  };
}

/* ------------------------------------------------------------------ *
 * HTML
 * ------------------------------------------------------------------ */

function sectionHeader(title) {
  return `<tr><td style="padding:0;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:28px 0 0;">
      <tr><td style="background:${AMBER};padding:10px 16px;font-size:15px;font-weight:700;color:${INK};border-radius:6px 6px 0 0;">${esc(title)}</td></tr>
    </table>
  </td></tr>`;
}

function detailRows(rows) {
  return rows
    .map(
      ([k, v]) => `<tr>
        <td style="padding:9px 16px;font-size:13px;color:${MUTED};vertical-align:top;width:38%;border-bottom:1px solid ${RULE};">${esc(k)}</td>
        <td style="padding:9px 16px;font-size:13px;color:${INK};vertical-align:top;border-bottom:1px solid ${RULE};">${esc(v)}</td>
      </tr>`,
    )
    .join('');
}

function bulletList(items) {
  return items
    .map(
      (t) => `<tr><td style="padding:0 16px 8px;font-size:13px;color:${INK};line-height:1.55;">
        <table role="presentation" cellpadding="0" cellspacing="0"><tr>
          <td style="padding:0 8px 0 0;font-size:13px;color:${MUTED};vertical-align:top;">&bull;</td>
          <td style="font-size:13px;color:${INK};line-height:1.55;">${esc(t)}</td>
        </tr></table>
      </td></tr>`,
    )
    .join('');
}

/**
 * Render the confirmation in the same ruled box the invoice uses.
 *
 * ---------------------------------------------------------------------------
 * WHAT DIFFERS FROM THE INVOICE, AND WHY
 * ---------------------------------------------------------------------------
 * The banner reads BOOKING CONFIRMATION, never "TAX INVOICE". This document
 * is not one: no GST has been charged, no invoice number exists, and the fare
 * is a quote that can still move. Printing a tax-invoice heading on it would
 * invite a customer to file it as one.
 *
 * For the same reason the total is labelled "Estimated Total" until the trip
 * settles, and the fare table carries the quote's own breakdown rather than a
 * CGST/SGST split that has not been computed yet.
 *
 * Everything else — the box, the two detail columns, the Particulars/Rate/
 * Amount table, amount in words, numbered terms, the footer line — is the
 * invoice's layout, shared from the same module.
 */
function buildBookingConfirmationHtml({ booking, name, seller, brand = 'AbhiCabs' }) {
  const m = model({ booking, name, seller });

  /* The quote breakdown, as fare table rows. Notes ride under their label. */
  const fareLines = m.lines
    .map((l) => {
      const { label, rate } = splitRate(l.label);
      return fareRow(
        `${esc(label)}${
          l.note
            ? `<div style="font-size:10px;color:${MUTED};padding-top:3px;">${esc(l.note)}</div>`
            : ''
        }`,
        esc(rate),
        esc(l.amount),
      );
    })
    .join('');

  const discountLine =
    m.discountRow && m.discountRow.amount
      ? fareRow(esc(m.discountRow.label), '', esc(m.discountRow.amount))
      : '';
  const adjustmentLine = m.adjustmentRow
    ? fareRow(esc(m.adjustmentRow.label), '', esc(m.adjustmentRow.amount))
    : '';

  const totalLine = m.total
    ? fareRow(
        m.isFinal ? 'Total Amount' : 'Estimated Total',
        '',
        esc(m.total),
        { bold: true, topRule: true },
      )
    : '';

  /*
   * Paid / balance, directly under the total.
   *
   * The sub-label under "Amount Paid" names the method, the date and the
   * gateway reference when we have them. That line is what turns a number
   * into something a rider can reconcile against their bank statement — and
   * it is the first thing asked for in a "but I already paid" ticket.
   */
  const paidLine = m.showPaymentRows
    ? fareRow(
        `Amount Paid${
          m.pay.paid > 0 && (m.pay.method || m.pay.paidOn || m.pay.reference)
            ? `<div style="font-size:10px;color:${MUTED};padding-top:3px;">${esc(
                [
                  m.pay.method ? `Paid by ${m.pay.method}` : 'Paid online',
                  m.pay.paidOn ? `on ${m.pay.paidOn}` : null,
                  m.pay.reference ? `· Ref ${m.pay.reference}` : null,
                ]
                  .filter(Boolean)
                  .join(' '),
              )}</div>`
            : ''
        }`,
        '',
        esc(`− ${money(m.pay.paid) || '₹0.00'}`),
      )
    : '';

  const balanceLine = m.showPaymentRows
    ? fareRow(
        m.pay.settled ? 'Balance Due' : 'Balance Payable',
        '',
        esc(money(m.pay.due) || '₹0.00'),
        { bold: true, topRule: true },
      )
    : '';

  /* Numeric total for the words line. m.total is already formatted. */
  const totalNum = Number(booking.finalFare ?? booking.estimatedFare ?? 0);

  const customerRows = [
    ['Customer Name:', name],
    ['Booking ID:', m.bookingNumber],
    ['Car Type:', classLabel(booking.vehicleClass)],
    ['Trip Type:', TRIP_TYPE_LABEL[booking.tripType] || booking.tripType],
    ['Status:', m.isFinal ? 'Completed' : 'Confirmed'],
    ['Payment Status:', statusLabel(m.pay)],
  ].filter((r) => r[1]);

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Booking ${esc(m.bookingNumber)} — ${esc(brand)}</title>
<style>
  /* Printing / Save as PDF: rows never split across pages, and the 760px box
     fits the printable width. No @page rule — the rider app and the website
     set their own margins when they print (see invoiceTemplate's notes). */
  @media print {
    body { padding: 0 !important; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    table[width="760"] { width: 100% !important; }
    /* rows INSIDE the box only — the outer frame row must be free to run over pages */
    table table tr { page-break-inside: avoid; break-inside: avoid; }
  }
</style>
</head>
<body style="margin:0;padding:24px 12px;background:#ffffff;">
<table role="presentation" width="760" align="center" cellpadding="0" cellspacing="0" style="width:760px;max-width:100%;margin:0 auto;">

  ${brandMark({
    logoSrc: seller?.logoSrc || null,
    phone: m.support.phone,
    phoneAlt: m.support.phoneAlt,
    email: m.support.email,
    website: m.support.website,
  })}

  <tr>
    <td style="border:1px solid ${BOX_LINE};">

      <!-- Banner -->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr>
          <td align="center" style="padding:10px 12px;border-bottom:1px solid ${BOX_LINE};font:700 13px/1.4 Arial,Helvetica,sans-serif;color:${INK};letter-spacing:.04em;">
            BOOKING CONFIRMATION
          </td>
        </tr>
      </table>

      <!-- Company | Customer -->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr>
          <td width="50%" valign="top" style="padding:16px 18px;border-right:1px solid ${BOX_LINE};border-bottom:1px solid ${BOX_LINE};">
            <div style="font:700 13px/1.6 Arial,Helvetica,sans-serif;color:${INK};padding-bottom:8px;">Company Details:</div>
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
              ${kv('Company Name:', esc(brand))}
              ${m.support.phone ? kv('Phone:', esc(m.support.phone)) : ''}
              ${m.support.email ? kv('Email:', esc(m.support.email)) : ''}
              ${m.support.website ? kv('Website:', esc(m.support.website)) : ''}
            </table>
          </td>
          <td width="50%" valign="top" style="padding:16px 18px;border-bottom:1px solid ${BOX_LINE};">
            <div style="font:700 13px/1.6 Arial,Helvetica,sans-serif;color:${INK};padding-bottom:8px;">Customer Details:</div>
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
              ${customerRows.map(([k, v]) => kv(k, esc(v))).join('')}
            </table>
          </td>
        </tr>
      </table>

      <!-- Trip details -->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr><td style="padding:14px 18px 6px;font:700 13px/1.6 Arial,Helvetica,sans-serif;color:${INK};">Trip Details</td></tr>
        <tr>
          <td style="padding:0 18px 16px;border-bottom:1px solid ${BOX_LINE};">
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
              ${m.bookingRows.map(([k, v]) => kv(`${esc(k)}:`, esc(v))).join('')}
            </table>
          </td>
        </tr>
      </table>

      <!-- Fare details -->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr><td style="padding:14px 18px 8px;font:700 13px/1.6 Arial,Helvetica,sans-serif;color:${INK};">Fare Details:</td></tr>
      </table>

      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${BOX_LINE};">
        <tr>
          <td align="center" style="padding:9px 12px;border-bottom:1px solid ${BOX_LINE};border-right:1px solid ${BOX_LINE};font:700 12px/1.4 Arial,Helvetica,sans-serif;color:${INK};">Particulars</td>
          <td align="center" style="padding:9px 12px;border-bottom:1px solid ${BOX_LINE};border-right:1px solid ${BOX_LINE};font:700 12px/1.4 Arial,Helvetica,sans-serif;color:${INK};width:140px;">Rate</td>
          <td align="center" style="padding:9px 12px;border-bottom:1px solid ${BOX_LINE};font:700 12px/1.4 Arial,Helvetica,sans-serif;color:${INK};width:150px;">Amount</td>
        </tr>
        ${fareLines}
        ${discountLine}
        ${adjustmentLine}
        ${totalLine}
        ${paidLine}
        ${balanceLine}
      </table>

      ${
        totalNum > 0
          ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${BOX_LINE};">
        <tr>
          <td style="padding:12px 18px;font:400 12px/1.6 Arial,Helvetica,sans-serif;color:${INK};">
            <b>Amount in words:</b> ${esc(amountInWords(totalNum))}
          </td>
        </tr>
      </table>`
          : ''
      }

      <!-- Payment -->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${BOX_LINE};">
        <tr>
          <td style="padding:12px 18px;font:400 12px/1.6 Arial,Helvetica,sans-serif;color:${INK};">
            <b>Payment:</b> ${esc(m.paymentLine)}
          </td>
        </tr>
      </table>

      ${
        m.extras.length
          ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${BOX_LINE};">
        <tr>
          <td style="padding:14px 18px 16px;">
            <div style="font:700 12px/1.6 Arial,Helvetica,sans-serif;color:${INK};padding-bottom:6px;">Extra Charges, if applicable:</div>
            ${m.extras
              .map(
                (t, i) =>
                  `<div style="font:400 10.5px/1.75 Arial,Helvetica,sans-serif;color:${MUTED};padding-top:4px;">${i + 1}. ${esc(t)}</div>`,
              )
              .join('')}
          </td>
        </tr>
      </table>`
          : ''
      }

      ${
        m.terms.length
          ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${BOX_LINE};">
        <tr>
          <td style="padding:14px 18px 16px;">
            <div style="font:700 12px/1.6 Arial,Helvetica,sans-serif;color:${INK};padding-bottom:6px;">Terms &amp; Conditions:</div>
            ${m.terms
              .map(
                (t, i) =>
                  `<div style="font:400 10.5px/1.75 Arial,Helvetica,sans-serif;color:${MUTED};padding-top:4px;">${i + 1}. ${esc(t)}</div>`,
              )
              .join('')}
            <div style="font:400 10.5px/1.75 Arial,Helvetica,sans-serif;color:${MUTED};padding-top:10px;">
              ${[
                m.support.phone
                  ? `Questions? Call ${esc(m.support.phone)}${m.support.phoneAlt ? ` or ${esc(m.support.phoneAlt)}` : ''}`
                  : '',
                m.support.email ? `Email ${esc(m.support.email)}` : '',
              ]
                .filter(Boolean)
                .join(' &middot; ')}
            </div>
          </td>
        </tr>
      </table>`
          : ''
      }

      <!-- Footer -->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${BOX_LINE};">
        <tr>
          <td align="center" style="padding:18px 18px;font:700 11.5px/1.5 Arial,Helvetica,sans-serif;color:${INK};">
            **This is a computer generated confirmation and does not require any signature or stamp**
          </td>
        </tr>
      </table>

    </td>
  </tr>

  <tr>
    <td align="center" style="padding:12px 2px 0;font:400 10.5px/1.6 Arial,Helvetica,sans-serif;color:#8a8a8a;">
      We will share your driver and vehicle details before pickup. You can view this booking any time in the ${esc(brand)} app.
    </td>
  </tr>

</table>
</body>
</html>`;
}

/* ------------------------------------------------------------------ *
 * Plain text
 * ------------------------------------------------------------------ */

function buildBookingConfirmationText({ booking, name, seller, brand = 'AbhiCabs' }) {
  const m = model({ booking, name, seller });
  const out = [];

  out.push(m.greeting, '', `Your booking ${m.bookingNumber} is confirmed.`, '');

  out.push('BOOKING DETAILS');
  m.bookingRows.forEach(([k, v]) => out.push(`  ${k}: ${v}`));
  out.push('');

  out.push('BILLING DETAILS');
  m.lines.forEach((l) => out.push(`  ${l.label}: ${l.amount}`));
  if (m.discountRow && m.discountRow.amount) {
    out.push(`  ${m.discountRow.label}: ${m.discountRow.amount}`);
  }
  if (m.adjustmentRow) {
    out.push(`  ${m.adjustmentRow.label}: ${m.adjustmentRow.amount}`);
  }
  if (m.total) out.push(`  ${m.isFinal ? 'Total Amount' : 'Estimated Total'}: ${m.total} (inclusive of taxes)`);
  if (m.showPaymentRows) {
    out.push(`  Amount Paid: ${money(m.pay.paid) || '₹0.00'}`);
    out.push(`  ${m.pay.settled ? 'Balance Due' : 'Balance Payable'}: ${money(m.pay.due) || '₹0.00'}`);
  }
  out.push('');

  out.push(`Payment: ${m.paymentLine}`, '');

  out.push('EXTRA CHARGES, IF APPLICABLE');
  m.extras.forEach((t) => out.push(`  - ${t}`));
  out.push('');

  out.push('IMPORTANT TERMS');
  m.terms.forEach((t) => out.push(`  - ${t}`));
  out.push('');

  out.push(
    `You can view this booking any time in the ${brand} app.`,
    '',
    `Questions? Call ${m.support.phone}${m.support.phoneAlt ? ` or ${m.support.phoneAlt}` : ''}`,
    `Email ${m.support.email} | ${m.support.website}`,
    '',
    `— ${brand}`,
  );

  return out.join('\n');
}

module.exports = {
  buildBookingConfirmationHtml,
  buildBookingConfirmationText,
};
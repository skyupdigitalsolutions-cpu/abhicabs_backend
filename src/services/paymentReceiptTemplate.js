'use strict';
const { kmBasisInfo } = require('./kmBasis');

/**
 * src/services/paymentReceiptTemplate.js
 *
 * PAYMENT RECEIPT — the document a rider downloads right after paying.
 *
 * Why a receipt and not the tax invoice: the invoice is only issued when the
 * trip COMPLETES (billing.finaliseBooking), because only then is the final fare
 * known (extra km, waiting, tolls). Money received before that is acknowledged
 * with a receipt — the GST law's "receipt voucher" for an advance. Once the trip
 * completes, the website offers the tax invoice as well.
 *
 * Every figure comes from the Payment rows the gateway confirmed (CAPTURED /
 * PARTIALLY_PAID, minus REFUNDED). Nothing is estimated or invented here: no
 * made-up receipt numbers, no placeholder addresses.
 *
 * Built with the SAME box, key/value rows and brand header as the booking
 * confirmation and the invoice, so the three documents read as one set.
 */

const {
  esc,
  money,
  amountInWords,
  brandMark,
  classLabel,
  kv,
  LINE,
  INK,
} = require('./invoiceTemplate');
const { paymentState, methodLabel } = require('./paymentState');

const MUTED = '#6b6b6b';
const MONEY_IN = new Set(['CAPTURED', 'PARTIALLY_PAID']);

const PURPOSE_LABEL = {
  ADVANCE: 'Advance payment',
  FULL: 'Full payment',
  BALANCE: 'Balance payment',
  REFUND: 'Refund',
};

const TRIP_TYPE_LABEL = {
  ONE_WAY: 'One Way',
  ROUND_TRIP: 'Round Trip',
  AIRPORT: 'Airport Transfer',
  HOURLY: 'Local Rental',
};

const rupees = (v) => `₹ ${money(v)}`;

/** "05/12/2026, 10:21 am" — date AND time in IST (servers run in UTC). */
function dmyTime(d) {
  if (!d) return '—';
  const dt = new Date(d);
  if (Number.isNaN(dt.getTime())) return '—';
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' })
      .formatToParts(dt).map((x) => [x.type, x.value])
  );
  const time = dt.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
  return `${parts.day}/${parts.month}/${parts.year}, ${time}`;
}

/**
 * The receipt number. ONE PER BOOKING, and it never changes.
 *
 * It used to carry the count of money-in payments, which looked deterministic
 * and was not: a rider who downloaded the advance receipt as RCPT-AC-1001 and
 * downloaded it again after paying the balance got RCPT-AC-1001-2 for the
 * same advance. The same money had two receipt numbers, and neither was
 * recorded anywhere — nothing persists a receipt row — so there was no way to
 * say which one was issued.
 *
 * This document is a statement of everything received against the booking to
 * date: the table below grows as payments land, which is exactly what should
 * happen, and the number stays put. Each individual payment is still
 * identifiable by its own gateway reference in the Reference column.
 */
function receiptNumber(bookingNumber) {
  return `RCPT-${bookingNumber}`;
}

/** Only the payments that actually moved money, oldest first. */
function settledPayments(payments = []) {
  return payments
    .filter((p) => MONEY_IN.has(String(p?.status || '').toUpperCase()) || String(p?.status || '').toUpperCase() === 'REFUNDED')
    .sort((a, b) => new Date(a?.paidAt || a?.createdAt || 0) - new Date(b?.paidAt || b?.createdAt || 0));
}

function th(label, width, last = false) {
  return `<td align="center" style="padding:9px 10px;border-bottom:1px solid ${LINE};${last ? '' : `border-right:1px solid ${LINE};`}font:700 12px/1.4 Arial,Helvetica,sans-serif;color:${INK};${width ? `width:${width}px;` : ''}">${label}</td>`;
}
function td(value, { align = 'left', last = false, bold = false } = {}) {
  return `<td align="${align}" valign="top" style="padding:9px 10px;border-bottom:1px solid ${LINE};${last ? '' : `border-right:1px solid ${LINE};`}font:${bold ? 700 : 400} 12px/1.5 Arial,Helvetica,sans-serif;color:${INK};">${value}</td>`;
}

/**
 * @param {object}   args
 * @param {object}   args.booking   booking as booking.service.findById returns it
 * @param {object[]} args.payments  the booking's Payment rows (id, amount, status, method,
 *                                  provider, providerPaymentId, purpose, paidAt, createdAt)
 * @param {string}   [args.name]    customer name to print
 * @param {object}   [args.seller]  { phone, phoneAlt, email, website, legalName, address, gstin }
 */
function buildPaymentReceiptHtml({ booking = {}, payments = [], name, seller = {}, brand = 'AbhiCabs' }) {
  const rows = settledPayments(payments);
  const paymentsIn = rows.filter((p) => MONEY_IN.has(String(p.status).toUpperCase()));
  // Payment truth for the totals: the same derivation the confirmation uses.
  const pay = paymentState({ ...booking, payments });
  const number = receiptNumber(booking.bookingNumber);
  const lastPaidAt = paymentsIn.length ? (paymentsIn[paymentsIn.length - 1].paidAt || paymentsIn[paymentsIn.length - 1].createdAt) : null;

  const customerName = name || booking.customer?.user?.name || booking.guestName || '—';
  const customerPhone = booking.guestPhone || booking.customer?.user?.phone || null;
  const customerEmail = booking.customer?.user?.email || null;

  const tableRows = rows
    .map((p) => {
      const refund = String(p.status).toUpperCase() === 'REFUNDED';
      const purpose = refund ? 'Refund' : (PURPOSE_LABEL[String(p.purpose || '').toUpperCase()] || 'Payment');
      const via = [methodLabel(p.method) || (p.provider && p.provider !== 'mock' ? 'Online' : null)].filter(Boolean).join('');
      return `<tr>
        ${td(esc(dmyTime(p.paidAt || p.createdAt)))}
        ${td(esc(purpose))}
        ${td(esc(via || '—'))}
        ${td(`<span style="font-family:Consolas,Menlo,monospace;font-size:11px;">${esc(p.providerPaymentId || '—')}</span>`)}
        ${td(esc(`${refund ? '− ' : ''}${rupees(p.amount)}`), { align: 'right', last: true })}
      </tr>`;
    })
    .join('');

  const summaryRow = (label, value, bold = false) => `<tr>
      <td colspan="4" align="right" style="padding:9px 10px;border-bottom:1px solid ${LINE};border-right:1px solid ${LINE};font:${bold ? 700 : 400} 12px/1.5 Arial,Helvetica,sans-serif;color:${INK};">${esc(label)}</td>
      <td align="right" style="padding:9px 10px;border-bottom:1px solid ${LINE};font:${bold ? 700 : 400} 12px/1.5 Arial,Helvetica,sans-serif;color:${INK};">${esc(value)}</td>
    </tr>`;

  const tripRows = [
    ['Booking No:', booking.bookingNumber],
    ['Trip Type:', TRIP_TYPE_LABEL[booking.tripType] || booking.tripType],
    kmBasisInfo(booking) ? ['Km Basis:', kmBasisInfo(booking).label] : null,
    // classLabel, shared with the confirmation and the invoice — this line used
    // to title-case the raw catalogue key and print "Swift-dzire-cng".
    ['Vehicle:', classLabel(booking.vehicleClass)],
    ['Pickup:', booking.pickupAddress],
    ['Drop:', booking.dropAddress],
    ['Pickup Time:', booking.pickupAt ? dmyTime(booking.pickupAt) : null],
  ].filter((r) => r && r[1]);

  const companyRows = [
    ['Company Name:', seller.legalName || brand],
    ['Address:', seller.address],
    ['GSTIN:', seller.gstin],
    ['Phone:', seller.phone],
    ['Email:', seller.email],
  ].filter((r) => r[1]);

  const customerRows = [
    ['Name:', customerName],
    ['Phone:', customerPhone],
    ['Email:', customerEmail],
  ].filter((r) => r[1]);

  const received = pay.paid;

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Payment Receipt ${esc(number)} — ${esc(brand)}</title>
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

  ${brandMark({ logoSrc: seller.logoSrc, phone: seller.phone, phoneAlt: seller.phoneAlt, email: seller.email, website: seller.website })}

  <tr>
    <td style="border:1px solid ${LINE};">

      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr>
          <td align="center" style="padding:10px 12px;border-bottom:1px solid ${LINE};font:700 13px/1.4 Arial,Helvetica,sans-serif;color:${INK};letter-spacing:.04em;">
            PAYMENT RECEIPT
          </td>
        </tr>
      </table>

      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr>
          <td width="50%" valign="top" style="padding:16px 18px;border-right:1px solid ${LINE};border-bottom:1px solid ${LINE};">
            <div style="font:700 13px/1.6 Arial,Helvetica,sans-serif;color:${INK};padding-bottom:8px;">Receipt Details:</div>
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
              ${kv('Receipt No:', esc(number))}
              ${kv('Date:', esc(lastPaidAt ? dmyTime(lastPaidAt) : '—'))}
              ${kv('Booking No:', esc(booking.bookingNumber))}
            </table>
            <div style="font:700 13px/1.6 Arial,Helvetica,sans-serif;color:${INK};padding:14px 0 8px;">Received From:</div>
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
              ${customerRows.map(([k, v]) => kv(k, esc(v))).join('')}
            </table>
          </td>
          <td width="50%" valign="top" style="padding:16px 18px;border-bottom:1px solid ${LINE};">
            <div style="font:700 13px/1.6 Arial,Helvetica,sans-serif;color:${INK};padding-bottom:8px;">Company Details:</div>
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
              ${companyRows.map(([k, v]) => kv(k, esc(v))).join('')}
            </table>
          </td>
        </tr>
      </table>

      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr><td style="padding:14px 18px 6px;font:700 13px/1.6 Arial,Helvetica,sans-serif;color:${INK};">Trip Details</td></tr>
        <tr>
          <td style="padding:0 18px 16px;border-bottom:1px solid ${LINE};">
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
              ${tripRows.map(([k, v]) => kv(k, esc(v))).join('')}
            </table>
          </td>
        </tr>
      </table>

      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr><td style="padding:14px 18px 8px;font:700 13px/1.6 Arial,Helvetica,sans-serif;color:${INK};">Payments Received:</td></tr>
      </table>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${LINE};">
        <tr>
          ${th('Date &amp; Time', 150)}
          ${th('Towards')}
          ${th('Paid By', 100)}
          ${th('Transaction ID', 170)}
          ${th('Amount', 120, true)}
        </tr>
        ${tableRows || `<tr><td colspan="5" align="center" style="padding:14px;border-bottom:1px solid ${LINE};font:400 12px/1.5 Arial,Helvetica,sans-serif;color:${MUTED};">No payment has been received for this booking yet.</td></tr>`}
        ${summaryRow('Total Received', rupees(received), true)}
        ${pay.total > 0 ? summaryRow(pay.settled ? 'Trip Fare (fully paid)' : 'Trip Fare', rupees(pay.total)) : ''}
        ${pay.total > 0 && !pay.settled ? summaryRow('Balance Payable', rupees(pay.due), true) : ''}
      </table>

      ${received > 0 ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr>
          <td style="padding:12px 18px;font:400 12px/1.6 Arial,Helvetica,sans-serif;color:${INK};">
            <b>Amount received in words:</b> ${esc(amountInWords(received))}
          </td>
        </tr>
      </table>` : ''}

      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${LINE};">
        <tr>
          <td style="padding:12px 18px;font:400 10.5px/1.75 Arial,Helvetica,sans-serif;color:${MUTED};">
            This receipt acknowledges the payment received for the booking above. The tax invoice for the trip is issued
            once the trip is completed, with the final fare, and can be downloaded from the booking page.
            ${pay.total > 0 && !pay.settled ? ' Any balance is payable as per the booking terms.' : ''}
          </td>
        </tr>
      </table>

      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${LINE};">
        <tr>
          <td align="center" style="padding:18px 18px;font:700 11.5px/1.5 Arial,Helvetica,sans-serif;color:${INK};">
            **This is a computer generated receipt and does not require any signature or stamp**
          </td>
        </tr>
      </table>

    </td>
  </tr>
</table>
</body>
</html>`;
}

module.exports = { buildPaymentReceiptHtml, receiptNumber };
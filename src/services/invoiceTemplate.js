'use strict';
const { kmBasisInfo } = require('./kmBasis');

/**
 * src/services/invoiceTemplate.js
 *
 * The invoice, as HTML. One template, three destinations.
 *
 * ---------------------------------------------------------------------------
 * WHY THE SERVER OWNS THIS
 * ---------------------------------------------------------------------------
 * The invoice used to be built in the app (features/trip/invoiceDocument.ts),
 * which meant the document a rider downloaded and the document we could email
 * them were two different pieces of code that would drift the first time either
 * was touched. Worse, an invoice is a tax record: what it says must not depend
 * on which version of an app happened to render it.
 *
 * ---------------------------------------------------------------------------
 * WHY HTML AND NOT A PDF
 * ---------------------------------------------------------------------------
 * Generating a PDF on the server needs a headless browser — Puppeteer is about
 * 300MB of Chromium and a real memory cost on every render, on a container
 * already running the API.
 *
 * HTML avoids all of it and loses nothing:
 *   - EMAIL embeds this markup inline, which is what email clients want anyway;
 *     a PDF attachment is often blocked and never previews.
 *   - THE APP fetches the same markup and renders it to PDF locally with
 *     expo-print, which is a system service already on the phone.
 *
 * So the layout lives in one place and the pixels come out identical.
 *
 * ---------------------------------------------------------------------------
 * THE LAYOUT
 * ---------------------------------------------------------------------------
 * A bordered tax-invoice block in the conventional Indian format: wordmark
 * above, then one ruled box holding
 *
 *     ORIGINAL TAX INVOICE                      (centred banner)
 *     Company Details        |  Customer Details  (two columns)
 *     Trip Details                               (full width)
 *     Fare Details           Particulars | Rate | Amount
 *                            CGST / SGST / IGST
 *                            Total, Rounded Off, Final Amount
 *     Amount in words
 *     Terms & Conditions                         (numbered)
 *     computer-generated footer
 *
 * Every figure comes from the invoice row. Nothing here recalculates tax —
 * gst.service decided those numbers when the invoice was issued, and a
 * template that did its own arithmetic could print a total that disagrees with
 * what was charged and filed.
 *
 * ---------------------------------------------------------------------------
 * CONSTRAINTS THIS IS WRITTEN TO
 * ---------------------------------------------------------------------------
 * Every style is INLINE and the layout is TABLE-BASED. That is not how one
 * writes a web page in 2026; it is how one writes an email. Gmail strips
 * <style> blocks, Outlook ignores flexbox and grid, and a float-based layout
 * collapses in both. Tables with inline styles are the only thing that renders
 * the same in an inbox, in expo-print, and in a browser.
 *
 * No external images or fonts either: a remote logo is blocked by default in
 * most clients and would leave a hole exactly where the brand should be, so
 * the wordmark is live text.
 */

const env = require('../config/env');
const { paymentState, paymentSentence, statusLabel } = require('./paymentState');

/** HTML-escape. Every interpolated value goes through this. */
function esc(v) {
  if (v == null) return '';
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** "64262" -> "64,262.00". Indian grouping, always two decimals. */
function money(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '0.00';
  return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** "2-Jun-25" — the short form used on the invoice header. */
function dmyShort(d) {
  if (!d) return '—';
  const dt = new Date(d);
  if (Number.isNaN(dt.getTime())) return '—';
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${dt.getDate()}-${MON[dt.getMonth()]}-${String(dt.getFullYear()).slice(-2)}`;
}

/** "30/09/2026, 6:05 pm" for the trip start, which needs a time. */
function dmyTime(d) {
  if (!d) return '—';
  const dt = new Date(d);
  if (Number.isNaN(dt.getTime())) return '—';
  const p = (n) => String(n).padStart(2, '0');
  const date = `${p(dt.getDate())}/${p(dt.getMonth() + 1)}/${dt.getFullYear()}`;
  return `${date}, ${dt.toLocaleTimeString('en-IN', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Asia/Kolkata',
  })}`;
}

/**
 * An em dash, never an empty cell.
 *
 * A blank cell on a ruled invoice reads as a rendering fault. An explicit dash
 * says "we have no value for this", which is the honest message.
 */
const DASH = '—';
const or = (v) => (v == null || v === '' ? DASH : esc(v));

/** Human labels for the trip type codes. */
const TRIP_TYPE = {
  ONE_WAY: 'One way',
  ROUND_TRIP: 'Round trip',
  AIRPORT: 'Airport transfer',
  HOURLY: 'Local rental',
};

/* ------------------------------------------------------------------ *
 * The rows the client asked for
 *
 * Trip Detail, Reporting time, Km Limit, Inclusion, Payment Terms — the
 * shape an outstation operator's rate sheet uses, and the one AbhiCabs'
 * customers are used to reading.
 *
 * EVERY VALUE BELOW COMES FROM THE BOOKING'S OWN FROZEN fareBasis, never
 * from the live rate card and never from a default invented here. A receipt
 * that quotes an extra-km rate the trip was not sold on is worse than one
 * that omits the line, so anything the snapshot cannot justify is simply not
 * printed. That is why there is no "state tax approx Rs 900" row: no such
 * figure is computed anywhere in this system, and inventing one would put a
 * number on a document a customer can hold us to.
 * ------------------------------------------------------------------ */

/**
 * States and union territories, so a city can be picked out of a formatted
 * address. Google returns "…, Shaikpet, Hyderabad, Telangana 500104, India";
 * the trip line wants "Hyderabad".
 */
const IN_REGIONS = new Set(
  [
    'andhra pradesh', 'arunachal pradesh', 'assam', 'bihar', 'chhattisgarh', 'goa',
    'gujarat', 'haryana', 'himachal pradesh', 'jharkhand', 'karnataka', 'kerala',
    'madhya pradesh', 'maharashtra', 'manipur', 'meghalaya', 'mizoram', 'nagaland',
    'odisha', 'punjab', 'rajasthan', 'sikkim', 'tamil nadu', 'telangana', 'tripura',
    'uttar pradesh', 'uttarakhand', 'west bengal', 'andaman and nicobar islands',
    'chandigarh', 'dadra and nagar haveli and daman and diu', 'delhi', 'jammu and kashmir',
    'ladakh', 'lakshadweep', 'puducherry', 'india', 'bharat',
  ].map((s) => s),
);

/**
 * "Hyderabad" out of a full formatted address.
 *
 * Walks the comma segments from the end, discarding the country, the state
 * (with or without a PIN stuck to it) and bare PINs, and returns the first
 * real place name left. Falls back to the whole address rather than to an
 * empty string — a long trip line beats a blank one.
 */
function cityOf(address) {
  if (!address) return null;
  const parts = String(address)
    .split(',')
    .map((p) => p.replace(/\b\d{6}\b/g, '').trim())
    .filter(Boolean);

  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const p = parts[i];
    if (IN_REGIONS.has(p.toLowerCase())) continue;
    if (/^\d+$/.test(p)) continue;
    return p;
  }
  return parts[0] || String(address);
}

/**
 * "Hyderabad → Bangalore → Hyderabad (Round Trip)".
 *
 * A round trip returns to where it started, so the origin is repeated at the
 * end — that is what tells a reader at a glance that the car comes back, and
 * it is the difference between this line and the one-way one.
 */
function tripDetailLine(booking = {}) {
  const from = cityOf(booking.pickupAddress);
  const to = cityOf(booking.dropAddress);

  const stops = Array.isArray(booking.stops) ? booking.stops : [];
  const via = stops.map((s) => cityOf(s && s.address)).filter(Boolean);

  const type = booking.tripType;

  if (type === 'HOURLY') {
    const label = booking.fareBasis?.components?.meta?.packageLabel;
    return from ? `${from} (Local Rental${label ? ` — ${label}` : ''})` : null;
  }

  if (!from) return null;

  const legs = [from, ...via];
  if (to) legs.push(to);
  if (type === 'ROUND_TRIP') legs.push(from);

  const suffix =
    type === 'ROUND_TRIP'
      ? ' (Round Trip)'
      : type === 'AIRPORT'
        ? ' (Airport Transfer)'
        : ' (One-way Drop)';

  return `${legs.join(' → ')}${suffix}`;
}

/* ------------------------------------------------------------------ *
 * The car's name — ONE definition, shared by every document
 * ------------------------------------------------------------------ */

/**
 * bookings.vehicle_class is FREE TEXT holding the fleet catalogue key
 * ("swift-dzire-cng"), not an enum (see utils/vehicleClass.js). Printing it
 * raw gives the rider "swift-dzire-cng"; title-casing the key gives
 * "Swift Dzire Cng". Neither is the car's name.
 *
 * This lives HERE, alongside kv/fareRow/brandMark, for the reason stated at
 * the top of bookingConfirmationTemplate: the confirmation, the receipt and
 * the invoice are one document in three states, and a rider who sees three
 * different names for the same car reads it as three different companies.
 * Three private prettifiers had grown — one per template — and they disagreed.
 *
 * Resolution order: the fleet catalogue's own model name (the same string the
 * website and the app show), then a tidy version of the key for anything the
 * catalogue does not list (legacy "SEDAN" rows included).
 */
let FLEET_NAMES = null;
function fleetNames() {
  if (FLEET_NAMES) return FLEET_NAMES;
  FLEET_NAMES = {};
  try {
    const data = require('../data/vehicleModels.json');
    const classes = data.classes || data;
    for (const [key, v] of Object.entries(classes || {})) {
      // Each class lists its models ([{ name: "Maruti Swift Dzire CNG", … }]);
      // the first one names the class.
      const first = Array.isArray(v) ? v[0] : v;
      if (first && typeof first === 'object' && first.name) {
        FLEET_NAMES[String(key).toLowerCase()] = String(first.name);
      }
    }
  } catch (_) {
    /* catalogue unavailable — every caller falls back to the key below */
  }
  return FLEET_NAMES;
}

/** Words that are acronyms, not words, so title-casing them is wrong. */
const UPPER_WORDS = new Set(['cng', 'suv', 'muv', 'ac', 'ev', 'xl']);

/** "swift-dzire-cng" -> "Maruti Swift Dzire CNG"; "SEDAN" -> "Sedan". */
function classLabel(v) {
  if (!v) return null;
  const key = String(v).trim();
  const named = fleetNames()[key.toLowerCase()];
  if (named) return named;
  return key
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((w) =>
      UPPER_WORDS.has(w.toLowerCase())
        ? w.toUpperCase()
        : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase(),
    )
    .join(' ');
}

/** "Dzire or similar (AC)". Ops can override per booking via meta.carTypeLabel. */
function carTypeLine(booking = {}) {
  const override = booking.meta?.carTypeLabel;
  if (override) return String(override);

  const pretty = classLabel(booking.vehicleClass);
  if (!pretty) return null;

  return `${pretty} or similar (AC)`;
}

/**
 * "1150 km Pick-up to Pick-up" / "546 km Pick-up to Drop".
 *
 * The qualifier is not decoration: on a round trip the meter runs from the
 * pickup point back to the pickup point, and a customer who reads "546 km"
 * without it will argue the return leg was not in the quote.
 */
function kmLimitLine(booking = {}) {
  const meta = booking.fareBasis?.components?.meta || {};

  if (meta.rental) {
    if (meta.includedKm) {
      return `${meta.includedKm} km${meta.includedHours ? ` / ${meta.includedHours} hrs` : ''} (Km limit starts from the pickup point)`;
    }
    return null;
  }

  const km = Number(meta.billableKm ?? booking.distanceKm ?? 0);
  if (!Number.isFinite(km) || km <= 0) return null;

  const rounded = Math.round(km);
  if (booking.fareBasis?.kmBasis === 'GARAGE_TO_GARAGE') return `${rounded} km Garage to Garage`;
  return booking.tripType === 'ROUND_TRIP'
    ? `${rounded} km Pick-up to Pick-up`
    : `${rounded} km Pick-up to Drop`;
}

/** "29 Nov 2026 09:45 PM" — the pickup instant, which is the reporting time. */
function reportingTime(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const date = d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
  const time = d
    .toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    })
    .toUpperCase();
  return `${date} ${time}`;
}

/** "29 Nov 2026" — a return or drop date carries no meaningful time. */
function dayOnly(value) {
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

/**
 * What the fare covers, as bullets.
 *
 * ONLY WHAT THIS BOOKING'S SNAPSHOT ACTUALLY INCLUDES. The reference sheets
 * list things like "Trip includes: State tax, Toll tax, Parking" — AbhiCabs
 * charges all three at actuals, and its own terms say so two blocks further
 * down. Printing them as inclusions would have the same document promise and
 * disclaim the same charge.
 *
 * Marketing inclusions with no data behind them ("New Car Promise", "Cab with
 * Luggage Carrier", "Diesel Car Guarantee") come from `booking.meta.inclusions`
 * — a list of strings, or {text, highlight} to render one in red, the way the
 * reference sheets emphasise theirs. Nothing is hardcoded: a promise the
 * system cannot verify must be a deliberate entry by ops, not a default.
 */
function inclusionList(booking = {}) {
  const quote = booking.fareBasis?.components || {};
  const meta = quote.meta || {};
  const snap = quote.configSnapshot || {};
  const out = [];

  const km = Number(meta.billableKm ?? booking.distanceKm ?? 0);
  if (meta.rental) {
    if (meta.includedKm) {
      out.push({
        text: `${meta.includedKm} km${meta.includedHours ? ` and ${meta.includedHours} hours` : ''} (included in this package)`,
      });
    }
  } else if (km > 0) {
    out.push({ text: `${Math.round(km)} km (total km for which the bill is generated)` });
  }

  const days = Number(meta.days ?? 0);
  if (days > 0) out.push({ text: `${days} calendar day${days === 1 ? '' : 's'}` });

  const bata = Number(snap.driverAllowance ?? 0);
  if (bata > 0 && !meta.allowancesExempt && days > 0) {
    out.push({ text: `Day Driver BATA for ${days} day${days === 1 ? '' : 's'}` });
  }

  // Charged on the fare, so it IS included — unlike the night allowance that
  // only becomes payable if the trip runs late, which is a Payment Term.
  if (meta.isNight && Number(snap.nightAllowance ?? 0) > 0) {
    out.push({ text: 'Night allowance (already included in the fare above)' });
  }

  for (const item of Array.isArray(booking.meta?.inclusions) ? booking.meta.inclusions : []) {
    if (typeof item === 'string' && item.trim()) out.push({ text: item.trim() });
    else if (item && typeof item.text === 'string' && item.text.trim()) {
      out.push({ text: item.text.trim(), highlight: !!item.highlight });
    }
  }

  return out;
}

/**
 * The lettered settlement terms: what is collected now, and what moves the
 * number later. Each clause is omitted unless the frozen snapshot carries the
 * rate it quotes.
 */
function paymentTermsList(booking = {}, settlement = {}, gstRatePct = 0) {
  const quote = booking.fareBasis?.components || {};
  const meta = quote.meta || {};
  const snap = quote.configSnapshot || {};
  const out = [];

  const km = Math.round(Number(meta.billableKm ?? booking.distanceKm ?? 0));

  if (meta.rental) {
    const perKm = Number(snap.rentalExtraPerKm ?? snap.perKm ?? 0);
    const perHr = Number(snap.rentalExtraPerHour ?? snap.hourlyRate ?? 0);
    if (perKm > 0 && meta.includedKm) {
      out.push(`Distance beyond the included ${meta.includedKm} km is charged at Rs. ${money(perKm)}/km.`);
    }
    if (perHr > 0 && meta.includedHours) {
      out.push(`Time beyond the included ${meta.includedHours} hours is charged at Rs. ${money(perHr)} per hour.`);
    }
  } else {
    const perKm = Number(snap.perKm ?? 0);
    if (perKm > 0 && km > 0) {
      out.push(`Distance travelled beyond ${km} km will be charged at Rs. ${money(perKm)}/km.`);
    }
  }

  out.push(
    'Tolls, parking charges, state permits and entry fees are payable at actuals and are not included in the amount above. Please collect the receipt for these from the driver.',
  );

  const nightAllowance = Number(snap.nightAllowance ?? 0);
  if (nightAllowance > 0 && snap.nightWindow && !meta.allowancesExempt && !meta.isNight) {
    out.push(
      `For night driving between ${snap.nightWindow}, an allowance of Rs. ${money(nightAllowance)} per night is payable to the driver.`,
    );
  }

  const rate = Number(gstRatePct ?? 0);
  if (rate > 0) out.push(`Add ${rate % 1 === 0 ? rate : rate.toFixed(2)}% GST on all extras.`);

  return out;
}

/* ------------------------------------------------------------------ *
 * Amount in words
 * ------------------------------------------------------------------ */

const ONES = [
  '', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine',
  'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen',
  'Seventeen', 'Eighteen', 'Nineteen',
];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

/** 0–99. */
function twoDigits(n) {
  if (n < 20) return ONES[n];
  const t = TENS[Math.floor(n / 10)];
  const o = ONES[n % 10];
  return o ? `${t} ${o}` : t;
}

/** 0–999. */
function threeDigits(n) {
  const h = Math.floor(n / 100);
  const rest = n % 100;
  if (!h) return twoDigits(rest);
  return rest ? `${ONES[h]} Hundred ${twoDigits(rest)}` : `${ONES[h]} Hundred`;
}

/**
 * "25037.00" -> "Rupees Twenty Five Thousand Thirty Seven Only".
 *
 * Grouped the INDIAN way — thousand, lakh, crore — not in Western thousands.
 * An invoice reading "Twenty Five Thousand" where a reader expects lakhs is
 * the kind of error an auditor notices.
 *
 * Paise are included only when non-zero, which is how a rounded invoice should
 * read: "... Only", not "... and Zero Paise Only".
 */
function amountInWords(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return DASH;

  const whole = Math.floor(n);
  const paise = Math.round((n - whole) * 100);

  if (whole === 0 && paise === 0) return 'Rupees Zero Only';

  const crore = Math.floor(whole / 10000000);
  const lakh = Math.floor((whole % 10000000) / 100000);
  const thousand = Math.floor((whole % 100000) / 1000);
  const rest = whole % 1000;

  const parts = [];
  if (crore) parts.push(`${threeDigits(crore)} Crore`);
  if (lakh) parts.push(`${twoDigits(lakh)} Lakh`);
  if (thousand) parts.push(`${twoDigits(thousand)} Thousand`);
  if (rest) parts.push(threeDigits(rest));

  let out = `Rupees ${parts.join(' ')}`;
  if (paise) out += ` and ${twoDigits(paise)} Paise`;
  return `${out} Only`;
}

/* ------------------------------------------------------------------ *
 * Palette and small building blocks
 * ------------------------------------------------------------------ */

const LINE = '#000000';
const INK = '#1a1a1a';
const GREY = '#444444';
const GOLD = '#F5B301';

/** "Label:  value" pair inside the two detail columns. */
function kv(label, value) {
  return `
  <tr>
    <td valign="top" style="padding:3px 12px 3px 0;font:700 12px/1.6 Arial,Helvetica,sans-serif;color:${INK};white-space:nowrap;">${esc(label)}</td>
    <td valign="top" style="padding:3px 0;font:400 12px/1.6 Arial,Helvetica,sans-serif;color:${INK};">${value}</td>
  </tr>`;
}

/**
 * Same pair, emphasised.
 *
 * The reporting time is the one line on this document a driver can get wrong
 * in a way the customer feels, so it is the one line that is allowed colour.
 * Everything else stays ink — a receipt where four things shout says nothing.
 */
const ALERT = '#c0392b';
function kvAlert(label, value) {
  return `
  <tr>
    <td valign="top" style="padding:3px 12px 3px 0;font:700 12px/1.6 Arial,Helvetica,sans-serif;color:${INK};white-space:nowrap;">${esc(label)}</td>
    <td valign="top" style="padding:3px 0;font:700 12px/1.6 Arial,Helvetica,sans-serif;color:${ALERT};">${value}</td>
  </tr>`;
}

/** Bulleted inclusion/term lines. `highlight` renders one in the alert colour. */
function bullets(items) {
  return items
    .map((item) => {
      const text = typeof item === 'string' ? item : item.text;
      const colour = typeof item === 'object' && item.highlight ? ALERT : GREY;
      return `
  <tr>
    <td valign="top" style="padding:3px 8px 3px 0;font:400 11px/1.7 Arial,Helvetica,sans-serif;color:${colour};width:12px;">&bull;</td>
    <td valign="top" style="padding:3px 0;font:400 11px/1.7 Arial,Helvetica,sans-serif;color:${colour};">${esc(text)}</td>
  </tr>`;
    })
    .join('');
}

/** Lettered terms: a) b) c) — the form the client's rate sheets use. */
const LETTERS = 'abcdefghijkl';
function lettered(items) {
  return items
    .map(
      (t, i) => `
  <tr>
    <td valign="top" style="padding:4px 8px 4px 0;font:400 11px/1.7 Arial,Helvetica,sans-serif;color:${GREY};width:16px;">${LETTERS[i] || i + 1})</td>
    <td valign="top" style="padding:4px 0;font:400 11px/1.7 Arial,Helvetica,sans-serif;color:${GREY};">${esc(t)}</td>
  </tr>`,
    )
    .join('');
}

/** A row in the fare table: description, rate, amount. */
function fareRow(particulars, rate, amount, { bold = false, topRule = false } = {}) {
  const weight = bold ? 700 : 400;
  const rule = topRule ? `border-top:1px solid ${LINE};` : '';
  return `
  <tr>
    <td style="padding:9px 12px;${rule}font:${weight} 12px/1.5 Arial,Helvetica,sans-serif;color:${INK};border-right:1px solid ${LINE};">${particulars}</td>
    <td align="right" style="padding:9px 12px;${rule}font:${weight} 12px/1.5 Arial,Helvetica,sans-serif;color:${INK};border-right:1px solid ${LINE};width:140px;">${rate}</td>
    <td align="right" style="padding:9px 12px;${rule}font:${weight} 12px/1.5 Arial,Helvetica,sans-serif;color:${INK};width:150px;">${amount}</td>
  </tr>`;
}

/**
 * Terms, numbered.
 *
 * AbhiCabs' own wording. Each line states something the business actually does
 * — extras billed at actuals, a window for disputing the bill — so none of it
 * should be edited casually; it is what a rider can hold us to.
 */
const TERMS = [
  'Fare includes base rate, distance and time charges, and applicable taxes.',
  'Road tolls, airport entry fees, parking charges, state permits and waiting time are charged extra at actuals. Please collect receipts for these directly from the authority or the driver.',
  'Cancellations and no-shows may attract a fee as per the cancellation policy in force at the time of booking.',
  'Any discrepancy in the billed amount must be raised within 24 hours of the invoice date.',
  'Riders are responsible for their own belongings. Please check the vehicle for personal items at the end of the trip.',
  'Riders may be held responsible for any damage caused to the vehicle by their actions.',
  'Payment is due in full on completion of the trip unless the booking is prepaid or billed to a corporate account.',
  'Refunds are subject to the AbhiCabs refund policy. All disputes are subject to the jurisdiction of the courts of Bengaluru.',
];

/* ------------------------------------------------------------------ *
 * The brand mark
 * ------------------------------------------------------------------ */

/**
 * The logo row that heads both the invoice and the booking confirmation.
 *
 * ---------------------------------------------------------------------------
 * WHY A URL AND NOT AN EMBEDDED IMAGE
 * ---------------------------------------------------------------------------
 * An image only reaches an inbox if the mail client can fetch it. A base64
 * data: URI is the obvious thing to reach for and it is the one thing that
 * does NOT work: Gmail strips data: images outright, so the logo silently
 * disappears for most Indian riders. Gmail does proxy and display remote
 * images by default, so an absolute HTTPS URL is what actually renders.
 *
 * Outlook blocks remote images until the reader clicks "show images". That is
 * what the alt text is for — it reads ABHICABS, so a blocked image degrades
 * to the wordmark rather than to an empty box.
 *
 * ---------------------------------------------------------------------------
 * WHY THE TEXT FALLBACK STAYS
 * ---------------------------------------------------------------------------
 * With no logoUrl configured there is no image to point at, and an <img> with
 * an empty src renders as a broken-image icon in every client. The text
 * wordmark is the correct output in that case, not a degraded one.
 *
 * Width is set in HTML as well as CSS: Outlook ignores the style attribute on
 * images and would otherwise render the file at its native pixel size.
 */
/**
 * @param {object} [support]  { phone, phoneAlt } — printed opposite the logo.
 *
 * LOGO LEFT, SUPPORT NUMBER RIGHT.
 *
 * A centred wordmark with the number buried in the terms meant that a rider
 * with a driver who had not turned up was scrolling to the bottom of a fare
 * breakdown to find someone to call. The number belongs in the first inch of
 * the document, which is the part that survives a phone's preview pane and a
 * printed page folded in half.
 *
 * Two cells of one table, not floats or flexbox: Outlook supports neither,
 * and a float-based header collapses into a stack there. `align` is set as an
 * HTML attribute as well as in CSS for the same reason the image width is.
 */
function brandMark(support = {}) {
  // support.logoSrc: the logo embedded in the document itself (a data: URI) —
  // used for DOWNLOADED documents, which must show the logo even offline and
  // without LOGO_URL/PUBLIC_API_URL set. Emails keep using the hosted URL
  // (Gmail strips data: images).
  const url = support.logoSrc || env.billing?.logoUrl;
  const phone = support.phone || env.company?.phone || null;
  const phoneAlt = support.phoneAlt || env.company?.phoneAlt || null;
  const email = support.email || support.supportEmail || env.company?.supportEmail || null;
  const website = support.website || env.company?.website || null;

  /*
   * A site shown as "abhicabs24x7.com" still has to LINK somewhere. Mail
   * clients turn a bare domain into a link on their own and get the scheme
   * wrong often enough that it is worth being explicit, so the visible text
   * stays clean and the href is spelled out.
   */
  const websiteHref = website
    ? /^https?:\/\//i.test(website)
      ? website
      : `https://${website}`
    : null;

  const logo = url
    ? `<img src="${esc(url)}" alt="ABHICABS" width="210"
            style="display:block;width:210px;max-width:100%;height:auto;border:0;outline:none;text-decoration:none;">`
    : `<div style="font:700 28px/1 Arial,Helvetica,sans-serif;color:${INK};letter-spacing:.02em;">
         <span style="color:${GOLD};">A</span>BHI<span style="color:${GOLD};">CABS</span>
       </div>
       <div style="font:400 7.5px/1.8 Arial,Helvetica,sans-serif;color:#8a8a8a;letter-spacing:.42em;">RIDE WITH TRUST</div>`;

  /*
   * No number configured — the header falls back to the old centred mark
   * rather than rendering a lopsided row with an empty right-hand cell.
   */
  if (!phone && !email && !website) {
    return `
  <tr>
    <td align="center" style="padding:0 0 14px;">${logo}</td>
  </tr>`;
  }

  return `
  <tr>
    <td style="padding:0 0 14px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr>
          <td align="left" valign="middle" style="text-align:left;">${logo}</td>
          <td align="right" valign="middle" style="text-align:right;">
            <div style="font:400 10px/1.5 Arial,Helvetica,sans-serif;color:#8a8a8a;letter-spacing:.12em;text-transform:uppercase;">Need help?</div>
            <div style="font:700 14px/1.5 Arial,Helvetica,sans-serif;color:${INK};white-space:nowrap;">${esc(phone)}</div>
            ${
              phoneAlt
                ? `<div style="font:700 14px/1.5 Arial,Helvetica,sans-serif;color:${INK};white-space:nowrap;">${esc(phoneAlt)}</div>`
                : ''
            }
            ${
              email
                ? `<div style="font:400 11px/1.6 Arial,Helvetica,sans-serif;white-space:nowrap;"><a href="mailto:${esc(email)}" style="color:${INK};text-decoration:none;">${esc(email)}</a></div>`
                : ''
            }
            ${
              website
                ? `<div style="font:400 11px/1.6 Arial,Helvetica,sans-serif;white-space:nowrap;"><a href="${esc(websiteHref)}" style="color:${INK};text-decoration:none;">${esc(website)}</a></div>`
                : ''
            }
          </td>
        </tr>
      </table>
    </td>
  </tr>`;
}

/* ------------------------------------------------------------------ *
 * The document
 * ------------------------------------------------------------------ */

/**
 * Render one invoice.
 *
 * `invoice` and `booking` are the rows as stored, so this can be called from
 * the email job and from the app's download endpoint with the same arguments
 * and produce the same bytes.
 *
 * Seller identity is read from the INVOICE's own snapshot first and only then
 * from the live GST config. An invoice must render as it was issued, even
 * after the registration behind it changes.
 */
function buildInvoiceHtml({ invoice, booking, customer, seller }) {
  const isTax = invoice?.type === 'TAX';
  /*
   * "RECEIPT" on the non-tax document — the word the rider is looking for
   * when they open the mail, and nothing else on the banner.
   *
   * The GST status is still carried by the document itself: no GSTIN, no
   * CGST/SGST/IGST rows, and no "Tax Invoice" heading. The plain-text part
   * matches this word for word, so the two halves of the mail cannot call
   * the same document different things.
   */
  const title = isTax ? 'ORIGINAL TAX INVOICE' : 'RECEIPT';

  /*
   * WHAT HAS ACTUALLY BEEN PAID.
   *
   * The invoice used to print a Final Amount and stop, which is why a rider
   * who had already paid in full through Razorpay was handed a document that
   * read as an unpaid bill. Derived once, from the booking's counter and its
   * payment rows — see paymentState.js for why both are consulted.
   */
  const pay = paymentState(booking || {});

  const companyName = invoice?.sellerLegalName || seller?.legalName || 'AbhiCabs 24x7';
  const companyAddress = invoice?.sellerAddress || seller?.address || 'Bengaluru, Karnataka, India';
  const companyPhone = seller?.phone || null;
  const companyGstin = invoice?.sellerGstin || seller?.gstin || null;
  const placeOfSupply = invoice?.placeOfSupply || invoice?.sellerState || null;

  const cgst = Number(invoice?.cgst ?? 0);
  const sgst = Number(invoice?.sgst ?? 0);
  const igst = Number(invoice?.igst ?? 0);
  const hasTax = cgst > 0 || sgst > 0 || igst > 0;

  const taxable = Number(invoice?.taxableValue ?? invoice?.subtotal ?? booking?.finalFare ?? 0);
  const discount = Number(invoice?.discount ?? 0);

  /*
   * The stored totalAmount is the FINAL figure — it is what was charged and
   * what was filed. The exact sum is reconstructed from its parts so the
   * rounding adjustment can be shown explicitly, the way a tax invoice should.
   * The difference is derived, never the total: if these ever disagree, the
   * invoice still prints the amount that was actually taken.
   */
  const finalAmount = Number(invoice?.totalAmount ?? booking?.finalFare ?? 0);
  const exactTotal = taxable + cgst + sgst + igst;
  const roundOff = finalAmount - exactTotal;
  const showRoundOff = Math.abs(roundOff) >= 0.005;

  /*
   * The payment block settles against the INVOICE's total, not the booking's
   * fare. They are normally the same number, but the invoice is the figure
   * that was filed — if a rounding adjustment or a late fare correction moved
   * one of them, the balance has to be computed from the one on this page, or
   * the document contradicts its own arithmetic.
   */
  const paidAmount = Math.round(Math.max(pay.paid, 0) * 100) / 100;
  const balanceAmount = Math.round(Math.max(finalAmount - paidAmount, 0) * 100) / 100;
  const settlement = {
    ...pay,
    total: finalAmount,
    paid: paidAmount,
    due: balanceAmount,
    settled: finalAmount > 0.009 && balanceAmount <= 0.009,
    partlyPaid: paidAmount > 0.009 && balanceAmount > 0.009,
    unpaid: paidAmount <= 0.009,
    status:
      finalAmount <= 0.009
        ? 'NO_FARE'
        : balanceAmount <= 0.009
          ? 'PAID'
          : paidAmount > 0.009
            ? 'PART_PAID'
            : pay.payLater
              ? 'PAY_LATER'
              : 'UNPAID',
  };

  /* A split rate reads per-half (2.5% + 2.5%); IGST carries the whole rate. */
  const ratePct = Number(invoice?.gstRatePct ?? 0);
  const halfRate = ratePct ? (ratePct / 2).toFixed(2).replace(/\.00$/, '') : null;
  const fullRate = ratePct ? ratePct.toFixed(2).replace(/\.00$/, '') : null;

  const tripLabel = TRIP_TYPE[booking?.tripType] || booking?.tripType || null;

  /* The client's rate-sheet rows, all derived from the frozen fareBasis. */
  const tripLine = tripDetailLine(booking || {});
  const carLine = carTypeLine(booking || {});
  const reportAt = reportingTime(booking?.pickupAt);
  const kmLimit = kmLimitLine(booking || {});
  const inclusions = inclusionList(booking || {});
  const terms = paymentTermsList(booking || {}, settlement, ratePct);

  /*
   * "Cash" / "Rs 1,386 paid in advance" — how the money was arranged, which
   * is a different question from how much is outstanding. A driver reads
   * this row to know whether to expect anything at all.
   */
  /*
   * PAYMENT MODE — the INSTRUMENT. UPI, Card, Net banking, Wallet or Cash.
   *
   * Taken from the captured payment's own `method`, which the gateway tells
   * us, and only then from the booking's `payment_method` column. NOT from
   * `payment_mode` (ZERO / PARTIAL / FULL): that column says how much was due
   * when, not how it was tendered, and a customer reading "Payment Mode:
   * PARTIAL" learns nothing about their own money.
   *
   * A booking with nothing captured yet has no instrument to report. The
   * honest answers are "Cash" when it was sold to be collected after the ride
   * and "Online (not yet paid)" otherwise — never a guess at which app the
   * rider will eventually reach for.
   */
  const paymentModeLine =
    settlement.method ||
    /*
     * Money HAS arrived but the instrument was never recorded — an older
     * payment row, a manual reconciliation, a gateway that did not report a
     * method. "Online" is all that can honestly be said, and it must not fall
     * through to the not-yet-paid wording below: telling a customer who has
     * paid in full that payment is outstanding is the exact failure this
     * whole payment block was added to stop.
     */
    (settlement.paid > 0.009
      ? 'Online'
      : booking?.paymentMode === 'ZERO'
        ? 'Cash'
        : 'Online (not yet paid)');

  const paymentTypeLine = settlement.settled
    ? `Prepaid — Rs ${money(settlement.paid)} paid in advance`
    : settlement.paid > 0.009
      ? `Rs ${money(settlement.paid)} paid in advance`
      : booking?.paymentMode === 'ZERO'
        // Not "Cash" — that is the instrument, and it is on the Payment Mode
        // row directly above. This row answers the other question: nothing
        // has been taken yet and the driver collects at the end.
        ? 'Pay after the ride'
        : 'Online (payment pending)';

  const kmb = kmBasisInfo(booking);
  const description = [
    tripLabel ? `${tripLabel} cab service` : 'Cab service',
    booking?.pickupAddress && booking?.dropAddress
      ? `from ${booking.pickupAddress} to ${booking.dropAddress}`
      : null,
    booking?.distanceKm ? `(${Math.round(booking.distanceKm)} km${kmb ? `, ${kmb.label.toLowerCase()}` : ''})` : null,
  ]
    .filter(Boolean)
    .join(' ');

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(invoice?.invoiceNumber || 'Invoice')} — AbhiCabs</title>
<!--
  PRINT RULES.

  This document is printed far more often than a marketing email ever is: the
  rider app renders this exact markup to a PDF through expo-print, and ops
  prints it from the browser to send to a customer. Mail clients ignore
  @media print entirely, so none of this affects the emailed copy.

  Three problems it fixes, all seen on a real A4 render:

  1. A TRAILING BLANK PAGE. body carries 24px of padding for the email, and
     on the last page that padding spills past the bottom margin and
     Chromium emits an extra empty sheet for it. Zeroed for print; @page
     supplies the margin instead.

  2. THE FARE TABLE CUT IN HALF at the page break, leaving a row sliced
     through its text with no bottom rule. break-inside:avoid on table rows
     moves a row that will not fit down to the next page whole. Chromium
     ignores the rule for anything taller than a page rather than clipping
     it, so a very long particulars cell still degrades to a clean break.

  3. HEADINGS STRANDED at the foot of a page with their content overleaf.
     break-after:avoid keeps a section label with the rows it introduces.
-->
<style>
  @media print {
    /*
     * NO @page RULE HERE, deliberately.
     *
     * Setting @page { margin } shortens the printable box without Chromium
     * re-flowing against it the way the caller's own margins are handled,
     * and on this document that was enough to spill one extra sheet. The
     * printer — expo-print in the app, the browser dialog for ops — supplies
     * the margins, and the layout stays correct at any of them.
     */
    html, body { background: #ffffff !important; }
    body { padding: 0 !important; }

    /*
     * THE BLANK TRAILING SHEET.
     *
     * The document is a fixed 760px table — correct for email, where a
     * percentage width reflows unpredictably in Outlook. But A4 at 10mm
     * margins is only ~718px of printable width, so the table overhangs and
     * Chromium paginates SIDEWAYS, emitting an extra sheet that holds the
     * 60px sliver and looks blank.
     *
     * Relaxing the width for print only lets it fit whatever paper and
     * margins the printer is using. !important is required: the width is set
     * inline on the element, and an inline style beats a stylesheet without
     * it.
     */
    body > table { width: 100% !important; max-width: 100% !important; }

    /*
     * THE BOX BORDER AT A PAGE BREAK.
     *
     * The whole document sits in ONE bordered <td>. Chromium does not repeat
     * a border on the fragments of an element it splits across pages, so the
     * box ran off the bottom of page 1 with no closing rule and resumed on
     * page 2 with no opening one. There is no property that fixes that —
     * box-decoration-break does not apply to a block fragmented by paged
     * media here.
     *
     * So for print the border moves OFF the box and ONTO each section table
     * inside it. Every section becomes its own closed rectangle, stacked
     * edge to edge, which looks identical to the single box on screen but
     * closes correctly wherever the break lands.
     *
     * Each section's own border-top is zeroed because the section above now
     * supplies that line as its border-bottom — leaving both would double
     * every separator. Row rules INSIDE a section (the Total line in the
     * fare table) sit on their own cells and are untouched.
     */
    td.abx-box { border: 0 !important; }
    td.abx-box > table {
      border-left: 1px solid ${LINE} !important;
      border-right: 1px solid ${LINE} !important;
      border-top: 0 !important;
      border-bottom: 1px solid ${LINE} !important;
    }
    td.abx-box > table:first-of-type { border-top: 1px solid ${LINE} !important; }
    /*
     * "table table tr", NOT a bare "tr".
     *
     * The outermost 760px table has exactly two rows: the header and the one
     * cell holding the entire ruled box. Telling THAT row not to break makes
     * the whole document atomic, so it cannot share a page with the header
     * and gets bumped wholesale to page 2, leaving a near-empty first page.
     *
     * A descendant selector skips it — the outer table is not itself inside
     * a table — while catching every section table nested within the box,
     * which is where the rows that must not be sliced actually live.
     */
    table table tr { break-inside: avoid; page-break-inside: avoid; }
    img { break-inside: avoid; page-break-inside: avoid; }
  }
</style>
</head>
<!-- Fixed 760px width, centred. A percentage width reflows unpredictably in
     Outlook and in print; a fixed one prints the same on A4 every time. -->
<body style="margin:0;padding:24px 12px;background:#ffffff;">
<table role="presentation" width="760" align="center" cellpadding="0" cellspacing="0" style="width:760px;max-width:100%;margin:0 auto;">

  ${brandMark({
    logoSrc: seller?.logoSrc || null,
    phone: companyPhone,
    phoneAlt: seller?.phoneAlt || null,
    email: seller?.supportEmail || null,
    website: seller?.website || null,
  })}

  <!-- Everything below sits inside one ruled box -->
  <tr>
    <td class="abx-box" style="border:1px solid ${LINE};">

      <!-- Banner -->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr>
          <td align="center" style="padding:10px 12px;border-bottom:1px solid ${LINE};font:700 13px/1.4 Arial,Helvetica,sans-serif;color:${INK};letter-spacing:.04em;">
            ${esc(title)}
          </td>
        </tr>
      </table>

      <!-- Company details | Customer details -->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr>
          <td width="50%" valign="top" style="padding:16px 18px;border-right:1px solid ${LINE};border-bottom:1px solid ${LINE};">
            <div style="font:700 13px/1.6 Arial,Helvetica,sans-serif;color:${INK};padding-bottom:8px;">Company Details:</div>
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
              ${kv('Invoice No:', or(invoice?.invoiceNumber))}
              ${kv('Invoice Date:', dmyShort(invoice?.issuedAt || invoice?.createdAt))}
              ${kv('Company Name:', esc(companyName))}
              ${kv('Address:', esc(companyAddress).replace(/,\s*/g, ',<br>'))}
              ${companyPhone ? kv('Phone:', esc(companyPhone)) : ''}
              ${companyGstin ? kv('GSTIN No:', esc(companyGstin)) : ''}
              ${placeOfSupply ? kv('Place of Supply:', esc(placeOfSupply)) : ''}
            </table>
          </td>
          <td width="50%" valign="top" style="padding:16px 18px;border-bottom:1px solid ${LINE};">
            <div style="font:700 13px/1.6 Arial,Helvetica,sans-serif;color:${INK};padding-bottom:8px;">Customer Details:</div>
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
              ${kv('Customer Name:', or(customer?.name || invoice?.billToName))}
              ${kv('Phone:', or(customer?.phone))}
              ${kv('Email ID:', or(customer?.email))}
              ${invoice?.billToAddress ? kv('Address:', esc(invoice.billToAddress).replace(/,\s*/g, ',<br>')) : ''}
              ${kv('Cab Type:', or(classLabel(booking?.vehicleClass)))}
              ${tripLabel ? kv('Package:', esc(tripLabel)) : ''}
              ${kv('Service Category:', 'Cab Service')}
              ${kv('Booking ID:', or(booking?.bookingNumber))}
              ${kv('Payment Status:', esc(statusLabel(settlement)))}
              ${invoice?.billToGstin ? kv('Customer GSTIN:', esc(invoice.billToGstin)) : ''}
            </table>
          </td>
        </tr>
      </table>

      <!-- Trip details -->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr>
          <td style="padding:14px 18px 6px;font:700 13px/1.6 Arial,Helvetica,sans-serif;color:${INK};">Trip Details</td>
        </tr>
        <tr>
          <td style="padding:0 18px 16px;border-bottom:1px solid ${LINE};">
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
              ${tripLine ? kv('Trip Detail:', esc(tripLine)) : ''}
              ${carLine ? kv('Car Type:', esc(carLine)) : ''}
              ${
                reportAt
                  ? kvAlert('Reporting time:', `${esc(reportAt)} (Driver should report by this time)`)
                  : ''
              }
              ${kv('Pick-Up:', or(booking?.pickupAddress))}
              ${kv('Pick-Up Date:', dmyTime(booking?.pickupAt))}
              ${booking?.dropAddress ? kv('Drop:', esc(booking.dropAddress)) : ''}
              ${
                booking?.tripType === 'ROUND_TRIP'
                  ? booking?.returnAt
                    ? kv('Return Date:', esc(dayOnly(booking.returnAt)))
                    : ''
                  : booking?.dropAt
                    ? kv('Drop Date:', esc(dayOnly(booking.dropAt)))
                    : ''
              }
              ${kmLimit ? kv('Km Limit:', esc(kmLimit)) : ''}
              ${kmb ? kv('Km Basis:', esc(kmb.label)) : ''}
              ${kmb ? kv('Km Counted:', esc(kmb.detail)) : ''}
              ${kmb?.garageAddress ? kv('Garage:', esc(kmb.garageAddress)) : ''}
            </table>
          </td>
        </tr>
      </table>

      <!-- Fare details -->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr>
          <td style="padding:14px 18px 8px;font:700 13px/1.6 Arial,Helvetica,sans-serif;color:${INK};">Fare Details:</td>
        </tr>
      </table>

      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${LINE};">
        <tr>
          <td align="center" style="padding:9px 12px;border-bottom:1px solid ${LINE};border-right:1px solid ${LINE};font:700 12px/1.4 Arial,Helvetica,sans-serif;color:${INK};">Particulars</td>
          <td align="center" style="padding:9px 12px;border-bottom:1px solid ${LINE};border-right:1px solid ${LINE};font:700 12px/1.4 Arial,Helvetica,sans-serif;color:${INK};width:140px;">Rate</td>
          <td align="center" style="padding:9px 12px;border-bottom:1px solid ${LINE};font:700 12px/1.4 Arial,Helvetica,sans-serif;color:${INK};width:150px;">Amount</td>
        </tr>

        ${fareRow(esc(description), `&#8377; ${money(taxable + discount)}`, `&#8377; ${money(taxable + discount)}`)}

        ${discount > 0 ? fareRow('Discount', '', `- &#8377; ${money(discount)}`) : ''}

        ${
          hasTax
            ? igst > 0
              ? fareRow('IGST', fullRate ? `${fullRate}%` : '', `&#8377; ${money(igst)}`)
              : `${fareRow('CGST', halfRate ? `${halfRate}%` : '', `&#8377; ${money(cgst)}`)}
                 ${fareRow('SGST', halfRate ? `${halfRate}%` : '', `&#8377; ${money(sgst)}`)}`
            : ''
        }

        ${fareRow('Total', '', `&#8377; ${money(exactTotal)}`, { bold: true, topRule: true })}
        ${showRoundOff ? fareRow('Rounded Off', '', `${roundOff < 0 ? '-' : ''}&#8377; ${money(Math.abs(roundOff))}`) : ''}
        ${fareRow('Final Amount', '', `&#8377; ${money(finalAmount)}`, { bold: true, topRule: true })}
      </table>

      <!-- Amount in words -->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${LINE};">
        <tr>
          <td style="padding:12px 18px;font:400 12px/1.6 Arial,Helvetica,sans-serif;color:${INK};">
            <b>Amount in words:</b> ${esc(amountInWords(finalAmount))}
          </td>
        </tr>
      </table>

      <!-- Payment -->
      <!--
        THE BLOCK THAT WAS MISSING.

        Without it the receipt printed a Final Amount and nothing else, so a
        booking paid in full through Razorpay produced a document that read
        exactly like an unpaid bill — which is the complaint that brought this
        file here. Three rows, always: what the trip cost, what has been
        received, and what is left. A zero balance is PRINTED rather than
        hidden, because "Balance Due ₹0.00" is the line a rider goes looking
        for; an absent row is not reassurance.
      -->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${LINE};">
        <tr>
          <td style="padding:14px 18px 6px;font:700 13px/1.6 Arial,Helvetica,sans-serif;color:${INK};">Payment Details:</td>
        </tr>
      </table>

      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${LINE};">
        ${fareRow('Invoice Amount', '', `&#8377; ${money(finalAmount)}`)}
        ${fareRow(
          `Amount Paid${
            settlement.paid > 0.009 &&
            (settlement.method || settlement.paidOn || settlement.reference)
              ? `<div style="font-size:10px;color:${GREY};padding-top:3px;">${esc(
                  [
                    settlement.method ? `Paid by ${settlement.method}` : 'Paid online',
                    settlement.paidOn ? `on ${settlement.paidOn}` : null,
                    settlement.reference ? `· Ref ${settlement.reference}` : null,
                  ]
                    .filter(Boolean)
                    .join(' '),
                )}</div>`
              : ''
          }`,
          '',
          `- &#8377; ${money(settlement.paid)}`,
        )}
        ${fareRow(
          settlement.settled ? 'Balance Due' : 'Balance Payable',
          '',
          `&#8377; ${money(settlement.due)}`,
          { bold: true, topRule: true },
        )}
      </table>

      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${LINE};">
        <tr>
          <td style="padding:12px 18px 4px;">
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
              ${paymentModeLine ? kv('Payment Mode:', esc(paymentModeLine)) : ''}
              ${kv('Payment Type:', esc(paymentTypeLine))}
              ${kv(
                'Amount to collect:',
                settlement.due > 0.009
                  ? `Rs ${money(settlement.due)} <span style="color:${GREY};">(to be collected by the driver at the end of the trip)</span>`
                  : `Rs 0.00 <span style="color:${GREY};">(nothing to be collected — this booking is paid in full)</span>`,
              )}
            </table>
          </td>
        </tr>
        <tr>
          <td style="padding:4px 18px 12px;font:400 12px/1.6 Arial,Helvetica,sans-serif;color:${INK};">
            <b>Payment:</b> ${esc(paymentSentence(settlement, (n) => `₹${money(n)}`, 'RECEIPT'))}
          </td>
        </tr>
      </table>

      <!-- Inclusion -->
      ${
        inclusions.length
          ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${LINE};">
        <tr>
          <td style="padding:14px 18px 6px;font:700 13px/1.6 Arial,Helvetica,sans-serif;color:${INK};">Inclusion:</td>
        </tr>
        <tr>
          <td style="padding:0 18px 14px;">
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
              ${bullets(inclusions)}
            </table>
          </td>
        </tr>
      </table>`
          : ''
      }

      <!-- Payment Terms -->
      ${
        terms.length
          ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${LINE};">
        <tr>
          <td style="padding:14px 18px 6px;font:700 13px/1.6 Arial,Helvetica,sans-serif;color:${INK};">Payment Terms:</td>
        </tr>
        <tr>
          <td style="padding:0 18px 6px;font:400 11.5px/1.7 Arial,Helvetica,sans-serif;color:${INK};">
            ${
              settlement.due > 0.009
                ? `Collect Rs. ${money(settlement.due)}. The following are payable over and above that amount:`
                : 'This booking is paid in full. The following are payable over and above the amount already paid:'
            }
          </td>
        </tr>
        <tr>
          <td style="padding:0 18px 14px;">
            <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
              ${lettered(terms)}
            </table>
          </td>
        </tr>
      </table>`
          : ''
      }

      <!-- Terms -->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${LINE};">
        <tr>
          <td style="padding:14px 18px 16px;">
            <div style="font:700 12px/1.6 Arial,Helvetica,sans-serif;color:${INK};padding-bottom:6px;">Terms &amp; Conditions:</div>
            ${TERMS.map(
              (t, i) =>
                `<div style="font:400 10.5px/1.75 Arial,Helvetica,sans-serif;color:${GREY};padding-top:4px;">${i + 1}. ${esc(t)}</div>`,
            ).join('')}
            ${
              seller?.supportEmail
                ? `<div style="font:400 10.5px/1.75 Arial,Helvetica,sans-serif;color:${GREY};padding-top:10px;">For any queries, write to <b>${esc(seller.supportEmail)}</b>.</div>`
                : ''
            }
          </td>
        </tr>
      </table>

      <!-- Footer -->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid ${LINE};">
        <tr>
          <td align="center" style="padding:18px 18px;font:700 11.5px/1.5 Arial,Helvetica,sans-serif;color:${INK};">
            **This is a computer generated receipt and does not require any signature or stamp**
          </td>
        </tr>
      </table>

    </td>
  </tr>

  ${
    invoice?.hsnSac
      ? `<tr>
    <td style="padding:10px 2px 0;font:400 10.5px/1.6 Arial,Helvetica,sans-serif;color:#8a8a8a;">
      Service: Transport of passengers &middot; HSN/SAC ${esc(invoice.hsnSac)}
    </td>
  </tr>`
      : ''
  }

</table>
</body>
</html>`;
}

/**
 * The plain-text part of the email.
 *
 * Not optional: a message with an HTML body and no text alternative scores
 * badly with spam filters, and some clients show the text part instead.
 */
function buildInvoiceText({ invoice, booking }) {
  const finalAmount = Number(invoice?.totalAmount ?? booking?.finalFare ?? 0);
  const total = money(finalAmount);

  /*
   * The text part carries the same three figures as the HTML. It is not a
   * courtesy copy: some clients render it instead of the markup, and a rider
   * reading this one must not be told something different about their money.
   */
  const pay = paymentState(booking || {});
  const paid = Math.round(Math.max(pay.paid, 0) * 100) / 100;
  const due = Math.round(Math.max(finalAmount - paid, 0) * 100) / 100;

  return [
    `AbhiCabs — ${invoice?.type === 'TAX' ? 'Original Tax Invoice' : 'Receipt'}`,
    '',
    `Invoice No   ${invoice?.invoiceNumber ?? '—'}`,
    `Booking ID   ${booking?.bookingNumber ?? '—'}`,
    `Invoice Date ${dmyShort(invoice?.issuedAt || invoice?.createdAt)}`,
    '',
    `Trip Detail  ${tripDetailLine(booking || {}) || TRIP_TYPE[booking?.tripType] || '—'}`,
    `Car Type     ${carTypeLine(booking || {}) || '—'}`,
    `Reporting    ${reportingTime(booking?.pickupAt) || '—'} (driver should report by this time)`,
    `Pick up      ${booking?.pickupAddress ?? '—'}`,
    `Drop         ${booking?.dropAddress ?? '—'}`,
    ...(booking?.tripType === 'ROUND_TRIP'
      ? booking?.returnAt
        ? [`Return Date  ${dayOnly(booking.returnAt)}`]
        : []
      : booking?.dropAt
        ? [`Drop Date    ${dayOnly(booking.dropAt)}`]
        : []),
    `Km Limit     ${kmLimitLine(booking || {}) || '—'}`,
    '',
    `Payment Mode ${pay.method || (booking?.paymentMode === 'ZERO' ? 'Cash' : 'Online (not yet paid)')}`,
    '',
    `Final Amount Rs. ${total}`,
    `Amount Paid  Rs. ${money(paid)}`,
    `Balance Due  Rs. ${money(due)}`,
    `In words     ${amountInWords(finalAmount)}`,
    '',
    due <= 0.009 && finalAmount > 0.009
      ? 'Paid in full. No balance is outstanding on this booking.'
      : `Amount to collect: Rs. ${money(due)} (to be collected by the driver).`,
    '',
    'INCLUSION',
    ...inclusionList(booking || {}).map((i) => `  - ${typeof i === 'string' ? i : i.text}`),
    '',
    'PAYMENT TERMS',
    ...paymentTermsList(
      booking || {},
      { due, paid, settled: due <= 0.009 && finalAmount > 0.009 },
      Number(invoice?.gstRatePct ?? 0),
    ).map((t, i) => `  ${LETTERS[i] || i + 1}) ${t}`),
    '',
    'This is a computer generated receipt and does not require any signature or stamp.',
  ].join('\n');
}

module.exports = {
  buildInvoiceHtml,
  buildInvoiceText,

  /*
   * Shared with bookingConfirmationTemplate so the confirmation and the
   * invoice are the same document in two states rather than two documents
   * that happen to look alike today. A change to the box, the fare table or
   * the words helper reaches both, which is the point — the rider sees one
   * before the trip and one after, and a mismatch between them reads as a
   * different company.
   */
  esc,
  money,
  dmyShort,
  dmyTime,
  amountInWords,
  brandMark,
  kv,
  fareRow,
  // The car's name. Shared so the confirmation, the receipt and the invoice
  // cannot print three different names for one booking's vehicle.
  classLabel,
  LINE,
  INK,
  GREY,
  GOLD,
};
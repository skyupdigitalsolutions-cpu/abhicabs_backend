'use strict';

/**
 * src/services/sms.service.js
 *
 * SMS through MSG91's OTP API (control.msg91.com/api/v5/otp).
 *
 * ---------------------------------------------------------------------------
 * WE GENERATE AND VERIFY THE CODE — MSG91 ONLY DELIVERS IT
 * ---------------------------------------------------------------------------
 * MSG91 can mint and verify codes itself. We pass our own via `otp=` instead,
 * so the security properties stay where they are already built and tested:
 * otp.service's hashed Redis storage, attempt counter, resend cooldown and
 * daily cap. Swapping
 * SMS providers later changes this file and nothing else.
 *
 * ---------------------------------------------------------------------------
 * DLT
 * ---------------------------------------------------------------------------
 * Every commercial SMS in India must match a DLT-registered template, word for
 * word. The template ids here are MSG91's ids for templates already approved
 * on DLT and linked in the MSG91 panel; the text lives THERE, not in code, and
 * must contain the ##OTP## variable. An unapproved or mismatched template is
 * the usual reason a correctly-formed request "succeeds" and nothing arrives.
 *
 * ---------------------------------------------------------------------------
 * A 200 IS NOT SUCCESS
 * ---------------------------------------------------------------------------
 * MSG91 answers most failures — bad key, bad template, invalid number — with
 * HTTP 200 and { "type": "error" } in the body. Checking only the status code
 * would report "sent" for messages that never left. The body's `type` decides.
 */

const env = require('../config/env');

/*
 * The FLOW API, not the OTP API.
 *
 * MSG91 has two send paths and they take different template types:
 *
 *   /api/v5/otp    OTP-type templates, created under the OTP section. It
 *                  substitutes one fixed variable, ##OTP##.
 *   /api/v5/flow   SMS templates, created under SMS -> Templates. Variables
 *                  are named — ##var1##, ##var2## — and passed by name.
 *
 * The approved DLT template here is an SMS template reading "Dear User, your
 * OTP for Abhi Cabs login is ##var1##", so the flow API is the one that
 * matches it. Calling the OTP API against it is why messages were accepted —
 * the request was well formed and the id was valid — and then never arrived:
 * `otp` filled nothing, because the template has no ##OTP## to fill.
 */
const FLOW_API = 'https://control.msg91.com/api/v5/flow';

/**
 * The template variable that carries the code.
 *
 * Configurable because it is a property of whatever text DLT approved, not of
 * this code. Change the template to use ##code## and this follows with an env
 * var rather than a deploy.
 */
const OTP_VAR = () => env.msg91.otpVar || 'var1';

/**
 * Which templates are usable, and the env var that holds each id.
 *
 * One entry per DLT-approved template. Both go through the same flow API — the
 * only difference between a login code and a booking confirmation is the id
 * and which variables the approved text carries.
 *
 * The trip start code is NOT here: it is shown in the rider's app only
 * (tripOtp.issue), never texted.
 */
const TEMPLATES = {
  LOGIN: { id: () => env.msg91.templateId, envVar: 'MSG91_OTP_TEMPLATE_ID' },
  BOOKING_CONFIRMED: {
    id: () => env.msg91.bookingTemplateId,
    envVar: 'MSG91_BOOKING_TEMPLATE_ID',
  },
  // ABHI_CABS_BOOKING_CANCELLATION_CONFIRMATION
  BOOKING_CANCELLED: {
    id: () => env.msg91.cancellationTemplateId,
    envVar: 'MSG91_CANCELLATION_TEMPLATE_ID',
  },
  // ABHI_CABS_NEW_BOOKING_ALERT_ADMIN
  ADMIN_NEW_BOOKING: {
    id: () => env.msg91.adminNewBookingTemplateId,
    envVar: 'MSG91_ADMIN_NEW_BOOKING_TEMPLATE_ID',
  },
  // ABHI_CABS_BOOKING_UPDATE_NOTIFICATION
  BOOKING_UPDATED: {
    id: () => env.msg91.bookingUpdateTemplateId,
    envVar: 'MSG91_BOOKING_UPDATE_TEMPLATE_ID',
  },
  // ABHI_CABS_DRIVER_CONFIRMED
  DRIVER_CONFIRMED: {
    id: () => env.msg91.driverConfirmedTemplateId,
    envVar: 'MSG91_DRIVER_CONFIRMED_TEMPLATE_ID',
  },
};

/**
 * The env vars still missing for an SMS kind — [] when it is ready. Used to
 * say exactly what is wrong in the log, instead of silently skipping SMS.
 */
function missingConfig(kind = 'LOGIN') {
  const missing = [];
  if (!env.msg91.authKey) missing.push('MSG91_AUTH_KEY');
  const tpl = TEMPLATES[kind];
  if (tpl && !tpl.id()) missing.push(tpl.envVar);
  return missing;
}

/** True when an SMS of this kind can actually be sent. */
function isConfigured(kind = 'LOGIN') {
  const tpl = TEMPLATES[kind];
  return Boolean(env.msg91.authKey && tpl && tpl.id());
}

/**
 * Any Indian mobile, however it was typed or stored, as its 10 digits —
 * "+91 98765 43210", "09876543210", "919876543210" -> "9876543210".
 * Null when what remains is not a valid Indian mobile (6-9 then nine digits).
 */
function indianMobile(raw) {
  if (raw == null) return null;
  const digits = String(raw).replace(/\D/g, '').slice(-10);
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

/** "9876543210" -> "+91 98•••••210". Never log or return a full number. */
function maskPhone(raw) {
  const m = indianMobile(raw);
  if (!m) return null;
  return `+${env.msg91.countryCode} ${m.slice(0, 2)}${'•'.repeat(5)}${m.slice(7)}`;
}

/**
 * Send one templated SMS.
 *
 * THE ONE PLACE THAT TALKS TO MSG91. A login code and a booking confirmation
 * differ only in the template id and the variables; everything that is easy to
 * get wrong — the flow API, the auth key in a header, "a 200 is not success",
 * the masked log line — is written once, here.
 *
 * @param {object} p
 * @param {string} p.kind  a key of TEMPLATES above — selects the DLT template
 * @param {string} p.phone                       any format; normalised here
 * @param {object} p.vars                        the template's variables, BY
 *                                               THE TEMPLATE'S OWN NAMES
 *                                               (var1, var2, ...). MSG91
 *                                               matches on the name: a
 *                                               mismatch substitutes nothing
 *                                               and sends a literal ##var1##,
 *                                               or nothing at all.
 * @returns {Promise<{ to: string, requestId: string|null }>}
 * @throws on any failure — callers decide whether that is fatal
 */
async function sendTemplate({ kind, phone, vars } = {}) {
  if (!isConfigured(kind)) {
    throw new Error(`MSG91 ${kind} SMS is not configured`);
  }
  const mobile = indianMobile(phone);
  if (!mobile) throw new Error('Not a valid Indian mobile number');

  /*
   * Flow API body shape: the template id, then a recipients array where each
   * entry carries the destination and that recipient's variables.
   *
   * The code goes in under the TEMPLATE'S variable name, not a name of our
   * choosing — MSG91 matches on it, and a mismatch substitutes nothing and
   * sends a message with a literal ##var1## in it, or none at all.
   */
  const payload = {
    template_id: TEMPLATES[kind].id(),
    recipients: [
      {
        mobiles: `${env.msg91.countryCode}${mobile}`,
        // Stringified: MSG91 drops a numeric variable on some templates, and
        // a fare sent as a number would also lose its formatting.
        ...Object.fromEntries(
          Object.entries(vars || {}).map(([k, v]) => [k, String(v ?? '')]),
        ),
      },
    ],
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.msg91.timeoutMs);

  let res;
  let body;
  try {
    res = await fetch(FLOW_API, {
      method: 'POST',
      headers: {
        // In a header, not the query string: a URL ends up in proxy and
        // access logs, and this key can send SMS billed to the account.
        authkey: env.msg91.authKey,
        'Content-Type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    body = await res.json().catch(() => ({}));
  } catch (err) {
    throw new Error(
      err.name === 'AbortError'
        ? `MSG91 timed out after ${env.msg91.timeoutMs} ms`
        : `MSG91 unreachable: ${err.message}`,
    );
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok || body.type !== 'success') {
    // body.message is MSG91's reason ("Invalid authkey", "Template not
    // approved", ...) — the single most useful line when SMS stops arriving.
    throw new Error(`MSG91 rejected the SMS (HTTP ${res.status}): ${body.message || JSON.stringify(body)}`);
  }

  // Logged on SUCCESS too. "Accepted" here only means MSG91 queued it; the
  // operator can still drop it afterwards (a DLT template or sender-id
  // mismatch is the usual reason), and that failure never comes back to this
  // server. The request_id is what to search for in MSG91 -> Reports to see
  // what actually happened to the message.
  /*
   * THE FLOW API PUTS THE REQUEST ID IN `message`.
   *
   * The OTP API returns { type, request_id }; the flow API returns
   * { type: "success", message: "366a42707a416f6641394269" } — the same
   * identifier under a different key. Reading only request_id logged "none
   * returned" on every send and threw away the one handle that MSG91 ->
   * Reports searches on, which is exactly what you need when a message is
   * accepted here and then dropped by the operator.
   */
  const requestId = body.request_id || body.message || null;

  console.log(
    `[sms] MSG91 accepted ${kind} SMS to ${maskPhone(mobile)} ` +
      `(request_id ${requestId || 'none returned'})`,
  );

  return { to: maskPhone(mobile), requestId, raw: body };
}

/**
 * The login code. Unchanged signature — otp.service calls this exactly as
 * before; only the plumbing underneath moved into sendTemplate.
 *
 * `expiryMinutes` is still IGNORED on the flow API: expiry is baked into the
 * approved template text ("Valid for 5 minutes"), and WE enforce the real
 * expiry in otp.service regardless of what the message claims.
 */
async function sendOtp({ kind = 'LOGIN', phone, code, vars } = {}) {
  return sendTemplate({
    kind,
    phone,
    vars: { [OTP_VAR()]: String(code), ...(vars || {}) },
  });
}

/**
 * "Your booking is confirmed" — the DLT template:
 *
 *   Abhi Cabs: Your booking is confirmed!
 *   Booking ID: ##var1##
 *   Trip details: ##var2##
 *   Scheduled date and vehicle: ##var3##
 *   Estimated fare: Rs. ##var4##
 *   ...
 *
 * The variables arrive already ASCII-clean and length-capped from
 * notification.job — this function does not reformat them, so what the SMS
 * says and what the push says cannot drift.
 */
async function sendBookingConfirmed({ phone, vars } = {}) {
  return sendTemplate({ kind: 'BOOKING_CONFIRMED', phone, vars });
}

module.exports = {
  sendTemplate,
  sendOtp,
  sendBookingConfirmed,
  isConfigured,
  missingConfig,
  indianMobile,
  maskPhone,
};
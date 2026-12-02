'use strict';

/**
 * src/config/env.js   — UPDATED for Day 2 (Redis + OTP)
 *
 * Loads and validates environment variables ONCE at boot.
 * Failing loudly here is far better than a confusing runtime error later.
 */

require('dotenv').config();

function required(key, { min } = {}) {
  const value = process.env[key];
  if (!value || !value.trim()) {
    throw new Error(`[env] Missing required variable: ${key}`);
  }
  if (min && value.length < min) {
    throw new Error(`[env] ${key} must be at least ${min} characters`);
  }
  return value;
}

/**
 * Which *_VARS env vars were NOT set and had to be guessed as var1..varN.
 *
 * THE GUESS IS THE SINGLE MOST COMMON CAUSE OF A BLANK SMS, so it is recorded
 * rather than made silently. MSG91 substitutes template variables BY NAME and
 * ignores any key it does not recognise — without an error — so a template
 * whose variables are called VAR1/Var1/name/anything-else receives the request,
 * answers {"type":"success"}, and delivers the fixed text with every field
 * empty. See the boot warning at the bottom of this file.
 */
const assumedVarKeys = [];

/**
 * An MSG91 template's variable names from a comma-separated env var, or
 * var1..varN — what MSG91 generates when a DLT template is imported.
 */
function varNames(key, count) {
  const fromEnv = (process.env[key] || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (fromEnv.length) return fromEnv;
  assumedVarKeys.push(key);
  return Array.from({ length: count }, (_, i) => `var${i + 1}`);
}

const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  isProd: process.env.NODE_ENV === 'production',

  /**
   * Allow the mock provider's webhook-simulation endpoint on a deployed server.
   *
   * That endpoint marks a payment CAPTURED without any money moving, so it is
   * refused in production by default and must be turned on deliberately, per
   * environment, by someone who knows what they are doing.
   *
   * WHY IT EXISTS: a staging deployment runs with NODE_ENV=production — that is
   * what makes it staging rather than a laptop — so the blanket isProd check
   * also blocked every hosted test. The result was a rider app that could not
   * complete a single trip end to end, because /complete refuses while a
   * balance is outstanding.
   *
   * It is still double-guarded: the handler ALSO requires the mock provider, so
   * switching PAYMENT_PROVIDER to razorpay disables simulation regardless of
   * this flag. Two independent conditions, either of which closes the door.
   *
   * TURN THIS OFF before real customers. An attacker who finds it can mark any
   * booking paid.
   */
  allowPaymentSimulation: process.env.ALLOW_PAYMENT_SIMULATION === 'true',
  port: Number(process.env.PORT || 5000),

  databaseUrl: required('DATABASE_URL'),

  /* ---------------- Reporting / analytics (Day 13) ---------------- */
  reporting: {
    // A read-replica connection string for heavy report/analytics queries.
    // Optional: when unset, reporting falls back to the primary DATABASE_URL
    // (still on its own connection pool). Set this to a physical read replica
    // in production to keep report scans off the primary entirely.
    databaseUrl: process.env.REPORTING_DATABASE_URL || '',

    // Cache TTLs (seconds) for the report read path. Reports are recomputed by
    // the scheduled pre-aggregation job and cached; a live request served from
    // cache is instant. Live/volatile reports use a shorter TTL than the
    // immutable GST view (issued invoices never change).
    ttlLiveSeconds: Number(process.env.REPORT_TTL_LIVE || 600),   // 10m
    ttlGstSeconds: Number(process.env.REPORT_TTL_GST || 3600),    // 1h
    // How long a generated CSV export stays retrievable before it expires.
    exportTtlSeconds: Number(process.env.REPORT_EXPORT_TTL || 3600), // 1h
  },

  // Two DIFFERENT secrets. Using one secret for both token types means a
  // stolen access token could be replayed as a refresh token.
  accessSecret: required('JWT_ACCESS_SECRET', { min: 32 }),
  refreshSecret: required('JWT_REFRESH_SECRET', { min: 32 }),

  accessTokenTtl: process.env.ACCESS_TOKEN_TTL || '15m',

  /* ---------------- Trusted service callers ---------------- */
  services: {
    /**
     * Shared secret proving a request came from our own WhatsApp bot.
     *
     * Deliberately has NO default. An unset key makes the exchange endpoint
     * refuse every request, which is the safe failure — a default would make
     * an unconfigured environment the most open one.
     *
     * Generate with: openssl rand -hex 32
     */
    whatsappBotKey: process.env.WHATSAPP_BOT_SERVICE_KEY || '',
  },
  refreshTokenTtlDays: Number(process.env.REFRESH_TOKEN_TTL_DAYS || 7),

  corsOrigins: (process.env.CORS_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean),

  /* ---------------- Public web app (links inside emails) ---------------- */
  /*
   * The backend has to be able to write a URL the RECIPIENT can click, and a
   * request's own Host header is not it: a reset link must not be constructible
   * by whoever sends the request, or an attacker poisons the Host and emails
   * the victim a link pointing at the attacker's page. So it comes from config.
   *
   * Falls back to the first CORS origin, which is already the frontend this API
   * serves, so a correctly configured deployment usually needs nothing new.
   * Resolved below, after corsOrigins exists.
   */
  app: {
    webUrl: (process.env.APP_WEB_URL || '').replace(/\/+$/, ''),
    passwordResetPath: process.env.PASSWORD_RESET_PATH || '/reset-password',
    // Filled in below.
    passwordResetUrl: '',
  },

  /* ---------------- Redis ---------------- */
  redis: {
    // Upstash gives a rediss:// URL. ioredis enables TLS from the scheme.
    cacheUrl: required('REDIS_URL'),

    // A SECOND Upstash database, with eviction DISABLED. Optional today;
    // required before BullMQ jobs go in on Day 12, because the cache database
    // uses allkeys-lru and would evict pending jobs under memory pressure.
    queueUrl: process.env.REDIS_QUEUE_URL || '',

    prefix: process.env.REDIS_PREFIX || 'abhi:',
  },

  /* ---------------- OTP ---------------- */
  otp: {
    // 4 digits. Bounded by maxAttempts (5 per code) and maxPerDay (10 codes),
    // an attacker gets at most 50 guesses a day at 1-in-10,000 each.
    length: Number(process.env.OTP_LENGTH || 4),
    ttlSeconds: Number(process.env.OTP_TTL_SECONDS || 300),
    maxAttempts: Number(process.env.OTP_MAX_ATTEMPTS || 5),
    resendCooldownSeconds: Number(process.env.OTP_RESEND_COOLDOWN || 30),

    // SMS pumping fraud: attackers trigger OTPs to premium-rate numbers and
    // take a cut of the carrier revenue. This cap bounds the damage.
    maxPerDay: Number(process.env.OTP_MAX_PER_DAY || 10),

    // true = print the code to the server console instead of sending it.
    devMode: process.env.OTP_DEV_MODE !== 'false',
  },

  /* ---------------- Maps ---------------- */
  maps: {
    // mock | google | ola
    //
    // Defaults to mock: no API key, no network, no cost. Distances come from
    // the haversine formula times a road-detour factor, which is close enough
    // to develop and test the fare engine, booking flow and dispatch against.
    //
    // Falls back to mock automatically if a real provider is selected without
    // a key — a missing key should degrade fare accuracy, not take the app down.
    provider: process.env.MAPS_PROVIDER || 'mock',
    apiKey: process.env.MAPS_API_KEY || '',

    // A slow maps provider must not become a slow API. On timeout the request
    // falls back to an arithmetic estimate rather than failing.
    timeoutMs: Number(process.env.MAPS_TIMEOUT_MS || 5000),

    // Circuit breaker: after N consecutive failures, stop calling the provider
    // and use estimates for the cooldown. Retrying a dead API on every request
    // just adds latency to a failure you already know about.
    breakerThreshold: Number(process.env.MAPS_BREAKER_THRESHOLD || 5),
    breakerCooldownMs: Number(process.env.MAPS_BREAKER_COOLDOWN_MS || 30000),
  },

  /* ---------------- GPS / location (Day 11) ---------------- */
  gps: {
    // A driver with no ping for longer than this is considered offline and
    // swept. Mobile GPS drops in tunnels and dead zones, so this is generous
    // enough not to flap on a brief signal loss.
    heartbeatSeconds: Number(process.env.GPS_HEARTBEAT_SECONDS || 30),

    // Plausibility ceiling. A ping implying a speed above this since the last
    // one is rejected as GPS jitter or spoofing — 200 km/h is well past any
    // legitimate city cab yet tolerant of highway stretches and GPS noise.
    maxSpeedKmph: Number(process.env.GPS_MAX_SPEED_KMPH || 200),

    // A single jump farther than this between two pings is a teleport —
    // impossible in the time between pings, so rejected outright.
    maxJumpKm: Number(process.env.GPS_MAX_JUMP_KM || 5),

    // Persist a trip checkpoint to Postgres at most this often. Pings arrive
    // every few seconds and go to Redis only; a durable breadcrumb every couple
    // of minutes is enough to reconstruct a route without hammering the DB.
    checkpointSeconds: Number(process.env.GPS_CHECKPOINT_SECONDS || 120),

    // How long a driver's live position lingers in Redis after their last ping.
    positionTtlSeconds: Number(process.env.GPS_POSITION_TTL_SECONDS || 300),
  },

  /* ---------------- Dispatch / allocation ---------------- */
  dispatch: {
    // A one-way hold runs from pickup to pickup + trip duration + this buffer,
    // covering pre-pickup positioning and post-drop wrap-up so the vehicle is
    // not offered to a back-to-back booking it cannot physically make.
    holdBufferMinutes: Number(process.env.DISPATCH_HOLD_BUFFER_MIN || 60),

    // Fallback trip length when a booking has no computed duration yet.
    defaultTripMinutes: Number(process.env.DISPATCH_DEFAULT_TRIP_MIN || 120),

    // How long a driver has to accept before the offer expires and the hold is
    // released for reallocation.
    offerTimeoutMinutes: Number(process.env.DISPATCH_OFFER_TIMEOUT_MIN || 3),
  },

  /* ---------------- Billing / GST ---------------- */
  billing: {
    // Invoice series letter, part of the gap-free number (e.g. "A/2026-2027/42").
    invoiceSeries: process.env.INVOICE_SERIES || 'A',

    // GST rate for cab services. 5% (no input tax credit) is the common cab
    // rate; 12% (with ITC) is the alternative. Still an open decision — read
    // from config so confirming it is not a code change.
    gstRatePct: Number(process.env.GST_RATE_PCT || 5),

    // SAC for "passenger transport by road". Printed on the tax invoice.
    sacCode: process.env.INVOICE_SAC_CODE || '996412',

    /*
     * THE HOME REGISTRATION.
     *
     * gst_config holds one row per state the company is registered in, and a
     * pickup in one of those states bills on that state's GSTIN. A pickup
     * ANYWHERE ELSE has no registration of its own, and is billed on this one
     * instead — as an interstate supply, so IGST rather than CGST+SGST.
     *
     * Must name a state that actually has an active gst_config row. If it
     * does not, gst.service falls back to the oldest active registration
     * rather than issuing an invoice with no GSTIN at all.
     */
    homeGstState: process.env.GST_HOME_STATE || 'Karnataka',

    /*
     * THE LOGO ON EMAILS, AS AN ABSOLUTE HTTPS URL.
     *
     * It has to be a URL the recipient's mail client can fetch. A base64
     * data: URI is not an option — Gmail strips those outright, which is why
     * the logo rendered as text.
     *
     * Defaults to the file served from this API at /static/abhicabs-logo.png,
     * derived from PUBLIC_API_URL. Point LOGO_URL somewhere else — a CDN, the
     * marketing site — and that wins.
     *
     * Empty means no image: the templates fall back to the text wordmark
     * rather than printing a broken-image box.
     */
    logoUrl:
      process.env.LOGO_URL ||
      (process.env.PUBLIC_API_URL
        ? `${process.env.PUBLIC_API_URL.replace(/\/+$/, '')}/static/abhicabs-logo.png`
        : ''),
  },

  /* ---------------- Assistant (chatbot) ---------------- */
  assistant: {
    /*
     * The key NEVER leaves the server. The app talks to our endpoint, which
     * talks to OpenAI — so a key is not shipped in a binary anyone can unpack,
     * and we keep the ability to cap usage, log, and refuse off-topic requests.
     */
    apiKey: process.env.OPENAI_API_KEY || '',
    // Small and cheap: this answers questions about a cab service, not a
    // research assistant. Override per environment if needed.
    model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
    // A hard ceiling on one reply, so a runaway response cannot cost a fortune
    // or fill a phone screen.
    maxTokens: Number(process.env.OPENAI_MAX_TOKENS || 400),
  },

  /* ---------------- Payments ---------------- */
  payment: {
    // 'mock' (default, offline) or 'razorpay'. The factory falls back to mock
    // if a real provider is named but its keys are missing.
    provider: (process.env.PAYMENT_PROVIDER || 'mock').toLowerCase(),

    // HMAC secret the gateway signs webhooks with. Distinct from the API key
    // secret. Required for any non-mock provider; without it every webhook is
    // rejected, which is the safe default.
    webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || '',

    // What fraction of the fare is taken as advance for PARTIAL bookings.
    // Still an open business decision (see the Day 8 list); read from config so
    // confirming it is not a code change. 25% until told otherwise.
    advancePercent: Number(process.env.PAYMENT_ADVANCE_PERCENT || 25),

    razorpay: {
      keyId: process.env.RAZORPAY_KEY_ID || '',
      keySecret: process.env.RAZORPAY_KEY_SECRET || '',
    },
  },

  /* ---------------- Service area ---------------- */
  serviceArea: {
    // Comma-separated state names. Blank = the four in src/lib/serviceArea.js.
    // Opening a new state is a config change and a restart, not a deploy.
    states: process.env.SERVICE_STATES || '',
  },

  /* ---------------- Email (login OTP + future transactional mail) ---------------- */
  /*
   * Printed on the invoice, in the Company Details column.
   *
   * Legal name, address, GSTIN and place of supply all come from the GstConfig
   * row — they are tax data and must match what was filed. The phone number is
   * not tax data and has no column there, so it is configured here.
   */
  company: {
    phone: process.env.COMPANY_PHONE || '',
    /** Second support line. Printed beside the first in the mail header. */
    phoneAlt: process.env.COMPANY_PHONE_ALT || '',
    /**
     * Shown in the header of the confirmation and the receipt, so a rider has
     * the address and the site in the first inch of the document rather than
     * buried in the terms at the bottom.
     *
     * The email falls back to MAIL_REPLY_TO: a support address a customer is
     * told to write to must be one that actually receives replies, and that is
     * already the definition of reply-to.
     */
    website: process.env.COMPANY_WEBSITE || '',
    supportEmail: process.env.COMPANY_SUPPORT_EMAIL || process.env.MAIL_REPLY_TO || '',
  },

  mail: {
    // console | smtp | brevo
    //
    // Defaults to console so a fresh clone still boots and still lets you log
    // in. Set MAIL_PROVIDER=brevo with BREVO_API_KEY and login codes go to the
    // user's inbox instead of the server log.
    //
    // NOTE ON HOSTING: Railway blocks outbound SMTP (ports 25/465/587/2525) on
    // Free, Trial and Hobby plans. The 'smtp' path therefore hangs until
    // timeoutMs and every send fails with a connection timeout there — use
    // 'brevo', which is an ordinary HTTPS call on 443. The smtp path is kept
    // for local development and for hosts that permit SMTP.
    //
    // Falls back to console automatically if a provider is selected without its
    // credentials — a missing key should degrade delivery, not take the app
    // down mid-flight.
    provider: (process.env.MAIL_PROVIDER || 'console').toLowerCase(),

    host: process.env.MAIL_HOST || '',
    port: Number(process.env.MAIL_PORT || 587),

    // Implicit TLS (465) vs STARTTLS (587). Derived from the port unless set
    // explicitly, because getting this wrong hangs the connection rather than
    // failing cleanly.
    secure:
      process.env.MAIL_SECURE !== undefined && process.env.MAIL_SECURE !== ''
        ? process.env.MAIL_SECURE === 'true'
        : Number(process.env.MAIL_PORT || 587) === 465,

    user: process.env.MAIL_USER || '',
    // For Gmail this is a 16-character App Password, NOT the account password —
    // an account password will be rejected on any account with 2FA on.
    pass: process.env.MAIL_PASS || '',

    fromName: process.env.MAIL_FROM_NAME || 'AbhiCabs',
    // Most providers reject a From that is not the authenticated mailbox, so
    // default to the login user rather than something invented.
    //
    // With MAIL_PROVIDER=brevo there is no MAIL_USER to fall back to, so set
    // MAIL_FROM explicitly to a sender you have verified in Brevo — otherwise
    // this defaults to no-reply@localhost and every send is rejected.
    from:
      process.env.MAIL_FROM ||
      `${process.env.MAIL_FROM_NAME || 'AbhiCabs'} <${process.env.MAIL_USER || 'no-reply@localhost'}>`,
    replyTo: process.env.MAIL_REPLY_TO || '',

    // Certificate verification. Defaults to ON and should stay that way: with
    // it off, anyone who can intercept the connection can read every code you
    // send. Only turn it off against a local catcher or a host with a
    // known-broken chain, and never in production.
    tlsRejectUnauthorized: process.env.MAIL_TLS_REJECT_UNAUTHORIZED !== 'false',

    // A slow SMTP server must not become a slow login endpoint. Reused as the
    // fetch abort timeout on the HTTPS providers.
    timeoutMs: Number(process.env.MAIL_TIMEOUT_MS || 10_000),

    // Brevo: HTTPS transactional email (api.brevo.com). This is the API key
    // from SMTP & API -> API Keys, prefixed 'xkeysib-'. It is NOT the SMTP
    // credential shown on the neighbouring tab — that one drives the blocked
    // smtp-relay.brevo.com path.
    brevoApiKey: process.env.BREVO_API_KEY || '',

    /**
     * Who gets a blind copy of every booking confirmation and receipt.
     *
     * BCC, not TO: the customer's copy must not expose internal addresses, and
     * a rider hitting Reply-All should not land in the ops inbox. Comma or
     * semicolon separated, whitespace tolerated, so a value pasted out of a
     * spreadsheet works.
     *
     * Empty turns the feature off entirely — no header is added at all, which
     * matters because some providers reject an empty bcc array.
     */
    adminRecipients: String(process.env.ADMIN_EMAILS || '')
      .split(/[,;]/)
      .map((a) => a.trim())
      .filter((a) => a.includes('@')),
  },

  /* ---------------- MSG91 SMS ---------------- */
  // SMS is ON when the auth key AND the template id are both set. Used for
  // LOGIN codes only — the trip start code is shown in the app, never sent.
  // In India every SMS body must match a DLT-registered template exactly.
  //
  // Missing either value simply turns SMS off (email / console take over for
  // login codes); it never crashes the app.
  msg91: {
    authKey: process.env.MSG91_AUTH_KEY || '',
    /**
     * The DLT-approved SMS template id, from MSG91 -> SMS -> Templates.
     *
     * An SMS template, not an OTP template: the two live in different sections
     * of MSG91 and are sent through different APIs. This one is used with the
     * flow API — see sms.service.
     */
    templateId: process.env.MSG91_OTP_TEMPLATE_ID || '',
    /**
     * Which template variable carries the code.
     *
     * The approved text here reads "... login is ##var1##", so 'var1'. It is
     * a property of the DLT template rather than of this code, so it is
     * configurable: a template re-approved with ##code## needs an env change,
     * not a deploy.
     */
    otpVar: process.env.MSG91_OTP_VAR || 'var1',
    /**
     * The DLT-approved "booking confirmed" SMS template id, from
     * MSG91 -> SMS -> Templates — a different template, and a different id,
     * from the login one above.
     *
     * Its four variables are filled by name (var1..var4) in
     * notification.job -> sms.service. Leaving this empty turns the
     * confirmation SMS off and nothing else: the push and the email still go,
     * and the notify provider logs the message instead of sending it.
     */
    bookingTemplateId: process.env.MSG91_BOOKING_TEMPLATE_ID || '',
    /**
     * The VARIABLE NAMES of that template, in the order the message reads
     * them: booking id, pickup, drop, date, vehicle, fare.
     *
     * MSG91 substitutes by name. A name that is not in the approved template
     * fills nothing and the SMS arrives with empty fields while the fixed text
     * comes through perfectly — which is exactly how a wrong value here looks
     * in the wild, so it is worth checking against the panel rather than
     * assuming. MSG91 -> SMS -> Templates shows the names on the body.
     *
     * Defaults to var1..var6 because that is what MSG91 usually generates.
     */
    /**
     * How many characters one template variable may carry.
     *
     * 30, BECAUSE THAT IS WHAT DLT ENFORCES. MSG91's own debugging note for
     * "SMS not matched with DLT template" lists two causes, and the second is
     * "you are passing more than 30 characters in a single variable" — the
     * message is then refused or dropped downstream, after MSG91 has already
     * answered {"type":"success"} to us.
     *
     * This defaulted to 60 on the argument that 30 cannot hold a Bengaluru
     * address. True, but the answer to that is smsTemplateVars, which offers
     * each value as a list of progressively shorter candidates and picks the
     * first that fits — not a limit the operator does not honour. A deployment
     * whose templates really were approved with wider variables can still set
     * MSG91_SMS_VAR_MAX higher.
     *
     * Longer values also cost money: an SMS part is 160 GSM-7 characters, and
     * this template's fixed text already fills most of two parts.
     */
    smsVarMax: Number(process.env.MSG91_SMS_VAR_MAX || 30),
    bookingVars: varNames('MSG91_BOOKING_VARS', 6),
    /*
     * THE FOUR NOTIFICATION TEMPLATES ADDED AFTER booking_confirmed.
     *
     * Same shape as MSG91_BOOKING_TEMPLATE_ID: MSG91's template id (from
     * MSG91 -> SMS -> Templates, already linked to the approved DLT template),
     * sent through the same flow API by sms.service.sendTemplate. An empty id
     * turns that one SMS off and nothing else — the notify provider logs the
     * message instead of sending it, exactly as it did before these existed.
     *
     *   ABHI_CABS_BOOKING_CANCELLATION_CONFIRMATION  MSG91_CANCELLATION_TEMPLATE_ID
     *   ABHI_CABS_NEW_BOOKING_ALERT_ADMIN            MSG91_ADMIN_NEW_BOOKING_TEMPLATE_ID
     *   ABHI_CABS_BOOKING_UPDATE_NOTIFICATION        MSG91_BOOKING_UPDATE_TEMPLATE_ID
     *   ABHI_CABS_DRIVER_CONFIRMED                   MSG91_DRIVER_CONFIRMED_TEMPLATE_ID
     *
     * The *_VARS lists are the template's variable NAMES in the order the
     * approved text reads them (MSG91 substitutes by name — see bookingVars).
     */
    cancellationTemplateId: process.env.MSG91_CANCELLATION_TEMPLATE_ID || '',
    adminNewBookingTemplateId: process.env.MSG91_ADMIN_NEW_BOOKING_TEMPLATE_ID || '',
    bookingUpdateTemplateId: process.env.MSG91_BOOKING_UPDATE_TEMPLATE_ID || '',
    driverConfirmedTemplateId: process.env.MSG91_DRIVER_CONFIRMED_TEMPLATE_ID || '',
    cancellationVars: varNames('MSG91_CANCELLATION_VARS', 3),
    adminNewBookingVars: varNames('MSG91_ADMIN_NEW_BOOKING_VARS', 4),
    bookingUpdateVars: varNames('MSG91_BOOKING_UPDATE_VARS', 3),
    driverConfirmedVars: varNames('MSG91_DRIVER_CONFIRMED_VARS', 4),
    /** The *_VARS keys above that were guessed rather than configured. */
    assumedVarKeys,
    /*
     * ALSO SEND EACH VARIABLE UNDER ITS OTHER SPELLINGS.
     *
     * MSG91 matches variable names CASE-SENSITIVELY — its own documentation
     * spells this out: a template containing ##var1## must be given var1, not
     * VAR1 — while the API's reference examples are written in VAR1/VAR2 and
     * the panel generates whichever case the person who created the template
     * typed. A name that does not match fills nothing and is not reported.
     *
     * Unknown keys are ignored by MSG91, so sending var1, VAR1 and Var1
     * together costs nothing and removes case as a possible cause: whichever
     * one the template actually declares is the one that substitutes.
     *
     * This does NOT rescue a template whose variables carry custom names
     * (##name##, ##booking##) or one imported with several identical ##var##
     * placeholders. Those need the real names in the *_VARS env vars, or a
     * fixed template — probe-sms-template.js finds out which.
     */
    varAliases: process.env.MSG91_VAR_ALIASES !== 'false',
    /*
     * Who receives ABHI_CABS_NEW_BOOKING_ALERT_ADMIN. Comma-separated 10-digit
     * mobiles. There was no admin mobile setting anywhere in the backend
     * before this template, so this is new. Empty = the alert is not sent
     * (logged), and nothing else changes.
     */
    adminAlertPhones: (process.env.MSG91_ADMIN_ALERT_PHONES || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    // The sender id is bound to the template inside MSG91 and is not sent per
    // request.
    senderId: process.env.MSG91_SENDER_ID || '',
    countryCode: process.env.MSG91_COUNTRY_CODE || '91',
    timeoutMs: Number(process.env.MSG91_TIMEOUT_MS || 10_000),
  },

  /* ---------------- Workers / queues (Day 12) ---------------- */
  workers: {
    isWorker: process.env.WORKER === '1' || process.env.ROLE === 'worker',
    concurrency: Number(process.env.WORKER_CONCURRENCY || 5),
    maxAttempts: Number(process.env.JOB_MAX_ATTEMPTS || 5),
    backoffMs: Number(process.env.JOB_BACKOFF_MS || 2000),
  },

  /* ---------------- Notifications (WhatsApp / SMS) ---------------- */
  /* ---------------- File/image storage (Cloudinary) ---------------- */
  storage: {
    // mock | cloudinary
    //
    // Defaults to mock: no account, no network. The mock returns a deterministic
    // fake URL so the whole upload pipeline (route -> multer -> service ->
    // trip_event/document) is exercised offline. Going live is one env var.
    //
    // Falls back to mock automatically if 'cloudinary' is selected without full
    // credentials — a missing key should degrade uploads, not take the app down.
    provider: process.env.STORAGE_PROVIDER || 'mock',
    cloudinary: {
      cloudName: process.env.CLOUDINARY_CLOUD_NAME || '',
      apiKey: process.env.CLOUDINARY_API_KEY || '',
      apiSecret: process.env.CLOUDINARY_API_SECRET || '',
      // Base folder; per-entity subfolders are appended (odometer/, driver-docs/…).
      folder: process.env.CLOUDINARY_FOLDER || 'abhicabs',
    },
    // Upload guardrails.
    maxUploadBytes: Number(process.env.MAX_UPLOAD_BYTES || 8 * 1024 * 1024), // 8 MB
    allowedMime: (process.env.UPLOAD_ALLOWED_MIME || 'image/jpeg,image/png,image/webp,image/jpg')
      .split(',').map((s) => s.trim()).filter(Boolean),
  },

  notify: {
    provider: (process.env.NOTIFY_PROVIDER || 'mock').toLowerCase(),
  },

  /* ---------------- Outbound WhatsApp (payment links) ---------------- */
  /*
   * TWO MODES, AND THE FALLBACK IS THE DEFAULT ON PURPOSE.
   *
   *   botUrl SET    the backend POSTs the message to our own WhatsApp bot and
   *                 the customer receives it without the admin doing anything.
   *   botUrl UNSET  the API returns a wa.me deep link instead. The admin taps
   *                 it and WhatsApp opens with the message already typed.
   *
   * The deep link is not a degraded mode — it is the one that works today.
   * Sending a templated WhatsApp message programmatically needs a Business API
   * number with an approved template, and until that exists an admin tapping a
   * prefilled link sends exactly the same text from a number the customer
   * already recognises. Both paths return the same `whatsappUrl`, so the admin
   * UI never has to branch.
   */
  whatsapp: {
    /** Base URL of our own bot, e.g. https://bot.abhicabs.in. Empty disables sending. */
    botUrl: (process.env.WHATSAPP_BOT_URL || '').replace(/\/+$/, ''),
    sendPath: process.env.WHATSAPP_BOT_SEND_PATH || '/api/send',
    timeoutMs: Number(process.env.WHATSAPP_BOT_TIMEOUT_MS || 8000),
    /** Prefixed to a 10-digit Indian mobile when building the wa.me target. */
    countryCode: process.env.WHATSAPP_COUNTRY_CODE || '91',
    /** How the business names itself in the message body. */
    businessName: process.env.BUSINESS_NAME || 'AbhiCabs',
  },

  /* ---------------- Push notifications (FCM / Firebase) ---------------- */
  push: {
    // 'mock' (default, offline no-op) or 'fcm'. Falls back to mock automatically
    // if 'fcm' is selected without Firebase credentials — a missing key should
    // disable push, not take the app down.
    provider: (process.env.PUSH_PROVIDER || 'mock').toLowerCase(),

    firebase: {
      // The Firebase Admin service account, supplied as ONE env var so the JSON
      // key file never lands in the repo. Prefer the base64 form for single-line
      // dashboards (Render/Railway); raw JSON is also accepted.
      serviceAccountBase64: process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 || '',
      serviceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT || '',
      projectId: process.env.FIREBASE_PROJECT_ID || '',
    },
  },

  seedAdmin: {
    name: process.env.SEED_ADMIN_NAME || 'Super Admin',
    email: process.env.SEED_ADMIN_EMAIL || 'admin@example.com',
    password: process.env.SEED_ADMIN_PASSWORD || 'Admin@12345',
  },
};

if (env.accessSecret === env.refreshSecret) {
  throw new Error('[env] JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be different');
}

/* ---------------- No fake payment gateway in production ---------------- */

/*
 * payment.provider.js says, in a comment: "in production the env guard (see
 * config/env.js) refuses to boot with the mock, so this fallback can never
 * silently take real money through a fake gateway."
 *
 * That guard did not exist. The fallback to mock is silent by design — a
 * `console.warn` and nothing else — so PAYMENT_PROVIDER left unset, or set to
 * razorpay with an empty key, produced a production server that creates
 * payment links nobody can pay (https://mock.invalid/...) and accepts
 * simulated captures. Everything appears to work, which is what makes it
 * dangerous.
 *
 * Mirrors payment.provider.getProvider()'s selection logic exactly. If the two
 * ever drift this guard stops meaning anything, so they must be changed
 * together.
 */
const paymentProviderName = (env.payment.provider || 'mock').toLowerCase();
const razorpayKeysPresent = Boolean(
  env.payment.razorpay.keyId && env.payment.razorpay.keySecret
);
const willUseMockGateway = paymentProviderName !== 'razorpay' || !razorpayKeysPresent;

/*
 * TEST-MODE KEYS ARE THE SAME PROBLEM WEARING A REAL GATEWAY'S CLOTHES.
 *
 * rzp_test_ keys reach the genuine Razorpay API, return genuine pay_… ids and
 * render the genuine hosted success page — while no money moves and the UPI
 * QR they generate carries a VPA that real UPI apps reject as invalid. From
 * the backend's side everything is indistinguishable from a live capture, so
 * nothing downstream can catch it. The key prefix is the only signal, and it
 * is checked here because this is the only place that runs before any of it.
 */
const razorpayTestKeys = String(env.payment.razorpay.keyId || '').startsWith('rzp_test_');
env.payment.razorpay.isTestKey = razorpayTestKeys;

/** True when this process cannot actually take a rupee, for any reason. */
const cannotTakeRealMoney = willUseMockGateway || razorpayTestKeys;

/*
 * The escape hatch is a SEPARATE variable from ALLOW_PAYMENT_SIMULATION, and
 * deliberately so. A staging box runs with NODE_ENV=production — that is what
 * makes it staging rather than a laptop — and legitimately wants the mock. But
 * reusing the simulation flag would mean one variable silently unlocking two
 * unrelated things, and the whole failure being fixed here is a flag that did
 * more than its name suggested.
 */
/*
 * WHY THIS WARNS AND DOES NOT THROW.
 *
 * The first version of this guard threw at boot, and that was wrong. env.js is
 * required by config/prisma.js, so a payments misconfiguration took down the
 * API and every BullMQ worker with it — bookings, dispatch, trip lifecycle,
 * OTP, all of it — over a problem confined to taking money. The blast radius
 * has to match the fault.
 *
 * So the process boots, and the refusal moves to the only place where the
 * misconfiguration can actually hurt anyone: the calls that ask a customer for
 * money. See payment.provider.js, which reads the flag below and rejects
 * createOrder / createPaymentLink / createQrCode. Everything that does not
 * involve collecting money carries on working, and cancelling or reading an
 * existing instrument still works too.
 */
env.payment.simulated = cannotTakeRealMoney;
env.payment.allowMock = process.env.ALLOW_MOCK_PAYMENTS === 'true';

/** True when asking a customer for money must be refused outright. */
env.payment.blockCollections =
  env.isProd && env.payment.simulated && !env.payment.allowMock;

if (env.payment.simulated) {
  const why = razorpayTestKeys
    ? 'RAZORPAY_KEY_ID is a test key (rzp_test_…), so Razorpay reports every ' +
      'payment as successful without money moving, and its UPI QR codes carry ' +
      'a VPA that real UPI apps reject as invalid'
    : paymentProviderName !== 'razorpay'
      ? `PAYMENT_PROVIDER is "${paymentProviderName}", so the mock gateway is in ` +
        'use: payment links are unpayable and captures can be simulated'
      : 'PAYMENT_PROVIDER=razorpay but RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are ' +
        'empty, so the mock gateway is in use';

  const banner = env.payment.blockCollections
    ? 'NEW PAYMENT COLLECTIONS ARE BLOCKED on this server'
    : 'payments here are NOT REAL';

  console.warn(
    `\n${'='.repeat(78)}\n` +
    `[payment] NO GATEWAY THAT CAN TAKE REAL MONEY — ${banner}.\n` +
    `  ${why}.\n` +
    '  Fix: PAYMENT_PROVIDER=razorpay with live keys (rzp_live_…).\n' +
    (env.payment.blockCollections
      ? '  Staging/UAT: set ALLOW_MOCK_PAYMENTS=true to allow simulated collections.\n'
      : '  ALLOW_MOCK_PAYMENTS=true is set, so simulated collections are permitted.\n') +
    `${'='.repeat(78)}\n`
  );
}

// Test and live are separate configurations at Razorpay, with separate webhook
// endpoints and separate secrets. Switching the keys without switching
// PAYMENT_WEBHOOK_SECRET is the failure that loses real money: the gateway
// captures, every webhook fails signature verification, and the payment sits
// at CREATED forever.
if (razorpayTestKeys) {
  console.warn(
    "[payment] Razorpay TEST MODE: webhooks come from the dashboard's TEST tab, " +
    'which has its own PAYMENT_WEBHOOK_SECRET. Change both together when going live.'
  );
}

// Legal on staging, never on a box real customers touch. Loud at boot because
// the symptom — payments that settle without money — looks like a gateway bug
// rather than a configuration one.
if (env.isProd && env.allowPaymentSimulation) {
  console.warn(
    '[env] WARNING: ALLOW_PAYMENT_SIMULATION=true with NODE_ENV=production. ' +
    'Payments can be marked captured without money moving. Turn this off ' +
    'before real customers.'
  );
}

/* ---------------- Resolve the password-reset link base ---------------- */

// APP_WEB_URL wins; otherwise borrow the frontend already named in CORS_ORIGINS
// so an existing deployment does not need a new variable to start sending
// working reset links.
if (!env.app.webUrl && env.corsOrigins.length) {
  env.app.webUrl = env.corsOrigins[0].replace(/\/+$/, '');
}

env.app.passwordResetUrl = env.app.webUrl
  ? `${env.app.webUrl}${env.app.passwordResetPath.startsWith('/') ? '' : '/'}${env.app.passwordResetPath}`
  : '';

// Warn rather than throw: an unset URL breaks password reset only, and taking
// the whole API down over it would be worse than the thing it is protecting
// against. passwordReset.service refuses to issue a token it cannot deliver,
// so the failure is loud where it matters.
if (!env.app.passwordResetUrl) {
  console.warn(
    '[env] APP_WEB_URL is not set and CORS_ORIGINS is empty — password reset ' +
    'emails cannot be sent, because there is no page to link to. Set ' +
    'APP_WEB_URL to the frontend origin (e.g. https://admin.abhicabs.in).'
  );
}

/* ---------------- SMS templates whose variable names are a guess ------------ */

/*
 * A LIVE TEMPLATE WITH GUESSED VARIABLE NAMES IS A BLANK SMS WAITING TO HAPPEN.
 *
 * MSG91 does not validate variable names. A request carrying names the
 * template does not declare is accepted, answered {"type":"success"}, billed,
 * and delivered with the fixed text intact and every variable slot empty —
 * which is indistinguishable, from this side, from a message that worked.
 *
 * So the one moment where it CAN be said out loud is boot: the template id is
 * set (the SMS is live) but its *_VARS is not (the names are var1..varN by
 * assumption, not by observation). Printed once, on the worker and the API.
 */
const VARS_FOR_TEMPLATE = [
  ['MSG91_BOOKING_VARS', 'MSG91_BOOKING_TEMPLATE_ID', env.msg91.bookingTemplateId],
  ['MSG91_CANCELLATION_VARS', 'MSG91_CANCELLATION_TEMPLATE_ID', env.msg91.cancellationTemplateId],
  ['MSG91_ADMIN_NEW_BOOKING_VARS', 'MSG91_ADMIN_NEW_BOOKING_TEMPLATE_ID', env.msg91.adminNewBookingTemplateId],
  ['MSG91_BOOKING_UPDATE_VARS', 'MSG91_BOOKING_UPDATE_TEMPLATE_ID', env.msg91.bookingUpdateTemplateId],
  ['MSG91_DRIVER_CONFIRMED_VARS', 'MSG91_DRIVER_CONFIRMED_TEMPLATE_ID', env.msg91.driverConfirmedTemplateId],
];

const guessing = VARS_FOR_TEMPLATE
  .filter(([varsKey, , templateId]) => templateId && env.msg91.assumedVarKeys.includes(varsKey));

if (guessing.length && env.msg91.authKey) {
  console.warn(
    '[env] These SMS templates are live but their variable names were not ' +
    'configured, so var1..varN is being assumed:\n' +
    guessing.map(([varsKey, idKey]) => `         ${idKey} is set, ${varsKey} is not`).join('\n') +
    '\n       MSG91 substitutes by name and silently ignores a name the ' +
    'template does not have,\n       so if those messages arrive with the ' +
    'fixed text but blank fields, this is why.\n' +
    `       ${env.msg91.varAliases
      ? 'Case variants (var1/VAR1/Var1) are being sent as well, which covers a case mismatch.'
      : 'MSG91_VAR_ALIASES=false, so not even case variants are being sent.'}\n` +
    '       Read the real names off MSG91 -> SMS -> Templates, or run\n' +
    '       node probe-sms-template.js <kind> <mobile>, then set the *_VARS above.'
  );
}



// Dev mode is only dangerous in production when there is no real channel behind
// it. With a provider configured the console is just an unused fallback, so the
// guard checks for an actual delivery path rather than the flag alone.
const mailConfigured =
  (env.mail.provider === 'smtp' && env.mail.host && env.mail.user && env.mail.pass) ||
  (env.mail.provider === 'brevo' && env.mail.brevoApiKey);

if (env.isProd && env.otp.devMode && !mailConfigured) {
  throw new Error(
    '[env] OTP_DEV_MODE must be "false" in production, or a real delivery ' +
    'channel must be configured (MAIL_PROVIDER=brevo with BREVO_API_KEY, or ' +
    'MAIL_PROVIDER=smtp with MAIL_HOST / MAIL_USER / MAIL_PASS) — otherwise ' +
    'codes are only printed to the server console and nobody can log in.'
  );
}

module.exports = env;
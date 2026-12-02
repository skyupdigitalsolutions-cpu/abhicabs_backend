/**
 * tests/dltTemplates.test.js
 *
 * The four DLT templates added to the existing MSG91 integration:
 *
 *   ABHI_CABS_BOOKING_CANCELLATION_CONFIRMATION  6b0e68bb7b3317849b0d579e
 *   ABHI_CABS_NEW_BOOKING_ALERT_ADMIN            6b0e750c8e20c09d170903d3
 *   ABHI_CABS_BOOKING_UPDATE_NOTIFICATION        6b0e754f5e54ba4013064772
 *   ABHI_CABS_DRIVER_CONFIRMED                   6b0e758353fea74f6e08a6f3
 *
 * NO REAL SMS AND NO DATABASE. MSG91 is replaced by a stubbed global fetch
 * that records every request and answers like the flow API does; the database,
 * runOnce, push and email are replaced in require.cache. Everything between —
 * notification.job, notify.provider, sms.service.sendTemplate, the variable
 * builders — is the real code.
 *
 * Run:  npm test
 */

import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';

/* ---------- environment, BEFORE any project module is loaded ---------- */
Object.assign(process.env, {
  NODE_ENV: 'test',
  LOG_EVENTS: 'false',
  DATABASE_URL: process.env.DATABASE_URL || 'postgresql://test:test@localhost:5432/test',
  REDIS_URL: process.env.REDIS_URL || 'redis://localhost:6379',
  JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET || 'x'.repeat(40),
  JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET || 'y'.repeat(40),
  NOTIFY_PROVIDER: 'msg91',
  MSG91_AUTH_KEY: 'test-auth-key',
  MSG91_BOOKING_TEMPLATE_ID: 'existing-booking-tpl',
  MSG91_CANCELLATION_TEMPLATE_ID: '6b0e68bb7b3317849b0d579e',
  MSG91_ADMIN_NEW_BOOKING_TEMPLATE_ID: '6b0e750c8e20c09d170903d3',
  MSG91_BOOKING_UPDATE_TEMPLATE_ID: '6b0e754f5e54ba4013064772',
  MSG91_DRIVER_CONFIRMED_TEMPLATE_ID: '6b0e758353fea74f6e08a6f3',
  MSG91_ADMIN_ALERT_PHONES: '9000000001, 9000000002',
  MSG91_SMS_VAR_MAX: '30', // the production value (DLT's per-variable limit),
});

const require = createRequire(import.meta.url);

/*
 * fileURLToPath, NOT new URL(...).pathname.
 *
 * A file: URL's pathname keeps the leading slash the URL spec requires, so on
 * Windows "file:///D:/TaxiRental/tests/x.js" gives "/D:/TaxiRental/tests/x.js".
 * path.resolve then reads that as absolute-from-the-current-drive and prefixes
 * the drive again — "D:\D:\TaxiRental" — and every require.resolve below fails
 * before a single test runs. fileURLToPath converts properly on both platforms.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const resolve = (p) => require.resolve(path.join(root, p));

/* ---------- MSG91 stub: records requests, never leaves the machine ---------- */
const sent = [];
let msg91Reply = () => ({ type: 'success', message: `req_${sent.length}` });
const realFetch = global.fetch;
global.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  sent.push({ url, headers: init.headers, body });
  const reply = msg91Reply(body);
  return { ok: true, status: 200, json: async () => reply };
};
afterAll(() => { global.fetch = realFetch; });

/* ---------- database + side channels, stubbed in require.cache ---------- */
const db = { booking: null, catalogName: 'Swift Dzire CNG', allocation: null };
const tx = {
  booking: { findUnique: async () => db.booking },
  vehicleCatalog: { findUnique: async () => (db.catalogName ? { name: db.catalogName } : null) },
  allocation: { findFirst: async () => db.allocation },
};
const claimed = new Set();
function stub(p, exports) {
  const id = resolve(p);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
stub('src/config/prisma.js', { prisma: {}, isUniqueViolation: () => false });
stub('src/jobs/runOnce.js', {
  // Same contract as the real runOnce: a claimed key is skipped.
  runOnce: async (key, _endpoint, effect) => {
    if (claimed.has(key)) return { skipped: true };
    const result = await effect(tx);
    claimed.add(key);
    return { skipped: false, result };
  },
});
const pushed = [];
stub('src/services/push.service.js', { pushToUser: async (id, msg) => { pushed.push({ id, msg }); return { sent: 1 }; } });
stub('src/services/email.service.js', {
  formatAmount: (v) => (v == null ? null : `₹${Number(v).toFixed(2)}`),
  sendBookingConfirmedEmail: async () => ({ skipped: true, reason: 'test' }),
});

const vars = require(path.join(root, 'src/services/smsTemplateVars.js'));
const notificationJob = require(path.join(root, 'src/jobs/notification.job.js'));

/* ---------- sample records, shaped like the Prisma selects ---------- */
const bookingRow = (over = {}) => ({
  bookingNumber: 'ABH-2026-001245',
  pickupAddress: '12th Main Rd, Indiranagar, Bengaluru, Karnataka 560038, India',
  dropAddress: 'Kalaburagi, Karnataka, India',
  pickupAt: new Date('2026-11-22T13:30:00.000Z'), // 22 Nov 7:00 PM IST
  tripType: 'ONE_WAY',
  vehicleClass: 'swift-dzire-cng',
  estimatedFare: '4250.00',
  finalFare: null,
  customerId: 'user-1',
  guestPhone: null,
  guestName: null,
  customer: { user: { phone: '+91 98765 11122', name: 'Rahul Sharma' } },
  ...over,
});
const job = (data) => ({ data: { to: null, extra: {}, ...data } });

beforeEach(() => {
  sent.length = 0;
  pushed.length = 0;
  claimed.clear();
  db.booking = bookingRow();
  db.catalogName = 'Swift Dzire CNG';
  db.allocation = {
    vehicle: { registrationNumber: 'KA 03 MN 4582', makeModel: 'Swift Dzire', drivers: [] },
    driver: { user: { name: 'Ramesh Kumar', phone: '9876543210' } },
  };
  msg91Reply = () => ({ type: 'success', message: `req_${sent.length}` });
});

/* ================================================================== */

describe('variable builders — exact order and wording', () => {
  it('Template 1, cancellation', () => {
    const r = vars.cancellation({ ...bookingRow(), vehicleName: 'Swift Dzire CNG' });
    expect(r.error).toBeUndefined();
    expect(r.vars).toEqual({
      var1: 'ABH-2026-001245 Rahul Sharma',
      var2: 'To Kalaburagi, 22 Nov 7 PM',
      var3: 'Swift Dzire CNG',
    });
  });

  it('Template 2, new booking admin alert', () => {
    const r = vars.adminNewBooking({ ...bookingRow(), pickupAt: new Date('2026-11-27T13:30:00Z') });
    expect(r.vars).toEqual({
      var1: 'ABH-2026-001245 Rahul Sharma',
      var2: '9876511122',
      var3: '12th Main Rd to Kalaburagi',
      var4: '27 Nov 2026, 7:00 PM',
    });
  });

  it('Template 3, booking update (vehicle change and fare-only)', () => {
    const changed = vars.bookingUpdate({
      ...bookingRow({ vehicleClass: 'sedan' }), vehicleName: 'Sedan',
      update: { from: 'swift-dzire-cng', to: 'sedan', total: '3560' },
    });
    expect(changed.vars.var3).toBe('Vehicle now Sedan, Rs 3,560');

    const fareOnly = vars.bookingUpdate({
      ...bookingRow(), update: { from: 'swift-dzire-cng', to: 'swift-dzire-cng', total: '3999.5' },
    });
    expect(fareOnly.vars.var3).toBe('Fare revised to Rs 3,999.50');
  });

  it('Template 4, driver confirmed', () => {
    const r = vars.driverConfirmed({
      ...bookingRow(),
      assignment: { driverName: 'Ramesh Kumar', driverPhone: '+91 98765 43210', vehicleModel: 'Swift Dzire', registrationNumber: 'KA 03 MN 4582' },
    });
    expect(r.vars).toEqual({
      var1: 'ABH-2026-001245 Rahul Sharma',
      var2: 'Ramesh Kumar',
      var3: '9876543210',
      var4: 'Swift Dzire KA 03 MN 4582',
    });
  });

  it('fits the 30-character DLT limit, keeps date and time, and reports the shorter wording', () => {
    const r = vars.cancellation({
      ...bookingRow({
        pickupAt: new Date('2026-11-22T04:00:00Z'), // 9:30 AM IST
        pickupAddress: 'Kempegowda International Airport Terminal 2 Departures, Devanahalli, Bengaluru',
        dropAddress: 'Infosys Electronic City Phase 1 Campus Gate 4, Hosur Road, Bengaluru',
      }),
    });
    expect(r.error).toBeUndefined();
    expect(r.compacted).toContain('var2');
    expect(r.vars.var2.length).toBeLessThanOrEqual(30);
    expect(r.vars.var2).toMatch(/22.*9:30\s?AM/);
  });

  it('never exceeds 30 characters on any template, for long real-world values', () => {
    const long = bookingRow({
      guestName: 'Venkatasubramanian Iyer',
      pickupAddress: 'Kempegowda International Airport Terminal 2, Devanahalli, Bengaluru',
      dropAddress: 'Sri Chamundeshwari Temple Chamundi Hills, Mysuru',
      vehicleClass: 'toyota-innova-crysta-7-plus-1',
    });
    const results = [
      vars.cancellation({ ...long, vehicleName: 'Toyota Innova Crysta 7+1' }),
      vars.adminNewBooking(long),
      vars.bookingUpdate({ ...long, update: { from: 'sedan', to: 'toyota-innova-crysta-7-plus-1', total: '13999.5' } }),
      vars.driverConfirmed({ ...long, assignment: { driverName: 'Venkateshwarlu Naidu', driverPhone: '9876543210', vehicleModel: 'Toyota Innova Crysta 2.4 GX', registrationNumber: 'KA 03 MN 4582' } }),
    ];
    for (const r of results) {
      expect(r.error).toBeUndefined();
      for (const value of Object.values(r.vars)) expect(value.length).toBeLessThanOrEqual(30);
      expect(r.vars.var1.startsWith('ABH-2026-001245 ')).toBe(true); // booking number never shortened
    }
  });

  it('refuses when a variable is missing', () => {
    expect(vars.driverConfirmed({ ...bookingRow(), assignment: { driverName: 'Ramesh' } }).error)
      .toMatch(/driver contact number is missing/);
    expect(vars.adminNewBooking(bookingRow({ customer: { user: { phone: null, name: 'Rahul' } } })).error)
      .toMatch(/customer mobile is missing/);
  });

  it('strips non-GSM characters (curly quotes, rupee sign)', () => {
    const r = vars.cancellation({ ...bookingRow({ guestName: 'Raj ‘RK’' }) });
    expect(r.vars.var1).toBe("ABH-2026-001245 Raj 'RK'");
  });
});

/* ================================================================== */

describe('end to end through notification.job -> MSG91 (stubbed)', () => {
  it('cancellation: customer number, template 6b0e68bb..., flow API', async () => {
    await notificationJob.handle(job({ type: 'BOOKING_CANCELLED', bookingId: 'b1', extra: { refund: '0.00' } }));
    expect(sent).toHaveLength(1);
    const { url, headers, body } = sent[0];
    expect(url).toBe('https://control.msg91.com/api/v5/flow');
    expect(headers.authkey).toBe('test-auth-key');
    expect(body.template_id).toBe('6b0e68bb7b3317849b0d579e');
    expect(body.recipients).toHaveLength(1);
    expect(body.recipients[0]).toMatchObject({
      mobiles: '919876511122',
      var1: 'ABH-2026-001245 Rahul Sharma',
      var2: 'To Kalaburagi, 22 Nov 7 PM',
      var3: 'Swift Dzire CNG',
    });
  });

  /*
   * THE BLANK-SMS FIX.
   *
   * MSG91 matches variable names case-sensitively and discards a name the
   * template does not declare without reporting it, so a template built with
   * ##VAR1## receives nothing when sent var1 and delivers blank fields. Every
   * spelling goes out together; only the one the template declares substitutes.
   */
  it('sends each variable under its other spellings, and never shadows mobiles', async () => {
    await notificationJob.handle(job({ type: 'BOOKING_CANCELLED', bookingId: 'b1' }));
    const r = sent[0].body.recipients[0];
    expect(r.mobiles).toBe('919876511122');
    for (const n of [1, 2, 3]) {
      expect(r[`VAR${n}`]).toBe(r[`var${n}`]);
      expect(r[`Var${n}`]).toBe(r[`var${n}`]);
    }
    // An alias of one variable must never land on another variable's name.
    expect(r.VAR2).not.toBe(r.var1);
  });

  it('refuses to send when every variable came out empty', async () => {
    const sms = require(path.join(root, 'src/services/sms.service.js'));
    await expect(
      sms.sendTemplate({ kind: 'BOOKING_CANCELLED', phone: '9876543210', vars: { var1: '', var2: '  ', var3: null } }),
    ).rejects.toThrow(/every variable .* was empty/);
    expect(sent).toHaveLength(0);
  });

  it('admin alert: every configured admin number, never the customer, no push', async () => {
    await notificationJob.handle(job({ type: 'ADMIN_NEW_BOOKING', bookingId: 'b1' }));
    expect(sent.map((s) => s.body.template_id)).toEqual(['6b0e750c8e20c09d170903d3', '6b0e750c8e20c09d170903d3']);
    expect(sent.map((s) => s.body.recipients[0].mobiles)).toEqual(['919000000001', '919000000002']);
    expect(sent[0].body.recipients[0].var2).toBe('9876511122');
    expect(pushed).toHaveLength(0);
  });

  it('admin alert: one failing number does not stop the next', async () => {
    let n = 0;
    msg91Reply = () => (n++ === 0 ? { type: 'error', message: 'Invalid mobile' } : { type: 'success', message: 'ok' });
    const out = await notificationJob.handle(job({ type: 'ADMIN_NEW_BOOKING', bookingId: 'b1' }));
    expect(sent).toHaveLength(2);
    expect(out.sent).toBe(true);
  });

  it('booking update: template 6b0e754f..., update text from the event', async () => {
    db.booking = bookingRow({ vehicleClass: 'sedan' });
    db.catalogName = 'Sedan';
    await notificationJob.handle(job({
      type: 'BOOKING_UPDATED', bookingId: 'b1', dedupeKey: '2026-11-20T10:00:00.000Z',
      extra: { update: { from: 'swift-dzire-cng', to: 'sedan', total: '3560' } },
    }));
    expect(sent).toHaveLength(1);
    expect(sent[0].body.template_id).toBe('6b0e754f5e54ba4013064772');
    expect(sent[0].body.recipients[0].var3).toBe('Vehicle now Sedan, Rs 3,560');
  });

  it('driver confirmed: template 6b0e7583..., driver and car from the allocation', async () => {
    await notificationJob.handle(job({
      type: 'DRIVER_ASSIGNED', bookingId: 'b1', dedupeKey: 'alloc-1',
      extra: { vehicle: 'veh-1', allocationId: 'alloc-1' },
    }));
    expect(sent).toHaveLength(1);
    expect(sent[0].body.template_id).toBe('6b0e758353fea74f6e08a6f3');
    expect(sent[0].body.recipients[0]).toMatchObject({
      mobiles: '919876511122', var2: 'Ramesh Kumar', var3: '9876543210', var4: 'Swift Dzire KA 03 MN 4582',
    });
  });

  it('driver confirmed: no driver on the allocation falls back to the vehicle\'s own driver', async () => {
    db.allocation = {
      vehicle: { registrationNumber: 'KA01AB1234', makeModel: null, drivers: [{ user: { name: 'Suresh', phone: '9811122233' } }] },
      driver: null,
    };
    await notificationJob.handle(job({ type: 'DRIVER_ASSIGNED', bookingId: 'b1', dedupeKey: 'alloc-2', extra: { allocationId: 'alloc-2' } }));
    expect(sent[0].body.recipients[0]).toMatchObject({ var2: 'Suresh', var3: '9811122233', var4: 'Swift Dzire CNG KA01AB1234' });
  });

  it('driver confirmed: no driver at all -> nothing sent', async () => {
    db.allocation = { vehicle: { registrationNumber: 'KA01AB1234', makeModel: null, drivers: [] }, driver: null };
    await notificationJob.handle(job({ type: 'DRIVER_ASSIGNED', bookingId: 'b1', dedupeKey: 'alloc-3', extra: {} }));
    expect(sent).toHaveLength(0);
  });

  it('guest booking: SMS goes to the guest number', async () => {
    db.booking = bookingRow({ guestPhone: '9123456780', guestName: 'Anita', customer: { user: { phone: null, name: 'Guest' } } });
    await notificationJob.handle(job({ type: 'BOOKING_CANCELLED', bookingId: 'b1' }));
    expect(sent[0].body.recipients[0]).toMatchObject({ mobiles: '919123456780', var1: 'ABH-2026-001245 Anita' });
  });
});

describe('duplicate prevention', () => {
  it('a redelivered job sends nothing the second time', async () => {
    const j = job({ type: 'BOOKING_CANCELLED', bookingId: 'b1' });
    await notificationJob.handle(j);
    const second = await notificationJob.handle(j);
    expect(second).toEqual({ skipped: true });
    expect(sent).toHaveLength(1);
  });

  it('two genuine updates send two; the same update twice sends one', async () => {
    const update = (at) => job({
      type: 'BOOKING_UPDATED', bookingId: 'b1', dedupeKey: at,
      extra: { update: { from: 'a', to: 'a', total: '100' } },
    });
    await notificationJob.handle(update('t1'));
    await notificationJob.handle(update('t1'));
    await notificationJob.handle(update('t2'));
    expect(sent).toHaveLength(2);
  });
});

describe('existing behaviour unchanged', () => {
  it('BOOKING_RECEIVED still sends the existing booking_confirmed template', async () => {
    await notificationJob.handle(job({ type: 'BOOKING_RECEIVED', bookingId: 'b1' }));
    expect(sent).toHaveLength(1);
    expect(sent[0].body.template_id).toBe('existing-booking-tpl');
  });

  it('BOOKING_CONFIRMED (admin confirm) still sends no SMS', async () => {
    await notificationJob.handle(job({ type: 'BOOKING_CONFIRMED', bookingId: 'b1' }));
    expect(sent).toHaveLength(0);
  });
});
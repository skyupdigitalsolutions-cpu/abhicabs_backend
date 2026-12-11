/**
 * seed-review-corporate.js — App Review demo CORPORATE (business) account with
 * pre-populated content (one completed trip + a GST tax invoice).
 *
 * Run ONCE from the backend project root:   node seed-review-corporate.js
 * Idempotent (upsert-by-unique) — safe to re-run.
 *
 * After DONE, whitelist the number and restart:
 *   REVIEW_OTP_ACCOUNTS=9000000000:2468,9000000001:1357,9000000002:2468
 *   pm2 restart all --update-env
 */
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

const PHONE   = '9000000002';
const EMAIL   = 'review.corporate@abhicabs24x7.com';
const NAME    = 'Review Corporate User';
const PW_HASH = '$2a$10$abcdefghijklmnopqrstuuT2u5d0mP5l3k3m6n7o8p9q0r1s2t3u';
const GSTIN   = '29ABCDE1234F1Z5';
const COMPANY = 'Demo Corp Travels Pvt Ltd';

// Indian financial year for the trip date (Apr–Mar). 2026-27 for Dec 2026.
function fyOf(d) {
  const y = d.getFullYear(), m = d.getMonth(); // 0=Jan
  const start = m >= 3 ? y : y - 1;            // Apr or later -> this year
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

async function main() {
  // 1) city
  let city = await prisma.city.findFirst({ orderBy: { id: 'asc' } });
  if (!city) city = await prisma.city.create({
    data: { name: 'Bengaluru', state: 'Karnataka', centreLat: 12.9716, centreLng: 77.5946 },
  });

  // 2) corporate account
  const corp = await prisma.corporateAccount.upsert({
    where: { gstin: GSTIN }, update: { isActive: true },
    create: {
      companyName: COMPANY, gstin: GSTIN, billingEmail: EMAIL, billingPhone: PHONE,
      billingAddress: '1 MG Road', billingCity: 'Bengaluru', billingState: 'Karnataka',
      billingPincode: '560001', billingCycle: 'PER_TRIP', isActive: true,
    },
  });

  // 3) user
  const user = await prisma.user.upsert({
    where: { phone: PHONE }, update: { isActive: true, role: 'USER' },
    create: { name: NAME, email: EMAIL, phone: PHONE, password: PW_HASH, role: 'USER', isActive: true },
  });

  // 4) customer -> CORPORATE
  await prisma.customer.upsert({
    where: { userId: user.id },
    update: { accountType: 'CORPORATE', corporateAccountId: corp.id },
    create: { userId: user.id, accountType: 'CORPORATE', corporateAccountId: corp.id, totalBookings: 1 },
  });

  // 5) completed trip
  const tripAt = new Date(Date.now() - 3 * 86400000);
  const booking = await prisma.booking.upsert({
    where: { bookingNumber: 'DEMO-CORP-0001' }, update: { status: 'COMPLETED' },
    create: {
      bookingNumber: 'DEMO-CORP-0001', customerId: user.id, cityId: city.id,
      tripType: 'ONE_WAY', vehicleClass: 'Sedan',
      pickupAddress: 'Kempegowda Intl Airport, Bengaluru', pickupLat: 13.1986, pickupLng: 77.7066,
      dropAddress: 'MG Road, Bengaluru', dropLat: 12.9759, dropLng: 77.6069,
      pickupAt: tripAt, completedAt: new Date(tripAt.getTime() + 3600000),
      estimatedFare: '1000.00', paymentMode: 'FULL', fareBasis: { base: 1000 },
      status: 'COMPLETED', pickupState: 'Karnataka', dropState: 'Karnataka', gstin: GSTIN,
    },
  });

  console.log('Core account + trip seeded ✓  user=%s customer=%s', PHONE, user.id);

  // 6) GST tax invoice (best-effort: schema may add required columns over time)
  try {
    const inv = await prisma.invoice.upsert({
      where: { invoiceNumber: 'DEMO-CORP-INV-0001' }, update: {},
      create: {
        invoiceNumber: 'DEMO-CORP-INV-0001', type: 'TAX', status: 'ISSUED',
        financialYear: fyOf(tripAt),
        customerId: user.id, corporateAccountId: corp.id,
        billToName: COMPANY, billToAddress: '1 MG Road, Bengaluru 560001', billToGstin: GSTIN,
        subtotal: '1000.00', taxableValue: '1000.00',
        cgst: '25.00', sgst: '25.00', igst: '0.00', totalAmount: '1050.00',
        placeOfSupply: 'Karnataka', gstRatePct: '5.00', gstInclusive: false,
        sellerLegalName: 'ABHI CABS', sellerState: 'Karnataka', issuedAt: tripAt,
      },
    });
    const line = await prisma.invoiceLine.findFirst({ where: { invoiceId: inv.id } });
    if (!line) await prisma.invoiceLine.create({
      data: { invoiceId: inv.id, bookingId: booking.id,
              description: 'Airport transfer (Sedan) — one way', quantity: '1', unitPrice: '1000.00', amount: '1000.00' },
    });
    console.log('Invoice seeded ✓  DEMO-CORP-INV-0001 (TAX, FY %s, total 1050)', fyOf(tripAt));
  } catch (e) {
    console.warn('\nInvoice NOT seeded (core account + trip are fine). Reason:', e.message);
    console.warn('The reviewer can still see the active business account and trip history.');
    console.warn('If you want the invoice, paste this error to me and I will adjust the fields.');
  }

  console.log('\nDONE ✓  Next: add 9000000002:2468 to REVIEW_OTP_ACCOUNTS; pm2 restart all --update-env');
}

main().catch((e) => { console.error('FAILED:', e); process.exit(1); })
      .finally(() => prisma.$disconnect());
 

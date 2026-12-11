/**
 * seed-review-corporate.js — creates the App Review demo CORPORATE (business)
 * account with pre-populated content (one completed trip + a GST tax invoice).
 *
 * Run ONCE on the AWS server, from the backend project root:
 *     node seed-review-corporate.js
 *
 * Safe to re-run: every step is upsert-by-unique, so it will not duplicate.
 * After it prints DONE, add the number to REVIEW_OTP_ACCOUNTS and restart:
 *     REVIEW_OTP_ACCOUNTS=9000000000:2468,9000000001:1357,9000000002:2468
 *     pm2 restart all --update-env
 */
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

// --- demo identity ---
const PHONE   = '9000000002';
const EMAIL   = 'review.corporate@abhicabs24x7.com';
const NAME    = 'Review Corporate User';
// Non-functional bcrypt hash (login is via OTP review bypass, password unused).
const PW_HASH = '$2a$10$abcdefghijklmnopqrstuuT2u5d0mP5l3k3m6n7o8p9q0r1s2t3u';

// --- demo company ---
const GSTIN   = '29ABCDE1234F1Z5';            // Karnataka (state code 29)
const COMPANY = 'Demo Corp Travels Pvt Ltd';

async function main() {
  // 1) a City to hang the booking on (first existing, else create one)
  let city = await prisma.city.findFirst({ orderBy: { id: 'asc' } });
  if (!city) {
    city = await prisma.city.create({
      data: { name: 'Bengaluru', state: 'Karnataka', centreLat: 12.9716, centreLng: 77.5946 },
    });
  }

  // 2) corporate account (by unique gstin)
  const corp = await prisma.corporateAccount.upsert({
    where: { gstin: GSTIN },
    update: { isActive: true },
    create: {
      companyName: COMPANY, gstin: GSTIN,
      billingEmail: EMAIL, billingPhone: PHONE,
      billingAddress: '1 MG Road', billingCity: 'Bengaluru',
      billingState: 'Karnataka', billingPincode: '560001',
      billingCycle: 'PER_TRIP', isActive: true,
    },
  });

  // 3) user (by unique phone)
  const user = await prisma.user.upsert({
    where: { phone: PHONE },
    update: { isActive: true, role: 'USER' },
    create: { name: NAME, email: EMAIL, phone: PHONE, password: PW_HASH, role: 'USER', isActive: true },
  });

  // 4) customer -> CORPORATE, linked to the active corporate account
  await prisma.customer.upsert({
    where: { userId: user.id },
    update: { accountType: 'CORPORATE', corporateAccountId: corp.id },
    create: { userId: user.id, accountType: 'CORPORATE', corporateAccountId: corp.id, totalBookings: 1 },
  });

  // 5) one COMPLETED trip (by unique bookingNumber)
  const booking = await prisma.booking.upsert({
    where: { bookingNumber: 'DEMO-CORP-0001' },
    update: { status: 'COMPLETED' },
    create: {
      bookingNumber: 'DEMO-CORP-0001',
      customerId: user.id, cityId: city.id,
      tripType: 'ONE_WAY', vehicleClass: 'Sedan',
      pickupAddress: 'Kempegowda Intl Airport, Bengaluru', pickupLat: 13.1986, pickupLng: 77.7066,
      dropAddress: 'MG Road, Bengaluru', dropLat: 12.9759, dropLng: 77.6069,
      pickupAt: new Date(Date.now() - 3 * 86400000),
      completedAt: new Date(Date.now() - 3 * 86400000 + 3600000),
      estimatedFare: '1000.00', paymentMode: 'FULL',
      fareBasis: { base: 1000 }, status: 'COMPLETED',
      pickupState: 'Karnataka', dropState: 'Karnataka', gstin: GSTIN,
    },
  });

  // 6) GST tax invoice (5% intra-state: CGST 2.5 + SGST 2.5) + one line
  const inv = await prisma.invoice.upsert({
    where: { invoiceNumber: 'DEMO-CORP-INV-0001' },
    update: {},
    create: {
      invoiceNumber: 'DEMO-CORP-INV-0001', type: 'TAX', status: 'ISSUED',
      customerId: user.id, corporateAccountId: corp.id,
      billToName: COMPANY, billToAddress: '1 MG Road, Bengaluru 560001', billToGstin: GSTIN,
      subtotal: '1000.00', taxableValue: '1000.00',
      cgst: '25.00', sgst: '25.00', igst: '0.00', totalAmount: '1050.00',
      placeOfSupply: 'Karnataka', gstRatePct: '5.00', gstInclusive: false,
      sellerLegalName: 'ABHI CABS', sellerState: 'Karnataka',
    },
  });
  const line = await prisma.invoiceLine.findFirst({ where: { invoiceId: inv.id } });
  if (!line) {
    await prisma.invoiceLine.create({
      data: { invoiceId: inv.id, bookingId: booking.id,
              description: 'Airport transfer (Sedan) — one way', quantity: '1', unitPrice: '1000.00', amount: '1000.00' },
    });
  }

  console.log('DONE ✓');
  console.log('  user     :', PHONE, '(CORPORATE, active)');
  console.log('  company  :', COMPANY, GSTIN);
  console.log('  trip     : DEMO-CORP-0001 (COMPLETED)');
  console.log('  invoice  : DEMO-CORP-INV-0001 (TAX, total ₹1050)');
  console.log('\nNext: add 9000000002:2468 to REVIEW_OTP_ACCOUNTS and pm2 restart all --update-env');
}

main().catch((e) => { console.error('FAILED:', e); process.exit(1); })
      .finally(() => prisma.$disconnect());

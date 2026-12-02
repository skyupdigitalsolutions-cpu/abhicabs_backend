/**
 * tests/api.test.js
 *
 * Smoke tests covering the auth flow and the access-control rules that matter.
 *
 * Run:  npm test
 * Needs: npm i -D vitest supertest
 *
 * These hit a REAL database, so point DATABASE_URL at a test database before
 * running — the suite creates and deletes users.
 */

// ESM imports, not require(): vitest 2.x refuses to be loaded from a CommonJS
// module, so `require('vitest')` fails at collection time and NO test in the
// file runs. The source modules stay CommonJS — vite's interop imports them
// fine — only the test file itself needs to be ESM.
import request from 'supertest';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

import app from '../src/app.js';
import prismaConfig from '../src/config/prisma.js';

const { prisma } = prismaConfig;

const ADMIN = { email: 'admin@example.com', password: 'Admin@12345' };
const TEST_EMAIL = `test_${Date.now()}@example.com`;

/**
 * A fresh, valid Indian mobile for every signup.
 *
 * Registration is PASSWORDLESS now — the mobile is the credential, riders sign
 * in by OTP — and users.phone carries a unique index, so a hard-coded number
 * would pass on the first run and answer PHONE_TAKEN on every run after that
 * against the same database.
 */
const newMobile = () =>
  `9${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 90) + 10}`;

let adminToken;
let userToken;
let createdUserId;

/** Every user this run created, so cleanup deletes exactly those and no more. */
const createdUserIds = [];

beforeAll(async () => {
  const res = await request(app).post('/api/v1/auth/login').send(ADMIN);
  adminToken = res.body?.data?.accessToken;
});

/*
 * CLEAN UP ONLY WHAT THIS RUN CREATED.
 *
 * This was deleteMany({ email: { contains: 'test_' } }), which on a database
 * with real data in it matches accounts that are not ours — and a customer who
 * has bookings cannot be deleted at all, because bookings_customer_id_fkey is
 * RESTRICT. The delete threw, afterAll threw with it, and the whole file was
 * reported as a failed suite even when every test in it had passed.
 *
 * By id, customer row first: nothing outside this run is touched, and a row
 * that somehow cannot be removed is logged rather than thrown. Leftover test
 * rows are untidy; a red suite that is actually green is misleading.
 */
afterAll(async () => {
  for (const id of createdUserIds) {
    try {
      await prisma.customer.deleteMany({ where: { userId: id } });
      await prisma.user.delete({ where: { id } });
    } catch (err) {
      console.warn(`[test cleanup] could not delete user ${id}: ${err.message}`);
    }
  }
  await prisma.$disconnect();
});

/* ------------------------------------------------------------------ */

describe('health', () => {
  it('reports ready when the database is reachable', async () => {
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body.ready).toBe(true);
  });
});

describe('register', () => {
  it('creates a user and returns tokens', async () => {
    const res = await request(app).post('/api/v1/auth/register').send({
      name: 'Test User',
      email: TEST_EMAIL,
      phone: newMobile(),
    });

    expect(res.status).toBe(201);
    expect(res.body.data.accessToken).toBeTruthy();
    // The password hash must never leave the server.
    expect(res.body.data.user.password).toBeUndefined();

    userToken = res.body.data.accessToken;
    createdUserIds.push(res.body.data.user.id);
  });

  it('rejects a duplicate email with 409', async () => {
    /*
     * A DIFFERENT mobile on purpose. The phone clash is checked before the
     * row is inserted, so reusing the first number would answer PHONE_TAKEN
     * and this test would pass without ever exercising the email rule.
     */
    const res = await request(app).post('/api/v1/auth/register').send({
      name: 'Test User',
      email: TEST_EMAIL,
      phone: newMobile(),
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EMAIL_TAKEN');
  });

  it('rejects a second signup on the same mobile', async () => {
    const phone = newMobile();
    const first = await request(app).post('/api/v1/auth/register').send({
      name: 'First',
      email: `test_phone_a_${Date.now()}@example.com`,
      phone,
    });
    expect(first.status).toBe(201);
    createdUserIds.push(first.body.data.user.id);

    const second = await request(app).post('/api/v1/auth/register').send({
      name: 'Second',
      email: `test_phone_b_${Date.now()}@example.com`,
      phone,
    });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('PHONE_TAKEN');
  });

  it('rejects an invalid mobile with field-level detail', async () => {
    const res = await request(app).post('/api/v1/auth/register').send({
      name: 'Bad Number',
      email: `test_badphone_${Date.now()}@example.com`,
      phone: '12345',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.fields.length).toBeGreaterThan(0);
  });

  it('IGNORES a role field — nobody can self-register as admin', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({
        name: 'Escalate',
        email: `test_esc_${Date.now()}@example.com`,
        phone: newMobile(),
        role: 'ADMIN',
      });

    expect(res.status).toBe(201);
    expect(res.body.data.user.role).toBe('USER');
    createdUserIds.push(res.body.data.user.id);
  });
});

describe('login', () => {
  it('rejects a wrong password without revealing which field was wrong', async () => {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: ADMIN.email, password: 'WrongPass@123' });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('returns the same error for an unknown email', async () => {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'nobody@example.com', password: 'Whatever@123' });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
  });
});

describe('protected routes', () => {
  it('rejects a request with no token', async () => {
    const res = await request(app).get('/api/v1/auth/me');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('NO_TOKEN');
  });

  it('rejects a malformed token', async () => {
    const res = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', 'Bearer not-a-real-token');
    expect(res.status).toBe(401);
  });

  it('accepts a valid token', async () => {
    const res = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data.user.role).toBe('ADMIN');
  });
});

describe('role enforcement', () => {
  it('blocks a USER from admin routes', async () => {
    const res = await request(app)
      .get('/api/v1/admin/users')
      .set('Authorization', `Bearer ${userToken}`);

    expect(res.status).toBe(403);
    // requirePermission answers PERMISSION_DENIED (src/middlewares/auth.js);
    // 'FORBIDDEN' was never a code this API emits.
    expect(res.body.error.code).toBe('PERMISSION_DENIED');
  });

  it('allows an ADMIN to list users', async () => {
    const res = await request(app)
      .get('/api/v1/admin/users?page=1&limit=5')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data.items)).toBe(true);
    expect(res.body.data.pagination.limit).toBe(5);
  });
});

describe('admin CRUD', () => {
  it('creates a user', async () => {
    const res = await request(app)
      .post('/api/v1/admin/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Created By Admin',
        email: `test_crud_${Date.now()}@example.com`,
        password: 'Crud@12345',
        role: 'USER',
      });

    expect(res.status).toBe(201);
    createdUserId = res.body.data.user.id;
  });

  it('reads it back', async () => {
    const res = await request(app)
      .get(`/api/v1/admin/users/${createdUserId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
  });

  it('updates it', async () => {
    const res = await request(app)
      .patch(`/api/v1/admin/users/${createdUserId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Renamed' });

    expect(res.status).toBe(200);
    expect(res.body.data.user.name).toBe('Renamed');
  });

  it('deactivates it', async () => {
    const res = await request(app)
      .patch(`/api/v1/admin/users/${createdUserId}/deactivate`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data.user.isActive).toBe(false);
  });

  it('deletes it', async () => {
    const res = await request(app)
      .delete(`/api/v1/admin/users/${createdUserId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
  });

  it('returns 404 for an id that no longer exists', async () => {
    const res = await request(app)
      .get(`/api/v1/admin/users/${createdUserId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(404);
  });
});

describe('admin lockout guard rails', () => {
  it('refuses to let an admin deactivate themselves', async () => {
    const me = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${adminToken}`);

    const res = await request(app)
      .patch(`/api/v1/admin/users/${me.body.data.user.id}/deactivate`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(400);
    expect(['SELF_DEACTIVATION', 'LAST_ADMIN']).toContain(res.body.error.code);
  });
});

describe('refresh rotation', () => {
  it('issues a new token, and refuses the old one on reuse', async () => {
    const login = await request(app).post('/api/v1/auth/login').send(ADMIN);
    const refreshToken = login.body.data.refreshToken;

    const first = await request(app).post('/api/v1/auth/refresh').send({ refreshToken });
    expect(first.status).toBe(200);
    expect(first.body.data.accessToken).toBeTruthy();

    // Same token again — single use, so this must fail.
    const second = await request(app).post('/api/v1/auth/refresh').send({ refreshToken });
    expect(second.status).toBe(401);
    expect(second.body.error.code).toBe('REFRESH_REVOKED');
  });
});
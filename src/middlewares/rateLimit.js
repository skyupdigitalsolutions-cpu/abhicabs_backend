'use strict';

/**
 * src/middlewares/rateLimit.js   — FIXED
 *
 * Redis-backed rate limiters with automatic failover to in-process memory.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS IS MORE THAN `new RedisStore(...)`
 * ---------------------------------------------------------------------------
 * Two problems with using RedisStore directly, both found by running it:
 *
 * 1. UNHANDLED REJECTION AT BOOT.
 *    rate-limit-redis's constructor eagerly loads its Lua scripts and stores the
 *    UNRESOLVED promises:
 *
 *        this.incrementScriptSha = this.loadIncrementScript();
 *
 *    Nothing attaches a .catch(). Redis is never connected at require time, so
 *    those promises reject with no handler — and in modern Node an unhandled
 *    rejection terminates the process. A try/catch around `new RedisStore()`
 *    does NOT help, because the failure is asynchronous.
 *
 * 2. A REDIS OUTAGE WOULD RETURN 500.
 *    express-rate-limit passes a store error to next(err), so a cache outage
 *    would break /auth/login completely — turning a degradation into an outage,
 *    which is the opposite of a rate limiter's purpose.
 *
 * FailoverStore fixes both: it swallows the constructor rejection (the library
 * reloads its scripts on first use, so it self-heals) and falls back to a
 * MemoryStore whenever a Redis call fails.
 *
 * The degraded trade-off is explicit and acceptable: with N instances an
 * in-memory limit of 10 becomes an effective 10*N. Weaker protection for the
 * duration of the outage, but the endpoint keeps serving.
 */

const { rateLimit, MemoryStore } = require('express-rate-limit');
const { RedisStore } = require('rate-limit-redis');
const { cache: redis } = require('../config/redis');
const env = require('../config/env');

/* ------------------------------------------------------------------ *
 * Turning the limits off where they only get in the way
 * ------------------------------------------------------------------ */

/*
 * THE TEST SUITE IS NOT AN ATTACKER, BUT IT LOOKS EXACTLY LIKE ONE.
 *
 * authLimiter allows 10 requests per IP per 15 MINUTES, and the counters live
 * in Redis — the same Redis a developer's .env points at. tests/api.test.js
 * spends about ten auth requests registering and logging in, so the first run
 * passes, and a second run inside the quarter hour gets 429 on everything that
 * touches /auth: register, login, and refresh (which logs in first). The
 * failures read as broken auth code and are nothing of the sort.
 *
 * Off in test, and off anywhere DISABLE_RATE_LIMIT=true is set deliberately —
 * but NEVER in production, whatever NODE_ENV says, because a limiter that can
 * be switched off by an environment variable is not a limiter. isProd is
 * checked first for exactly that reason.
 */
const limitsOff =
  !env.isProd &&
  (env.nodeEnv === 'test' ||
    // Vitest sets this in every worker, and sets NODE_ENV=test only when
    // nothing else already set it — a .env with NODE_ENV=development in it
    // would otherwise leave the limiters armed during the suite.
    Boolean(process.env.VITEST) ||
    process.env.DISABLE_RATE_LIMIT === 'true');

if (limitsOff) {
  console.warn(
    `[ratelimit] DISABLED (NODE_ENV=${env.nodeEnv}) — every limiter is a no-op. ` +
    'This must never be the case in production.'
  );
}

/* ------------------------------------------------------------------ *
 * FailoverStore
 * ------------------------------------------------------------------ */

class FailoverStore {
  constructor(prefix) {
    this.prefix = prefix;
    this.memory = new MemoryStore();
    this.usingMemory = false;
    this.loggedFallback = false;

    this.redisStore = new RedisStore({
      // rate-limit-redis needs raw command access; ioredis exposes .call
      sendCommand: (...args) => redis.call(...args),
      prefix: `rl:${prefix}:`,
    });

    // Swallow the constructor's eager script-load rejections. Safe because
    // retryableIncrement() reloads the script on its first failure, so the store
    // recovers by itself once Redis is reachable.
    for (const p of [this.redisStore.incrementScriptSha, this.redisStore.getScriptSha]) {
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  }

  init(options) {
    this.memory.init(options);
    this.redisStore.init(options);
  }

  /** Marks the store degraded and logs ONCE, not per request. */
  fallback(err) {
    this.usingMemory = true;
    if (!this.loggedFallback) {
      this.loggedFallback = true;
      console.warn(
        `[ratelimit:${this.prefix}] Redis unavailable (${err.message}) — ` +
        'falling back to in-process counters. Limits are now per-instance.'
      );
    }
  }

  async increment(key) {
    // Skip Redis while it is known down — no point paying a timeout on every
    // request for the duration of an outage.
    if (redis.status !== 'ready') {
      this.usingMemory = true;
      return this.memory.increment(key);
    }

    try {
      const result = await this.redisStore.increment(key);
      if (this.usingMemory) {
        this.usingMemory = false;
        this.loggedFallback = false;
        console.log(`[ratelimit:${this.prefix}] Redis recovered — shared counters resumed`);
      }
      return result;
    } catch (err) {
      this.fallback(err);
      return this.memory.increment(key);
    }
  }

  async decrement(key) {
    if (redis.status !== 'ready') return this.memory.decrement(key);
    try {
      return await this.redisStore.decrement(key);
    } catch (err) {
      return this.memory.decrement(key);
    }
  }

  async resetKey(key) {
    // Reset both, so a support-triggered unlock works regardless of which store
    // is currently authoritative.
    await Promise.allSettled([
      redis.status === 'ready' ? this.redisStore.resetKey(key) : Promise.resolve(),
      this.memory.resetKey(key),
    ]);
  }

  async get(key) {
    if (redis.status !== 'ready') return this.memory.get(key);
    try {
      return await this.redisStore.get(key);
    } catch (err) {
      return this.memory.get(key);
    }
  }
}

/* ------------------------------------------------------------------ *
 * Limiter factory
 * ------------------------------------------------------------------ */

const message = (msg) => ({
  success: false,
  error: { code: 'RATE_LIMITED', message: msg },
});

function make({ name, windowMs, max, keyGenerator, msg }) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    store: new FailoverStore(name),
    keyGenerator,
    message: message(msg),
    // See limitsOff above. Returning true here skips the store entirely, so a
    // test run neither reads nor writes the shared Redis counters.
    skip: () => limitsOff,
  });
}

/* ------------------------------------------------------------------ *
 * Tiers
 * ------------------------------------------------------------------ */

/** Password login and register. */
const authLimiter = make({
  name: 'auth',
  windowMs: 15 * 60 * 1000,
  max: 10,
  msg: 'Too many attempts. Try again in 15 minutes.',
});

/**
 * OTP request. Keyed by ip AND phone together, so one abusive IP cannot lock out
 * a phone number and one abusive number cannot lock out a whole office.
 *
 * otp.service adds a 30s cooldown and a daily cap on top; this is the outer edge.
 */

/**
 * OTP limiter key: IP plus WHICHEVER identifier was sent.
 *
 * It used to read only req.body.email. A phone login has no email, so every
 * phone request collapsed to "<ip>:none" — one shared bucket per IP. Indian
 * mobile carriers put thousands of phones behind the same address (CGNAT), so
 * five logins from anyone on a carrier would have locked out everyone else on
 * it. The phone is reduced to its last ten digits so "+91 98765 43210" and
 * "9876543210" share a bucket and respacing a number does not reset the limit.
 * This runs BEFORE validation, hence the defensive String().
 */
function otpKey(req) {
  const phone = req.body?.phone ? String(req.body.phone).replace(/\D/g, '').slice(-10) : '';
  const email = req.body?.email ? String(req.body.email).trim().toLowerCase() : '';
  return `${req.ip}:${phone || email || 'none'}`;
}

const otpRequestLimiter = make({
  name: 'otpreq',
  windowMs: 15 * 60 * 1000,
  max: 5,
  keyGenerator: otpKey,
  msg: 'Too many code requests. Please wait before trying again.',
});

/** OTP verification — bounds brute force at the HTTP edge. */
const otpVerifyLimiter = make({
  name: 'otpver',
  windowMs: 15 * 60 * 1000,
  max: 15,
  keyGenerator: otpKey,
  msg: 'Too many verification attempts. Request a new code.',
});

/**
 * Forgot-password requests. Keyed by ip AND email together, for the same reason
 * as the OTP limiter: one abusive IP must not be able to lock a real user out
 * of resetting, and one targeted address must not exhaust a shared office IP.
 *
 * Tight, because each request can send an email — uncapped, this is a free
 * mail cannon pointed at any address an attacker chooses.
 */
const passwordResetLimiter = make({
  name: 'pwreset',
  windowMs: 60 * 60 * 1000,
  max: 5,
  keyGenerator: (req) => `${req.ip}:${(req.body?.email || 'none').toLowerCase()}`,
  msg: 'Too many reset requests. Please try again later.',
});

/** Redeeming a token. Bounds guessing at the HTTP edge. */
const passwordResetVerifyLimiter = make({
  name: 'pwresetver',
  windowMs: 15 * 60 * 1000,
  max: 20,
  msg: 'Too many attempts. Please request a new reset link.',
});

/** Refresh: generous, but not unlimited. */
const refreshLimiter = make({
  name: 'refresh',
  windowMs: 60 * 1000,
  max: 30,
  msg: 'Too many refresh attempts.',
});

/** Default ceiling for authenticated API use. Keyed by user when known. */
const apiLimiter = make({
  name: 'api',
  windowMs: 60 * 1000,
  max: 300,
  keyGenerator: (req) => req.user?.id || req.ip,
  msg: 'Request rate exceeded. Please slow down.',
});

/**
 * Day 14 — stricter tier for EXPENSIVE MUTATIONS: creating bookings, allocating
 * vehicles, initiating payments. These each touch multiple tables, take locks,
 * or call external providers, so a client should not be able to fire them at the
 * full 300/min API rate. Keyed by user (falling back to IP) so one account's
 * burst cannot crowd out others. Applied per-route alongside apiLimiter.
 */
const writeLimiter = make({
  name: 'write',
  windowMs: 60 * 1000,
  max: 60,
  keyGenerator: (req) => req.user?.id || req.ip,
  msg: 'Too many write operations. Please slow down.',
});

/**
 * Day 14 — tight tier for the GPS ping firehose. A driver pings every few
 * seconds; this bounds a misbehaving or spoofed client without throttling normal
 * pinging. Keyed by driver id.
 */
const pingLimiter = make({
  name: 'ping',
  windowMs: 60 * 1000,
  max: 60, // one every ~second, generous for a 3-4s cadence
  keyGenerator: (req) => req.user?.id || req.ip,
  msg: 'Ping rate exceeded.',
});

/**
 * Public contact form. Unauthenticated, so keyed by IP. Tight window to stop a
 * bot from flooding the inbox, but generous enough that a genuine visitor who
 * mistypes and resubmits a few times is never blocked.
 */
const contactLimiter = make({
  name: 'contact',
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  keyGenerator: (req) => req.ip,
  msg: 'Too many messages from this network. Please try again later.',
});

module.exports = {
  passwordResetLimiter,
  passwordResetVerifyLimiter,
  FailoverStore,
  authLimiter,
  otpRequestLimiter,
  otpVerifyLimiter,
  refreshLimiter,
  apiLimiter,
  writeLimiter,
  pingLimiter,
  contactLimiter,
};
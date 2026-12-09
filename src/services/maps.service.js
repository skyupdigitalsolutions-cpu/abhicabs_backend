'use strict';

/**
 * src/services/maps.service.js
 *
 * Everything between the application and the maps provider: caching, a
 * straight-line pre-filter, a circuit breaker, and a fallback to arithmetic.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS LAYER EXISTS
 * ---------------------------------------------------------------------------
 * Maps is billed per call and will likely be the second-largest bill after
 * servers. Three things keep that under control, in order of impact:
 *
 *   1. CACHE GEOCODING HARD. The same fifty pickup points repeat thousands of
 *      times a day — every office, mall, and airport terminal in the city. The
 *      answer for a fixed address never changes, so paying twice for it is pure
 *      waste. Geocodes are cached for 30 days.
 *
 *   2. PRE-FILTER WITH ARITHMETIC. A pickup outside the service area, or a
 *      100-metre "trip", can be rejected by haversine before any call is made.
 *      Free locally; billable if you learn it from the provider — including on
 *      every malicious request.
 *
 *   3. CIRCUIT BREAK ON FAILURE. When the provider is down, stop calling it and
 *      fall back to an estimate. Retrying a dead API on every request adds
 *      latency to a failure you already know about.
 */

const crypto = require('crypto');
const geo = require('../lib/geo');
const cache = require('./cache.service');
const { getProvider } = require('./providers/maps.provider');
const { ApiError } = require('../utils/helpers');
const env = require('../config/env');

/* ------------------------------------------------------------------ *
 * Cache policy
 * ------------------------------------------------------------------ */

const TTL = {
  // A fixed address does not move. This is the single highest-value cache in
  // the system — the same office lobby is geocoded thousands of times.
  GEOCODE: 30 * 24 * 3600,   // 30 days

  // Road distance between two fixed points is near-constant; only the DURATION
  // shifts with traffic. Cached for a day; callers needing a live ETA pass
  // fresh:true.
  DISTANCE: 24 * 3600,

  // Suggestions change as places open and close, and the result set is large.
  AUTOCOMPLETE: 3600,

  // Airports and their terminals are the most static data we fetch — a new
  // terminal opens once every few years. Cached hard, because the alternative
  // is billing a Places call every time a rider opens the Airport tab.
  AIRPORTS: 30 * 24 * 3600,   // 30 days
};

/*
 * VERSIONED, and v2 for a reason.
 *
 * Geocodes live for 30 DAYS. `city` was just added to the provider responses
 * so local-trip detection can tell Hyderabad->Hyderabad from an outstation
 * run, and every entry written before today has no `city` key at all. Without
 * a version bump those entries keep being served for a month and the fix
 * appears to work only for addresses nobody has looked up recently — the
 * worst possible failure, because it looks intermittent.
 *
 * Bumping orphans them instantly. The cost is one round of re-geocoding as
 * the hot addresses are touched again; the alternative is a month of
 * unexplainable behaviour.
 */
const keys = {
  geocode: (address) =>
    `maps:geo:v2:${crypto.createHash('sha1').update(String(address).toLowerCase().trim()).digest('hex').slice(0, 16)}`,
  reverse: (lat, lng) => `maps:rev:v2:${geo.coordKey({ lat, lng })}`,
  distance: (o, d) => `maps:dm:${geo.coordKey(o)}:${geo.coordKey(d)}`,
  autocomplete: (q) => `maps:ac:${String(q).toLowerCase().trim().slice(0, 40)}`,
  // Version the prefix. These entries live for 30 days, so a filtering fix
  // would otherwise not be visible until they expired; bumping the version
  // retires the old answers instantly, with no Redis surgery.
  airports: (q, lat, lng) =>
    `maps:air:v3:${String(q || '').toLowerCase().trim().slice(0, 32)}:${
      lat && lng ? geo.coordKey({ lat, lng }) : 'any'}`,
};

/* ------------------------------------------------------------------ *
 * Circuit breaker
 * ------------------------------------------------------------------ */

const breaker = {
  state: 'closed',        // closed | open | half-open
  failures: 0,
  openedAt: 0,
  threshold: Number(env.maps.breakerThreshold || 5),
  cooldownMs: Number(env.maps.breakerCooldownMs || 30_000),
};

const metrics = {
  geocodeHits: 0, geocodeMisses: 0,
  distanceHits: 0, distanceMisses: 0,
  providerCalls: 0, providerErrors: 0,
  prefilterRejects: 0, fallbackEstimates: 0,
  breakerTrips: 0,
};

function breakerAllows() {
  if (breaker.state !== 'open') return true;
  if (Date.now() - breaker.openedAt >= breaker.cooldownMs) {
    breaker.state = 'half-open';   // let one probe through
    return true;
  }
  return false;
}

function onSuccess() {
  if (breaker.state !== 'closed') {
    console.log('[maps] provider recovered — breaker closed');
  }
  breaker.state = 'closed';
  breaker.failures = 0;
}

function onFailure(err) {
  metrics.providerErrors += 1;
  breaker.failures += 1;

  if (breaker.state === 'half-open' || breaker.failures >= breaker.threshold) {
    if (breaker.state !== 'open') {
      metrics.breakerTrips += 1;
      console.warn(
        `[maps] breaker OPEN after ${breaker.failures} failures (${err.message}) — ` +
        `falling back to estimates for ${breaker.cooldownMs / 1000}s`
      );
    }
    breaker.state = 'open';
    breaker.openedAt = Date.now();
  }
}

/** Wraps a provider call with the breaker and a hard timeout. */
async function callProvider(fn, label) {
  if (!breakerAllows()) {
    const err = new Error(`maps provider unavailable (breaker open)`);
    err.breakerOpen = true;
    throw err;
  }

  metrics.providerCalls += 1;
  const timeoutMs = Number(env.maps.timeoutMs || 5000);

  try {
    const result = await Promise.race([
      fn(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
      ),
    ]);
    onSuccess();
    return result;
  } catch (err) {
    onFailure(err);
    throw err;
  }
}

/* ------------------------------------------------------------------ *
 * Distance
 * ------------------------------------------------------------------ */

/**
 * Road distance and duration between two points.
 *
 * @param {object} opts
 *   maxKm  reject beyond this straight-line distance, before any API call
 *   fresh  bypass the cache (live ETA)
 */
async function getDistance(origin, destination, opts = {}) {
  if (!geo.isValidCoordinate(origin) || !geo.isValidCoordinate(destination)) {
    throw ApiError.badRequest('Invalid pickup or drop coordinates', 'INVALID_COORDINATES');
  }

  /* -- pre-filter: answer cheap questions locally -- */

  const straightKm = geo.haversineKm(origin, destination);

  // Straight line is always SHORTER than the road route, so if even that
  // exceeds the limit the real trip certainly does. Safe to reject.
  if (opts.maxKm && straightKm > opts.maxKm) {
    metrics.prefilterRejects += 1;
    throw ApiError.badRequest(
      `Trip distance exceeds the ${opts.maxKm} km limit`,
      'DISTANCE_EXCEEDED'
    );
  }

  // Same point twice — almost always a UI bug rather than a real booking.
  if (straightKm < 0.05) {
    metrics.prefilterRejects += 1;
    throw ApiError.badRequest(
      'Pickup and drop are the same location',
      'SAME_LOCATION'
    );
  }

  const key = keys.distance(origin, destination);

  if (!opts.fresh) {
    const hit = await cache.get(key);
    if (hit) {
      metrics.distanceHits += 1;
      return { ...hit, cached: true };
    }
  }
  metrics.distanceMisses += 1;

  try {
    const result = await callProvider(
      () => getProvider().getDistanceMatrix(origin, destination),
      'distanceMatrix'
    );

    // Sanity check: a road route shorter than the straight line is impossible.
    // A provider returning that is misconfigured or returning a different pair.
    if (result.distanceKm < straightKm * 0.9) {
      console.warn(
        `[maps] provider returned ${result.distanceKm}km for a ${straightKm.toFixed(2)}km ` +
        `straight line — using the estimate instead`
      );
      return estimateDistance(origin, destination, 'implausible provider result');
    }

    await cache.set(key, result, TTL.DISTANCE);
    return { ...result, cached: false };
  } catch (err) {
    // A maps outage must not stop a customer booking a cab. Arithmetic is less
    // accurate than a real route, but a slightly wrong fare beats no service.
    return estimateDistance(origin, destination, err.message);
  }
}

/**
 * Distance/duration for a multi-stop path: pickup → stop₁ → … → drop.
 *
 * Each consecutive leg is measured with getDistance(), so every leg is
 * individually Redis-cached (TTL.DISTANCE) and reused across quotes — adding a
 * stop only ever costs the ONE new leg it introduces; the rest come from Redis.
 * A zero-length leg (a stop dropped on the previous point) is skipped rather
 * than throwing SAME_LOCATION.
 */
async function getPathDistance(points, opts = {}) {
  if (!Array.isArray(points) || points.length < 2) {
    throw ApiError.badRequest('At least a pickup and drop are required', 'INVALID_COORDINATES');
  }

  let distanceKm = 0;
  let durationMin = 0;
  let estimated = false;
  let allCached = true;
  const providers = new Set();

  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    if (geo.haversineKm(a, b) < 0.05) continue; // skip a zero-length leg
    // Sequential on purpose: cache hits are instant, and misses stay within the
    // provider's rate budget instead of bursting one call per leg at once.
    // eslint-disable-next-line no-await-in-loop
    const leg = await getDistance(a, b, opts);
    distanceKm += leg.distanceKm;
    durationMin += leg.durationMin;
    estimated = estimated || !!leg.estimated;
    allCached = allCached && !!leg.cached;
    providers.add(leg.provider);
  }

  return {
    distanceKm: Math.round(distanceKm * 100) / 100,
    durationMin: Math.round(durationMin),
    provider: providers.size === 1 ? [...providers][0] : providers.size === 0 ? 'none' : 'mixed',
    estimated,
    cached: allCached,
  };
}

function estimateDistance(origin, destination, reason) {
  metrics.fallbackEstimates += 1;
  const straightKm = geo.haversineKm(origin, destination);
  const distanceKm = Number((straightKm * geo.DETOUR_FACTOR).toFixed(2));
  const speed = distanceKm < 20 ? 25 : distanceKm < 60 ? 40 : 55;

  return {
    distanceKm,
    durationMin: Math.max(1, Math.round((distanceKm / speed) * 60)),
    provider: 'fallback-estimate',
    estimated: true,
    cached: false,
    fallbackReason: reason,
  };
}

/* ------------------------------------------------------------------ *
 * Geocoding — the highest-value cache
 * ------------------------------------------------------------------ */

async function geocode(address) {
  const trimmed = String(address || '').trim();
  if (trimmed.length < 3) {
    throw ApiError.badRequest('Address is too short to geocode', 'ADDRESS_TOO_SHORT');
  }

  const key = keys.geocode(trimmed);

  // getOrSet gives single-flight for free: fifty simultaneous requests for the
  // same airport terminal produce ONE provider call, not fifty.
  const result = await cache.getOrSet(
    key,
    async () => {
      metrics.geocodeMisses += 1;
      try {
        return await callProvider(() => getProvider().geocode(trimmed), 'geocode');
      } catch (err) {
        // TEMP DEBUG — reveal the real underlying cause (remove after diagnosis)
        // Do NOT cache a failure as a permanent negative — a transient provider
        // error would otherwise poison this address for 30 days.
        throw ApiError.badRequest(`Could not locate "${trimmed}"`, 'GEOCODE_FAILED');
      }
    },
    { ttl: TTL.GEOCODE, cacheNull: false }
  );

  if (result) metrics.geocodeHits += 1;
  return result;
}

/**
 * Reverse geocode a coordinate.
 *
 * ---------------------------------------------------------------------------
 * A FAILURE IS NEVER CACHED. THIS IS THE WHOLE POINT OF THE FUNCTION.
 * ---------------------------------------------------------------------------
 * This used to wrap the provider call in cache.getOrSet and return a synthetic
 * `provider: 'fallback'` row when the call threw. getOrSet caches whatever the
 * loader returns, so that fallback — a row carrying the bare coordinates and
 * NO state — was written under this coordinate's key for THIRTY DAYS.
 *
 * The consequence was not cosmetic, despite the old comment calling it that.
 * quote.service.resolveLocation refuses to trust a fallback row (rightly), so
 * the pickup's `state` stayed null; assertPickupWithinServiceStates then reads
 * a null state as "not one of our states" and throws OUTSIDE_SERVICE_STATES.
 * A single transient Google error therefore turned one coordinate into
 * "We do not pick up from that area yet" for a month, with no state named in
 * the message because there was no state to name, and no way for anyone to
 * tell it apart from a genuine out-of-area pickup.
 *
 * So: a real answer is cached for the full 30 days, and a failure is returned
 * to the caller but never written. The next request retries the provider.
 *
 * `state` is required before caching, not just a non-fallback provider. A
 * response with no administrative_area_level_1 is just as useless to the
 * service-area gate as a fallback row is, and caching it has the same effect.
 *
 * SINGLE-FLIGHT IS DELIBERATELY DROPPED HERE. getOrSet gives it for free but
 * cannot express "cache this answer and not that one". Reverse lookups are not
 * the hot path geocode() is — they fire once per quote per coordinate, behind
 * a 30-day cache — so a brief thundering herd on a cold key costs less than a
 * month of refusing valid pickups.
 */
async function reverseGeocode(lat, lng) {
  if (!geo.isValidCoordinate({ lat, lng })) {
    throw ApiError.badRequest('Invalid coordinates', 'INVALID_COORDINATES');
  }

  const key = keys.reverse(lat, lng);

  // `undefined` is a miss; `null` is a cached "does not exist", which this
  // function never writes. Either way, ask the provider.
  const cached = await cache.get(key);
  if (cached !== undefined && cached !== null) return cached;

  let result;
  try {
    result = await callProvider(() => getProvider().reverseGeocode(lat, lng), 'reverseGeocode');
  } catch (err) {
    /*
     * Still never throws — a raw coordinate remains an acceptable LABEL, and
     * failing a quote over a cosmetic lookup would be worse. What changed is
     * that this row does not reach Redis, and it now says why it exists so the
     * failure is visible in a log rather than silent.
     */
    console.warn(`[maps] reverseGeocode failed for ${lat},${lng}: ${err.message}`);
    return {
      lat: Number(lat),
      lng: Number(lng),
      formattedAddress: `${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)}`,
      placeId: null,
      provider: 'fallback',
      estimated: true,
      fallbackReason: err.message,
    };
  }

  if (result && result.provider !== 'fallback' && result.state) {
    await cache.set(key, result, TTL.GEOCODE);
  } else if (result) {
    console.warn(
      `[maps] reverseGeocode for ${lat},${lng} returned no state ` +
      `(provider=${result.provider}) — not cached`,
    );
  }

  return result;
}

/**
 * Address suggestions.
 *
 * Returns an empty array on failure rather than throwing — a search box that
 * shows no suggestions still lets the user type an address, whereas one that
 * errors blocks the booking entirely.
 */
async function autocomplete(query, opts = {}) {
  const q = String(query || '').trim();
  if (q.length < 3) return [];

  return cache.getOrSet(
    keys.autocomplete(q),
    async () => {
      try {
        return await callProvider(() => getProvider().autocomplete(q, opts), 'autocomplete');
      } catch (err) {
        return [];
      }
    },
    { ttl: TTL.AUTOCOMPLETE, cacheNull: false }
  );
}

/* ------------------------------------------------------------------ *
 * Airports
 * ------------------------------------------------------------------ */

/** How many parent airports get expanded into terminals. */
const TERMINAL_EXPANSION_LIMIT = 3;

/**
 * Airports near a point, or matching a search, with their terminals flattened
 * into one selectable list.
 *
 * The rider picks a terminal, not an airport — Kempegowda T1 and T2 are about
 * a kilometre apart and a driver sent to the wrong one has to loop the whole
 * approach road. So each terminal is returned as its own entry with its own
 * coordinates, and the parent airport is kept as an entry too (some airports
 * have a single terminal, and some riders genuinely do not know which one).
 *
 * Cost control, in order of importance:
 *   1. a 30-day cache — the same city's airports are requested constantly and
 *      the answer changes once every few years
 *   2. terminal expansion capped at the top few airports, since expansion is
 *      one extra billable call each
 *   3. an empty array on failure, never a throw — a rider who cannot see the
 *      dropdown can still type the terminal into the search box, whereas an
 *      error blocks the booking
 */
async function airports({ q, lat, lng, radiusKm = 80, limit = 12 } = {}) {
  const query = String(q || '').trim();

  // Without either a query or a location there is nothing to search around.
  if (!query && !(lat && lng)) return [];

  return cache.getOrSet(
    keys.airports(query, lat, lng),
    async () => {
      try {
        const found = await callProvider(
          () => getProvider().searchAirports({
            query,
            lat,
            lng,
            radiusM: Math.round(radiusKm * 1000),
          }),
          'searchAirports',
        );

        const parents = (found || []).filter((a) => a && a.placeId && a.lat && a.lng);
        if (parents.length === 0) return [];

        // Expand the most relevant few into terminals, in parallel. A failure
        // to expand one airport must not lose the others, hence allSettled.
        const expandable = parents.slice(0, TERMINAL_EXPANSION_LIMIT);
        const settled = await Promise.allSettled(
          expandable.map((a) =>
            callProvider(
              () => getProvider().searchTerminals(a.name, { lat: a.lat, lng: a.lng }),
              'searchTerminals',
            ),
          ),
        );

        /*
         * Group by airport, then dedupe terminals within each.
         *
         * Both are needed because the same terminal arrives more than once and
         * in more than one shape. Bengaluru returned "Kempegowda International
         * Airport Terminal-1" as a top-level result AND "Terminal 1" as a
         * child of the parent airport — two records, two place ids, one
         * building. Deduping on place id alone kept both.
         */
        const groups = new Map();

        const add = (place, fallbackAirport) => {
          if (!place || !place.placeId || !place.lat || !place.lng) return;

          const { airportName, terminal } = splitTerminal(place.name, fallbackAirport);
          const groupKey = normaliseAirport(airportName);

          /*
           * Match on PREFIX, not equality.
           *
           * One airport comes back under names of different lengths —
           * "Kempegowda International Airport Bengaluru" for the airport
           * itself, "Kempegowda International Airport" once a terminal suffix
           * is stripped off. Exact-key grouping split those into two entries
           * and the rider saw the same airport twice.
           */
          let key = groupKey;
          for (const existing of groups.keys()) {
            if (existing.startsWith(groupKey) || groupKey.startsWith(existing)) {
              key = existing;
              break;
            }
          }

          let group = groups.get(key);
          if (!group) {
            group = { airportName, parent: null, terminals: new Map() };
            groups.set(key, group);
          } else if (airportName.length > group.airportName.length) {
            // Prefer the fuller name: "…Airport Bengaluru" over "…Airport".
            group.airportName = airportName;
          }

          const entry = {
            placeId: place.placeId,
            airportName: group.airportName,
            terminal,
            label: terminal ? `${group.airportName} — ${terminal}` : group.airportName,
            address: place.address,
            lat: place.lat,
            lng: place.lng,
            isTerminal: Boolean(terminal),
          };

          if (!terminal) {
            // Keep the first airport-level record; later ones are the same
            // building described differently.
            if (!group.parent) group.parent = entry;
          } else if (!group.terminals.has(terminal)) {
            group.terminals.set(terminal, entry);
          }
        };

        parents.forEach((parent, i) => {
          add(parent, null);
          const res = settled[i];
          if (res && res.status === 'fulfilled') {
            (res.value || []).forEach((t) => add(t, parent.name));
          }
        });

        const out = [];
        for (const group of groups.values()) {
          // The airport itself first, then its terminals in order — T1 before
          // T2, which is what a rider scanning the list expects.
          if (group.parent) out.push(group.parent);
          out.push(
            ...[...group.terminals.values()].sort((a, b) =>
              (a.terminal ?? '').localeCompare(b.terminal ?? '', undefined, { numeric: true }),
            ),
          );
        }

        return out.slice(0, limit);
      } catch (err) {
        return [];
      }
    },
    { ttl: TTL.AIRPORTS, cacheNull: false },
  );
}

/**
 * "…Airport Terminal-1" -> "Terminal 1". Null when the name has no terminal.
 *
 * The separator class is `[\s-]` rather than `\s`: Google writes Bengaluru's
 * as "Terminal-1" with a hyphen, and a whitespace-only pattern silently
 * classified both of its terminals as plain airports.
 */
function extractTerminal(name) {
  const m = String(name || '').match(/\b(?:terminal[\s-]*([0-9A-Z]{1,2})|T([0-9]{1,2}))\b/i);
  if (!m) return null;
  return `Terminal ${(m[1] || m[2]).toUpperCase()}`;
}

/** Lower-case, letters and digits only — the grouping key. */
function normaliseAirport(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Split a place name into its airport and its terminal.
 *
 * Needed because a terminal reaches us in two different shapes: sometimes as
 * its own record named just "Terminal 1", and sometimes as a top-level search
 * result named "Kempegowda International Airport Terminal-1". The second was
 * being listed as if it were a separate airport, so one airport appeared three
 * times in the dropdown.
 */
function splitTerminal(name, fallbackAirport) {
  const terminal = extractTerminal(name);
  if (!terminal) return { airportName: name, terminal: null };

  const stripped = String(name)
    .replace(/[\s,–|-]*\b(?:terminal[\s-]*[0-9A-Z]{1,2}|T[0-9]{1,2})\b.*$/i, '')
    .trim();

  // "Terminal 1" on its own strips to nothing, so fall back to the parent.
  return {
    airportName: stripped.length >= 4 ? stripped : (fallbackAirport || name),
    terminal,
  };
}

/* ------------------------------------------------------------------ *
 * Service area
 * ------------------------------------------------------------------ */

/**
 * Is a point inside a city's service area?
 *
 * Pure arithmetic against the city's centre and radius — no API call. This runs
 * before anything else in the booking flow, so an out-of-area request costs
 * nothing at all.
 */
function isServiceable(point, city) {
  if (!geo.isValidCoordinate(point)) return { ok: false, reason: 'INVALID_COORDINATES' };

  const centre = { lat: Number(city.centreLat), lng: Number(city.centreLng) };
  const distanceKm = geo.haversineKm(point, centre);

  if (distanceKm > Number(city.radiusKm)) {
    return {
      ok: false,
      reason: 'OUTSIDE_SERVICE_AREA',
      distanceKm: Number(distanceKm.toFixed(2)),
      radiusKm: Number(city.radiusKm),
    };
  }
  return { ok: true, distanceKm: Number(distanceKm.toFixed(2)) };
}

function health() {
  const geoTotal = metrics.geocodeHits + metrics.geocodeMisses;
  const dmTotal = metrics.distanceHits + metrics.distanceMisses;

  return {
    provider: getProvider().name,
    breaker: breaker.state,
    geocodeHitRate: geoTotal ? Number((metrics.geocodeHits / geoTotal).toFixed(3)) : null,
    distanceHitRate: dmTotal ? Number((metrics.distanceHits / dmTotal).toFixed(3)) : null,
    metrics: { ...metrics },
  };
}

/** Test hook. */
function resetBreaker() {
  breaker.state = 'closed';
  breaker.failures = 0;
}

/**
 * Road route geometry (the driving path that follows streets) between two
 * points, for drawing on the map. Cached like distance (roads rarely change),
 * breaker-wrapped, and falls back to a straight 2-point line on any failure so
 * the map always has *something* to draw.
 */
async function getRoute(origin, destination, opts = {}) {
  if (!geo.isValidCoordinate(origin) || !geo.isValidCoordinate(destination)) {
    throw ApiError.badRequest('Invalid pickup or drop coordinates', 'INVALID_COORDINATES');
  }

  /*
   * The `v2` is a cache BUSTER, and it has to stay.
   *
   * Route geometry is cached for the distance TTL because roads rarely change,
   * which is right — but it means a change to the SHAPE of what we store is
   * invisible until every entry expires. v1 entries hold the simplified
   * overview polyline, the coarse line that cut across blocks on the trip map.
   * Without a new key every already-quoted route would keep serving the old
   * geometry for the rest of its TTL, and the fix would look like it had not
   * worked on exactly the routes that get booked most.
   *
   * Bump this again on any future change to what getRoute returns.
   */
  const key = `maps:route:v2:${geo.coordKey(origin)}:${geo.coordKey(destination)}`;

  if (!opts.fresh) {
    const hit = await cache.get(key);
    if (hit) return { ...hit, cached: true };
  }

  try {
    const result = await callProvider(
      () => getProvider().getRoute(origin, destination),
      'route'
    );
    await cache.set(key, result, TTL.DISTANCE);
    return { ...result, cached: false };
  } catch (err) {
    // Never block the UI over a missing route line — draw the straight line.
    //
    // But SAY SO. This used to be silent, which meant a map drawing straight
    // lines through buildings looked identical in the logs to one drawing
    // real roads, and the only way to notice was to look at the app.
    console.warn(
      `[maps] route ${geo.coordKey(origin)} -> ${geo.coordKey(destination)} fell back ` +
      `to a straight line (provider=${getProvider().name}, breaker=${breaker.state}): ` +
      `${err.message}`
    );
    return {
      points: [
        { lat: Number(origin.lat), lng: Number(origin.lng) },
        { lat: Number(destination.lat), lng: Number(destination.lng) },
      ],
      distanceKm: Number(geo.haversineKm(origin, destination).toFixed(2)),
      durationMin: null,
      provider: 'fallback',
      estimated: true,
      cached: false,
    };
  }
}

module.exports = {
  TTL,
  keys,
  getDistance,
  getPathDistance,
  getRoute,
  estimateDistance,
  geocode,
  reverseGeocode,
  autocomplete,
  airports,
  isServiceable,
  health,
  resetBreaker,
};
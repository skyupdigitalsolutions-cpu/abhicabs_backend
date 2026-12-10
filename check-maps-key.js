/**
 * check-maps-key.js
 *
 * Asks Google directly, with the SERVER key from .env, and prints what Google
 * actually says. Google almost always returns 200 with a `status` and an
 * `error_message` in the body — the message is the whole diagnosis, and it is
 * what every layer above this throws away.
 *
 *   node check-maps-key.js
 */

require('dotenv').config();
const https = require('node:https');

const KEY = process.env.MAPS_API_KEY || '';
const PROVIDER = process.env.MAPS_PROVIDER || 'mock';

const get = (url) => new Promise((resolve) => {
  https.get(url, (res) => {
    let body = '';
    res.on('data', (c) => { body += c; });
    res.on('end', () => {
      try { resolve({ http: res.statusCode, json: JSON.parse(body) }); }
      catch { resolve({ http: res.statusCode, raw: body.slice(0, 300) }); }
    });
  }).on('error', (e) => resolve({ error: e.message }));
});

const q = (o) => Object.entries(o).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');

const CHECKS = [
  ['Places Autocomplete', `https://maps.googleapis.com/maps/api/place/autocomplete/json?${q({ input: 'MG Road Bengaluru', components: 'country:in', key: KEY })}`, (j) => `${(j.predictions || []).length} predictions`],
  ['Geocoding (forward)', `https://maps.googleapis.com/maps/api/geocode/json?${q({ address: 'MG Road, Bengaluru', key: KEY })}`, (j) => `${(j.results || []).length} results`],
  ['Geocoding (reverse)', `https://maps.googleapis.com/maps/api/geocode/json?${q({ latlng: '12.9716,77.5946', key: KEY })}`, (j) => {
    const c = j.results?.[0]?.address_components || [];
    const st = c.find((x) => (x.types || []).includes('administrative_area_level_1'));
    return `${(j.results || []).length} results | state: ${st ? st.long_name : 'NONE'}`;
  }],
  ['Distance Matrix', `https://maps.googleapis.com/maps/api/distancematrix/json?${q({ origins: '12.9716,77.5946', destinations: '12.2958,76.6394', key: KEY })}`, (j) => j.rows?.[0]?.elements?.[0]?.distance?.text || 'no distance'],
  ['Directions', `https://maps.googleapis.com/maps/api/directions/json?${q({ origin: '12.9716,77.5946', destination: '12.2958,76.6394', key: KEY })}`, (j) => `${(j.routes || []).length} routes`],
];

(async () => {
  console.log('MAPS_PROVIDER :', PROVIDER);
  console.log('MAPS_API_KEY  :', KEY ? `${KEY.slice(0, 8)}... (${KEY.length} chars)` : 'EMPTY');
  if (!KEY) {
    console.log('\nNo server key at all. The provider falls back to mock, which returns');
    console.log('synthetic answers — that alone explains odd geocoding server-side.');
    process.exit(1);
  }
  if (PROVIDER.toLowerCase() !== 'google') {
    console.log(`\nNOTE: provider is "${PROVIDER}", so the app is NOT calling Google even if the key works.`);
  }
  console.log('');

  for (const [name, url, summarise] of CHECKS) {
    const r = await get(url);
    if (r.error) { console.log(`${name.padEnd(21)} NETWORK ERROR: ${r.error}`); continue; }
    if (!r.json) { console.log(`${name.padEnd(21)} HTTP ${r.http}, unparseable: ${r.raw}`); continue; }
    const j = r.json;
    const ok = j.status === 'OK' || j.status === 'ZERO_RESULTS';
    console.log(`${name.padEnd(21)} ${ok ? ' ' : '!'} ${String(j.status).padEnd(22)} ${ok ? summarise(j) : ''}`);
    if (j.error_message) console.log(`${' '.repeat(24)}-> ${j.error_message}`);
  }

  console.log('\nWhat the statuses mean:');
  console.log('  REQUEST_DENIED      API not enabled on the project, or the key is restricted');
  console.log('                      in a way that blocks a server call (an Android/iOS or');
  console.log('                      HTTP-referrer restriction blocks EC2 — it needs an IP');
  console.log('                      restriction or none).');
  console.log('  OVER_QUERY_LIMIT    billing not enabled, or the daily cap is hit.');
  console.log('  INVALID_REQUEST     the parameters are wrong, not the key.');
  console.log('  ZERO_RESULTS        the key works; Google just had no answer for that input.');
  console.log('');
  console.log('This tests the SERVER key only. The browser autocomplete in the ERP uses');
  console.log('its own key in the web build — if this one passes, that one is the problem,');
  console.log('and its restriction must list the ERP origin as an HTTP referrer.');
  process.exit(0);
})();
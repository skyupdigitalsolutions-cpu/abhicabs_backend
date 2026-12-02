'use strict';

/**
 * sms-report.js — ask MSG91 what actually happened to a message.
 *
 * WHY THIS EXISTS
 * ---------------
 * sms.service logs "MSG91 accepted ... (request_id XXXX)" and that is the end
 * of what this server can know. "Accepted" means queued: the operator can
 * still drop the message afterwards — a DLT category that is scrubbed for DND
 * numbers, a template whose text no longer matches the approved one, a header
 * that is not approved — and none of those come back to us. The delivery log
 * on MSG91's side is where the reason lives, and `failureReason` is the field
 * that names it.
 *
 * Usage, FROM THE EC2 BOX (see the IP note below):
 *   node sms-report.js 366c626a356e6c6172586d38
 *   node sms-report.js 366c626a356e6c6172586d38 2026-12-01 2026-12-02
 *
 * Dates are optional and default to yesterday..today. MSG91 keeps these logs
 * for a short window only, so look a request up the same day it was sent.
 *
 * RUN IT ON THE SERVER THAT SENDS THE SMS. MSG91 authkeys have IP security on
 * by default: a perfectly valid key is rejected from an address that is not on
 * its whitelist. The EC2 box is already whitelisted — it is sending — so the
 * call works there and may well fail from a laptop.
 */

require('dotenv').config();

const env = require('./src/config/env');

const BASE = 'https://control.msg91.com/api/v5/report/logs/p';

/** YYYY-MM-DD, n days before today. */
const day = (offset = 0) => {
  const d = new Date();
  d.setDate(d.getDate() - offset);
  return d.toISOString().slice(0, 10);
};

/*
 * The fields worth asking for. failureReason and status are the answer;
 * templateID / DLT_TE_ID confirm WHICH template the message actually went out
 * on, which is the other thing worth knowing when one template works and its
 * neighbour does not.
 */
const FIELDS = [
  'requestId', 'requestDate', 'telNum', 'senderId', 'status', 'statusCode',
  'failureReason', 'deliveryDate', 'deliveryTime', 'route', 'templateID',
  'DLT_TE_ID', 'smsLength', 'noOfSMS', 'credit',
].join(',');

async function fetchLogs(product, requestId, startDate, endDate) {
  const url =
    `${BASE}/${product}?requestId=${encodeURIComponent(requestId)}` +
    `&startDate=${startDate}&endDate=${endDate}&limit=100&fields=${FIELDS}`;

  const res = await fetch(url, {
    headers: { accept: 'application/json', authkey: env.msg91.authKey },
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { ok: res.ok, status: res.status, body };
}

/** Pull the row array out of whichever envelope MSG91 answers with. */
function rowsOf(body) {
  if (Array.isArray(body)) return body;
  for (const key of ['data', 'logs', 'report', 'result']) {
    const v = body?.[key];
    if (Array.isArray(v)) return v;
    if (Array.isArray(v?.data)) return v.data;
  }
  return null;
}

(async () => {
  const requestId = process.argv[2];
  if (!requestId) {
    console.error('Usage: node sms-report.js <request_id> [startDate YYYY-MM-DD] [endDate YYYY-MM-DD]');
    console.error('The request_id is in the worker log: "[sms] MSG91 accepted ... (request_id XXXX)"');
    process.exit(2);
  }
  if (!env.msg91.authKey) {
    console.error('MSG91_AUTH_KEY is not set — nothing to authenticate with.');
    process.exit(1);
  }

  const startDate = process.argv[3] || day(1);
  const endDate = process.argv[4] || day(0);

  console.log(`request_id ${requestId}   ${startDate} .. ${endDate}\n`);

  // SMS first; the OTP product keeps its own log and the login codes live there.
  for (const product of ['sms', 'otp']) {
    let result;
    try {
      result = await fetchLogs(product, requestId, startDate, endDate);
    } catch (err) {
      console.error(`${product}: could not reach MSG91 — ${err.message}`);
      continue;
    }

    const rows = rowsOf(result.body);
    if (!result.ok || (!rows && typeof result.body === 'object' && result.body?.type === 'error')) {
      console.log(`${product}: HTTP ${result.status} — ${JSON.stringify(result.body).slice(0, 300)}`);
      continue;
    }
    if (!rows || !rows.length) {
      console.log(`${product}: no rows for that request_id in this date range.`);
      continue;
    }

    console.log(`=== ${product} (${rows.length} row(s)) ===`);
    for (const row of rows) {
      console.log(JSON.stringify(row, null, 2));
      if (row.failureReason) console.log(`  >>> FAILURE REASON: ${row.failureReason}`);
    }
    console.log(
      '\nWhat to read: status/statusCode is the operator verdict and ' +
      'failureReason names the cause.\ntemplateID and DLT_TE_ID tell you which ' +
      'template the message actually went out on.',
    );
    return;
  }

  console.log(
    '\nNothing came back. Either the request_id is outside the retention window, ' +
    'or\nthis machine\'s IP is not on the authkey\'s whitelist (MSG91 turns IP ' +
    'security on by\ndefault). Run it on the EC2 box that sends the SMS, or read ' +
    'the same row in the\npanel: MSG91 -> SMS -> Failed Logs, search the request id.',
  );
})();
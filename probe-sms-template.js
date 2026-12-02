'use strict';

/**
 * probe-sms-template.js — find out what MSG91 actually calls a template's
 * variables, in ONE SMS, for ANY of our templates.
 *
 * Supersedes probe-booking-sms.js, which did this for the booking template
 * only. The cancellation, admin-alert, update and driver templates hit exactly
 * the same wall, so the probe is now per-kind.
 *
 * WHY THIS EXISTS
 * ---------------
 * MSG91 substitutes variables BY NAME, case-sensitively, and ignores any key
 * it does not recognise WITHOUT COMPLAINING: the request comes back
 * {"type":"success"}, the account is billed, and the message arrives with the
 * approved text intact and every field blank. That is indistinguishable, from
 * the server's side, from a message that worked — and guessing names one
 * deploy at a time costs an SMS and a restart each.
 *
 * So send every plausible name AT ONCE, each carrying a value that identifies
 * which key it came from. MSG91 fills the ones that exist and drops the rest,
 * and the message that arrives spells out the answer.
 *
 * Usage:
 *   node probe-sms-template.js                       # list the kinds
 *   node probe-sms-template.js BOOKING_CANCELLED 9876543210
 *   node probe-sms-template.js ADMIN_NEW_BOOKING 9876543210
 *
 * On Railway:
 *   railway run node probe-sms-template.js BOOKING_CANCELLED 9876543210
 *
 * READING THE RESULT
 * ------------------
 *   fields read 1-lc, 2-lc...   -> lowercase var1..varN. Set, e.g.:
 *                                  MSG91_CANCELLATION_VARS=var1,var2,var3
 *   fields read 1-UC, 2-UC...   -> uppercase. Set VAR1,VAR2,VAR3
 *   fields read 1-Cap, ...      -> Var1,Var2,Var3
 *   EVERY field reads 0-bare    -> the template has ONE variable named "var",
 *                                  repeated, because it was imported from DLT
 *                                  with identical {#var#} placeholders and
 *                                  nobody gave them distinct names. NO env
 *                                  value can fix this: open
 *                                  MSG91 -> SMS -> Templates and name each
 *                                  variable separately (##var1##, ##var2##...).
 *   all still blank             -> the names are custom. Open the template in
 *                                  the panel and read them off the body, then
 *                                  put them in the *_VARS env var IN THE ORDER
 *                                  THE MESSAGE READS THEM.
 *
 * Costs one SMS.
 */

require('dotenv').config();

const env = require('./src/config/env');
const sms = require('./src/services/sms.service');

/** How many variables each template carries, and what they mean, in order. */
const SLOTS = {
  LOGIN: ['login code'],
  BOOKING_CONFIRMED: ['booking id', 'pickup', 'drop', 'date', 'vehicle', 'fare'],
  BOOKING_CANCELLED: ['booking id + name', 'route + date', 'vehicle'],
  ADMIN_NEW_BOOKING: ['booking id + name', 'customer mobile', 'pickup + drop', 'date + time'],
  BOOKING_UPDATED: ['booking id + name', 'route + date', 'what changed'],
  DRIVER_CONFIRMED: ['booking id + name', 'driver name', 'driver mobile', 'vehicle + reg'],
};

function usage() {
  console.log('Usage: node probe-sms-template.js <KIND> <10-digit Indian mobile>\n');
  console.log('KIND is one of:');
  for (const kind of sms.templateKinds()) {
    const meta = sms.templateMeta(kind);
    const slots = SLOTS[kind] || [];
    console.log(
      `  ${kind.padEnd(20)} ${slots.length} variable(s)  ` +
        `${meta.id ? `template ${meta.id}` : `${meta.envVar} NOT SET`}`,
    );
    if (slots.length) console.log(`  ${''.padEnd(20)} order: ${slots.join(' | ')}`);
    console.log(`  ${''.padEnd(20)} names now: ${meta.vars.join(', ')} (${meta.varsEnvVar})`);
  }
}

(async () => {
  const kind = (process.argv[2] || '').toUpperCase();
  const phone = process.argv[3];

  if (!kind || !SLOTS[kind]) {
    usage();
    process.exit(kind ? 2 : 0);
  }
  if (!sms.indianMobile(phone)) {
    console.error('A 10-digit Indian mobile is required as the second argument.\n');
    usage();
    process.exit(2);
  }

  const missing = sms.missingConfig(kind);
  if (missing.length) {
    console.error(`${kind} SMS is OFF — missing ${missing.join(', ')}. Nothing was sent.`);
    process.exit(1);
  }

  const meta = sms.templateMeta(kind);
  const count = SLOTS[kind].length;

  /*
   * Every candidate, each value naming its own key. Values stay short and
   * ASCII — a probe that trips the 30-character DLT limit or the GSM-7 rule
   * would fail for a reason unrelated to what it is testing.
   *
   * The configured names are included too: if MSG91_*_VARS is already set to
   * something custom, this probe tests it alongside the generic guesses.
   */
  const vars = { var: '0-bare' };
  for (let i = 1; i <= count; i += 1) {
    vars[`var${i}`] = `${i}-lc`;
    vars[`VAR${i}`] = `${i}-UC`;
    vars[`Var${i}`] = `${i}-Cap`;
  }
  meta.vars.slice(0, count).forEach((name, i) => {
    if (!(name in vars)) vars[name] = `${i + 1}-cfg`;
  });

  console.log(`Template   ${meta.id}  (${meta.envVar})`);
  console.log(`Variables  ${count}: ${SLOTS[kind].join(' | ')}`);
  console.log(`Configured ${meta.vars.join(', ')}  (${meta.varsEnvVar})`);
  console.log(`\nProbing ${Object.keys(vars).length} candidate names in one message to ${sms.maskPhone(phone)}…`);

  try {
    const result = await sms.sendTemplate({ kind, phone, vars });
    console.log('\nMSG91 accepted it:', JSON.stringify(result.raw));
    console.log(`
Now read the SMS and compare against the key at the top of this file.
Whatever pattern the filled fields show IS the naming — put those ${count} names,
in the order "${SLOTS[kind].join(', ')}",
into ${meta.varsEnvVar} and redeploy.

If every field is still blank, the template's variables are named something
this probe did not guess: open it in MSG91 -> SMS -> Templates and read them
off the body.`);
  } catch (err) {
    console.error('\nMSG91 refused it:', err.message);
    process.exit(1);
  }
})();
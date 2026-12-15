'use strict';

// The client organisation's identity. The platform is sold to more than one client, so the client's name never
// lives in the code: the platform owner sets it here (app_settings), and every page and message reads it.

const { must } = require('./db');

const ORG_KEY = 'org_profile';
const DEFAULT_ORG = {
  orgName: '',               // e.g. the clinic group's name, shown in messages to patients
  platformName: 'PatieMed',  // product name on the login page and the tab title
  policyRef: '',             // the client's own incident/OVR policy number, shown with the risk matrix
  contactPhone: '',          // public number given in replies to Google reviews
  weekendDays: [5]           // days off for "working days" (0 = Sunday … 6 = Saturday); Friday by default
};

const text = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

function cleanOrg(v) {
  const o = v && typeof v === 'object' ? v : {};
  const days = Array.isArray(o.weekendDays) ? [...new Set(o.weekendDays.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))] : DEFAULT_ORG.weekendDays;
  return {
    orgName: text(o.orgName, 80),
    platformName: text(o.platformName, 40) || DEFAULT_ORG.platformName,
    policyRef: text(o.policyRef, 120),
    contactPhone: text(o.contactPhone, 30).replace(/[^0-9+ -]/g, ''),
    weekendDays: days.length < 7 ? days : DEFAULT_ORG.weekendDays
  };
}

const cache = new WeakMap(); // db -> { v, at }
async function loadOrg(db, { ttlMs = 30000 } = {}) {
  const hit = cache.get(db);
  if (hit && Date.now() - hit.at < ttlMs) return hit.v;
  let v;
  try {
    const { data } = await db.from('app_settings').select('value').eq('key', ORG_KEY).maybeSingle();
    v = cleanOrg(data && data.value ? JSON.parse(data.value) : null);
  } catch {
    v = cleanOrg(null);
  }
  cache.set(db, { v, at: Date.now() });
  return v;
}

async function saveOrg(db, value) {
  const v = cleanOrg(value);
  await must(db.from('app_settings').upsert({ key: ORG_KEY, value: JSON.stringify(v), updated_at: new Date().toISOString() }, { onConflict: 'key' }));
  cache.set(db, { v, at: Date.now() });
  return v;
}

/** What any visitor may see (the login page needs it before sign-in). */
const publicOrg = o => ({ orgName: o.orgName, platformName: o.platformName, policyRef: o.policyRef, contactPhone: o.contactPhone });

module.exports = { ORG_KEY, DEFAULT_ORG, cleanOrg, loadOrg, saveOrg, publicOrg };

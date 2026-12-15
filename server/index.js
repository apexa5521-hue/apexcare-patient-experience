'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const helmet = require('helmet');

const PLATFORM_ORIGIN = 'https://apexcare-platform.onrender.com';
/** Sites allowed to show this system inside their page: the platform, or FRAME_ANCESTORS (comma-separated https origins). */
function frameAncestors(list) {
  const items = String(list || PLATFORM_ORIGIN).split(',').map(s => s.trim()).filter(Boolean);
  return items.filter(o => /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(o));
}
const { createSupabase, dbProblem } = require('./db');
const { authenticate, requirePasswordChanged, LoginLimiter, Revocations } = require('./auth');
const { touch } = require('./presence');
const { requirePerm, requireOwner, refreshRolePerms } = require('./access');
const { loadOrg, publicOrg } = require('./org');
const { UserError } = require('./validate');
const { UsedTickets, LinkCodes, readPublicKey } = require('./sso');
const authRoutes = require('./routes/auth');
const lookupRoutes = require('./routes/lookups');
const experienceRoutes = require('./routes/experiences');
const { complaintRoutes, webhookRoutes } = require('./routes/complaints');
const kpiRoutes = require('./routes/kpis');
const adminRoutes = require('./routes/admin');
const callRoutes = require('./routes/calls');
const crmRoutes = require('./routes/crm');
const caseRoutes = require('./routes/cases');
const ownerRoutes = require('./routes/owner');
const { referralRoutes } = require('./referrals');
const { reviewRoutes, googleRoutes, googleCallback } = require('./routes/reviews');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

function loadConfig(env = process.env) {
  const config = {
    supabaseUrl: env.SUPABASE_URL,
    supabaseKey: env.SUPABASE_SERVICE_ROLE_KEY,
    jwtSecret: env.JWT_SECRET,
    webhookSecret: env.WEBHOOK_SECRET,
    tz: env.TZ_NAME || 'Asia/Riyadh',
    overdueDays: Number(env.OVERDUE_DAYS || 3),
    port: Number(env.PORT || 3000),
    // Optional: Google Business Profile reviews.
    googleClientId: env.GOOGLE_CLIENT_ID || '',
    googleClientSecret: env.GOOGLE_CLIENT_SECRET || '',
    publicUrl: env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || '',
    // Optional: single sign-on from the staff portal. Unset = the feature is off.
    ssoSecret: env.SSO_SECRET || '',
    // or from the operations platform: its organization's public key (not a secret)
    ssoPublicKey: readPublicKey(env.SSO_PUBLIC_KEY),
    ssoAppId: env.SSO_APP_ID || 'patient-experience'
  };
  const missing = ['supabaseUrl', 'supabaseKey', 'jwtSecret', 'webhookSecret'].filter(k => !config[k]);
  if (missing.length) throw new Error(`Missing env: ${missing.join(', ')}`);
  if (config.jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
  if (config.ssoSecret && config.ssoSecret.length < 32) throw new Error('SSO_SECRET must be at least 32 characters');
  if (env.SSO_PUBLIC_KEY && !config.ssoPublicKey) throw new Error('SSO_PUBLIC_KEY must be a PEM public key');
  if (!Number.isFinite(config.overdueDays) || config.overdueDays < 0) throw new Error('OVERDUE_DAYS must be a number');
  return config;
}

function createApp({ db, config, http = fetch }) {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  const ctx = { db, config, http, loginLimiter: new LoginLimiter(), revocations: new Revocations(), usedTickets: new UsedTickets(), linkCodes: new LinkCodes() };

  app.use((req, res, next) => {
    req.ctx = ctx;
    res.locals.nonce = crypto.randomBytes(16).toString('base64');
    next();
  });

  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", (_req, res) => `'nonce-${res.locals.nonce}'`],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        // shown inside the employee platform's tab; no other site may frame it
        frameAncestors: ["'self'", ...frameAncestors(process.env.FRAME_ANCESTORS)]
      }
    },
    xFrameOptions: false   // superseded by frame-ancestors above (it cannot name another site)
  }));
  // CRM uploads (masked sheets, see server/routes/crm.js) parse their own larger bodies.
  const json = express.json({ limit: '200kb' });
  app.use((req, res, next) => (req.path.startsWith('/api/crm/') || req.path === '/api/calls/import' ? next() : json(req, res, next)));
  // The browser reads Excel files with this library, so patient names never reach the server.
  app.get('/vendor/exceljs.min.js', (_req, res) => res.sendFile(require.resolve('exceljs/dist/exceljs.bare.min.js'), { maxAge: '7d' }));
  // Who-can-do-what may have been changed from the admin screen: re-read it every 30 seconds at most.
  app.use('/api', async (_req, _res, next) => { await refreshRolePerms(db); next(); });

  // Reports only an error code, never details, so it is safe to leave public.
  app.get('/api/health', async (_req, res) => {
    const problem = await dbProblem(db);
    res.status(problem ? 503 : 200).json({ ok: !problem, service: 'patient-experience', db: problem ? `error:${problem}` : 'ok', time: new Date().toISOString() });
  });
  // The client's name and the platform name, for the login page and messages (no secrets in it).
  app.get('/api/org', async (_req, res) => res.json({ ok: true, org: publicOrg(await loadOrg(db)) }));
  // A department's reply to a referral: public, the private link's token is the key.
  app.use('/api/referral', referralRoutes());
  app.use('/api/auth', authRoutes());
  app.use('/api/webhooks', webhookRoutes());
  app.use('/api/google', googleCallback());

  const signedIn = [authenticate, requirePasswordChanged, touch];
  // The open page pings this so the user shows as online while the page is open.
  app.get('/api/ping', signedIn, (_req, res) => res.json({ ok: true }));
  app.use('/api/lookups', signedIn, lookupRoutes());
  app.use('/api/experiences', signedIn, experienceRoutes());
  app.use('/api/complaints', signedIn, complaintRoutes());
  app.use('/api/kpis', signedIn, requirePerm('analytics'), kpiRoutes());
  app.use('/api/admin', signedIn, requirePerm('manageSetup'), adminRoutes());
  app.use('/api/calls', signedIn, requirePerm('calls'), callRoutes());
  app.use('/api/crm', signedIn, crmRoutes());
  app.use('/api/cases', signedIn, caseRoutes());
  app.use('/api/reviews', signedIn, reviewRoutes());
  app.use('/api/google', signedIn, requirePerm('manageSetup'), googleRoutes());
  app.use('/api/owner', signedIn, requireOwner, ownerRoutes());

  app.use('/api', (_req, _res, next) => next(new UserError('المسار غير موجود', 404)));

  app.use(express.static(PUBLIC_DIR, { index: false, maxAge: '1h' }));

  // The SPA shell is read once and given a fresh CSP nonce per response.
  const shell = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    res.set('Cache-Control', 'no-cache');
    res.type('html').send(shell.replaceAll('__CSP_NONCE__', res.locals.nonce));
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    let status = 500;
    let error = 'حدث خطأ غير متوقع';
    if (err && err.userMessage) {
      status = err.status || 400;
      error = err.message;
    } else if (err && err.type === 'entity.parse.failed') {
      status = 400; error = 'صيغة الطلب غير صالحة';
    } else if (err && err.type === 'entity.too.large') {
      status = 413; error = 'حجم الطلب كبير';
    } else {
      console.error(`[${req.method} ${req.originalUrl}]`, err && err.stack ? err.stack : err);
      // A table or column the code expects is missing: a migration in supabase/migrations was not run yet.
      if (err && /Could not find the .* in the schema cache|does not exist/i.test(err.message || '')) {
        status = 503; error = 'قاعدة البيانات تحتاج تحديثاً: شغّل ملفات الترحيل الجديدة في Supabase';
      }
    }
    res.status(status).json({ ok: false, error });
  });

  return app;
}

if (require.main === module) {
  require('dotenv').config({ quiet: true });
  const config = loadConfig();
  const db = createSupabase(config.supabaseUrl, config.supabaseKey);
  createApp({ db, config }).listen(config.port, () => {
    console.log(`patient-experience listening on :${config.port}`);
  });
  bootstrapAdmin(db).catch(e => console.error('admin bootstrap failed:', e.message))
    .then(() => bootstrapOwner(db, process.env.OWNER_USERNAME))
    .catch(e => console.error('owner bootstrap failed (run migration 019 first):', e.message))
    .then(() => require('./cases').settleRepliedGoogleCases(db))
    .then(n => { if (n) console.log(`[google] settled ${n} follow-up case(s) whose review already has a reply`); })
    .catch(e => console.error('google case settle failed:', e.message));
}

async function bootstrapOwner(db, name) {
  const { seedOwner } = require('./seed-admin');
  const r = await seedOwner(db, name);
  if (r.created) console.log(`[owner] created owner account "${r.username}" with temporary password: ${r.password} (must be changed at first login)`);
  else if (r.reason === 'invalid') console.error('[owner] OWNER_USERNAME must be 3-30 lowercase English letters, digits or . _ -');
  else if (r.reason === 'taken') console.error('[owner] OWNER_USERNAME is already used by a client account; choose another name');
}

/**
 * First boot only: when there are no users at all, create "admin" and log its temporary
 * password once (Render's free plan has no Shell to run seed-admin.js). It must be changed
 * on first login, and nothing happens once any user exists.
 */
async function bootstrapAdmin(db) {
  const { countOf } = require('./db');
  const { seedAdmin } = require('./seed-admin');
  if (await countOf(db.from('app_users').select('id', { count: 'exact', head: true }))) return;
  const r = await seedAdmin(db);
  if (r.created) console.log(`[first boot] created user "admin" with temporary password: ${r.password} (must be changed at first login)`);
}

module.exports = { createApp, loadConfig };

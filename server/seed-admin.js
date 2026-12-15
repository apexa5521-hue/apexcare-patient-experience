'use strict';

// One-off: creates the first "admin" account and prints its temporary password once.
// Usage (Render Shell or locally with .env): node server/seed-admin.js

require('dotenv').config({ quiet: true });
const { createSupabase, must, audit } = require('./db');
const { hashPassword, randomPassword } = require('./auth');

async function seedAdmin(db) {
  const existing = await must(db.from('app_users').select('id').eq('username', 'admin').maybeSingle());
  if (existing) return { created: false };
  const password = randomPassword(10);
  await must(db.from('app_users').insert({
    username: 'admin', name: 'مدير النظام', role: 'admin', branch: null,
    password_hash: await hashPassword(password), active: true, must_change: true
  }));
  await audit(db, 'system', 'seed_admin', 'admin');
  return { created: true, password };
}

if (require.main === module) {
  const db = createSupabase(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  seedAdmin(db).then(r => {
    if (!r.created) {
      console.log('حساب admin موجود مسبقاً — لم يتم إنشاء شيء.');
      return;
    }
    console.log('تم إنشاء حساب الإدارة.');
    console.log('  اسم المستخدم: admin');
    console.log(`  كلمة المرور المؤقتة: ${r.password}`);
    console.log('احفظها الآن — لن تظهر مرة أخرى، وسيُطلب تغييرها عند أول دخول.');
  }).catch(e => {
    console.error('فشل الإنشاء:', e.message);
    process.exit(1);
  });
}

/**
 * The platform owner's private account. It is created from the OWNER_USERNAME setting on the
 * server (Render → Environment), never from the admin page, so the client's admin never sees it
 * being made. Its temporary password goes to the server log only (the client has no access to
 * it) and must be changed at first login. An existing account with that name is left untouched.
 */
async function seedOwner(db, rawName) {
  const username = String(rawName || '').trim().toLowerCase();
  if (!username) return { created: false, reason: 'unset' };
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) return { created: false, reason: 'invalid' };
  const existing = await must(db.from('app_users').select('id,role').eq('username', username).maybeSingle());
  if (existing) return { created: false, reason: existing.role === 'owner' ? 'exists' : 'taken' };
  const password = randomPassword(12);
  await must(db.from('app_users').insert({
    username, name: 'مالك المنصة', role: 'owner', branch: null,
    password_hash: await hashPassword(password), active: true, must_change: true
  }));
  await audit(db, 'system', 'seed_owner', username);
  return { created: true, username, password };
}

module.exports = { seedAdmin, seedOwner };

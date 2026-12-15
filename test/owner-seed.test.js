'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFakeSupabase } = require('./fake-supabase');
const { seedOwner } = require('../server/seed-admin');

test('owner account is created only from the server setting, once, and never over a client account', async () => {
  const db = createFakeSupabase();
  assert.equal((await seedOwner(db, '')).reason, 'unset');
  assert.equal((await seedOwner(db, 'Bad Name!')).reason, 'invalid');

  const r = await seedOwner(db, ' Owner.One ');
  assert.equal(r.created, true);
  assert.equal(r.username, 'owner.one');
  assert.ok(r.password.length >= 12);
  const { data } = await db.from('app_users').select('*').eq('username', 'owner.one');
  assert.equal(data.length, 1);
  assert.equal(data[0].role, 'owner');
  assert.equal(data[0].must_change, true);
  assert.notEqual(data[0].password_hash, r.password);

  assert.equal((await seedOwner(db, 'owner.one')).reason, 'exists');
  await db.from('app_users').insert({ username: 'clientguy', name: 'x', role: 'admin', password_hash: 'h', active: true });
  assert.equal((await seedOwner(db, 'clientguy')).reason, 'taken');
  const { data: still } = await db.from('app_users').select('role').eq('username', 'clientguy');
  assert.equal(still[0].role, 'admin');
});

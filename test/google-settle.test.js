'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFakeSupabase } = require('./fake-supabase');
const C = require('../server/cases');

test('a Google case whose review was replied to (even on Google Maps itself) no longer needs a reply', async () => {
  const db = createFakeSupabase();
  await db.from('google_reviews').insert([
    { id: 'g1', location: 'l', branch: null, rating: 1, comment: 'سيء', reply: 'نعتذر', replied_at: '2026-12-01T10:00:00Z' },
    { id: 'g2', location: 'l', branch: null, rating: 2, comment: 'بطيء', reply: null },
    { id: 'g3', location: 'l', branch: null, rating: 1, comment: 'خطأ', reply: 'نتابع', replied_at: '2026-12-02T10:00:00Z' }
  ]);
  await C.openCases(db, ['g1', 'g2', 'g3'].map(id => ({ source: 'تقييم قوقل', source_id: id, summary: id, severity: 'عالية' })));
  const all = () => db._store.tables.cases;
  // g3 is in an incident review (referred to the department): it stays open for that review.
  all().find(c => c.source_id === 'g3').ovr_stage = 'referral';

  assert.equal(await C.settleRepliedGoogleCases(db), 2);
  const g = id => all().find(c => c.source_id === id);
  assert.equal(g('g1').status, 'مغلقة');
  assert.equal(g('g1').close_reason, 'تم الرد على قوقل');
  assert.equal(g('g1').first_response_at, '2026-12-01T10:00:00Z');
  assert.equal(g('g2').status, 'جديدة');
  assert.equal(g('g3').status, 'قيد المعالجة');
  assert.ok(g('g3').first_response_at);
  assert.equal(db._store.tables.google_reviews.find(r => r.id === 'g1').status, 'تمت المراجعة');
  // nothing left to settle on a second run
  assert.equal(await C.settleRepliedGoogleCases(db), 0);
});

'use strict';

// CRM patient export: column mapping, targeted visits → call list, file-opening quality, daily minimum per employee.

const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { startApp, experience } = require('./helpers');
const C = require('../server/crm');

const HEADERS = ['#', 'الإسم الأول', 'إسم العائلة', 'رقم الملف', 'رقم الهاتف', 'رقم الهاتف صحيح', 'رقم الهوية الوطنية', 'تاريخ الميلاد صحيح',
  'طبيب', 'الفرع', 'تم الإنشاء', 'تم الإنشاء بواسطة', 'آخر موعد Date', 'آخر موعد Status', 'آخر موعد Room'];
// Excel keeps dates without a time zone: written as UTC parts, read back as the same wall-clock time.
const at = (s) => new Date(`${s}:00Z`);
const ROWS = [
  // name ar, name en, file, phone, id, birth ok, doctor, branch, created, by, appt, status
  ['سارة محمد علي الحربي', 'Sara Mohammed Ali Alharbi', '1001', '0551000001', '1012345678', 'صحيح', 'د.عادل الحربي', 'عيادات ايبكس كير | بريدة', '2026-09-01 10:00', 'روان', '2026-09-21 10:30', 'مكتمل'],
  ['نورة سعد', 'Noura Saad', '1002', '0551000002', '12345', 'صحيح', 'د.عادل الحربي', 'عيادات ايبكس كير | بريدة', '2026-09-02 11:00', 'روان', '2026-09-21 11:00', 'مكتمل'],
  ['هند علي محمد السالم', 'Hind Ali Mohammed Alsalem', '1003', '0551000003', '2123456789', 'خطأ', 'عيادة البشرة', 'عيادات ايبكس كير | بريدة', '2026-09-03 12:00', 'عبير', '2026-09-21 18:00', 'مكتمل'],
  ['ريم خالد فهد العتيبي', 'Reem Khalid Fahad Alotaibi', '1004', '0551000004', '1098765432', 'صحيح', 'عيادة البشرة', 'عيادات ايبكس كير | عنيزة', '2026-09-04 13:00', 'عبير', '2026-09-21 19:00', 'مكتمل'],
  ['لمى عبدالله سعد القحطاني', 'Lama Abdullah Saad Alqahtani', '1005', '0551000005', '1011111111', 'صحيح', 'د.عادل الحربي', 'عيادات ايبكس كير | بريدة', '2026-09-05 14:00', 'عبير', '2026-09-21 20:00', 'محجوز'],
  ['منى سالم ناصر الدوسري', 'Mona Salem Nasser Aldosari', '1006', '0551000006', '1022222222', 'صحيح', 'د.عادل الحربي', 'عيادات ايبكس كير | بريدة', '2026-09-06 15:00', '', '2026-09-20 10:00', 'مكتمل']
];

async function xlsx(rows = ROWS) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('data');
  ws.addRow(HEADERS);
  rows.forEach((r, i) => ws.addRow([i + 1, r[0], r[1], r[2], r[3], 'صحيح', r[4], r[5], r[6], r[7], at(r[8]), r[9], at(r[10]), r[11], 'Clinic8']));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

let t, tok = {}, adel, skin;
// What the page sends: it reads the sheet, asks the server which columns to keep, then masks names and IDs.
async function payload(buf, fileName = 'export.xlsx') {
  const book = await C.readWorkbook(buf);
  const { map } = (await t.call('POST', '/api/crm/map', { token: tok.admin, body: { headers: book.headers } })).body;
  return { fileName, ...C.payloadFromBook(book, map) };
}
const send = async (token, path, buf, fileName) => {
  const r = await t.call('POST', path, { token, body: await payload(buf, fileName) });
  return { status: r.status, body: r.body };
};
// These tests use the «completed appointments of one day» option; the default (every file) has its own test.
const upload = (token, buf, date = '2026-09-21') => send(token, `/api/crm/upload?date=${date}&completed=1`, buf);

test.before(async () => {
  t = await startApp();
  adel = t.addDoctor({ name: 'Dr. Adel Al-Harbi', specialty: 'تقويم', branch: 'الكل' }); adel.name_ar = 'عادل الحربي';
  skin = t.addDoctor({ name: 'عيادة بشرة', specialty: 'جلدية', branch: 'الكل' }); skin.name_ar = 'عيادة بشرة';
  for (const [k, role] of [['admin', 'admin'], ['quality', 'quality'], ['qs', 'quality_specialist'], ['staff', 'staff']]) {
    t.addUser({ username: `u.${k}`, name: `اسم ${k}`, role });
    tok[k] = await t.login(`u.${k}`);
  }
});
test.after(() => t.close());

test('columns are found by header name, and a pinned header wins', () => {
  const map = C.mapColumns(HEADERS, {});
  assert.equal(HEADERS[map.fileNo], 'رقم الملف');
  assert.equal(HEADERS[map.phone], 'رقم الهاتف', 'not «رقم الهاتف صحيح»');
  assert.equal(HEADERS[map.createdAt], 'تم الإنشاء', 'not «تم الإنشاء بواسطة»');
  assert.equal(HEADERS[map.createdBy], 'تم الإنشاء بواسطة');
  assert.equal(HEADERS[C.mapColumns(HEADERS, { doctor: 'آخر موعد Room' }).doctor], 'آخر موعد Room');
});

test('ID and name rules match the v4 file checker', () => {
  assert.equal(C.validId('1012345678'), true);
  assert.equal(C.validId('101234567'), false, 'national ID needs 10 digits');
  assert.equal(C.validId('2123456789'), true);
  assert.equal(C.validId('٢١٢٣٤٥٦٧٨٩'), true, 'Arabic digits');
  assert.equal(C.validId('12a'), false);
  const map = C.mapColumns(HEADERS, {});
  const row = ['1', 'نورة سعد', 'Noura Saad', '1002', '0551', 'صحيح', '12345', 'لا', 'د', 'ب', '', '', '', '', ''];
  assert.deepEqual(C.rowErrors(row, map, C.DEFAULT_SETTINGS.rules), ['creator_empty', 'name_ar_short', 'name_en_short', 'id_invalid', 'birth_unchecked']);
  assert.deepEqual(C.rowErrors(row, map, { nameArQuad: false, nameEnQuad: false, idNumber: false, birthDateOk: false }), ['creator_empty'], 'rules can be switched off');
});

test('upload: targets completed visits of the day, suggests doctors, saves quality without names or IDs', async () => {
  assert.equal((await upload(tok.staff, await xlsx())).status, 403, 'reception cannot import');
  const r = await upload(tok.quality, await xlsx());
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.rows, 6);
  assert.equal(r.body.targets, 4, 'completed on 2026-09-21 only (not «محجوز», not another day)');
  assert.deepEqual(r.body.groups.map(g => [g.crm, g.count, g.doctorId]), [['د.عادل الحربي', 2, adel.id], ['عيادة البشرة', 2, skin.id]]);
  assert.ok(r.body.mapping.phone, 'phone column found');
  assert.ok(r.body.quality.runId);

  const stored = JSON.stringify(t.db._store.tables);
  for (const secret of ['سارة محمد علي الحربي', 'Noura Saad', '1012345678', '2123456789']) assert.equal(stored.includes(secret), false, `${secret} must not be stored`);

  const run = (await t.call('GET', `/api/crm/quality/runs/${r.body.quality.runId}`, { token: tok.quality })).body.run;
  assert.equal(run.total, 6);
  assert.equal(run.complete, 3);
  const rawan = run.staff.find(s => s.creator === 'روان');
  assert.deepEqual([rawan.total, rawan.complete, rawan.rate], [2, 1, 50]);
  assert.deepEqual(run.errors.find(e => e.fileNo === '1002').codes, ['name_ar_short', 'name_en_short', 'id_invalid']);
  assert.deepEqual(run.errors.find(e => e.fileNo === '1003').codes, ['birth_unchecked']);
  assert.equal(run.errors.find(e => e.fileNo === '1006').creator, 'غير محدد');
  assert.equal((await t.call('GET', '/api/crm/quality/runs', { token: tok.staff })).status, 403);
  assert.equal((await t.call('GET', '/api/crm/quality/runs', { token: tok.quality })).body.rows.length, 1);
});

test('build the list: random sample from the chosen doctors only, links remembered, branch from the file', async () => {
  const up = (await upload(tok.quality, await xlsx())).body;
  const r = await t.call('POST', '/api/crm/build-list', { token: tok.quality, body: { token: up.token, picks: [{ crm: 'عيادة البشرة', doctorId: skin.id }], count: 5 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.pool, r.body.picked, r.body.inserted], [2, 2, 2]);
  const q = t.db._store.tables.call_queue.filter(c => ['1003', '1004'].includes(c.file_no));
  assert.equal(q.length, 2);
  assert.ok(q.every(c => c.doctor_id === skin.id));
  assert.deepEqual(q.map(c => c.branch).sort(), ['بريدة', 'عنيزة']);
  assert.equal(t.db._store.tables.call_queue.some(c => c.file_no === '1001'), false, 'not picked');
  const again = await t.call('POST', '/api/crm/build-list', { token: tok.quality, body: { token: up.token, picks: [{ crm: 'عيادة البشرة', doctorId: skin.id }], count: 5 } });
  assert.equal(again.body.inserted, 0, 'no duplicates');
  const s = (await t.call('GET', '/api/crm/settings', { token: tok.quality })).body.settings;
  assert.equal(s.doctorMap['عيادة البشرة'], skin.id);
  assert.equal((await t.call('POST', '/api/crm/build-list', { token: tok.admin, body: { token: up.token, picks: [{ crm: 'x' }] } })).status, 410, 'an upload is only for whoever uploaded it');
  assert.equal((await t.call('POST', '/api/crm/build-list', { token: tok.quality, body: { token: 'nope', picks: [{ crm: 'x' }] } })).status, 410);
});

test('settings: only admins change them; values are kept within bounds', async () => {
  assert.equal((await t.call('PUT', '/api/crm/settings', { token: tok.qs, body: {} })).status, 403);
  const r = await t.call('PUT', '/api/crm/settings', { token: tok.quality, body: { dailyMinPerStaff: 2, listSize: 9999, completedStatuses: ['مكتمل', ' Completed '], rules: { idNumber: false }, columns: { doctor: 'آخر موعد Room', bogus: 'x' } } });
  assert.equal(r.status, 200);
  assert.equal(r.body.settings.dailyMinPerStaff, 2);
  assert.equal(r.body.settings.listSize, 40, 'out of range → default');
  assert.deepEqual(r.body.settings.completedStatuses, ['مكتمل', 'Completed']);
  assert.equal(r.body.settings.rules.idNumber, false);
  assert.deepEqual(r.body.settings.columns, { doctor: 'آخر موعد Room' });
  await t.call('PUT', '/api/crm/settings', { token: tok.quality, body: { dailyMinPerStaff: 2 } });
});

test('daily minimum per employee: progress, alert threshold and the today report', async () => {
  const doc = t.addDoctor({ name: 'Dr. Calls', branch: 'الكل' });
  let p = (await t.call('GET', '/api/calls/progress', { token: tok.staff })).body;
  assert.deepEqual([p.done, p.target, p.met], [0, 2, false]);
  for (let i = 0; i < 2; i++) {
    await t.call('POST', '/api/experiences', { token: tok.staff, body: experience(doc.id, { fileNo: `T-${i}`, channel: 'اتصال', visitDate: '2026-03-10' }) });
  }
  await t.call('POST', '/api/experiences', { token: tok.staff, body: experience(doc.id, { fileNo: 'T-in', channel: 'حضوري', visitDate: '2026-03-10' }) });
  p = (await t.call('GET', '/api/calls/progress', { token: tok.staff })).body;
  assert.deepEqual([p.done, p.met], [3, true], 'every experience she records counts (phone and in person)');

  assert.equal((await t.call('GET', '/api/kpis/today', { token: tok.staff })).status, 403);
  const today = (await t.call('GET', '/api/kpis/today', { token: tok.quality })).body;
  const me = today.staff.find(s => s.username === 'u.staff');
  assert.deepEqual([me.done, me.target, me.met, me.pct], [3, 2, true, 100]);
  assert.equal(today.totals.staffMet >= 1, true);
  assert.equal(today.staff.some(s => s.username === 'u.admin'), false, 'system admin is not a caller');
});

test('assignment: the list is split between the chosen employees; each sees hers and the unassigned; choices are remembered', async () => {
  const a = t.addUser({ username: 'u.rawan', name: 'روان', role: 'staff' }), b = t.addUser({ username: 'u.abeer', name: 'عبير', role: 'staff' });
  const [ta, tb] = [await t.login('u.rawan'), await t.login('u.abeer')];
  const rows = Array.from({ length: 6 }, (_, i) => ['هند علي محمد السالم', 'Hind Ali Mohammed Alsalem', `20${i}`, `05520000${i}0`, '1012345678', 'صحيح', 'د.عادل الحربي', 'عيادات ايبكس كير | بريدة', '2026-09-01 10:00', 'روان', '2026-09-22 10:30', 'مكتمل']);
  const up = (await upload(tok.quality, await xlsx(rows), '2026-09-22')).body;
  assert.ok(up.callers.some(c => c.id === a.id) && up.callers.some(c => c.id === b.id), 'employees to choose from');
  assert.equal((await t.call('POST', '/api/crm/build-list', { token: tok.quality, body: { token: up.token, picks: [{ crm: 'د.عادل الحربي', doctorId: adel.id }], count: 6, assignees: [a.id, 'x'] } })).status, 200, 'non-ids are ignored');
  t.db._store.tables.call_queue = t.db._store.tables.call_queue.filter(c => !String(c.file_no).startsWith('20'));
  const bad = await t.call('POST', '/api/crm/build-list', { token: tok.quality, body: { token: up.token, picks: [{ crm: 'د.عادل الحربي', doctorId: adel.id }], count: 6, assignees: [adel.id] } });
  assert.equal(bad.status, 400, 'only employees with the call list');
  const r = await t.call('POST', '/api/crm/build-list', { token: tok.quality, body: { token: up.token, picks: [{ crm: 'د.عادل الحربي', doctorId: adel.id }], count: 6, assignees: [a.id, b.id] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.perAssignee[a.id], r.body.perAssignee[b.id]], [3, 3], 'split evenly');

  const mineA = (await t.call('GET', '/api/calls', { token: ta })).body;
  assert.ok(mineA.rows.filter(x => String(x.fileNo).startsWith('20')).every(x => x.assignedTo === a.id));
  assert.equal(mineA.rows.filter(x => String(x.fileNo).startsWith('20')).length, 3);
  assert.ok(mineA.rows.some(x => x.assignedTo === null), 'unassigned visits stay visible to everyone');
  assert.deepEqual(mineA.callers, [], 'employees do not get the list of colleagues');
  const all = (await t.call('GET', '/api/calls', { token: tok.quality })).body;
  assert.equal(all.rows.filter(x => String(x.fileNo).startsWith('20')).length, 6, 'managers see every assignment');
  assert.equal((await t.call('GET', `/api/calls?assignee=${b.id}`, { token: tok.quality })).body.rows.every(x => x.assignedTo === b.id), true);

  // Reassign one of Rawan's to Abeer; employees cannot reassign.
  const one = mineA.rows.find(x => String(x.fileNo).startsWith('20'));
  assert.equal((await t.call('POST', `/api/calls/${one.id}/assign`, { token: ta, body: { userId: b.id } })).status, 403);
  assert.equal((await t.call('POST', `/api/calls/${one.id}/assign`, { token: tok.quality, body: { userId: adel.id } })).status, 400);
  assert.equal((await t.call('POST', `/api/calls/${one.id}/assign`, { token: tok.quality, body: { userId: b.id } })).status, 200);
  assert.equal((await t.call('GET', '/api/calls', { token: tb })).body.rows.filter(x => String(x.fileNo).startsWith('20')).length, 4);

  const s = (await t.call('GET', '/api/crm/settings', { token: tok.quality })).body.settings;
  assert.deepEqual(s.lastPicks, ['د.عادل الحربي']);
  assert.deepEqual(s.lastAssignees, [a.id, b.id]);
  assert.equal(s.listSize, 6, 'the last count becomes the default');
  const next = (await upload(tok.quality, await xlsx(rows), '2026-09-22')).body;
  assert.deepEqual(next.lastAssignees, [a.id, b.id]);
  assert.equal(next.alreadyInList, 6, 'files already in the call list are not offered again');
  assert.equal(next.targets, 0);

  const today = (await t.call('GET', '/api/kpis/today', { token: tok.quality })).body;
  assert.equal(today.staff.find(x => x.id === b.id).assignedOpen, 4);
});

test('file-quality tab upload: quality only, no call list, open to quality roles', async () => {
  const buf = await xlsx();
  const before = t.db._store.tables.crm_quality_runs.length;
  const forQ = (token) => send(token, '/api/crm/upload?for=quality', buf, 'q.xlsx');
  const qs = await forQ(tok.quality);
  assert.equal(qs.status, 200, JSON.stringify(qs.body));
  assert.ok(qs.body.quality && qs.body.quality.runId);
  assert.equal(qs.body.targets, 0);
  assert.deepEqual(qs.body.groups, []);
  assert.deepEqual(qs.body.callers, []);
  assert.equal(t.db._store.tables.crm_quality_runs.length, before + 1);
  const runs = await t.call('GET', '/api/crm/quality/runs', { token: tok.quality });
  assert.equal(runs.body.rows[0].id, qs.body.quality.runId);
  // an admin uploading from the quality tab also gets no call list
  const ad = await forQ(tok.admin);
  assert.equal(ad.body.targets, 0);
  // employees without the tab cannot upload
  assert.equal((await forQ(tok.staff)).status, 403);
});

test('file quality from several files: one report for the period, a file seen twice counted once', async () => {
  const part = (token, buf, name, q = '') => send(token, `/api/crm/quality/part${q}`, buf, name);
  // file 1: rows 1-3; file 2: rows 3-6 (row 3 = file 1003 appears in both)
  const a = await part(tok.quality, await xlsx(ROWS.slice(0, 3)), 'سبتمبر-1.xlsx');
  assert.equal(a.status, 200, JSON.stringify(a.body));
  const b = await part(tok.quality, await xlsx(ROWS.slice(2)), 'سبتمبر-2.xlsx', `?token=${a.body.token}`);
  assert.equal(b.body.token, a.body.token);
  assert.equal(b.body.files, 2);
  // someone else cannot finish this batch
  assert.equal((await t.call('POST', '/api/crm/quality/finish', { token: tok.admin, body: { token: a.body.token } })).status, 400);
  const fin = await t.call('POST', '/api/crm/quality/finish', { token: tok.quality, body: { token: a.body.token } });
  assert.equal(fin.status, 200, JSON.stringify(fin.body));
  assert.equal(fin.body.quality.total, 6, 'six distinct patient files');
  assert.equal(fin.body.quality.files, 2);
  assert.equal(fin.body.quality.duplicates, 1);
  const run = (await t.call('GET', `/api/crm/quality/runs/${fin.body.quality.runId}`, { token: tok.quality })).body.run;
  assert.match(run.file_name, /2 ملفات/);
  assert.equal(run.total, 6);
  assert.equal(run.staff.reduce((s, c) => s + c.total, 0), 6);
  assert.ok(!JSON.stringify(run).includes('سارة'), 'no patient names stored');
  assert.ok(!JSON.stringify(run).includes('1012345678'), 'no ID numbers stored');
  // the batch is used up
  assert.equal((await t.call('POST', '/api/crm/quality/finish', { token: tok.quality, body: { token: a.body.token } })).status, 400);
  assert.equal((await part(tok.staff, await xlsx(), 'x.xlsx')).status, 403);
});

test('names and ID numbers never reach the server: only masked columns are accepted', async () => {
  const p = await payload(await xlsx());
  // the page sends only the mapped columns; first/family name and ID become masks
  const iAr = p.keys.indexOf('nameAr'), iId = p.keys.indexOf('idNumber');
  assert.ok(iAr >= 0 && iId >= 0);
  assert.ok(p.rows.every(r => /^(•( •){0,7})?$/.test(r[iAr])));
  assert.ok(p.rows.every(r => ['', '0', '1000000000'].includes(r[iId])));
  assert.equal(JSON.stringify(p).includes('سارة'), false);
  assert.equal(JSON.stringify(p).includes('1012345678'), false);
  // a request carrying a real name or ID is refused
  const withName = JSON.parse(JSON.stringify(p)); withName.rows[0][iAr] = 'سارة محمد علي الحربي';
  const r1 = await t.call('POST', '/api/crm/upload?for=quality', { token: tok.quality, body: withName });
  assert.equal(r1.status, 400); assert.match(r1.body.error, /أسماء/);
  const withId = JSON.parse(JSON.stringify(p)); withId.rows[0][iId] = '1012345678';
  const r2 = await t.call('POST', '/api/crm/quality/part', { token: tok.quality, body: withId });
  assert.equal(r2.status, 400); assert.match(r2.body.error, /هوية/);
  // unknown columns are refused too
  const extra = JSON.parse(JSON.stringify(p)); extra.keys.push('patientName'); extra.rows.forEach(r => r.push('x'));
  assert.equal((await t.call('POST', '/api/crm/upload?for=quality', { token: tok.quality, body: extra })).status, 400);
  assert.equal((await t.call('POST', '/api/crm/map', { token: tok.staff, body: { headers: ['a'] } })).status, 403);
});

test('targeted plan: each employee gets her own number of a department, earliest first; that is her target for the day', async () => {
  const a = t.addUser({ username: 'u.nouf', name: 'نوف', role: 'staff' }), b = t.addUser({ username: 'u.reem', name: 'ريم', role: 'staff' });
  const [ta, tb] = [await t.login('u.nouf'), await t.login('u.reem')];
  const rows = Array.from({ length: 8 }, (_, i) => ['هند علي محمد السالم', 'Hind Ali Mohammed Alsalem', `40${i}`, `05530000${i}0`, '1012345678', 'صحيح', 'د.عادل الحربي', 'عيادات ايبكس كير | بريدة', '2026-09-01 10:00', 'روان', `2026-09-23 1${i}:00`, 'مكتمل']);
  const up = (await upload(tok.quality, await xlsx(rows), '2026-09-23')).body;
  const pick = [{ crm: 'د.عادل الحربي', doctorId: adel.id }];
  assert.equal((await t.call('POST', '/api/crm/build-list', { token: tok.quality, body: { token: up.token, picks: pick, plan: [{ userId: a.id, count: 0 }] } })).status, 400, 'a plan needs numbers');
  assert.equal((await t.call('POST', '/api/crm/build-list', { token: tok.quality, body: { token: up.token, picks: pick, plan: [{ userId: a.id, count: 1 }, { userId: a.id, count: 2 }] } })).status, 400, 'once each');
  const r = await t.call('POST', '/api/crm/build-list', { token: tok.quality, body: {
    token: up.token, picks: pick, plan: [{ userId: a.id, count: 3 }, { userId: b.id, count: 2 }], surveyType: 'حضوري', department: 'تقويم' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.perAssignee[a.id], r.body.perAssignee[b.id]], [3, 2]);
  const mine = t.db._store.tables.call_queue.filter(c => String(c.file_no).startsWith('40'));
  assert.equal(mine.length, 5);
  assert.deepEqual(mine.map(c => c.file_no).sort(), ['400', '401', '402', '403', '404'], 'targeted: the earliest appointments, not random');
  assert.ok(mine.every(c => c.survey_type === 'حضوري' && c.department === 'تقويم' && c.target_date));

  let p = (await t.call('GET', '/api/calls/progress', { token: ta })).body;
  assert.deepEqual([p.assigned, p.target, p.done, p.met], [true, 3, 0, false]);
  assert.deepEqual(p.departments, ['تقويم']); assert.deepEqual(p.surveyTypes, ['حضوري']);
  const list = (await t.call('GET', '/api/calls', { token: ta })).body.rows.filter(x => String(x.fileNo).startsWith('40'));
  assert.ok(list.every(x => x.surveyType === 'حضوري' && x.department === 'تقويم'));
  // close them: one survey (recorded as in person), one refused, one wrong number
  const [c1, c2, c3] = list;
  const sv = await t.call('POST', '/api/experiences', { token: ta, body: experience(adel.id, { fileNo: c1.fileNo, callId: c1.id, branch: 'بريدة' }) });
  assert.equal(sv.status, 201, JSON.stringify(sv.body));
  assert.equal(t.db._store.tables.experiences.find(e => e.id === sv.body.id).channel, 'حضوري', 'the visit type decides the channel');
  await t.call('PATCH', `/api/calls/${c2.id}`, { token: ta, body: { status: 'رفض' } });
  await t.call('PATCH', `/api/calls/${c3.id}`, { token: ta, body: { status: 'رقم خاطئ' } });
  p = (await t.call('GET', '/api/calls/progress', { token: ta })).body;
  assert.deepEqual([p.target, p.done, p.met], [3, 3, true]);
  const today = (await t.call('GET', '/api/kpis/today', { token: tok.quality })).body;
  const ra = today.staff.find(x => x.id === a.id), rb = today.staff.find(x => x.id === b.id);
  assert.deepEqual([ra.assignedToday, ra.closedToday, ra.target, ra.met], [3, 3, 3, true]);
  assert.deepEqual([rb.assignedToday, rb.closedToday, rb.target, rb.met, rb.departments], [2, 0, 2, false, ['تقويم']]);
  void tb;
});

test('undo: an import can lose its assignment or be deleted; surveyed visits stay; single visits can be removed', async () => {
  const a = t.addUser({ username: 'u.undo', name: 'تجربة', role: 'staff' });
  const ta = await t.login('u.undo');
  const rows = Array.from({ length: 4 }, (_, i) => ['هند علي محمد السالم', 'Hind Ali Mohammed Alsalem', `90${i}`, `05540000${i}0`, '1012345678', 'صحيح', 'د.عادل الحربي', 'عيادات ايبكس كير | بريدة', '2026-09-01 10:00', 'روان', `2026-09-24 1${i}:00`, 'مكتمل']);
  const up = (await upload(tok.quality, await xlsx(rows), '2026-09-24')).body;
  const built = await t.call('POST', '/api/crm/build-list', { token: tok.quality, body: { token: up.token, picks: [{ crm: 'د.عادل الحربي', doctorId: adel.id }], plan: [{ userId: a.id, count: 4 }] } });
  assert.equal(built.status, 200, JSON.stringify(built.body));
  let list = (await t.call('GET', '/api/calls/batches', { token: tok.quality })).body.batches;
  const b = list[0];
  assert.deepEqual([b.source, b.total, b.open, b.assigned], ['CRM', 4, 4, 4]);
  assert.equal((await t.call('GET', '/api/calls/batches', { token: ta })).status, 403, 'employees cannot undo');
  assert.equal((await t.call('GET', '/api/calls/progress', { token: ta })).body.target, 4);

  // cancel the assignment: back to anyone, no target any more
  const un = await t.call('POST', `/api/calls/batches/${b.id}/unassign`, { token: tok.quality });
  assert.equal(un.body.updated, 4);
  assert.equal((await t.call('GET', '/api/calls/progress', { token: ta })).body.assigned, false);

  // survey one, then delete the import: the surveyed one stays
  const one = t.db._store.tables.call_queue.find(c => c.batch_id === b.id);
  const sv = await t.call('POST', '/api/experiences', { token: ta, body: experience(adel.id, { fileNo: one.file_no, callId: one.id, branch: 'بريدة' }) });
  assert.equal(sv.status, 201, JSON.stringify(sv.body));
  assert.equal((await t.call('DELETE', `/api/calls/${one.id}`, { token: tok.quality })).status, 400, 'a surveyed visit is not deleted');
  const del = await t.call('DELETE', `/api/calls/batches/${b.id}`, { token: tok.quality });
  assert.deepEqual([del.body.deleted, del.body.kept], [3, 1]);
  assert.equal(t.db._store.tables.call_queue.filter(c => c.batch_id === b.id).length, 1);
  assert.ok(t.db._store.tables.experiences.some(e => e.id === sv.body.id), 'the experience stays in the log');

  // an Excel/paste import is an import too; a single visit can be removed
  const imp = await t.call('POST', '/api/calls/import', { token: tok.quality, body: { rows: [{ fileNo: 'UN-1', phone: '0551000099', visitDate: '2026-09-24', visitTime: '10:00' }] } });
  assert.equal(imp.body.inserted, 1);
  list = (await t.call('GET', '/api/calls/batches', { token: tok.quality })).body.batches;
  assert.equal(list[0].source, 'استيراد');
  const v = t.db._store.tables.call_queue.find(c => c.file_no === 'UN-1');
  assert.equal((await t.call('DELETE', `/api/calls/${v.id}`, { token: ta })).status, 403);
  assert.equal((await t.call('DELETE', `/api/calls/${v.id}`, { token: tok.quality })).status, 200);
  assert.equal(t.db._store.tables.call_queue.some(c => c.file_no === 'UN-1'), false);
  const delB = await t.call('DELETE', `/api/calls/batches/${list[0].id}`, { token: tok.quality });
  assert.deepEqual([delB.body.deleted, delB.body.kept], [0, 0]);
  assert.equal(t.db._store.tables.call_batches.some(x => x.id === list[0].id), false, 'an empty import is removed');
});

test('only the operations manager, quality manager and admin import, export and undo; the quality specialist only views', async () => {
  const p = await payload(await xlsx());
  assert.equal((await t.call('POST', '/api/crm/upload?for=quality', { token: tok.qs, body: p })).status, 403);
  assert.equal((await t.call('POST', '/api/crm/map', { token: tok.qs, body: { headers: ['a'] } })).status, 403);
  assert.equal((await t.call('GET', '/api/calls/batches', { token: tok.qs })).status, 403);
  assert.equal((await t.call('GET', '/api/crm/quality/runs', { token: tok.qs })).status, 200, 'she still sees the reports');
  const me = (await t.call('GET', '/api/auth/me', { token: tok.quality })).body.user;
  for (const k of ['importCalls', 'exportData', 'deleteData']) assert.ok(me.perms.includes(k), k);
});

test('call list upload (default): every file once, none already in the list, phone optional, no quality report', async () => {
  const a = t.addUser({ username: 'u.simple', name: 'بسيطة', role: 'staff' }), b = t.addUser({ username: 'u.simple2', name: 'بسيطة٢', role: 'staff' });
  const runsBefore = t.db._store.tables.crm_quality_runs.length;
  // 12 rows, file 5001 twice, some without a mobile, no completed filter
  const rows = Array.from({ length: 12 }, (_, i) => ['هند علي محمد السالم', 'Hind Ali Mohammed Alsalem', `50${String(Math.min(i, 10)).padStart(2, '0')}`,
    i % 3 ? `05560000${String(i).padStart(2, '0')}` : '', '1012345678', 'صحيح', 'د.عادل الحربي', 'عيادات ايبكس كير | بريدة', '2026-09-01 10:00', 'روان', '', 'محجوز']);
  const r = await send(tok.quality, '/api/crm/upload?for=calls', await xlsx(rows));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.targets, 11, 'eleven distinct file numbers');
  assert.equal(r.body.quality, null, 'no quality report from the call list');
  assert.equal(t.db._store.tables.crm_quality_runs.length, runsBefore);
  // 4 each, no doctor choice needed
  const built = await t.call('POST', '/api/crm/build-list', { token: tok.quality, body: { token: r.body.token, plan: [{ userId: a.id, count: 4 }, { userId: b.id, count: 4 }] } });
  assert.equal(built.status, 200, JSON.stringify(built.body));
  assert.equal(built.body.inserted, 8);
  const mine = t.db._store.tables.call_queue.filter(c => /^50\d\d$/.test(c.file_no));
  assert.equal(new Set(mine.map(c => c.file_no)).size, 8, 'no file twice');
  assert.ok(mine.some(c => c.phone === null), 'a file without a mobile is kept: staff look it up in CRM');
  // uploading the same sheet again offers only the 3 not yet in the list
  const again = await send(tok.quality, '/api/crm/upload?for=calls', await xlsx(rows));
  assert.deepEqual([again.body.targets, again.body.alreadyInList], [3, 8]);
  // outcomes: «مغلق» is accepted; every outcome counts toward the target, «تم» is answered
  const ta = await t.login('u.simple');
  const list = (await t.call('GET', '/api/calls', { token: ta })).body.rows.filter(x => /^50\d\d$/.test(x.fileNo));
  assert.equal(list.length, 4);
  await t.call('PATCH', `/api/calls/${list[0].id}`, { token: ta, body: { status: 'مغلق' } });
  await t.call('PATCH', `/api/calls/${list[1].id}`, { token: ta, body: { status: 'لم يرد' } });
  const sv = await t.call('POST', '/api/experiences', { token: ta, body: experience(adel.id, { fileNo: list[2].fileNo, phone: '', callId: list[2].id, branch: 'بريدة' }) });
  assert.equal(sv.status, 201, JSON.stringify(sv.body));
  const p = (await t.call('GET', '/api/calls/progress', { token: ta })).body;
  assert.deepEqual([p.target, p.done, p.answered, p.noAnswer, p.met], [4, 3, 1, 2, false]);
});

test('appointment status: counts per status in the file; only the ticked statuses are assigned', async () => {
  const a = t.addUser({ username: 'u.status', name: 'حالات', role: 'staff' });
  // a clinic export with its own headers: the status is column F «حالة الموعد»
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('d');
  ws.addRow(['#', 'اسم المريض', 'رقم الملف', 'رقم الجوال', 'الطبيب', 'حالة الموعد']);
  const st = ['مكتمل', 'مكتمل', 'ملغي', 'مكتمل', 'محجوز', 'ملغي'];
  st.forEach((s, i) => ws.addRow([i + 1, 'سارة محمد علي الحربي', `70${i}`, `05570000${i}0`, 'د.عادل الحربي', s]));
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  const r = await send(tok.quality, '/api/crm/upload?for=calls', buf);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.statusCounts, [{ value: 'مكتمل', count: 3 }, { value: 'ملغي', count: 2 }, { value: 'محجوز', count: 1 }]);
  const built = await t.call('POST', '/api/crm/build-list', { token: tok.quality, body: { token: r.body.token, statuses: ['مكتمل'], plan: [{ userId: a.id, count: 10 }] } });
  assert.equal(built.status, 200, JSON.stringify(built.body));
  assert.equal(built.body.inserted, 3, 'only the completed ones');
  const got = t.db._store.tables.call_queue.filter(c => /^70\d$/.test(c.file_no)).map(c => c.file_no).sort();
  assert.deepEqual(got, ['700', '701', '703']);
});

test('an employee tied to a branch sees every file assigned to her, even files with no branch', async () => {
  const a = t.addUser({ username: 'u.branchy', name: 'فرعية', role: 'case_officer', branch: 'عنيزة' });
  const ta = await t.login('u.branchy');
  const rows = Array.from({ length: 3 }, (_, i) => ['هند علي محمد السالم', 'Hind Ali Mohammed Alsalem', `60${i}`, '', '1012345678', 'صحيح', 'د.عادل الحربي', '', '2026-09-01 10:00', 'روان', '', 'مكتمل']);
  const r = await send(tok.quality, '/api/crm/upload?for=calls', await xlsx(rows));
  const built = await t.call('POST', '/api/crm/build-list', { token: tok.quality, body: { token: r.body.token, plan: [{ userId: a.id, count: 3 }] } });
  assert.equal(built.body.inserted, 3, JSON.stringify(built.body));
  const mine = (await t.call('GET', '/api/calls', { token: ta })).body.rows.filter(x => /^60\d$/.test(x.fileNo));
  assert.equal(mine.length, 3, 'assigned files show although they have no branch');
  // the import log says who got how many
  const b = (await t.call('GET', '/api/calls/batches', { token: tok.quality })).body.batches[0];
  assert.deepEqual(b.perAssignee, [{ name: 'فرعية', count: 3 }]);
});

test('default targets: per role, per employee (wins), else the daily minimum; offered when assigning', async () => {
  const a = t.addUser({ username: 'u.t1', name: 'تارقت١', role: 'staff' }), b = t.addUser({ username: 'u.t2', name: 'تارقت٢', role: 'quality_specialist' });
  const c = t.addUser({ username: 'u.t3', name: 'تارقت٣', role: 'case_officer' });
  const r = await t.call('PUT', '/api/crm/settings', { token: tok.quality, body: { dailyMinPerStaff: 5, targets: { roles: { staff: 40, quality_specialist: 20 }, users: { [c.id]: 10, bogus: 3 } } } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.settings.targets, { roles: { staff: 40, quality_specialist: 20 }, users: { [c.id]: 10 } });
  const p = async (u) => (await t.call('GET', '/api/calls/progress', { token: await t.login(u) })).body.target;
  assert.deepEqual([await p('u.t1'), await p('u.t2'), await p('u.t3')], [40, 20, 10]);
  const up = (await upload(tok.quality, await xlsx())).body;
  const cs = Object.fromEntries(up.callers.map(x => [x.id, x.target]));
  assert.deepEqual([cs[a.id], cs[b.id], cs[c.id]], [40, 20, 10], 'the assignment window is pre-filled with each target');
  const s = (await t.call('GET', '/api/crm/settings', { token: tok.quality })).body;
  assert.ok(s.people.some(x => x.id === c.id), 'employees listed for per-employee targets');
  await t.call('PUT', '/api/crm/settings', { token: tok.quality, body: { dailyMinPerStaff: 2 } });
});

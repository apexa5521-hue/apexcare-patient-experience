'use strict';

// Browser test (Playwright): login → change password → record a full experience →
// it appears in the log → it appears in the KPIs. Runs on phone (390px) and desktop (1280px)
// against the in-memory fake database and saves screenshots to test-artifacts/.
// Usage: node test/e2e.js

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { chromium } = require('playwright');
const { createApp } = require('../server/index');
const { createFakeSupabase } = require('./fake-supabase');
const { CONFIG } = require('./helpers');

const OUT = path.join(__dirname, '..', 'test-artifacts');

function seed(db) {
  const t = db._store.tables;
  t.app_users.push({
    id: crypto.randomUUID(), username: 'admin', name: 'مدير النظام', role: 'admin', branch: null,
    password_hash: bcrypt.hashSync('Temp-Pass-1', 4), active: true, must_change: true, created_at: new Date().toISOString(), last_login: null
  });
  const docs = [['د. سارة العتيبي', 'أسنان', 'بريدة'], ['د. خالد الحربي', 'جلدية', 'الكل'], ['د. منى السالم', 'أسنان', 'عنيزة']]
    .map(([name, specialty, branch]) => ({ id: crypto.randomUUID(), name, specialty, branch, active: true }));
  t.doctors.push(...docs);
  const staff = { id: crypto.randomUUID(), username: 'seed', name: 'seed', role: 'staff', branch: null, password_hash: 'x', active: true, must_change: false, created_at: new Date().toISOString(), last_login: null };
  t.app_users.push(staff);
  const mk = (username, name, role, branch = null) => ({ id: crypto.randomUUID(), username, name, role, branch,
    password_hash: bcrypt.hashSync('Role-Pass-1', 4), active: true, must_change: false, created_at: new Date().toISOString(), last_login: null });
  t.app_users.push(mk('officer', 'نورة المتابعة', 'case_officer'), mk('ceo', 'المدير التنفيذي', 'executive'), mk('bm.b', 'مدير بريدة', 'branch_manager', 'بريدة'), mk('owner', 'مالك المنصة', 'owner'));
  // A low Google review with its follow-up case (answered publicly, no phone).
  const gAt = new Date(Date.now() - 2 * 86400000).toISOString();
  t.google_reviews.push({ id: 'g-low', location: 'accounts/1/locations/1', branch: 'بريدة', rating: 1, comment: 'انتظرت ساعة كاملة والاستقبال ما ردوا على الجوال',
    created_at: gAt, status: 'جديد', fetched_at: gAt });
  t.cases.push({ id: crypto.randomUUID(), created_at: gAt, updated_at: gAt, source: 'تقييم قوقل', source_id: 'g-low', branch: 'بريدة', severity: 'عالية',
    status: 'جديدة', summary: 'انتظرت ساعة كاملة والاستقبال ما ردوا على الجوال', due_at: new Date(Date.now() + 86400000).toISOString(), sentinel: false, reportable: false });
  // Some history so the KPI charts have shape.
  const sentiments = ['إيجابية', 'إيجابية', 'إيجابية', 'محايدة', 'سلبية'];
  const cats = ['وقت الانتظار', 'تأخر الموعد', 'أسلوب التعامل', 'التكلفة والأسعار'];
  let r = 7;
  const rnd = () => (r = (r * 9301 + 49297) % 233280) / 233280;
  for (let i = 0; i < 160; i++) {
    const d = docs[Math.floor(rnd() * docs.length)];
    const s = sentiments[Math.floor(rnd() * sentiments.length)];
    const daysAgo = Math.floor(rnd() * 200) + 1;
    const at = new Date(Date.now() - daysAgo * 86400000);
    at.setUTCHours(5 + Math.floor(rnd() * 15), Math.floor(rnd() * 60));
    const branch = d.branch === 'الكل' ? (rnd() > 0.5 ? 'بريدة' : 'عنيزة') : d.branch;
    t.experiences.push({
      id: crypto.randomUUID(), created_at: at.toISOString(), visit_at: at.toISOString(),
      visit_time_local: null, file_no: `H-${1000 + i}`, phone: null, doctor_id: d.id, branch, specialty: d.specialty,
      visit_type: ['كشف', 'إجراء', 'كشف وإجراء'][i % 3], sentiment: s,
      category: s === 'سلبية' ? cats[i % cats.length] : null, severity: s === 'سلبية' ? ['بسيطة', 'متوسطة', 'عالية'][i % 3] : null,
      follow_up: s === 'سلبية' ? 'جديدة' : null,
      booking_rating: s === 'سلبية' ? 2 + (i % 3) : 4 + (i % 2), reception_rating: s === 'سلبية' ? 1 + (i % 3) : 3 + (i % 3),
      plan_explained: ['نعم', 'نعم', 'جزئياً', 'لا'][i % 4], doctor_rating: s === 'سلبية' ? 2 + (i % 2) : 4 + (i % 2),
      general_note: null, created_by: staff.id
    });
  }
  for (let i = 0; i < 24; i++) {
    const lo = i % 6 === 0;
    t.service_ratings.push({ id: crypto.randomUUID(), created_at: new Date(Date.now() - (i + 1) * 3 * 86400000).toISOString(), source_key: `seed:${i}`,
      branch: i % 2 ? 'بريدة' : 'عنيزة', visit_at: null, q_booking: 5 - (i % 2), q_reception: lo ? 2 : 4 + (i % 2), q_waiting: lo ? 1 : 3 + (i % 3),
      q_explanation: 5, q_care: lo ? 2 : 4, q_recommend: lo ? 2 : 5 - (i % 2), q_overall: lo ? 1 : 5 - (i % 3), comment: null });
  }
  for (const e of t.experiences) e.visit_time_local = db._schema.experiences.compute(e).visit_time_local;
  t.complaints.push({
    id: crypto.randomUUID(), created_at: new Date(Date.now() - 6 * 86400000).toISOString(), file_no: 'C-9', phone: '0551231234',
    doctor_id: docs[0].id, doctor_name_raw: null, branch: 'بريدة', category: 'التكلفة والأسعار', severity: 'عالية', status: 'جديدة',
    description: 'تفاوت في السعر بين التقدير والفاتورة', source: 'شيت الشكاوى', source_key: 'x:1', assigned_to: null, resolution: null, closed_at: null, updated_by: 'sheet'
  });
}

async function run() {
  fs.mkdirSync(OUT, { recursive: true });
  const db = createFakeSupabase();
  seed(db);
  const app = createApp({ db, config: CONFIG });
  const server = await new Promise(res => { const s = app.listen(0, () => res(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  const failures = [];

  for (const vp of [{ name: 'mobile', width: 390, height: 844 }, { name: 'desktop', width: 1280, height: 900 }]) {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, locale: 'ar-SA', timezoneId: 'Asia/Riyadh' });
    const page = await ctx.newPage();
    const problems = [];
    page.on('console', m => { if (m.type() === 'error' && !/fonts\.(googleapis|gstatic)/.test(m.text())) problems.push(m.text()); });
    page.on('pageerror', e => problems.push(e.message));
    const shot = async n => page.screenshot({ path: path.join(OUT, `${vp.name}-${n}.png`), fullPage: true });
    const noHScrollOn = async (pg, where) => {
      const over = await pg.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(over <= 0, `${vp.name} ${where}: horizontal page scroll of ${over}px`);
    };
    const noHScroll = async where => {
      const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(over <= 0, `${vp.name} ${where}: horizontal page scroll of ${over}px`);
    };

    try {
      await page.goto(base);
      await shot('01-login');
      await noHScroll('login');
      const pw = vp.name === 'mobile' ? 'Temp-Pass-1' : 'New-Pass-123';
      await page.fill('#lgUser', 'admin');
      await page.fill('#lgPass', pw);
      await page.click('#loginForm button[type=submit]');

      if (vp.name === 'mobile') {
        await page.waitForSelector('#pwForm');
        await shot('02-change-password');
        await page.fill('#pwOld', 'Temp-Pass-1');
        await page.fill('#pwNew', 'New-Pass-123');
        await page.click('#pwForm button[type=submit]');
      }
      await page.waitForSelector('#exForm #exDoctor option:nth-child(2)', { state: 'attached' });
      await page.waitForSelector('#modal.hidden', { state: 'attached' });

      // Submitting empty shows inline errors, not a crash.
      await page.click('#exSave');
      await page.waitForSelector('.field.invalid');
      const errCount = await page.locator('.field.invalid').count();
      assert.ok(errCount >= 8, `expected inline errors, got ${errCount}`);
      await page.evaluate(() => window.scrollTo(0, 0));
      await shot('03-form-errors');

      const fileNo = `E2E-${vp.name === 'mobile' ? 'M' : 'D'}`;
      await page.fill('#exFile', fileNo);
      await page.fill('#exPhone', '0551234567');
      await page.selectOption('#exBranch', 'بريدة');
      await page.selectOption('#exDoctor', { label: 'د. سارة العتيبي — أسنان' });
      await page.click('#vtSeg label:has-text("كشف"):not(:has-text("وإجراء"))');
      // "لا ينطبق" appears only for كشف
      assert.equal(await page.locator('#planSeg label:has-text("لا ينطبق")').count(), 1);
      await page.click('#vtSeg label:has-text("إجراء") >> nth=0');
      await page.click('#vtSeg label:has-text("كشف وإجراء")');
      assert.equal(await page.locator('#planSeg label:has-text("لا ينطبق")').count(), 0);
      await page.click('[data-stars=bookingRating] label >> nth=4');
      await page.click('[data-stars=receptionRating] label >> nth=3');
      await page.click('#planSeg label:has-text("نعم")');
      // keyboard: focus doctor star 1 and arrow to 4
      await page.focus('[data-stars=doctorRating] input >> nth=0');
      await page.keyboard.press('Space');
      for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft');
      const doctorVal = await page.$eval('[data-stars=doctorRating] input:checked', i => i.value);
      assert.equal(doctorVal, '4', 'arrow keys move the star rating (RTL)');
      await page.click('#sentSeg label:has-text("سلبية")');
      await page.waitForSelector('#negBox:not(.hidden)');
      await page.selectOption('#exCat', 'وقت الانتظار');
      await page.click('#sevSeg label:has-text("متوسطة")');
      await page.waitForTimeout(350); // let the segmented thumb finish sliding before the screenshot
      await page.fill('#exNote', 'انتظر المريض 40 دقيقة بعد موعده');
      await page.evaluate(() => window.scrollTo(0, 0));
      await shot('04-form-filled');
      await noHScroll('form');
      await page.click('#exSave');
      await page.waitForSelector('#toast.on:not(.err)');
      assert.equal(await page.inputValue('#exFile'), '', 'form cleared after save');
      assert.equal(await page.inputValue('#exBranch'), 'بريدة', 'branch kept after save');
      const focused = await page.evaluate(() => document.activeElement && document.activeElement.id);
      assert.equal(focused, 'exFile', 'focus returns to file number');

      await page.click('#tabs button[data-tab=log]');
      await page.waitForSelector(`#logTable td:has-text("${fileNo}")`);
      const row = page.locator('#logTable tr', { hasText: fileNo });
      assert.match(await row.innerText(), /سلبية/);
      assert.match(await row.innerText(), /وقت الانتظار/);
      assert.ok(await page.locator('#logTable th', { hasText: 'وقت التسجيل' }).count() === 1, 'recorded-at column');
      await shot('05-log');

      // Edit it from the log: the form opens filled in, the change is saved on the same record.
      await row.locator('[data-edit]').click();
      await page.waitForSelector('#cancelEdit');
      assert.equal(await page.inputValue('#exFile'), fileNo);
      assert.equal(await page.textContent('#exSave'), 'حفظ التعديل');
      assert.equal(await page.$eval('[data-stars=doctorRating] input:checked', i => i.value), String(db._store.tables.experiences.find(e => e.file_no === fileNo).doctor_rating), 'stars filled from the record');
      await page.click('[data-stars=doctorRating] label >> nth=1');
      await page.fill('#exNote', 'عُدّلت من السجل');
      await page.click('#exSave');
      await page.waitForFunction(() => { const t = document.querySelector('#toast.on:not(.err)'); return t && t.textContent.includes('تم حفظ التعديل'); }, { timeout: 10000 });
      const edited = db._store.tables.experiences.filter(e => e.file_no === fileNo);
      assert.equal(edited.length, 1, 'edit updates the record, it does not add one');
      assert.equal(edited[0].doctor_rating, 2);
      assert.equal(edited[0].general_note, 'عُدّلت من السجل');
      await page.waitForSelector(`#logTable td:has-text("عُدّلت من السجل")`);

      await page.click('#tabs button[data-tab=complaints]');
      await page.waitForSelector('#coTable td:has-text("C-9")');
      assert.equal(await page.locator('#coTable tr.overdue').count(), 1);
      await shot('06-complaints');
      await noHScroll('complaints');

      await page.click('#tabs button[data-tab=kpi]');
      await page.waitForSelector('#kpiBody .rating-card');
      await page.waitForSelector('#kpiBody h3:has-text("صوت المريض من كل المصادر")');
      await page.waitForSelector('#kpiBody h3:has-text("تقييم الخدمة (باركود)")');
      const total = await page.locator('#kpiBody .tile.hero .v').innerText();
      assert.equal(total.trim(), vp.name === 'mobile' ? '161' : '163', 'new experiences counted in KPIs (desktop also sees the mobile phone survey)');
      assert.ok(await page.locator('#kpiBody tr:has-text("د. سارة العتيبي")').count() >= 1);
      const col = page.locator('#kpiBody .cols .c >> nth=3');
      await col.scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await col.hover();
      await page.waitForSelector('#tip.on');
      await shot('07-kpis');
      await noHScroll('kpis');

      // Night mode: switches, is remembered, and switches back.
      await page.click('header.top [data-theme-toggle]');
      assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
      assert.equal(await page.evaluate(() => localStorage.getItem('pe_theme')), 'dark');
      await page.click('header.top [data-theme-toggle]');
      assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light');

      await page.click('#tabs button[data-tab=admin]');
      await page.waitForSelector('#docTable td:has-text("د. منى السالم")');
      await page.click('#docTable tr:has-text("د. منى السالم") button[data-d]');
      await page.fill('#dNameAr', `منى السالم ${vp.name}`);
      await page.click('#dForm button[type=submit]');
      await page.waitForSelector(`#docTable td:has-text("منى السالم ${vp.name}")`);

      // Google reply templates: preview, edit the positive wording, save.
      await page.waitForSelector('#tpl-ar-pos');
      await page.click('#tplBox [data-pv="1"]');
      await page.waitForFunction(() => /نعتذر|نأسف/.test(document.querySelector('#tplPreview').textContent));
      await page.fill('#tpl-ar-pos', 'شكراً لك من القلب[ وشكرك وصل إلى {الأسماء}].');
      await page.click('#tplBox [data-pv="5"]');
      assert.match(await page.textContent('#tplPreview'), /شكراً لك من القلب/);
      await page.locator('#tplBox').scrollIntoViewIfNeeded();
      await shot('09a-reply-templates');
      await page.click('#tplSave');
      await page.waitForFunction(() => { const t = document.querySelector('#toast.on:not(.err)'); return t && t.textContent.includes('ردود قوقل'); }, { timeout: 10000 });
      assert.deepEqual(JSON.parse(db._store.tables.app_settings.find(x => x.key === 'google_reply_templates').value).ar.pos, ['شكراً لك من القلب[ وشكرك وصل إلى {الأسماء}].']);
      // departments with who answers referrals (a bad mobile is refused in the API tests)
      await page.waitForSelector('#deptTable tbody tr');
      const nurse = page.locator('#deptTable tbody tr').first();
      await nurse.locator('[data-k=name]').fill('رئيسة القسم');
      await nurse.locator('[data-k=phone]').fill('0501112222');
      await page.click('#deptSave');
      await page.waitForFunction(() => { const t = document.querySelector('#toast.on:not(.err)'); return t && t.textContent.includes('تم حفظ الأقسام'); }, { timeout: 10000 });
      const firstDept = await nurse.locator('[data-k=dept]').inputValue();
      assert.equal(JSON.parse(db._store.tables.app_settings.find(x => x.key === 'department_contacts').value)[firstDept].phone, '0501112222');
      await noHScroll(`${vp.name} departments table`);
      await page.locator('#deptTable').scrollIntoViewIfNeeded();
      await shot('09c-departments');

      // Roles screen: give reception the analytics, save, check it applies, then back to the defaults.
      const cb = '#rolesTable input[data-perm-key=analytics][data-role=staff]';
      await page.waitForSelector(cb);
      assert.equal(await page.isChecked(cb), false);
      assert.equal(await page.isDisabled('#rolesTable input[data-perm-key=analytics][data-role=admin]'), true, 'admin column is locked');
      await page.check(cb);
      await page.click('#rolesSave');
      await page.waitForFunction(() => { const t = document.querySelector('#toast.on:not(.err)'); return t && t.textContent.includes('تم حفظ الصلاحيات'); }, { timeout: 10000 });
      assert.ok(JSON.parse(db._store.tables.app_settings.find(x => x.key === 'role_perms').value).perms.analytics.includes('staff'));
      assert.equal(await page.isChecked(cb), true);
      if (vp.name === 'desktop') await page.locator('#rolesTable').scrollIntoViewIfNeeded().then(() => shot('09b-roles'));
      page.once('dialog', d => d.accept());
      await page.click('#rolesReset');
      await page.waitForFunction(() => { const t = document.querySelector('#toast.on:not(.err)'); return t && t.textContent.includes('تمت استعادة'); }, { timeout: 10000 });
      assert.equal(await page.isChecked(cb), false);
      await page.click('#newUser');
      await page.fill('#uUser', `staff.${vp.name}`);
      await page.fill('#uName', 'موظفة الاستقبال');
      await page.click('#uForm button[type=submit]');
      await page.waitForSelector('#tempPw');
      const temp = (await page.innerText('#tempPw')).trim();
      assert.match(temp, /^[A-Za-z0-9]{10}$/);
      await shot('08-temp-password');
      await page.click('#modalBody [data-close]');
      await shot('09-admin');
      await noHScroll('admin');

      // Call list: import from Excel (with a patient-name column that must be ignored), then survey by phone.
      const tag = vp.name === 'mobile' ? 'M' : 'D';
      await page.click('#tabs button[data-tab=calls]');
      await page.waitForSelector('#callTable');
      await page.click('#importCalls');
      const paste = [
        'رقم الملف\tاسم المريض\tالجوال\tالطبيب\tتاريخ الزيارة\tالوقت',
        `CALL-${tag}1\tمريض تجريبي\t0551112233\tد. سارة العتيبي\t${new Date(Date.now() - 86400000).toISOString().slice(0, 10)}\t10:15`,
        `CALL-${tag}2\tمريض آخر\t0551112244\tد. خالد الحربي\t${new Date(Date.now() - 86400000).toISOString().slice(0, 10)}\t11:40`,
        `BAD ROW\tx\t123\t\t\t`
      ].join('\n');
      await page.click('[data-imp=paste]'); // the window opens on «ملف Excel»
      await page.fill('#impText', paste);
      await page.waitForSelector('#impGo:not([disabled])');
      assert.match(await page.innerText('#impHint'), /3 صف/);
      await page.click('#impGo');
      await page.waitForSelector('#impResult .alert');
      assert.match(await page.innerText('#impResult'), /أُضيف 2/);
      await shot('10-import');
      await page.click('#modalBody [data-close]');
      await page.waitForSelector(`#callTable td:has-text("CALL-${tag}1")`);
      await shot('11-calls');
      await noHScroll('calls');
      assert.equal((JSON.stringify(db._store.tables)).includes('مريض تجريبي'), false, 'patient name column ignored');

      await page.click(`#callTable tr:has-text("CALL-${tag}2") [data-out][data-v="لم يرد"]`);
      await page.waitForSelector(`#callTable tr:has-text("CALL-${tag}2") .pill:has-text("لم يرد")`);

      // «ردّ» opens the experience form under the file's row
      await page.click(`#callTable tr:has-text("CALL-${tag}1") [data-answer]`);
      await page.waitForSelector('#callTable .call-inline #exForm');
      assert.equal(await page.inputValue('#exFile'), `CALL-${tag}1`);
      assert.equal(await page.inputValue('#exPhone'), '0551112233');
      assert.equal(await page.$eval('#chSeg input:checked', i => i.value), 'اتصال');
      await page.click('#vtSeg label:has-text("إجراء") >> nth=0');
      await page.click('[data-stars=bookingRating] label >> nth=3');
      await page.click('[data-stars=receptionRating] label >> nth=4');
      await page.click('#planSeg label:has-text("جزئياً")');
      await page.click('[data-stars=doctorRating] label >> nth=4');
      await page.click('#sentSeg label:has-text("إيجابية")');
      await page.waitForTimeout(350);
      await shot('12-call-survey');
      await page.click('#exSave');
      await page.waitForFunction(() => { const t=document.querySelector('#toast.on:not(.err)'); return t && t.textContent.includes('إغلاق الاتصال'); }, { timeout: 10000 });
      assert.match(await page.innerText('#toast'), /إغلاق الاتصال/);
      assert.equal(await page.$('#callTable .call-inline'), null, 'the form went back after saving');
      const call = db._store.tables.call_queue.find(c => c.file_no === `CALL-${tag}1`);
      assert.equal(call.status, 'تم');
      assert.equal(db._store.tables.experiences.find(e => e.id === call.experience_id).channel, 'اتصال');

      await page.click('#tabs button[data-tab=reviews]');
      await page.waitForSelector('#revList [data-reply]');
      await page.click('#revList [data-reply]');
      await page.waitForFunction(() => document.querySelector('#repText') && /نعتذر|نأسف/.test(document.querySelector('#repText').value));
      await shot('13-reviews-reply');
      await page.click('#modalBody [data-close]');
      await noHScroll('reviews');

      assert.equal(await page.isVisible('#tabs button[data-tab=owner]'), false, 'the system admin never sees the owner page');
      // Follow-up: the negative experience recorded above opened a case; handle it end to end.
      await page.click('#tabs button[data-tab=cases]');
      await page.waitForSelector('#caseList .case-card');
      // Google cases are answered publicly: a reply box with a suggested reply, no call / WhatsApp.
      await page.click('#caseRoute button[data-r=google]');
      await page.waitForSelector('#caseList .case-card:has-text("قوقل ماب")');
      assert.equal(await page.locator('#caseList .case-card').count(), 1, 'only the Google case');
      await page.click('#caseList .case-card');
      await page.waitForFunction(() => document.querySelector('#gRep') && document.querySelector('#gRep').value.length > 20);
      const first = await page.inputValue('#gRep');
      assert.match(first, /نعتذر|نأسف/); assert.match(first, /الانتظار|الاستقبال|التواصل/);
      assert.equal(await page.locator('#csWa').count(), 0);
      await page.click('#gAlt');
      assert.notEqual(await page.inputValue('#gRep'), first);
      await page.click('#gFree');
      assert.equal(await page.inputValue('#gRep'), '', 'free reply empties the box');
      await page.click('#gAlt');
      assert.ok((await page.inputValue('#gRep')).length > 20);
      await page.evaluate(() => document.querySelector('.g-reply').scrollIntoView());
      await shot('14a-google-case');
      // publishing asks for an explicit check first; going back keeps the text
      const draft = await page.inputValue('#gRep');
      await page.click('#gPost');
      await page.waitForSelector('.pub-confirm');
      assert.equal(await page.isDisabled('.pub-confirm .pc-yes'), true, 'confirm needs the check');
      assert.ok((await page.textContent('.pub-confirm .quote')).includes(draft.slice(0, 20)));
      await page.check('.pub-confirm .pc-ok');
      assert.equal(await page.isDisabled('.pub-confirm .pc-yes'), false);
      await page.evaluate(() => document.querySelector('.pub-confirm').scrollIntoView());
      await shot('14b-google-publish-confirm');
      await page.click('.pub-confirm .pc-no');
      assert.equal(await page.$('.pub-confirm'), null);
      assert.equal(await page.inputValue('#gRep'), draft);
      await page.click('#modalBody [data-close]');
      await page.click('#caseRoute button[data-r=""]');
      await page.waitForSelector('#caseList .case-card');
      await page.click('#caseView button[data-v=none]');
      await page.waitForSelector(`#caseList .case-card:has-text("وقت الانتظار")`);
      await shot('14-cases');
      await noHScroll('cases');
      await page.click(`#caseList .case-card:has-text("وقت الانتظار") >> nth=0`);
      await page.waitForSelector('#evForm');
      assert.equal(await page.locator('#csWa').count(), 1, 'WhatsApp button shown for a valid mobile');
      const wa = await page.getAttribute('#csWa', 'href');
      assert.match(wa, /^https:\/\/wa\.me\/9665\d{8}\?text=/);
      assert.ok(!/%D8%A3%D8%A8%D9%83%D8%B3/.test(wa), 'no hard-coded client name in the message');
      // Risk assessment: pick a matrix cell (impact 3 × likelihood 4 = 12, high), a harm level, save.
      await page.waitForSelector('#rkMatrix td[data-i="3"][data-l="4"]');
      await page.click('#rkMatrix td[data-i="3"][data-l="4"]');
      await page.selectOption('#rkHarm', 'minor');
      assert.match(await page.textContent('#rkOut'), /12/);
      await page.evaluate(() => document.querySelector('#rkBox').scrollIntoView());
      await shot('15a-case-risk');
      await page.click('#rkSave');
      await page.waitForSelector('.risk-panel :text("الأثر 3 × الاحتمالية 4 = 12")');
      await page.click('#rkRef');
      await page.waitForSelector('#modalTitle:has-text("مصفوفة المخاطر")');
      await noHScroll('risk reference');
      await shot('15b-risk-reference');
      await page.click('#rkBack');
      await page.waitForSelector('#evForm');
      // Referral to the department by a private link; the head of department replies without an account.
      await page.selectOption('#csDept', 'خدمة العملاء');
      await page.click('#csPlan');
      await page.waitForSelector('.info b:has-text("خدمة العملاء")');
      await page.click('#rfOpen');
      await page.fill('#rfmTo', 'مشرفة خدمة العملاء');
      await page.fill('#rfmPhone', '0551234567');
      await page.click('#rfmForm button[type=submit]');
      await page.waitForSelector('#rfmLink');
      const link = await page.inputValue('#rfmLink');
      assert.match(link, /\/r\/[A-Za-z0-9_-]{43}$/);
      assert.match(await page.getAttribute('#rfmOut a.wa', 'href'), /^https:\/\/wa\.me\/966551234567\?text=/);
      // typed once, kept as the department's contact for the next referral
      const dc = JSON.parse(db._store.tables.app_settings.find(x => x.key === 'department_contacts').value);
      assert.deepEqual(dc['خدمة العملاء'], { name: 'مشرفة خدمة العملاء', phone: '0551234567' });
      await shot('15c-referral-link');
      const dctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, locale: 'ar-SA', timezoneId: 'Asia/Riyadh' });
      const dp = await dctx.newPage();
      dp.on('pageerror', e => problems.push(`dept page: ${e.message}`));
      await dp.goto(link);
      // sent to a mobile: the case stays hidden until that mobile is typed
      await dp.waitForSelector('#rfvForm');
      assert.equal(await dp.$('.ref-case'), null);
      await dp.fill('#rfvPhone', '0550000000');
      await dp.click('#rfvForm button[type=submit]');
      await dp.waitForSelector('#rfvErr:not(.hidden)');
      await dp.screenshot({ path: path.join(OUT, `${vp.name}-15c2-department-verify.png`), fullPage: true });
      await dp.fill('#rfvPhone', '0551234567');
      await dp.click('#rfvForm button[type=submit]');
      await dp.waitForSelector('#refForm');
      assert.equal(await dp.isVisible('#loginView'), false);
      await dp.fill('#rfWhat', 'تأخر الرد على اتصال المريض في وقت الذروة');
      await dp.check('#refForm input[name=cause][value="ضغط العمل أو نقص الكادر"]');
      await dp.fill('#rfActs [name=action]', 'إضافة موظفة في وقت الذروة');
      await dp.fill('#rfActs [name=owner]', 'مشرفة الاتصال');
      await dp.fill('#rfWho', 'مشرفة خدمة العملاء');
      await noHScrollOn(dp, 'department reply page');
      await dp.screenshot({ path: path.join(OUT, `${vp.name}-15d-department-reply.png`), fullPage: true });
      await dp.click('#refForm button[type=submit]');
      await dp.waitForSelector('.ref-done.ok');
      await dp.reload();
      await dp.waitForSelector('.ref-done:not(.ok)');
      await dctx.close();
      await page.click('#rfmDone');
      await page.waitForSelector('.ref-reply:has-text("ضغط العمل أو نقص الكادر")');
      assert.match(await page.textContent('.ref-reply'), /تحقق بالجوال ✓/);
      assert.match(await page.textContent('.ref-reply .ref-track'), /فُتح: 1 مرة/);
      assert.match(await page.textContent('.ref-reply .ref-track'), /محاولات تحقق خاطئة: 1/);
      await page.evaluate(() => document.querySelector('.ref-reply').scrollIntoView());
      await shot('15e-case-department-reply');
      await page.selectOption('#evOut', 'تم التواصل');
      await page.fill('#evBody', 'اعتذرنا عن التأخير وشرحنا السبب');
      await page.click('#evForm button[type=submit]');
      await page.waitForSelector('.timeline li:has-text("تم التواصل")');
      await page.selectOption('#clReason', 'تم الاعتذار والتوضيح');
      await page.fill('#clRes', 'تم التواصل والاعتذار');
      await page.evaluate(() => document.querySelector('#clForm').scrollIntoView());
      await shot('15-case-detail');
      await page.click('#clForm button[type=submit]');
      await page.waitForSelector('.panel h3:has-text("الإقفال")');
      await page.click('#modalBody [data-close]');

      // Other roles see only their tabs.
      for (const [username, visible, hidden] of [
        ['officer', ['cases', 'calls', 'add'], ['kpi', 'admin']],
        ['ceo', ['cases', 'kpi', 'complaints'], ['add', 'calls', 'admin']],
        ['bm.b', ['cases', 'kpi', 'add'], ['admin', 'owner']],
        ['owner', ['owner', 'admin', 'cases'], []]
      ]) {
        const ctx2 = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, locale: 'ar-SA', timezoneId: 'Asia/Riyadh' });
        const p2 = await ctx2.newPage();
        p2.on('pageerror', e => problems.push(`${username}: ${e.message}`));
        await p2.goto(base);
        await p2.fill('#lgUser', username); await p2.fill('#lgPass', 'Role-Pass-1');
        await p2.click('#loginForm button[type=submit]');
        await p2.waitForSelector('#appView:not(.hidden)');
        for (const t of visible) assert.equal(await p2.isVisible(`#tabs button[data-tab=${t}]`), true, `${username} sees ${t}`);
        for (const t of hidden) assert.equal(await p2.isVisible(`#tabs button[data-tab=${t}]`), false, `${username} must not see ${t}`);
        if (username === 'owner') {
          await p2.click('#tabs button[data-tab=owner]');
          await p2.waitForSelector('#ownerTiles .tile');
          await p2.fill('#orgName', 'مجمع تجريبي');
          await p2.click('#orgSave');
          await p2.waitForFunction(() => document.title.includes('مجمع تجريبي'));
          await noHScrollOn(p2, 'owner');
          await p2.screenshot({ path: path.join(OUT, `${vp.name}-17-owner.png`), fullPage: true });
        }
        if (username === 'ceo') {
          await p2.waitForSelector('#caseList .case-card, #caseList .empty');
          await p2.click('#tabs button[data-tab=kpi]');
          await p2.waitForSelector('#kpiBody .chart-card h3:has-text("المتابعة")');
          await p2.screenshot({ path: path.join(OUT, `${vp.name}-16-kpis-ceo.png`), fullPage: true });
        }
        await ctx2.close();
      }

      assert.deepEqual(problems, [], `${vp.name}: console errors`);
      console.log(`✓ ${vp.name}`);
    } catch (e) {
      await shot('zz-failure').catch(() => {});
      failures.push(`${vp.name}: ${e.message}`);
      console.error(`✗ ${vp.name}: ${e.message}`);
    }
    await ctx.close();
  }

  await browser.close();
  server.close();
  if (failures.length) { console.error(failures.join('\n')); process.exit(1); }
  console.log(`screenshots in ${OUT}`);
}

run().catch(e => { console.error(e); process.exit(1); });

'use strict';

// Upload of a CRM patient export: builds the day's call list from targeted visits, and records how well
// each employee opened files. Patient names and ID numbers are read in memory only (see server/crm.js).

const express = require('express');
const { must, audit } = require('../db');
const { can, requirePerm, ROLE_LABELS } = require('../access');
const { UserError, normalizeFileNo, UUID_RE } = require('../validate');
const { localToUtc, localParts, addDays } = require('../time');
const { normalizePhone } = require('../validate');
// The sheet's mobile is kept when it is a valid Saudi mobile; otherwise staff look it up in CRM.
const phoneOrNull = v => { try { return normalizePhone(v); } catch { return null; } };
const normalizeFileNoSafe = v => { try { return normalizeFileNo(v); } catch { return null; } };
const C = require('../crm');

const TOKEN_TTL_MS = 30 * 60 * 1000;
const HEADERS_KEY = 'crm_last_headers';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const loadSettings = (db) => C.loadSettings(db);
async function saveSetting(db, key, value) {
  await must(db.from('app_settings').upsert({ key, value: JSON.stringify(value), updated_at: new Date().toISOString() }, { onConflict: 'key' }));
}

function crmRoutes() {
  const r = express.Router();
  // Uploads are JSON built by the page (the whole sheet, masked), so this router allows larger bodies.
  r.use(express.json({ limit: '25mb' }));
  // Targeted visits kept between «رفع الملف» and «إنشاء القائمة», per upload, for 30 minutes. No names in them.
  const uploads = new Map();
  const sweep = () => { const now = Date.now(); for (const [k, v] of uploads) if (v.expires < now) uploads.delete(k); };

  const canSee = (u) => can(u, 'importCalls') || can(u, 'fileQuality') || can(u, 'manageSetup');

  r.get('/settings', async (req, res) => {
    if (!canSee(req.user)) throw new UserError('لا تملك صلاحية لهذا الإجراء', 403);
    const { db } = req.ctx;
    const [settings, doctors, headersRow] = await Promise.all([
      loadSettings(db),
      must(db.from('doctors').select('id,name,name_ar,active').order('name')),
      must(db.from('app_settings').select('value').eq('key', HEADERS_KEY).maybeSingle())
    ]);
    let lastHeaders = [];
    try { lastHeaders = headersRow ? JSON.parse(headersRow.value) : []; } catch { lastHeaders = []; }
    // Employees who get call lists, for the default targets per employee.
    const people = (await must(db.from('app_users').select('id,name,role,branch,active')))
      .filter(u => u.active && can(u, 'calls') && u.role !== 'admin')
      .map(u => ({ id: u.id, name: u.name, role: u.role, branch: u.branch || '' }));
    res.json({
      ok: true, settings, lastHeaders, doctors, people,
      roles: Object.entries(ROLE_LABELS).filter(([k]) => k !== 'admin').map(([key, label]) => ({ key, label })),
      fields: Object.entries(C.FIELDS).map(([key, f]) => ({ key, label: f.label, role: f.role, aliases: f.aliases })),
      errorLabels: C.ERRORS
    });
  });

  r.put('/settings', requirePerm('manageSetup'), async (req, res) => {
    const settings = C.mergeSettings(req.body || {});
    await saveSetting(req.ctx.db, C.SETTINGS_KEY, settings);
    await audit(req.ctx.db, req.user.username, 'update_crm_settings', JSON.stringify(settings).slice(0, 280));
    res.json({ ok: true, settings });
  });

  // The browser reads the Excel file itself (names and IDs never leave the computer). It first sends
  // the header row here to learn which columns to keep, then sends those columns only, masked.
  const uploadAllowed = requirePerm('importCalls');
  r.post('/map', uploadAllowed, async (req, res) => {
    const headers = Array.isArray(req.body?.headers) ? req.body.headers.slice(0, 300).map(h => String(h ?? '').slice(0, 120)) : [];
    if (!headers.some(h => h.trim())) throw new UserError('لا يوجد صف عناوين في الملف');
    const settings = await loadSettings(req.ctx.db);
    const H = headers.map(h => h.replace(/\s+/g, ' ').trim());
    const map = C.mapColumns(H, settings.columns);
    await saveSetting(req.ctx.db, HEADERS_KEY, H.filter(Boolean).slice(0, 200));
    res.json({ ok: true, map });
  });

  // Body (JSON): { fileName, headers, keys, rows } as built by the page from the Excel file.
  // ?date=YYYY-MM-DD picks the visit day (default: yesterday, Riyadh time).
  // ?for=quality (from the file-quality tab) checks file quality only and builds no call list,
  // so it is open to whoever sees that tab; the call-list part needs importCalls.
  r.post('/upload', uploadAllowed, async (req, res) => {
    const { db, config } = req.ctx;
    const today = localParts(new Date(), config.tz).date;
    const date = DATE_RE.test(String(req.query.date || '')) ? String(req.query.date) : addDays(today, -1);
    const fileName = String(req.body?.fileName || '').slice(0, 120);
    const { book, map } = C.bookFromPayload(req.body);
    const settings = await loadSettings(db);
    const mapping = Object.fromEntries(Object.keys(C.FIELDS).map(k => [k, map[k] === undefined ? null : C.FIELDS[k].label]));

    // 1) Call list. By default every patient file of the sheet, once; with ?completed=1 only visits whose
    // latest appointment was completed on `date`. Files already in the call list in the last 30 days are left out.
    const forCalls = can(req.user, 'importCalls') && req.query.for !== 'quality';
    const onlyCompleted = req.query.completed === '1';
    const needed = onlyCompleted ? ['fileNo', 'apptDate', 'apptStatus'] : ['fileNo'];
    const missingForCalls = forCalls ? needed.filter(k => map[k] === undefined) : [];
    let targets = !forCalls || missingForCalls.length ? [] : onlyCompleted ? C.targetVisits(book, map, settings, date) : C.poolVisits(book, map);
    const seen = new Set();
    targets = targets.filter(x => x.fileNo && !seen.has(x.fileNo) && seen.add(x.fileNo));
    let alreadyInList = 0;
    if (targets.length) {
      const since = new Date(Date.now() - 30 * 86400000).toISOString();
      const inList = new Set();
      const nos = targets.map(x => normalizeFileNoSafe(x.fileNo)).filter(Boolean);
      for (let i = 0; i < nos.length; i += 500) {
        const got = await must(db.from('call_queue').select('file_no').in('file_no', nos.slice(i, i + 500)).gte('created_at', since));
        got.forEach(g => inList.add(g.file_no));
      }
      const before = targets.length;
      targets = targets.filter(x => !inList.has(normalizeFileNoSafe(x.fileNo)));
      alreadyInList = before - targets.length;
    }
    const [doctors, users] = await Promise.all([
      must(db.from('doctors').select('id,name,name_ar,active')),
      must(db.from('app_users').select('id,name,role,branch,active'))
    ]);
    const callers = !forCalls ? [] : users.filter(u => u.active && can(u, 'calls') && u.role !== 'admin')
      .map(u => ({ id: u.id, name: u.name, branch: u.branch || '', target: C.targetFor(settings, u) }));
    const counts = new Map();
    targets.forEach(t => counts.set(t.doctor, (counts.get(t.doctor) || 0) + 1));
    const groups = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([crm, count]) => {
      const saved = settings.doctorMap[crm];
      const doctorId = saved !== undefined ? saved : C.suggestDoctor(crm, doctors.filter(d => d.active));
      return { crm, count, doctorId: doctorId || null, remembered: saved !== undefined,
        picked: settings.lastPicks.length ? settings.lastPicks.includes(crm) : !!doctorId };
    });
    sweep();
    const token = require('node:crypto').randomUUID();
    uploads.set(token, { userId: req.user.id, date, targets, expires: Date.now() + TOKEN_TTL_MS });

    // 2) File-opening quality, saved without names or ID numbers.
    let quality = null;
    // From the call list (?for=calls) the file is only used for calling; the quality check is its own upload.
    const canCheck = req.query.for !== 'calls' && ['nameAr', 'nameEn', 'idNumber', 'birthDateOk', 'createdBy'].some(k => map[k] !== undefined);
    if (canCheck) {
      const q = C.analyzeQuality(book, map, settings.rules);
      const run = await must(db.from('crm_quality_runs').insert({
        uploaded_by: req.user.username, file_name: fileName || null, total: q.total, complete: q.complete,
        period_from: q.periodFrom, period_to: q.periodTo, staff: q.staff, errors: q.errors
      }).select('id').single());
      quality = { runId: run.id, total: q.total, complete: q.complete, staff: q.staff.length };
    }
    await audit(db, req.user.username, 'crm_upload', `rows=${book.rows.length} date=${date} targets=${targets.length} quality=${quality ? quality.runId : '-'}`);
    res.json({
      ok: true, token, date, rows: book.rows.length, mapping, missingForCalls, alreadyInList, onlyCompleted,
      // Appointment statuses found among the files offered (e.g. مكتمل, ملغي…), so the manager picks which to call.
      statusCounts: map.apptStatus === undefined ? null : [...targets.reduce((m, x) => m.set(x.status || '', (m.get(x.status || '') || 0) + 1), new Map())]
        .map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count).slice(0, 30),
      completedStatuses: settings.completedStatuses,
      targets: targets.length, groups, listSize: settings.listSize, quality,
      callers, lastAssignees: settings.lastAssignees.filter(id => callers.some(c => c.id === id))
    });
  });

  // Body: { token, picks: [{ crm, doctorId }], count }. Takes `count` visits at random from the picked doctors/clinics.
  r.post('/build-list', requirePerm('importCalls'), async (req, res) => {
    const { db, config } = req.ctx;
    sweep();
    const up = uploads.get(String(req.body?.token || ''));
    if (!up || up.userId !== req.user.id) throw new UserError('انتهت صلاحية الملف المرفوع. ارفعه مرة أخرى', 410);
    // Doctors/clinics to draw from; none chosen = every file of the upload.
    const picks = Array.isArray(req.body?.picks) && req.body.picks.length
      ? req.body.picks.filter(p => p && typeof p.crm === 'string').slice(0, 500)
      : [...new Set(up.targets.map(t => t.doctor))].map(crm => ({ crm, doctorId: null, auto: true }));
    if (!picks.length) throw new UserError('لا توجد ملفات في هذا الرفع');
    const [doctors, users] = await Promise.all([must(db.from('doctors').select('id,branch')), must(db.from('app_users').select('id,role,active'))]);
    const known = new Map(doctors.map(d => [d.id, d]));
    // Who gets how many: `plan` [{ userId, count }] gives each employee her own number (her target for the day).
    // Without a plan, `count` visits are split evenly between `assignees`, or left for anyone.
    const plan = (Array.isArray(req.body?.plan) ? req.body.plan : [])
      .map(p => ({ userId: String(p?.userId || ''), count: Math.trunc(Number(p?.count)) }))
      .filter(p => UUID_RE.test(p.userId) && p.count > 0);
    if (Array.isArray(req.body?.plan) && req.body.plan.length && !plan.length) throw new UserError('حدد عدد المرضى لموظفة واحدة على الأقل');
    if (new Set(plan.map(p => p.userId)).size !== plan.length) throw new UserError('كل موظفة تُذكر مرة واحدة');
    const assignees = plan.length ? plan.map(p => p.userId)
      : (Array.isArray(req.body?.assignees) ? req.body.assignees : []).filter(id => typeof id === 'string' && UUID_RE.test(id));
    const callerIds = new Set(users.filter(u => u.active && can(u, 'calls')).map(u => u.id));
    const unknown = assignees.filter(id => !callerIds.has(id));
    if (unknown.length) throw new UserError('اختر موظفات لهن صلاحية قائمة الاتصال');
    const planned = plan.reduce((a, p) => a + p.count, 0);
    if (planned > 1000) throw new UserError('الحد 1000 مريض في القائمة الواحدة');
    const count = planned || (Number.isInteger(+req.body?.count) && +req.body.count > 0 ? Math.min(+req.body.count, 1000) : 40);
    // What the visits are for: a phone survey or an in-person one, and the department they target.
    const surveyType = req.body?.surveyType === 'حضوري' ? 'حضوري' : 'اتصال';
    const department = typeof req.body?.department === 'string' ? req.body.department.trim().slice(0, 60) || null : null;
    // Targeted (default): earliest appointments first. Random: a random sample of the pool.
    const ordered = req.body?.mode !== 'random';
    const targetDate = localParts(new Date(), config.tz).date;
    const chosen = new Map();
    for (const p of picks) {
      const id = typeof p.doctorId === 'string' && UUID_RE.test(p.doctorId) && known.has(p.doctorId) ? p.doctorId : null;
      chosen.set(p.crm, id);
    }

    // Remember the CRM → system doctor links for next time.
    const settings = await loadSettings(db);
    let mapChanged = false;
    const linkIds = new Map(picks.filter(p => !p.auto).map(p => [p.crm, chosen.get(p.crm)]));
    for (const [crm, id] of linkIds) if (settings.doctorMap[crm] !== id) { settings.doctorMap[crm] = id; mapChanged = true; }
    // Without a choice, use the links remembered from earlier uploads.
    for (const p of picks) if (p.auto && settings.doctorMap[p.crm]) chosen.set(p.crm, settings.doctorMap[p.crm]);
    if (linkIds.size) settings.lastPicks = [...linkIds.keys()];
    settings.lastAssignees = [...new Set(assignees)];
    settings.listSize = count;
    await saveSetting(db, C.SETTINGS_KEY, C.mergeSettings(settings));
    void mapChanged;

    // Only the appointment statuses the manager ticked (none = every file).
    const statuses = Array.isArray(req.body?.statuses) ? new Set(req.body.statuses.map(v => String(v ?? '').trim()).slice(0, 30)) : null;
    const pool = up.targets.filter(t => chosen.has(t.doctor) && (!statuses || !statuses.size || statuses.has(t.status || '')));
    const picked = ordered
      ? pool.slice().sort((a, b) => `${a.visitDate} ${a.visitTime}`.localeCompare(`${b.visitDate} ${b.visitTime}`)).slice(0, count)
      : C.sample(pool, count);
    const good = new Map();
    const errors = [];
    const uniqueAssignees = [...new Set(assignees)];
    // Recorded as one import, so it can be undone from the call list.
    const batch = await must(db.from('call_batches').insert({
      created_by: req.user.username, source: 'CRM',
      label: [`مواعيد ${up.date}`, department, surveyType].filter(Boolean).join(' · ').slice(0, 120)
    }).select('id').single());
    // Employees take turns, each until her own number is reached (or evenly when no numbers were given).
    const left = new Map(plan.map(p => [p.userId, p.count]));
    let turn = 0;
    const nextAssignee = () => {
      if (!uniqueAssignees.length) return null;
      if (!plan.length) return uniqueAssignees[turn++ % uniqueAssignees.length];
      for (let k = 0; k < uniqueAssignees.length; k++) {
        const id = uniqueAssignees[turn++ % uniqueAssignees.length];
        if (left.get(id) > 0) { left.set(id, left.get(id) - 1); return id; }
      }
      return null;
    };
    for (const t of picked) {
      try {
        const doctorId = chosen.get(t.doctor);
        const d = doctorId ? known.get(doctorId) : null;
        const item = {
          file_no: normalizeFileNo(t.fileNo),
          phone: phoneOrNull(t.phone),
          doctor_id: doctorId,
          doctor_name_raw: doctorId ? null : (t.doctor || null),
          branch: t.branch || (d && d.branch !== 'الكل' ? d.branch : null),
          visit_at: t.visitDate ? localToUtc(t.visitDate, t.visitTime || '00:00', config.tz).toISOString() : null,
          updated_by: req.user.username,
          assigned_to: nextAssignee(),
          survey_type: surveyType,
          department,
          target_date: targetDate,
          batch_id: batch.id
        };
        good.set(item.file_no, item);
      } catch (e) {
        if (!e.userMessage) throw e;
        errors.push({ fileNo: t.fileNo, error: e.message });
      }
    }
    let inserted = 0;
    if (good.size) {
      const out = await must(db.from('call_queue').upsert([...good.values()], { onConflict: 'file_no,visit_at', ignoreDuplicates: true }).select('id'));
      inserted = out.length;
    }
    await must(db.from('call_batches').update({ total: inserted }).eq('id', batch.id));
    await audit(db, req.user.username, 'crm_build_list', `batch=${batch.id} date=${up.date} pool=${pool.length} picked=${picked.length} inserted=${inserted} errors=${errors.length}`);
    const perAssignee = {};
    for (const it of good.values()) if (it.assigned_to) perAssignee[it.assigned_to] = (perAssignee[it.assigned_to] || 0) + 1;
    res.json({ ok: true, date: up.date, pool: pool.length, picked: picked.length, inserted, duplicates: good.size - inserted, perAssignee,
      surveyType, department, targetDate, errors: errors.slice(0, 50), errorCount: errors.length });
  });

  // Several files for one period → one report. Each file is sent on its own to /quality/part (kept in
  // memory under a token for 30 minutes, already masked by the page), then /quality/finish
  // merges them, checks them and saves one report without names or IDs.
  const parts = new Map();
  const sweepParts = () => { const now = Date.now(); for (const [k, v] of parts) if (v.expires < now) parts.delete(k); };
  const QUALITY_KEYS = ['nameAr', 'nameEn', 'idNumber', 'birthDateOk', 'createdBy'];
  const MAX_FILES = 12;

  r.post('/quality/part', uploadAllowed, async (req, res) => {
    sweepParts();
    const fileName = String(req.body?.fileName || '').slice(0, 120);
    const { book, map } = C.bookFromPayload(req.body);
    if (!QUALITY_KEYS.some(k => map[k] !== undefined)) {
      throw new UserError(`لم أجد في «${fileName || 'الملف'}» أعمدة الاسم أو الهوية أو تاريخ الميلاد أو من فتح الملف. حدّد أسماءها من الإدارة ← إعدادات ملف CRM.`);
    }
    let token = String(req.query.token || '');
    let batch = parts.get(token);
    if (!batch || batch.userId !== req.user.id) {
      token = require('node:crypto').randomUUID();
      batch = { userId: req.user.id, files: [], expires: 0 };
      parts.set(token, batch);
    }
    if (batch.files.length >= MAX_FILES) throw new UserError(`الحد ${MAX_FILES} ملفاً في التقرير الواحد`);
    const rows = batch.files.reduce((a, f) => a + f.book.rows.length, 0) + book.rows.length;
    if (rows > 200000) throw new UserError('مجموع الصفوف كبير جداً لتقرير واحد');
    batch.files.push({ name: fileName, book, map });
    batch.expires = Date.now() + TOKEN_TTL_MS;
    res.json({ ok: true, token, files: batch.files.length, rows: book.rows.length });
  });

  r.post('/quality/finish', uploadAllowed, async (req, res) => {
    sweepParts();
    const token = String(req.body?.token || '');
    const batch = parts.get(token);
    if (!batch || batch.userId !== req.user.id || !batch.files.length) throw new UserError('انتهت مهلة الرفع، ارفع الملفات من جديد');
    parts.delete(token);
    const { db } = req.ctx;
    const settings = await loadSettings(db);
    const { book, map } = C.mergeBooks(batch.files);
    const q = C.analyzeQuality(book, map, settings.rules);
    const names = batch.files.map(f => f.name).filter(Boolean);
    const fileName = (names.length > 1 ? `${names.length} ملفات: ${names.join('، ')}` : names[0] || '').slice(0, 120) || null;
    const run = await must(db.from('crm_quality_runs').insert({
      uploaded_by: req.user.username, file_name: fileName, total: q.total, complete: q.complete,
      period_from: q.periodFrom, period_to: q.periodTo, staff: q.staff, errors: q.errors
    }).select('id').single());
    const sent = batch.files.reduce((a, f) => a + f.book.rows.length, 0);
    await audit(db, req.user.username, 'crm_quality', `files=${batch.files.length} rows=${sent} unique=${q.total} run=${run.id}`);
    res.json({ ok: true, quality: { runId: run.id, total: q.total, complete: q.complete, staff: q.staff.length, files: batch.files.length, duplicates: sent - q.total } });
  });

  r.get('/quality/runs', requirePerm('fileQuality'), async (req, res) => {
    const rows = await must(req.ctx.db.from('crm_quality_runs')
      .select('id,created_at,uploaded_by,file_name,total,complete,period_from,period_to')
      .order('created_at', { ascending: false }).limit(50));
    res.json({ ok: true, rows });
  });

  r.get('/quality/runs/:id', requirePerm('fileQuality'), async (req, res) => {
    if (!UUID_RE.test(req.params.id)) throw new UserError('التقرير غير موجود', 404);
    const run = await must(req.ctx.db.from('crm_quality_runs').select('*').eq('id', req.params.id).maybeSingle());
    if (!run) throw new UserError('التقرير غير موجود', 404);
    res.json({ ok: true, run, errorLabels: C.ERRORS });
  });

  return r;
}

module.exports = crmRoutes;

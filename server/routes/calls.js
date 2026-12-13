'use strict';

// Call list for phone surveys: visits waiting for a call, imported from the clinic system or added by hand.
// The survey itself is saved through POST /api/experiences with callId, which closes the call.

const express = require('express');
const { must, countOf, audit } = require('../db');
const { requirePerm, branchScope, can } = require('../access');
const { localToUtc, addDays, formatLocal, localParts } = require('../time');
const { loadSettings } = require('../crm');
const { doctorKey } = require('./complaints');
const {
  UserError, UUID_RE, BRANCHES, CALL_STATUSES, CALL_OUTCOMES, normalizeFileNo, normalizePhone, normalizeBranch, parse
} = require('../validate');
const { z } = require('zod');

const LIST_LIMIT = 500;
const IMPORT_MAX = 5000;
const OPEN = ['بانتظار الاتصال', 'لم يرد', 'مغلق'];
// Toward the daily target every visit with an outcome counts (answered or not); «تم» = answered and surveyed.
const HANDLED = ['تم', 'لم يرد', 'مغلق', 'رفض', 'رقم خاطئ'];

const pad = (n) => String(n).padStart(2, '0');

/** Date as typed or pasted from Excel: 2026-10-24, 24/10/2026, 2026/10/24 (optionally with a time). */
function parseDate(v) {
  const s = String(v ?? '').trim();
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s);
  if (m) return valid(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/.exec(s);
  if (m) return valid(+m[3], +m[2], +m[1]);
  return null;
  function valid(y, mo, d) {
    const t = new Date(Date.UTC(y, mo - 1, d));
    return t.getUTCMonth() === mo - 1 && t.getUTCDate() === d ? `${y}-${pad(mo)}-${pad(d)}` : null;
  }
}

/** Time as 14:30, 14:30:00, 2:30 PM or 2:30 م. */
function parseTime(v) {
  const s = String(v ?? '').trim().toLowerCase();
  const m = /(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm|ص|م)?/.exec(s);
  if (!m) return null;
  let h = +m[1];
  const min = +m[2];
  if (m[3] === 'pm' || m[3] === 'م') { if (h < 12) h += 12; } else if ((m[3] === 'am' || m[3] === 'ص') && h === 12) h = 0;
  return h < 24 && min < 60 ? `${pad(h)}:${pad(min)}` : null;
}

function visitInstant(dateText, timeText, tz) {
  if (!dateText && !timeText) return null;
  const date = parseDate(dateText);
  if (!date) throw new UserError('تاريخ الزيارة غير صالح');
  const time = parseTime(timeText) || parseTime(dateText) || '00:00';
  return localToUtc(date, time, tz).toISOString();
}

const callSchema = z.object({
  fileNo: z.string({ error: 'رقم الملف مطلوب' }),
  phone: z.preprocess(v => v || null, z.string().nullable()),
  doctorId: z.preprocess(v => v || null, z.string().regex(UUID_RE, 'اختر الطبيب من القائمة').nullable()),
  branch: z.preprocess(v => v || null, z.string().nullable()),
  visitDate: z.preprocess(v => v || null, z.string().nullable()),
  visitTime: z.preprocess(v => v || null, z.string().nullable())
});

function mapCall(c, { tz, doctorNames, userNames }) {
  return {
    id: c.id,
    visitAt: formatLocal(c.visit_at, tz),
    fileNo: c.file_no,
    // Callers need the full number; this list is for dialling.
    phone: c.phone,
    doctorId: c.doctor_id,
    doctor: (c.doctor_id && doctorNames.get(c.doctor_id)) || c.doctor_name_raw || '',
    branch: c.branch || '',
    status: c.status,
    attempts: c.attempts,
    lastAttemptAt: formatLocal(c.last_attempt_at, tz),
    experienceId: c.experience_id,
    assignedTo: c.assigned_to || null,
    assignee: (c.assigned_to && userNames.get(c.assigned_to)) || '',
    surveyType: c.survey_type || 'اتصال',
    department: c.department || '',
    targetDate: c.target_date || null
  };
}

function callRoutes() {
  const r = express.Router();

  r.get('/', async (req, res) => {
    const { db, config } = req.ctx;
    const q = req.query;
    const status = typeof q.status === 'string' && q.status ? q.status : null;
    if (status && status !== 'open' && !CALL_STATUSES.includes(status)) throw new UserError('قيمة فلتر غير صالحة');
    const scope = branchScope(req.user);
    const own = !can(req.user, 'importCalls');
    const branch = scope || (q.branch ? normalizeBranch(q.branch) : null);
    let query = db.from('call_queue').select('*', { count: 'exact' });
    query = !status || status === 'open' ? query.in('status', OPEN) : query.eq('status', status);
    // An employee always sees the visits assigned to her, whatever their branch (sheets often have none);
    // her branch only limits the unassigned ones (filtered below).
    if (branch && !(own && scope)) query = query.eq('branch', branch);
    const from = q.from ? parseDate(q.from) : null;
    const to = q.to ? parseDate(q.to) : null;
    if (from) query = query.gte('visit_at', localToUtc(from, '00:00', config.tz).toISOString());
    if (to) query = query.lt('visit_at', localToUtc(addDays(to, 1), '00:00', config.tz).toISOString());
    if (q.fileNo) query = query.ilike('file_no', `%${String(q.fileNo).replace(/[^A-Za-z0-9/-]/g, '').slice(0, 20)}%`);
    // Employees who do not build the list see their own calls and the ones left for anyone; managers can filter by employee.
    const mine = (x) => x.or(`assigned_to.is.null,assigned_to.eq.${req.user.id}`);
    if (own) query = mine(query);
    else if (q.assignee === 'none') query = query.or('assigned_to.is.null');
    else if (UUID_RE.test(String(q.assignee || ''))) query = query.eq('assigned_to', q.assignee);

    const head = () => { const h = db.from('call_queue').select('id', { count: 'exact', head: true }); return own ? mine(h) : h; };
    const [{ data, count }, pending, noAnswer, done, doctors] = await Promise.all([
      must(query.order('visit_at', { ascending: false }).order('created_at', { ascending: false }).range(0, LIST_LIMIT - 1)),
      countOf(head().eq('status', 'بانتظار الاتصال')),
      countOf(head().eq('status', 'لم يرد')),
      countOf(head().eq('status', 'تم')),
      must(db.from('doctors').select('id,name'))
    ]);
    const users = await must(db.from('app_users').select('id,name,role,active'));
    const doctorNames = new Map(doctors.map(d => [d.id, d.name]));
    const userNames = new Map(users.map(u => [u.id, u.name]));
    res.json({
      ok: true,
      summary: { pending, noAnswer, done },
      total: count ?? data.length,
      rows: data.filter(c => !(own && scope) || c.assigned_to === req.user.id || !c.branch || c.branch === scope)
        .map(c => mapCall(c, { tz: config.tz, doctorNames, userNames })),
      callers: own ? [] : users.filter(u => u.active && can(u, 'calls') && u.role !== 'admin').map(u => ({ id: u.id, name: u.name }))
    });
  });

  r.post('/', async (req, res) => {
    const { db, config } = req.ctx;
    const d = parse(callSchema, req.body);
    let doctor = null;
    if (d.doctorId) {
      doctor = await must(db.from('doctors').select('id,branch').eq('id', d.doctorId).maybeSingle());
      if (!doctor) throw new UserError('اختر الطبيب من القائمة');
    }
    const row = await must(db.from('call_queue').insert({
      file_no: normalizeFileNo(d.fileNo),
      phone: normalizePhone(d.phone),
      doctor_id: doctor ? doctor.id : null,
      branch: normalizeBranch(d.branch) || (doctor && BRANCHES.includes(doctor.branch) ? doctor.branch : null),
      visit_at: visitInstant(d.visitDate, d.visitTime, config.tz),
      updated_by: req.user.username
    }).select('id').single()).catch(e => {
      if (e.code === '23505') throw new UserError('هذه الزيارة موجودة في القائمة', 409);
      throw e;
    });
    await audit(db, req.user.username, 'add_call', row.id);
    res.status(201).json({ ok: true, id: row.id });
  });

  /** Bulk import (rows pasted from Excel). Bad rows are reported back by line; duplicates are skipped. */
  // The signed-in employee's call-survey experiences today, against the daily minimum.
  r.get('/progress', async (req, res) => {
    const { db, config } = req.ctx;
    const today = localParts(new Date(), config.tz).date;
    const [settings, done] = await Promise.all([
      loadSettings(db),
      countOf(db.from('experiences').select('id', { count: 'exact', head: true })
        .eq('created_by', req.user.id).eq('channel', 'اتصال')
        .gte('created_at', localToUtc(today, '00:00', config.tz).toISOString())
        .lt('created_at', localToUtc(addDays(today, 1), '00:00', config.tz).toISOString()))
    ]);
    // Visits assigned to her for today are her target: closed = surveyed, refused or wrong number.
    const assigned = await must(db.from('call_queue').select('status,survey_type,department')
      .eq('assigned_to', req.user.id).eq('target_date', today));
    if (assigned.length) {
      const n = st => assigned.filter(c => st.includes(c.status)).length;
      const handled = n(HANDLED);
      const uniq = k => [...new Set(assigned.map(c => c[k]).filter(Boolean))];
      return res.json({ ok: true, date: today, assigned: true, done: handled, target: assigned.length, met: handled >= assigned.length,
        answered: n(['تم']), noAnswer: n(['لم يرد', 'مغلق']), refused: n(['رفض']), wrongNumber: n(['رقم خاطئ']),
        surveyed: done, departments: uniq('department'), surveyTypes: uniq('survey_type') });
    }
    res.json({ ok: true, date: today, assigned: false, done, target: settings.dailyMinPerStaff, met: done >= settings.dailyMinPerStaff });
  });

  /* ---------- undo: imports, their assignment, single visits ---------- */
  // Visits that already have a recorded experience are kept: the experience stays in the log.
  r.get('/batches', requirePerm('importCalls'), async (req, res) => {
    const { db, config } = req.ctx;
    const batches = await must(db.from('call_batches').select('*').order('created_at', { ascending: false }).limit(30));
    const rows = batches.length ? await must(db.from('call_queue').select('batch_id,status,assigned_to,experience_id').in('batch_id', batches.map(b => b.id))) : [];
    const people = new Map((await must(db.from('app_users').select('id,name'))).map(u => [u.id, u.name]));
    res.json({
      ok: true,
      batches: batches.map(b => {
        const mine = rows.filter(c => c.batch_id === b.id);
        return {
          id: b.id, at: formatLocal(b.created_at, config.tz), by: b.created_by || '', source: b.source, label: b.label || '',
          total: mine.length, open: mine.filter(c => OPEN.includes(c.status)).length,
          surveyed: mine.filter(c => c.experience_id).length, assigned: mine.filter(c => c.assigned_to).length,
          // Who got how many from this import
          perAssignee: [...mine.reduce((m, c) => (c.assigned_to ? m.set(c.assigned_to, (m.get(c.assigned_to) || 0) + 1) : m), new Map())]
            .map(([id, n]) => ({ name: people.get(id) || '—', count: n }))
        };
      })
    });
  });

  // Cancel the assignment of an import: its visits go back to anyone, with no daily target.
  r.post('/batches/:id/unassign', requirePerm('deleteData'), async (req, res) => {
    const { db } = req.ctx;
    if (!UUID_RE.test(req.params.id)) throw new UserError('الاستيراد غير موجود', 404);
    const rows = await must(db.from('call_queue').update({ assigned_to: null, target_date: null, updated_by: req.user.username })
      .eq('batch_id', req.params.id).select('id'));
    await audit(db, req.user.username, 'unassign_batch', `${req.params.id} rows=${rows.length}`);
    res.json({ ok: true, updated: rows.length });
  });

  // Delete an import: removes its visits that have no recorded experience.
  r.delete('/batches/:id', requirePerm('deleteData'), async (req, res) => {
    const { db } = req.ctx;
    if (!UUID_RE.test(req.params.id)) throw new UserError('الاستيراد غير موجود', 404);
    const batch = await must(db.from('call_batches').select('id').eq('id', req.params.id).maybeSingle());
    if (!batch) throw new UserError('الاستيراد غير موجود', 404);
    const all = await must(db.from('call_queue').select('id,experience_id').eq('batch_id', batch.id));
    const drop = all.filter(c => !c.experience_id).map(c => c.id);
    if (drop.length) await must(db.from('call_queue').delete().in('id', drop));
    const kept = all.length - drop.length;
    if (!kept) await must(db.from('call_batches').delete().eq('id', batch.id));
    await audit(db, req.user.username, 'delete_batch', `${batch.id} deleted=${drop.length} kept=${kept}`);
    res.json({ ok: true, deleted: drop.length, kept });
  });

  // Delete one visit from the list (not one already surveyed).
  r.delete('/:id', requirePerm('deleteData'), async (req, res) => {
    const { db } = req.ctx;
    if (!UUID_RE.test(req.params.id)) throw new UserError('سجل الاتصال غير موجود', 404);
    const c = await must(db.from('call_queue').select('id,experience_id').eq('id', req.params.id).maybeSingle());
    if (!c) throw new UserError('سجل الاتصال غير موجود', 404);
    if (c.experience_id) throw new UserError('هذه الزيارة سُجّلت لها تجربة، فلا تُحذف من القائمة');
    await must(db.from('call_queue').delete().eq('id', c.id));
    await audit(db, req.user.username, 'delete_call', c.id);
    res.json({ ok: true });
  });

  // Give a visit to an employee (or back to anyone with userId null).
  r.post('/:id/assign', requirePerm('importCalls'), async (req, res) => {
    const { db } = req.ctx;
    if (!UUID_RE.test(req.params.id)) throw new UserError('سجل الاتصال غير موجود', 404);
    const userId = req.body?.userId || null;
    if (userId) {
      const u = UUID_RE.test(String(userId)) ? await must(db.from('app_users').select('id,role,active').eq('id', String(userId)).maybeSingle()) : null;
      if (!u || !u.active || !can(u, 'calls')) throw new UserError('اختر موظفة لها صلاحية قائمة الاتصال');
    }
    const rows = await must(db.from('call_queue').update({ assigned_to: userId, updated_by: req.user.username }).eq('id', req.params.id).select('id'));
    if (!rows.length) throw new UserError('سجل الاتصال غير موجود', 404);
    await audit(db, req.user.username, 'assign_call', `${req.params.id} -> ${userId || '-'}`);
    res.json({ ok: true });
  });

  r.post('/import', requirePerm('importCalls'), express.json({ limit: '3mb' }), async (req, res) => {
    const { db, config } = req.ctx;
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : null;
    if (!rows || !rows.length) throw new UserError('لا توجد صفوف للاستيراد');
    if (rows.length > IMPORT_MAX) throw new UserError(`الحد الأقصى ${IMPORT_MAX} صف في المرة`);
    const doctors = await must(db.from('doctors').select('id,name,branch'));
    const byKey = new Map(doctors.map(d => [doctorKey(d.name), d]));
    const good = new Map();
    const errors = [];
    rows.forEach((raw, i) => {
      try {
        const doctor = raw.doctor ? byKey.get(doctorKey(raw.doctor)) || null : null;
        const item = {
          file_no: normalizeFileNo(raw.fileNo),
          phone: normalizePhone(raw.phone),
          doctor_id: doctor ? doctor.id : null,
          doctor_name_raw: doctor ? null : String(raw.doctor || '').trim().slice(0, 80) || null,
          branch: normalizeBranch(raw.branch) || (doctor && BRANCHES.includes(doctor.branch) ? doctor.branch : null),
          visit_at: visitInstant(raw.visitDate, raw.visitTime, config.tz),
          updated_by: req.user.username
        };
        good.set(`${item.file_no}|${item.visit_at}`, item);
      } catch (e) {
        if (!e.userMessage) throw e;
        errors.push({ line: i + 1, error: e.message });
      }
    });
    let inserted = 0;
    // Recorded as one import, so it can be undone from the call list.
    const batch = await must(db.from('call_batches').insert({ created_by: req.user.username, source: 'استيراد', label: `${rows.length} صف` }).select('id').single());
    if (good.size) {
      const out = await must(db.from('call_queue')
        .upsert([...good.values()].map(x => ({ ...x, batch_id: batch.id })), { onConflict: 'file_no,visit_at', ignoreDuplicates: true })
        .select('id'));
      inserted = out.length;
    }
    await must(db.from('call_batches').update({ total: inserted }).eq('id', batch.id));
    await audit(db, req.user.username, 'import_calls', `batch=${batch.id} rows=${rows.length} inserted=${inserted} errors=${errors.length}`);
    res.json({ ok: true, received: rows.length, inserted, duplicates: good.size - inserted, errors: errors.slice(0, 50), errorCount: errors.length });
  });

  r.patch('/:id', async (req, res) => {
    const { db } = req.ctx;
    if (!UUID_RE.test(req.params.id)) throw new UserError('سجل الاتصال غير موجود', 404);
    const status = req.body?.status;
    if (!CALL_OUTCOMES.includes(status)) throw new UserError('قيمة غير صالحة: نتيجة الاتصال');
    const call = await must(db.from('call_queue').select('id,status,attempts').eq('id', req.params.id).maybeSingle());
    if (!call) throw new UserError('سجل الاتصال غير موجود', 404);
    if (call.status === 'تم') throw new UserError('هذا الاتصال مكتمل');
    const patch = { status, updated_by: req.user.username };
    if (status !== 'بانتظار الاتصال') {
      patch.attempts = (call.attempts || 0) + 1;
      patch.last_attempt_at = new Date().toISOString();
    }
    await must(db.from('call_queue').update(patch).eq('id', call.id));
    await audit(db, req.user.username, 'call_outcome', `${call.id} -> ${status}`);
    res.json({ ok: true });
  });

  return r;
}

function requirePhone(v) {
  const p = normalizePhone(v);
  if (!p) throw new UserError('رقم الجوال مطلوب للاتصال');
  return p;
}

module.exports = callRoutes;
module.exports.parseDate = parseDate;
module.exports.parseTime = parseTime;
module.exports.requirePhone = requirePhone;

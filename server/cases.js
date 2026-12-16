'use strict';

// Follow-up cases. Every complaint, negative experience, low service rating and low Google
// review opens one case; the case is where contact, notes, assignment and closing happen.
// The source record's own status field mirrors the case so older screens stay consistent.

const { must } = require('./db');

const SOURCES = ['شكوى', 'تجربة سلبية', 'تقييم خدمة', 'تقييم قوقل'];
const CASE_STATUSES = ['جديدة', 'قيد المعالجة', 'بانتظار المريض', 'بانتظار الاعتماد', 'مغلقة'];
const OPEN_STATUSES = CASE_STATUSES.filter(s => s !== 'مغلقة');
const CLOSE_REASONS = ['تم الحل', 'تم الاعتذار والتوضيح', 'إجراء تصحيحي / تعويض', 'تعذّر التواصل', 'غير مبررة', 'مكررة', 'تقييم قديم', 'تم الرد على قوقل'];
const CONTACT_OUTCOMES = ['تم التواصل', 'لم يرد', 'مشغول / مغلق', 'رقم خاطئ', 'طلب معاودة الاتصال', 'أُرسلت رسالة'];
// How a case reaches the patient. Google reviews are answered publicly on Google; every other source has a phone number.
const ROUTES = {
  google: 'قوقل ماب', barcode: 'باركود', call: 'اتصال', visit: 'حضوري', complaint: 'شكوى'
};
/** Route of a case: from its source, and for an experience from the channel it was recorded on. */
function routeOf(c, channel) {
  if (c.source === 'تقييم قوقل') return 'google';
  if (c.source === 'تقييم خدمة') return 'barcode';
  if (c.source === 'شكوى') return 'complaint';
  return channel === 'اتصال' ? 'call' : 'visit';
}
/** experience id -> channel, for the experience cases in `rows`. */
async function experienceChannels(db, rows) {
  const ids = [...new Set(rows.filter(c => c.source === 'تجربة سلبية').map(c => c.source_id))];
  const map = new Map();
  for (let i = 0; i < ids.length; i += 200) {
    const part = await must(db.from('experiences').select('id,channel').in('id', ids.slice(i, i + 200)));
    part.forEach(e => map.set(String(e.id), e.channel));
  }
  return map;
}
const SLA_HOURS = { 'عالية': 24, 'متوسطة': 48, 'بسيطة': 72 };

// Departments a case can be given to. The admin edits the list (app_settings); these are the defaults.
const DEPARTMENTS_KEY = 'case_departments';
const DEFAULT_DEPARTMENTS = ['الاستقبال والحجز', 'خدمة العملاء', 'التمريض', 'الأطباء (القسم الطبي)', 'المالية والتأمين',
  'التشغيل والإدارة', 'الجودة وسلامة المرضى', 'التعقيم والنظافة', 'الصيانة والمرافق', 'تقنية المعلومات'];
const cleanDepartments = v => (Array.isArray(v) ? [...new Set(v.map(x => String(x ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean).map(x => x.slice(0, 60)))].slice(0, 40) : []);
// Who answers referrals for each department (name + mobile), kept once by the admin so a referral is one click.
// Staff contact details, never patients'; shown only to those who refer cases.
const DEPT_CONTACTS_KEY = 'department_contacts';
function cleanDeptContacts(v, departments) {
  const out = {};
  if (!v || typeof v !== 'object') return out;
  for (const d of departments) {
    const x = v[d];
    if (!x || typeof x !== 'object') continue;
    const name = String(x.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const phone = String(x.phone ?? '').replace(/[\s-]/g, '');
    if (phone && !/^05\d{8}$/.test(phone)) throw Object.assign(new Error(`جوال «${d}»: يبدأ بـ 05 ومن 10 أرقام`), { userMessage: true, status: 400 });
    if (name || phone) out[d] = { name, phone };
  }
  return out;
}
async function loadDeptContacts(db, departments) {
  const { data } = await db.from('app_settings').select('value').eq('key', DEPT_CONTACTS_KEY).maybeSingle();
  try { return cleanDeptContacts(data ? JSON.parse(data.value) : null, departments); } catch { return {}; }
}
async function loadDepartments(db) {
  const { data } = await db.from('app_settings').select('value').eq('key', DEPARTMENTS_KEY).maybeSingle();
  try { const rows = cleanDepartments(data ? JSON.parse(data.value) : null); return rows.length ? rows : DEFAULT_DEPARTMENTS; } catch { return DEFAULT_DEPARTMENTS; }
}
const SEVERITIES = Object.keys(SLA_HOURS);

function dueAt(createdAt, severity) {
  const hours = SLA_HOURS[severity] || SLA_HOURS['متوسطة'];
  return new Date(new Date(createdAt || Date.now()).getTime() + hours * 3600000).toISOString();
}

/**
 * Opens cases for new source records; an existing (source, source_id) is left untouched.
 * items: { source, source_id, created_at?, branch, doctor_id, file_no, phone, summary, category, severity }
 */
async function openCases(db, items) {
  if (!items.length) return [];
  const rows = items.map(i => {
    const severity = SEVERITIES.includes(i.severity) ? i.severity : 'متوسطة';
    const created = i.created_at || new Date().toISOString();
    return {
      source: i.source, source_id: String(i.source_id), created_at: created, updated_at: new Date().toISOString(),
      branch: i.branch || null, doctor_id: i.doctor_id || null, file_no: i.file_no || null, phone: i.phone || null,
      summary: i.summary ? String(i.summary).slice(0, 2000) : null, category: i.category || null,
      severity, status: 'جديدة', due_at: dueAt(created, severity)
    };
  });
  const opened = await must(db.from('cases').upsert(rows, { onConflict: 'source,source_id', ignoreDuplicates: true }).select('id,source'));
  if (opened.length) {
    await must(db.from('case_events').insert(opened.map(c => ({ case_id: c.id, username: 'النظام', type: 'نظام', body: `فُتحت تلقائياً من: ${c.source}` }))));
  }
  return opened;
}

async function addEvent(db, caseId, username, type, { outcome = null, body = null } = {}) {
  await must(db.from('case_events').insert({ case_id: caseId, username, type, outcome, body: body ? String(body).slice(0, 2000) : null }));
}

const mirrorStatus = (s) => (s === 'مغلقة' ? 'مغلقة' : s === 'جديدة' ? 'جديدة' : 'قيد المعالجة');

/** Keeps the source record's own follow-up fields in step with the case. */
async function syncSource(db, c, assigneeName) {
  if (c.source === 'شكوى') {
    await must(db.from('complaints').update({
      status: mirrorStatus(c.status), resolution: c.resolution || null, closed_at: c.closed_at || null,
      assigned_to: assigneeName || null, updated_by: c.closed_by || null
    }).eq('id', c.source_id));
  } else if (c.source === 'تجربة سلبية') {
    await must(db.from('experiences').update({ follow_up: mirrorStatus(c.status) }).eq('id', c.source_id));
  } else if (c.source === 'تقييم قوقل') {
    await must(db.from('google_reviews').update({ status: c.status === 'مغلقة' ? 'تمت المراجعة' : 'جديد' }).eq('id', c.source_id));
  }
}

/** source_id -> case id, for linking list rows to their case. */
async function caseIdsFor(db, source, ids) {
  if (!ids.length) return new Map();
  const rows = await must(db.from('cases').select('id,source_id').eq('source', source).in('source_id', ids.map(String)));
  return new Map(rows.map(r => [r.source_id, r.id]));
}

/**
 * A Google case is answered by a public reply on the review, made from the platform or written on Google Maps
 * itself (picked up by the sync). Once the review has a reply the case needs no reply: it is closed as
 * «تم الرد على قوقل». A case in an incident review (referred to a department or to committee) stays open
 * for that review and only records the first response. Returns the number of cases changed.
 */
async function settleRepliedGoogleCases(db, { reviewIds = null, by = 'النظام' } = {}) {
  let q = db.from('cases').select('id,source,source_id,status,first_response_at,ovr_stage').eq('source', 'تقييم قوقل')
    .in('status', ['جديدة', 'قيد المعالجة']);
  if (reviewIds) q = q.in('source_id', reviewIds.map(String));
  const open = await must(q);
  if (!open.length) return 0;
  const reviews = await must(db.from('google_reviews').select('id,reply,replied_at').in('id', open.map(c => c.source_id)));
  const replied = new Map(reviews.filter(r => r.reply).map(r => [String(r.id), r]));
  let n = 0;
  for (const c of open) {
    const r = replied.get(String(c.source_id));
    if (!r) continue;
    if (c.ovr_stage && c.first_response_at && c.status !== 'جديدة') continue; // already recorded; its review goes on
    const now = new Date().toISOString();
    const patch = { updated_at: now };
    if (!c.first_response_at) patch.first_response_at = r.replied_at || now;
    if (c.ovr_stage) {
      if (c.status === 'جديدة') patch.status = 'قيد المعالجة';
    } else {
      Object.assign(patch, { status: 'مغلقة', close_reason: 'تم الرد على قوقل', resolution: 'تم الرد على التقييم علناً في قوقل ماب', closed_at: now, closed_by: by });
    }
    await must(db.from('cases').update(patch).eq('id', c.id));
    if (patch.status === 'مغلقة') {
      await addEvent(db, c.id, by, 'حالة', { body: 'أُقفلت (تم الرد على قوقل): تم الرد على التقييم علناً في قوقل ماب' });
      await syncSource(db, { ...c, ...patch });
    }
    n++;
  }
  return n;
}

module.exports = {
  DEPARTMENTS_KEY, DEFAULT_DEPARTMENTS, cleanDepartments, loadDepartments, DEPT_CONTACTS_KEY, cleanDeptContacts, loadDeptContacts,
  caseIdsFor, ROUTES, routeOf, experienceChannels,
  SOURCES, CASE_STATUSES, OPEN_STATUSES, CLOSE_REASONS, CONTACT_OUTCOMES, SLA_HOURS,
  dueAt, openCases, addEvent, syncSource, settleRepliedGoogleCases
};

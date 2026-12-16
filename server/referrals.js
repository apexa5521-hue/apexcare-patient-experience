'use strict';

// Referral of a case to its department through a private link. The link carries a random token; only its
// SHA-256 hash is stored, so the database never holds a working link. A link works once (until the reply),
// for 14 days at most, and stops when the case is closed or a new link is made for it.

const crypto = require('node:crypto');
const express = require('express');
const { z } = require('zod');
const { must } = require('./db');
const { formatLocal } = require('./time');
const { UserError, parse } = require('./validate');
const C = require('./cases');
const R = require('./risk');
const { loadOrg } = require('./org');

const LINK_DAYS = 14;
const ROOT_CAUSES = ['أداء الموظف أو التزامه', 'الإجراءات والسياسات', 'التواصل وتبادل المعلومات', 'الأجهزة والمعدات',
  'بيئة العمل والمرافق', 'ضغط العمل أو نقص الكادر', 'التدريب والمعرفة', 'أخرى'];
const TOKEN_RE = /^[A-Za-z0-9_-]{40,60}$/;

const hashToken = t => crypto.createHash('sha256').update(String(t)).digest('hex');
// The recipient's mobile (staff, not a patient) is kept only as a keyed hash: it proves who opens the link.
const PHONE_RE = /^05\d{8}$/;
const MAX_VERIFY_FAILS = 5;
const phoneHash = (secret, phone) => crypto.createHmac('sha256', String(secret)).update(`referral-phone:${phone}`).digest('hex');
const cleanPhone = v => String(v || '').replace(/[\s-]/g, '');
const newToken = () => crypto.randomBytes(32).toString('base64url');

const text = (max, msg) => z.preprocess(v => (v ?? ''), z.string().trim().max(max, msg));
const replySchema = z.object({
  responder: z.string({ error: 'اكتب اسمك' }).trim().min(2, 'اكتب اسمك').max(80),
  what: z.string({ error: 'اكتب ما الذي حدث' }).trim().min(5, 'اكتب ما الذي حدث').max(1500, 'النص طويل (الحد 1500 حرف)'),
  immediate: text(1000, 'النص طويل (الحد 1000 حرف)'),
  causes: z.array(z.string()).max(8).refine(l => l.length && l.every(c => ROOT_CAUSES.includes(c)), 'اختر سبباً جذرياً واحداً على الأقل'),
  causeDetail: text(1000, 'النص طويل (الحد 1000 حرف)'),
  actions: z.array(z.object({
    action: z.string().trim().min(3, 'اكتب الإجراء التصحيحي').max(300),
    owner: text(80),
    due: z.preprocess(v => v || '', z.string().refine(v => !v || /^\d{4}-\d{2}-\d{2}$/.test(v), 'تاريخ غير صالح'))
  })).min(1, 'أضف إجراءً تصحيحياً واحداً على الأقل').max(10),
  prevention: text(1000, 'النص طويل (الحد 1000 حرف)')
});

/** Creates a link for the case (any earlier open link stops working) and moves the case to «referral». */
async function createReferral(req, c, { recipient, phone }) {
  const { db, config } = req.ctx;
  if (!c.department) throw new UserError('حدد القسم المسؤول أولاً');
  const now = new Date();
  await must(db.from('case_referrals').update({ revoked_at: now.toISOString() }).eq('case_id', c.id).is('replied_at', null).is('revoked_at', null));
  const token = newToken();
  await must(db.from('case_referrals').insert({
    case_id: c.id, token_hash: hashToken(token), department: c.department, recipient: recipient || null,
    phone_hash: phone ? phoneHash(config.jwtSecret, phone) : null,
    created_by: req.user.username, expires_at: new Date(now.getTime() + LINK_DAYS * 86400000).toISOString()
  }));
  const org = await loadOrg(db);
  const due = R.addWorkingDays(now, R.REPLY_WORKING_DAYS, config.tz, org.weekendDays);
  return { token, due };
}

function mapReferral(r, tz) {
  return {
    id: r.id, department: r.department || '', recipient: r.recipient || '', createdAt: formatLocal(r.created_at, tz), createdBy: r.created_by || '',
    expiresAt: formatLocal(r.expires_at, tz), revoked: !!r.revoked_at, repliedAt: formatLocal(r.replied_at, tz), reply: r.reply || null,
    // Who opened it: verified by the recipient's mobile when one was given, and when / how often it was opened.
    verified: !!r.phone_hash, opens: r.open_count || 0, firstOpenedAt: formatLocal(r.opened_at, tz), lastOpenedAt: formatLocal(r.last_opened_at, tz),
    verifyFails: r.verify_fails || 0
  };
}

/** The open referral behind a token, with its case; throws a clear message when the link no longer works. */
async function openReferral(db, token) {
  if (!TOKEN_RE.test(String(token || ''))) throw new UserError('الرابط غير صحيح', 404);
  const ref = await must(db.from('case_referrals').select('*').eq('token_hash', hashToken(token)).maybeSingle());
  if (!ref) throw new UserError('الرابط غير صحيح', 404);
  if (ref.replied_at) throw new UserError('تم إرسال الرد على هذه الإحالة. شكراً لك', 410);
  if (ref.revoked_at) throw new UserError('هذا الرابط أُلغي، وأُرسل رابط أحدث للقسم', 410);
  if (new Date(ref.expires_at).getTime() < Date.now()) throw new UserError('انتهت صلاحية الرابط. تواصل مع إدارة الجودة', 410);
  const c = await must(db.from('cases').select('*').eq('id', ref.case_id).maybeSingle());
  if (!c || c.status === 'مغلقة') throw new UserError('أُقفلت هذه الحالة ولم تعد تحتاج رداً', 410);
  return { ref, c };
}

/** Public: no account. The link's token is the only key. */
function referralRoutes() {
  const r = express.Router();

  /** The case as the department sees it; never the patient's phone. */
  async function casePayload(db, config, ref, c) {
    const [org, doctor] = await Promise.all([
      loadOrg(db),
      c.doctor_id ? must(db.from('doctors').select('name').eq('id', c.doctor_id).maybeSingle()) : null
    ]);
    const risk = R.riskOf(c);
    return {
      ok: true, org: { orgName: org.orgName, platformName: org.platformName },
      referral: { department: ref.department || '', recipient: ref.recipient || '', sentAt: formatLocal(ref.created_at, config.tz),
        replyDueAt: formatLocal(c.reply_due_at, config.tz), expiresAt: formatLocal(ref.expires_at, config.tz) },
      case: { source: c.source, createdAt: formatLocal(c.created_at, config.tz), branch: c.branch || '', fileNo: c.file_no || '',
        doctor: doctor ? doctor.name : '', category: c.category || '', summary: c.summary || '', severity: c.severity,
        risk: risk ? { score: risk.score, bandLabel: risk.bandLabel, harmLabel: risk.harmLabel, sentinel: risk.sentinel } : null },
      causes: ROOT_CAUSES
    };
  }

  async function recordOpen(db, ref) {
    const now = new Date().toISOString();
    await must(db.from('case_referrals').update({ opened_at: ref.opened_at || now, last_opened_at: now, open_count: (ref.open_count || 0) + 1 }).eq('id', ref.id));
  }

  /** A link sent to a mobile opens only for whoever types that mobile; repeated wrong tries stop the link. */
  async function verify(req, ref, c, phone) {
    if (!ref.phone_hash) return;
    const p = cleanPhone(phone);
    if (PHONE_RE.test(p) && phoneHash(req.ctx.config.jwtSecret, p) === ref.phone_hash) return;
    const fails = (ref.verify_fails || 0) + 1;
    const patch = { verify_fails: fails };
    if (fails >= MAX_VERIFY_FAILS) patch.revoked_at = new Date().toISOString();
    await must(req.ctx.db.from('case_referrals').update(patch).eq('id', ref.id));
    if (fails >= MAX_VERIFY_FAILS) {
      await C.addEvent(req.ctx.db, c.id, 'النظام', 'ملاحظة', { body: `أُوقف رابط رد القسم بعد ${fails} محاولات تحقق خاطئة برقم الجوال` });
      throw new UserError('أُوقف الرابط بعد محاولات خاطئة متكررة. تواصل مع إدارة الجودة', 410);
    }
    throw new UserError(`رقم الجوال لا يطابق الرقم الذي أُرسل له الرابط (بقي ${MAX_VERIFY_FAILS - fails} محاولات)`, 403);
  }

  r.get('/:token', async (req, res) => {
    const { db, config } = req.ctx;
    const { ref, c } = await openReferral(db, req.params.token);
    if (ref.phone_hash) {
      // Nothing about the case until the opener proves they are the recipient.
      const org = await loadOrg(db);
      return res.json({ ok: true, verify: true, org: { orgName: org.orgName, platformName: org.platformName },
        referral: { department: ref.department || '', recipient: ref.recipient || '' } });
    }
    await recordOpen(db, ref);
    res.json(await casePayload(db, config, ref, c));
  });

  r.post('/:token/open', async (req, res) => {
    const { db, config } = req.ctx;
    const { ref, c } = await openReferral(db, req.params.token);
    await verify(req, ref, c, (req.body || {}).phone);
    await recordOpen(db, ref);
    res.json(await casePayload(db, config, ref, c));
  });

  r.post('/:token', async (req, res) => {
    const { db } = req.ctx;
    const { ref, c } = await openReferral(db, req.params.token);
    await verify(req, ref, c, (req.body || {}).phone);
    const d = { ...parse(replySchema, req.body), verifiedPhone: !!ref.phone_hash };
    const at = new Date().toISOString();
    // Mark the link used first, and only if still unused, so two submissions cannot both land.
    const used = await must(db.from('case_referrals').update({ reply: d, replied_at: at }).eq('id', ref.id).is('replied_at', null).select('id'));
    if (!used.length) throw new UserError('تم إرسال الرد على هذه الإحالة. شكراً لك', 410);
    await must(db.from('cases').update({ ovr_stage: 'reply', updated_at: at }).eq('id', c.id));
    const plan = d.actions.map((a, i) => `${i + 1}) ${a.action}${a.owner ? ` — ${a.owner}` : ''}${a.due ? ` (${a.due})` : ''}`).join(' ');
    await C.addEvent(db, c.id, `${d.responder} — ${ref.department || 'القسم'}`, 'ملاحظة', {
      body: `رد القسم عبر الرابط${ref.phone_hash ? ' (تحقق بالجوال ✓)' : ''} · الأسباب: ${d.causes.join('، ')} · الخطة: ${plan}`
    });
    res.json({ ok: true });
  });

  return r;
}

module.exports = { ROOT_CAUSES, LINK_DAYS, PHONE_RE, hashToken, cleanPhone, createReferral, mapReferral, referralRoutes, replySchema };

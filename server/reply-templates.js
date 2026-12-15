'use strict';

// Suggested public replies to Google reviews. The admin edits them (الإدارة ← الرد على تقييمات قوقل) and chooses
// whether the reply box opens with a suggestion or empty (a free reply). The page fills the placeholders:
//   {الأسماء} / {names}   staff named in the review      {المواضيع} / {topics}  what the review is about
//   {الجوال} / {phone}    the public contact number       {الجهة} / {org}        the organisation's name
// Text in [square brackets] is dropped when a placeholder inside it has no value.
// Several wordings for the same tone are separated by a line with only ---.

const { must } = require('./db');

const KEY = 'google_reply_templates';
const TONES = ['pos', 'neg', 'mixed'];

const DEFAULTS = {
  mode: 'suggest', // 'suggest' = the box opens with a suggested reply; 'free' = it opens empty
  ar: {
    pos: [
      'شكراً جزيلاً على تقييمك الجميل وكلماتك الطيبة 🌷 يسعدنا أن تجربتك كانت مميزة[، وسننقل شكرك إلى {الأسماء}]. نتمنى لك دوام الصحة والعافية، ونسعد بخدمتك دائماً.',
      'نشكرك على ثقتك بنا وعلى مشاركة تجربتك 🙏 كلماتك وسام نعتز به[، وسيصل شكرك إلى {الأسماء}]. دمت بصحة وعافية.',
      'شكراً لتقييمك ودعمك 🌷 سعداء بخدمتك ونتطلع لرؤيتك مجدداً.'
    ],
    neg: [
      'نعتذر لك عن تجربتك، ونشكرك على مشاركة ملاحظتك[ بخصوص {المواضيع}]. نأخذ كل ملاحظة بجدية، وأحلناها للقسم المختص للمراجعة. نرجو تواصلك معنا[ على الرقم {الجوال}] لنستمع إليك ونخدمك بالشكل الذي تستحقه.',
      'شكراً لوقتك في كتابة هذه الملاحظة، ونأسف أن تجربتك لم تكن بالمستوى الذي نطمح له[ بخصوص {المواضيع}]. رضاك يهمنا، ويسعدنا تواصلك معنا[ على الرقم {الجوال}] لنتابع الأمر معك شخصياً.',
      'نأسف لما مررت به، وملاحظتك محل اهتمامنا. نرجو التواصل معنا[ على الرقم {الجوال}] لنتابعها معك.'
    ],
    mixed: [
      'شكراً لتقييمك وملاحظاتك[، ويسعدنا ما ذكرته عن {الأسماء}]. ملاحظتك[ بخصوص {المواضيع}] محل اهتمامنا ونعمل على التحسين باستمرار. يسعدنا تواصلك معنا[ على الرقم {الجوال}] لأي استفسار.',
      'نقدّر مشاركتك لتجربتك، ونأخذ ملاحظتك[ بخصوص {المواضيع}] بعين الاعتبار. نتطلع لخدمتك بشكل أفضل في زيارتك القادمة.'
    ],
    signature: '[فريق تجربة المرضى — {الجهة}]'
  },
  en: {
    pos: [
      'Thank you so much for your kind words and great rating! We are delighted your experience was a good one[, and we will pass your thanks on to {names}]. Wishing you good health.',
      'Thank you for your trust and for sharing your experience. Your words mean a lot to our team[, and especially to {names}].',
      'Thank you for your rating and support. We look forward to seeing you again.'
    ],
    neg: [
      'We are sorry about your experience and thank you for telling us. We take every comment seriously and have passed it to the team concerned. Please contact us[ at {phone}] so we can listen and make it right.',
      'Thank you for taking the time to write this. We regret that your visit did not meet expectations. Please reach us[ at {phone}] so we can follow up with you personally.'
    ],
    mixed: [
      'Thank you for your rating and feedback. We are working to improve, and we would be glad to hear from you[ at {phone}].',
      'We appreciate you sharing your experience and will take your comments into account.'
    ],
    signature: '[Patient Experience Team — {org}]'
  }
};

const clip = (v, max) => String(v ?? '').replace(/\r/g, '').trim().slice(0, max);
function cleanList(v, fallback) {
  const list = (Array.isArray(v) ? v : []).map(x => clip(x, 1500)).filter(Boolean).slice(0, 10);
  return list.length ? list : fallback;
}
function cleanTemplates(v) {
  const o = v && typeof v === 'object' ? v : {};
  const lang = (k) => {
    const src = o[k] && typeof o[k] === 'object' ? o[k] : {};
    const out = {};
    for (const t of TONES) out[t] = cleanList(src[t], DEFAULTS[k][t]);
    out.signature = src.signature === undefined ? DEFAULTS[k].signature : clip(src.signature, 200);
    return out;
  };
  return { mode: o.mode === 'free' ? 'free' : 'suggest', ar: lang('ar'), en: lang('en') };
}

async function loadTemplates(db) {
  const { data } = await db.from('app_settings').select('value').eq('key', KEY).maybeSingle();
  try { return cleanTemplates(data && data.value ? JSON.parse(data.value) : null); } catch { return cleanTemplates(null); }
}
async function saveTemplates(db, value) {
  const v = cleanTemplates(value);
  await must(db.from('app_settings').upsert({ key: KEY, value: JSON.stringify(v), updated_at: new Date().toISOString() }, { onConflict: 'key' }));
  return v;
}

module.exports = { KEY, DEFAULTS, cleanTemplates, loadTemplates, saveTemplates };

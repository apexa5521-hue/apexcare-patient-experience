'use strict';

// Risk assessment of a case (incident / complaint), from approved references:
//  • Impact × likelihood 5×5 matrix and its rating bands (1–3 low, 4–6 moderate, 8–12 high, 15–25 extreme):
//    NPSA (UK National Patient Safety Agency) "A risk matrix for risk managers", 2008 — the matrix used by
//    OVR (Occurrence Variance Report) policies in Saudi healthcare facilities.
//  • Medication-error harm categories A–I: NCC MERP Index for Categorizing Medication Errors.
//  • Harm level of other incidents (None / Minor / Moderate / Major / Catastrophic, matched to A–I):
//    Saudi Patient Safety Taxonomy (Saudi Patient Safety Center).
// The client's own policy number (e.g. its OVR policy) is shown next to these from the organisation settings.

const REFERENCES = [
  'NPSA — A risk matrix for risk managers (2008): impact × likelihood',
  'NCC MERP Index for Categorizing Medication Errors (A–I)',
  'Saudi Patient Safety Taxonomy — Saudi Patient Safety Center (harm levels)'
];

const IMPACT = [
  { score: 1, en: 'Negligible', ar: 'ضئيل', safety: 'إصابة بسيطة جداً لا تحتاج تدخلاً أو تحتاج تدخلاً بسيطاً؛ لا غياب عن العمل', publicity: 'إشاعات؛ احتمال قلق عام', financial: 'أقل من 5,000 ريال' },
  { score: 2, en: 'Minor', ar: 'بسيط', safety: 'إصابة أو مرض بسيط يحتاج تدخلاً بسيطاً؛ غياب أكثر من 3 أيام؛ زيادة التنويم 1–3 أيام', publicity: 'صحيفتان أو أقل؛ وسم (تغريدة كل 3–5 دقائق)', financial: '5,000 – 10,000 ريال' },
  { score: 3, en: 'Moderate', ar: 'متوسط', safety: 'إصابة متوسطة تحتاج تدخلاً مهنياً؛ غياب 4–14 يوماً؛ زيادة التنويم 4–15 يوماً؛ يؤثر على عدد قليل من المرضى', publicity: '2–4 صحف؛ وسوم (تغريدة كل 1.5–3 دقائق)؛ مشاركة مؤثرين', financial: '10,001 – 50,000 ريال' },
  { score: 4, en: 'Major', ar: 'كبير', safety: 'إصابة كبيرة تسبب عجزاً طويل الأمد؛ غياب أكثر من 14 يوماً؛ زيادة التنويم أكثر من 15 يوماً؛ سوء إدارة رعاية بآثار طويلة', publicity: 'أكثر من 4 صحف رئيسية؛ وسوم (تغريدة كل 30–90 ثانية)؛ مشاركة مؤثرين', financial: '50,001 – 500,000 ريال' },
  { score: 5, en: 'Catastrophic', ar: 'كارثي', safety: 'حادثة تؤدي إلى وفاة؛ إصابات دائمة متعددة أو آثار صحية لا رجعة فيها', publicity: 'كل الصحف؛ وسوم (تغريدة كل 1–30 ثانية)؛ مشاركة مكثفة للمؤثرين', financial: 'أكثر من 500,000 ريال' }
];

const LIKELIHOOD = [
  { score: 1, en: 'Rare', ar: 'نادر', frequency: 'لا يُتوقع حدوثه لسنوات', probability: 'أقل من 0.1%' },
  { score: 2, en: 'Unlikely', ar: 'غير مرجّح', frequency: 'يُتوقع مرة في السنة على الأقل', probability: '0.1% – 1%' },
  { score: 3, en: 'Possible', ar: 'ممكن', frequency: 'يُتوقع مرة في الشهر على الأقل', probability: '1% – 10%' },
  { score: 4, en: 'Likely', ar: 'مرجّح', frequency: 'يُتوقع مرة في الأسبوع على الأقل', probability: '10% – 50%' },
  { score: 5, en: 'Almost certain', ar: 'شبه مؤكد', frequency: 'يُتوقع يومياً على الأقل', probability: 'أكثر من 50%' }
];

// Rating bands. `severity` is the case severity the band sets (and with it the follow-up deadline).
const BANDS = [
  { key: 'low', min: 1, max: 3, en: 'Low risk', ar: 'خطورة منخفضة', action: 'الإبقاء على الضوابط الحالية', actionEn: 'Maintain existing control', severity: 'بسيطة' },
  { key: 'moderate', min: 4, max: 6, en: 'Moderate risk', ar: 'خطورة متوسطة', action: 'مراجعة الضوابط الحالية', actionEn: 'Review existing control', severity: 'متوسطة' },
  { key: 'high', min: 8, max: 12, en: 'High risk', ar: 'خطورة عالية', action: 'تحسين الضوابط الحالية', actionEn: 'Improve existing control', severity: 'عالية' },
  { key: 'extreme', min: 15, max: 25, en: 'Extreme risk', ar: 'خطورة قصوى', action: 'تحسين الضوابط فوراً', actionEn: 'Improve existing control measures immediately', severity: 'عالية' }
];

const MED_CATEGORIES = [
  { key: 'A', ar: 'ظروف أو أحداث قابلة لإحداث خطأ' },
  { key: 'B', ar: 'حدث خطأ ولم يصل إلى المريض' },
  { key: 'C', ar: 'وصل الخطأ إلى المريض دون أن يسبب ضرراً' },
  { key: 'D', ar: 'وصل إلى المريض واحتاج مراقبة للتأكد من عدم الضرر و/أو تدخلاً لمنعه' },
  { key: 'E', ar: 'ضرر مؤقت (إصابة بسيطة) احتاج تدخلاً' },
  { key: 'F', ar: 'ضرر مؤقت احتاج تدخلاً وتنويماً أولياً أو مطوّلاً' },
  { key: 'G', ar: 'ضرر للفرد (إصابة خطيرة — تنويم مطوّل أو متابعة مكثفة)' },
  { key: 'H', ar: 'إصابة مهددة للحياة احتاجت تدخلاً للحفاظ على الحياة' },
  { key: 'I', ar: 'ساهم أو أدى إلى وفاة المريض' }
];

// Saudi Patient Safety Taxonomy: harm level of other incident types, matched with the medication categories.
const HARM_LEVELS = [
  { key: 'none', en: 'None', ar: 'لا ضرر', med: 'A–D', def: 'حادثة دون ضرر للمريض أو الشخص المعني' },
  { key: 'minor', en: 'Minor', ar: 'بسيط', med: 'E–F', def: 'لا تغير في العلامات الحيوية؛ فحص تشخيصي غير جراحي؛ زيادة الملاحظة أو المراقبة' },
  { key: 'moderate', en: 'Moderate', ar: 'متوسط', med: 'G', def: 'تغير في العلامات الحيوية؛ انخفاض الوعي؛ علاج أو دواء إضافي؛ إجراء تشخيصي جراحي' },
  { key: 'major', en: 'Major', ar: 'كبير', med: 'H', def: 'حادثة غير متوقعة سببت ضرراً دائماً أو طويل الأمد لشخص أو أكثر' },
  { key: 'catastrophic', en: 'Catastrophic', ar: 'كارثي', med: 'I', def: 'حادثة أدت إلى وفاة' }
];
const HARM_FOR_MED = { A: 'none', B: 'none', C: 'none', D: 'none', E: 'minor', F: 'minor', G: 'moderate', H: 'major', I: 'catastrophic' };

// Incident review path (OVR): quality review → referral to the department → its reply (2 working days) →
// satisfied: quality closes the loop | not satisfied: medical director's committee (root cause) → accepted solution.
const STAGES = [
  { key: 'review', ar: 'مراجعة الجودة وتصنيف الحدث' },
  { key: 'referral', ar: 'أُحيلت للقسم — بانتظار الرد والخطة' },
  { key: 'reply', ar: 'وصل رد القسم — بانتظار تقييم الجودة' },
  { key: 'satisfied', ar: 'الجودة راضية عن الرد — إغلاق الحلقة' },
  { key: 'committee', ar: 'غير مرضٍ — لجنة المدير الطبي (تحليل السبب الجذري)' },
  { key: 'solution', ar: 'الحل المعتمد أُرسل للقسم' }
];
const STAGE_KEYS = STAGES.map(s => s.key);
const REPLY_WORKING_DAYS = 2;

const bandOf = score => (score ? BANDS.find(b => score >= b.min && score <= b.max) || null : null);

/** Validated risk input, or throws via `fail(message)`. */
function parseRisk(body, fail) {
  const b = body || {};
  const int = (v, what) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 5) fail(`اختر ${what} من 1 إلى 5`);
    return n;
  };
  const impact = int(b.impact, 'الأثر'), likelihood = int(b.likelihood, 'الاحتمالية');
  const medCategory = b.medCategory ? String(b.medCategory).toUpperCase() : null;
  if (medCategory && !HARM_FOR_MED[medCategory]) fail('فئة خطأ الدواء غير صحيحة');
  let harm = b.harm ? String(b.harm) : null;
  if (harm && !HARM_LEVELS.some(h => h.key === harm)) fail('مستوى الضرر غير صحيح');
  if (medCategory) harm = HARM_FOR_MED[medCategory];
  if (!harm) fail('اختر مستوى الضرر');
  return { impact, likelihood, harm, medCategory, sentinel: b.sentinel === true, reportable: b.reportable === true };
}

/** Case severity implied by an assessment: the band's, raised to «عالية» for a sentinel event or major/catastrophic harm. */
function severityFor({ impact, likelihood, harm, sentinel }) {
  if (sentinel || harm === 'major' || harm === 'catastrophic') return 'عالية';
  return bandOf(impact * likelihood).severity;
}

/** Weekday (0 = Sunday) of a moment in the given time zone. */
function weekday(d, tz) {
  const w = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: tz }).format(d);
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(w);
}
/** `from` plus n working days, skipping the organisation's weekend days. */
function addWorkingDays(from, n, tz, weekend = [5]) {
  let d = new Date(from), left = n;
  while (left > 0) {
    d = new Date(d.getTime() + 86400000);
    if (!weekend.includes(weekday(d, tz))) left--;
  }
  return d;
}

function riskOf(c) {
  if (!c.risk_impact || !c.risk_likelihood) return null;
  const score = c.risk_impact * c.risk_likelihood, band = bandOf(score);
  const harm = HARM_LEVELS.find(h => h.key === c.harm_level);
  return {
    impact: c.risk_impact, likelihood: c.risk_likelihood, score, band: band.key, bandLabel: band.ar, action: band.action,
    harm: c.harm_level, harmLabel: harm ? harm.ar : '', medCategory: c.med_category || '',
    sentinel: !!c.sentinel, reportable: !!c.reportable
  };
}

const reference = () => ({ references: REFERENCES, impact: IMPACT, likelihood: LIKELIHOOD, bands: BANDS, medCategories: MED_CATEGORIES, harmLevels: HARM_LEVELS, harmForMed: HARM_FOR_MED, stages: STAGES, replyWorkingDays: REPLY_WORKING_DAYS });

module.exports = {
  IMPACT, LIKELIHOOD, BANDS, MED_CATEGORIES, HARM_LEVELS, HARM_FOR_MED, STAGES, STAGE_KEYS, REPLY_WORKING_DAYS, REFERENCES,
  bandOf, parseRisk, severityFor, addWorkingDays, riskOf, reference
};

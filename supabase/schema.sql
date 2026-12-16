-- PatieMed — patient experience system
-- Paste into Supabase SQL Editor and run once. Safe to re-run.
-- No patient names are stored anywhere: patients are identified by file number (+ optional phone).

create extension if not exists pgcrypto;

create table if not exists app_users (
  id uuid primary key default gen_random_uuid(),
  username text unique not null check (username ~ '^[a-z0-9._-]{3,30}$'),
  name text not null,
  role text not null check (role in ('staff','case_officer','quality_specialist','branch_manager','operations','quality','executive','admin','owner')),
  branch text check (branch in ('بريدة','عنيزة')),          -- null = all branches
  password_hash text not null,
  active boolean not null default true,
  must_change boolean not null default true,
  created_at timestamptz not null default now(),
  last_login timestamptz,
  last_seen_at timestamptz         -- last request from the user (online = within 3 minutes)
);

-- Roles (widened after the first release; re-runnable).
alter table app_users drop constraint if exists app_users_role_check;
alter table app_users add constraint app_users_role_check check (role in ('staff','case_officer','quality_specialist','branch_manager','operations','quality','executive','admin'));

create table if not exists doctors (
  id uuid primary key default gen_random_uuid(),
  name text unique not null,
  name_ar text,                                              -- Arabic name, used to match review comments
  specialty text not null check (specialty in ('أسنان','جلدية','أسنان عامة','تقويم','أسنان أطفال','تركيبات','علاج عصب','جراحة الفم','زراعة')),
  branch text not null check (branch in ('بريدة','عنيزة','الكل')),
  active boolean not null default true
);

create table if not exists categories (
  id uuid primary key default gen_random_uuid(),
  name text unique not null,
  type text not null check (type in ('سلبية','إيجابية','الكل')),
  active boolean not null default true
);

create table if not exists experiences (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  visit_at timestamptz not null,
  -- Riyadh wall-clock time of the visit, used by the hour:minute filters.
  visit_time_local time generated always as ((visit_at at time zone 'Asia/Riyadh')::time) stored,
  file_no text check (file_no ~ '^[A-Za-z0-9/-]{1,20}$'),      -- empty only for a patient self-survey
  phone text check (phone is null or phone ~ '^05[0-9]{8}$'),
  doctor_id uuid references doctors(id),                        -- empty only for a patient self-survey
  branch text not null check (branch in ('بريدة','عنيزة')),
  specialty text,
  visit_type text not null check (visit_type in ('كشف','إجراء','كشف وإجراء','متابعة')),
  sentiment text not null check (sentiment in ('إيجابية','سلبية','محايدة')),
  category text,
  severity text check (severity in ('بسيطة','متوسطة','عالية')),
  follow_up text check (follow_up in ('جديدة','قيد المعالجة','مغلقة')),
  -- survey questions
  booking_rating   smallint check (booking_rating between 1 and 5),
  reception_rating smallint check (reception_rating between 1 and 5),
  plan_explained   text check (plan_explained in ('نعم','جزئياً','لا','لا ينطبق')),
  doctor_rating    smallint check (doctor_rating between 1 and 5),
  general_note text check (char_length(general_note) <= 1000),
  channel text not null default 'حضوري' check (channel in ('حضوري','اتصال','تقييم ذاتي')),  -- how the survey was taken
  saw_doctor boolean,                                           -- self-survey: had the patient seen the doctor yet
  created_by uuid not null references app_users(id)
);
-- Added after the first release; harmless when the column already exists.
alter table experiences add column if not exists channel text not null default 'حضوري' check (channel in ('حضوري','اتصال'));
-- 014: patient self-survey on an iPad («تقييم ذاتي»): doctor, file number and doctor questions may be empty.
alter table experiences drop constraint if exists experiences_channel_check;
alter table experiences add constraint experiences_channel_check check (channel in ('حضوري','اتصال','تقييم ذاتي'));
alter table experiences add column if not exists saw_doctor boolean;
alter table experiences alter column file_no drop not null;
alter table experiences alter column doctor_id drop not null;
alter table experiences alter column specialty drop not null;
alter table experiences drop constraint if exists experiences_self_check;
alter table experiences add constraint experiences_self_check check (
  channel = 'تقييم ذاتي' or (file_no is not null and doctor_id is not null and specialty is not null));
create index if not exists experiences_visit_at_idx on experiences(visit_at);
create index if not exists experiences_doctor_idx on experiences(doctor_id);
create index if not exists experiences_created_by_idx on experiences(created_by);

create table if not exists complaints (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  file_no text,
  phone text,
  doctor_id uuid references doctors(id),
  doctor_name_raw text,            -- as received from the sheet if no match
  branch text,
  category text,
  severity text not null default 'متوسطة',
  status text not null default 'جديدة' check (status in ('جديدة','قيد المعالجة','مغلقة')),
  description text not null,
  source text not null,            -- 'إدخال يدوي' | 'شيت الشكاوى'
  source_key text unique,          -- idempotency key from the sheet
  assigned_to text,
  resolution text,
  closed_at timestamptz,
  updated_by text
);
create index if not exists complaints_created_at_idx on complaints(created_at);
create index if not exists complaints_status_idx on complaints(status);

create table if not exists audit_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  username text,
  action text not null,
  details text
);

-- Visits to call for a phone survey (imported from the clinic system or added by hand).
create table if not exists call_queue (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  visit_at timestamptz,
  file_no text not null check (file_no ~ '^[A-Za-z0-9/-]{1,20}$'),
  phone text check (phone is null or phone ~ '^05[0-9]{8}$'),   -- optional: staff look it up in CRM by file number
  doctor_id uuid references doctors(id),
  doctor_name_raw text,
  branch text check (branch in ('بريدة','عنيزة')),
  status text not null default 'بانتظار الاتصال' check (status in ('بانتظار الاتصال','لم يرد','مغلق','رفض','رقم خاطئ','تم')),
  attempts smallint not null default 0,
  last_attempt_at timestamptz,
  experience_id uuid references experiences(id),
  updated_by text,
  assigned_to uuid references app_users(id) on delete set null,  -- the employee who makes this call (null: anyone)
  survey_type text not null default 'اتصال',                     -- phone or in-person survey
  department text,                                               -- the targeted department
  target_date date,                                              -- the day it counts toward the employee's target
  batch_id uuid                                                  -- the import it came from (to undo an import)
);
alter table call_queue add column if not exists assigned_to uuid references app_users(id) on delete set null;
create index if not exists call_queue_assigned_idx on call_queue(assigned_to);
create index if not exists call_queue_status_idx on call_queue(status);
create unique index if not exists call_queue_visit_uniq on call_queue(file_no, visit_at);
-- 014: what each visit is for, and the day it counts toward the assigned employee's target.
alter table call_queue add column if not exists survey_type text not null default 'اتصال';
alter table call_queue drop constraint if exists call_queue_survey_type_check;
alter table call_queue add constraint call_queue_survey_type_check check (survey_type in ('اتصال','حضوري'));
alter table call_queue add column if not exists department text;
alter table call_queue add column if not exists target_date date;
create index if not exists call_queue_target_idx on call_queue(assigned_to, target_date);

-- 015: each import of visits (CRM file or Excel/paste), so a whole import or its assignment can be undone.
create table if not exists call_batches (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  created_by text,
  source text not null,          -- CRM | استيراد
  label text,
  total integer not null default 0
);
alter table call_batches enable row level security;
alter table call_queue add column if not exists batch_id uuid references call_batches(id) on delete set null;
create index if not exists call_queue_batch_idx on call_queue(batch_id);
-- 016: online status / last seen.
alter table app_users add column if not exists last_seen_at timestamptz;

-- Google Business Profile reviews. Reviewer names are deliberately not stored.
create table if not exists google_reviews (
  id text primary key,                 -- Google reviewId
  location text not null,              -- accounts/{a}/locations/{l}
  branch text check (branch in ('بريدة','عنيزة')),
  rating smallint check (rating between 1 and 5),
  comment text,
  created_at timestamptz not null,
  updated_at timestamptz,
  reply text,
  replied_at timestamptz,
  status text not null default 'جديد' check (status in ('جديد','تمت المراجعة')),
  note text,
  handled_by text,
  fetched_at timestamptz not null default now()
);
create index if not exists google_reviews_created_idx on google_reviews(created_at);

-- Server-side settings (Google connection, location→branch map). Never exposed to the browser.
create table if not exists app_settings (
  key text primary key,
  value text,
  updated_at timestamptz not null default now()
);

-- Follow-up cases: one per complaint, negative experience, low service rating or low Google review.
create table if not exists cases (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  source text not null check (source in ('شكوى','تجربة سلبية','تقييم خدمة','تقييم قوقل')),
  source_id text not null,
  branch text check (branch in ('بريدة','عنيزة')),
  doctor_id uuid references doctors(id),
  file_no text,
  phone text,
  summary text check (char_length(summary) <= 2000),
  category text,
  severity text not null default 'متوسطة' check (severity in ('بسيطة','متوسطة','عالية')),
  status text not null default 'جديدة' check (status in ('جديدة','قيد المعالجة','بانتظار المريض','بانتظار الاعتماد','مغلقة')),
  assigned_to uuid references app_users(id),
  due_at timestamptz,
  first_response_at timestamptz,
  close_reason text,
  resolution text check (char_length(resolution) <= 2000),
  closed_at timestamptz,
  closed_by text,
  approved_by text,
  department text,                 -- the department responsible for solving it
  deadline_set_at timestamptz,     -- when a manager gave the deadline (due_at)
  deadline_set_by text,
  risk_impact smallint check (risk_impact between 1 and 5),             -- risk matrix: impact 1–5
  risk_likelihood smallint check (risk_likelihood between 1 and 5),     -- risk matrix: likelihood 1–5
  harm_level text check (harm_level in ('none','minor','moderate','major','catastrophic')),
  med_category text check (med_category in ('A','B','C','D','E','F','G','H','I')),
  sentinel boolean not null default false,
  reportable boolean not null default false,
  risk_set_at timestamptz,
  risk_set_by text,
  ovr_stage text check (ovr_stage in ('review','referral','reply','satisfied','committee','solution')),
  reply_due_at timestamptz         -- the department's reply is due (2 working days from referral)
);
create unique index if not exists cases_source_uniq on cases(source, source_id);
create index if not exists cases_status_idx on cases(status);
create index if not exists cases_branch_idx on cases(branch);
create index if not exists cases_assigned_idx on cases(assigned_to);
create index if not exists cases_created_idx on cases(created_at);

-- Timeline of a case: notes, contact attempts and their outcome, status changes, assignment, approval.
-- A case referred to its department through a private link; only the token's hash is kept.
create table if not exists case_referrals (
  id uuid primary key default gen_random_uuid(),
  case_id uuid not null references cases(id) on delete cascade,
  token_hash text unique not null,
  department text,
  recipient text check (char_length(recipient) <= 80),
  created_at timestamptz not null default now(),
  created_by text,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  replied_at timestamptz,
  reply jsonb,                     -- responder, what, immediate, causes, causeDetail, actions, prevention, verifiedPhone
  phone_hash text,
  opened_at timestamptz,
  last_opened_at timestamptz,
  open_count integer not null default 0,
  verify_fails smallint not null default 0
);
create index if not exists case_referrals_case_idx on case_referrals(case_id);

create table if not exists case_events (
  id bigserial primary key,
  case_id uuid not null references cases(id) on delete cascade,
  at timestamptz not null default now(),
  username text,
  type text not null check (type in ('ملاحظة','اتصال','واتساب','رسالة','حالة','إسناد','اعتماد','نظام')),
  outcome text,
  body text check (char_length(body) <= 2000)
);
create index if not exists case_events_case_idx on case_events(case_id, at);

-- Service-rating QR survey responses (anonymous: no name, file or phone in the form).
create table if not exists service_ratings (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),   -- when the form was submitted
  source_key text unique not null,                 -- <sheetId>:<sheetName>:<row>
  branch text check (branch in ('بريدة','عنيزة')),
  visit_at timestamptz,
  q_booking smallint check (q_booking between 1 and 5),
  q_reception smallint check (q_reception between 1 and 5),
  q_waiting smallint check (q_waiting between 1 and 5),
  q_explanation smallint check (q_explanation between 1 and 5),
  q_care smallint check (q_care between 1 and 5),
  q_recommend smallint check (q_recommend between 1 and 5),
  q_overall smallint check (q_overall between 1 and 5),
  comment text check (char_length(comment) <= 2000)
);
create index if not exists service_ratings_created_idx on service_ratings(created_at);

-- File-opening quality from a CRM patient export: one row per upload. No patient names or ID numbers are kept:
-- `staff` holds per-employee counts, `errors` holds { fileNo, creator, createdAt, codes } for rows with problems.
create table if not exists crm_quality_runs (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  uploaded_by text,
  file_name text,
  total integer not null default 0,
  complete integer not null default 0,
  period_from text,
  period_to text,
  staff jsonb not null default '[]'::jsonb,
  errors jsonb not null default '[]'::jsonb
);
create index if not exists crm_quality_runs_created_idx on crm_quality_runs(created_at);

-- Lock everything: only the server (service_role) can read/write.
alter table app_users  enable row level security;
alter table doctors    enable row level security;
alter table categories enable row level security;
alter table experiences enable row level security;
alter table complaints enable row level security;
alter table audit_log  enable row level security;
alter table call_queue enable row level security;
alter table google_reviews enable row level security;
alter table app_settings enable row level security;
alter table crm_quality_runs enable row level security;
alter table cases enable row level security;
alter table case_events enable row level security;
alter table case_referrals enable row level security;
alter table service_ratings enable row level security;
-- No policies are created on purpose (anon/authenticated get nothing).

insert into categories (name, type) values
 ('وقت الانتظار','سلبية'),('تأخر الموعد','سلبية'),('أسلوب التعامل','سلبية'),
 ('عدم وضوح الشرح للمريض','سلبية'),('الألم أثناء الإجراء','سلبية'),('التكلفة والأسعار','سلبية'),
 ('النظافة والتعقيم','سلبية'),('نتيجة العلاج','سلبية'),('الاستقبال والحجز','سلبية'),('أخرى','الكل'),
 ('حسن التعامل','إيجابية'),('وضوح الشرح','إيجابية'),('دقة وإتقان العمل','إيجابية'),('الالتزام بالموعد','إيجابية')
on conflict (name) do nothing;

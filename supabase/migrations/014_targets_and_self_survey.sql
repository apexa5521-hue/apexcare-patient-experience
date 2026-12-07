-- 014: targeted daily assignment, and patient self-survey on an iPad. Run once (safe to re-run).

-- 1) Call list: what each visit is for, and the day it is someone's target.
alter table call_queue add column if not exists survey_type text not null default 'اتصال';
alter table call_queue drop constraint if exists call_queue_survey_type_check;
alter table call_queue add constraint call_queue_survey_type_check check (survey_type in ('اتصال','حضوري'));
alter table call_queue add column if not exists department text;            -- the targeted department (doctor specialty)
alter table call_queue add column if not exists target_date date;           -- the day this visit counts toward the employee's target
create index if not exists call_queue_target_idx on call_queue(assigned_to, target_date);

-- 2) Experiences the patient fills in on the iPad («تقييم ذاتي»): the staff member enters the visit
--    (mobile, date, time, branch), the patient rates. A patient still waiting has not seen the doctor yet,
--    so the doctor, the file number and the doctor questions may be empty for these.
alter table experiences drop constraint if exists experiences_channel_check;
alter table experiences add constraint experiences_channel_check check (channel in ('حضوري','اتصال','تقييم ذاتي'));
alter table experiences add column if not exists saw_doctor boolean;        -- null: not asked (staff/phone survey)
alter table experiences alter column file_no drop not null;
alter table experiences alter column doctor_id drop not null;
alter table experiences alter column specialty drop not null;
alter table experiences drop constraint if exists experiences_self_check;
alter table experiences add constraint experiences_self_check check (
  channel = 'تقييم ذاتي' or (file_no is not null and doctor_id is not null and specialty is not null));

notify pgrst, 'reload schema';

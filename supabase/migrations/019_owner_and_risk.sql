-- 019: the platform owner role (above the client's system admin) and the risk assessment of cases
-- (impact × likelihood matrix, harm level per the Saudi Patient Safety Taxonomy, sentinel / reportable,
-- and the incident review path). Safe to re-run.

alter table app_users drop constraint if exists app_users_role_check;
alter table app_users add constraint app_users_role_check
  check (role in ('staff','case_officer','quality_specialist','branch_manager','operations','quality','executive','admin','owner'));

alter table cases add column if not exists risk_impact smallint check (risk_impact between 1 and 5);
alter table cases add column if not exists risk_likelihood smallint check (risk_likelihood between 1 and 5);
alter table cases add column if not exists harm_level text check (harm_level in ('none','minor','moderate','major','catastrophic'));
alter table cases add column if not exists med_category text check (med_category in ('A','B','C','D','E','F','G','H','I'));
alter table cases add column if not exists sentinel boolean not null default false;
alter table cases add column if not exists reportable boolean not null default false;
alter table cases add column if not exists risk_set_at timestamptz;
alter table cases add column if not exists risk_set_by text;
alter table cases add column if not exists ovr_stage text check (ovr_stage in ('review','referral','reply','satisfied','committee','solution'));
alter table cases add column if not exists reply_due_at timestamptz;

notify pgrst, 'reload schema';

-- The owner account is then created from the OWNER_USERNAME setting on the server (see README),
-- so it never appears on the client admin's page.

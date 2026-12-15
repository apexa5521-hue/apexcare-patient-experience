-- 018: each case gets a responsible department and a deadline set by a manager (when it was given and by whom).
-- Safe to re-run.
alter table cases add column if not exists department text;
alter table cases add column if not exists deadline_set_at timestamptz;
alter table cases add column if not exists deadline_set_by text;
create index if not exists cases_department_idx on cases(department);

notify pgrst, 'reload schema';

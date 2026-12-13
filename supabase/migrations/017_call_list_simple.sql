-- 017: simpler call list. The mobile number is optional (staff look it up in CRM by file number),
-- and «مغلق» (phone switched off or busy) joins the call outcomes. Safe to re-run.
alter table call_queue alter column phone drop not null;
alter table call_queue drop constraint if exists call_queue_phone_check;
alter table call_queue add constraint call_queue_phone_check check (phone is null or phone ~ '^05[0-9]{8}$');
alter table call_queue drop constraint if exists call_queue_status_check;
alter table call_queue add constraint call_queue_status_check
  check (status in ('بانتظار الاتصال','لم يرد','مغلق','رفض','رقم خاطئ','تم'));

notify pgrst, 'reload schema';

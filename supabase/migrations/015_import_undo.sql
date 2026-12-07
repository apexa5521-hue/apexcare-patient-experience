-- 015: undo an import. Each import of visits (CRM file or Excel/paste) is recorded, and every visit
-- remembers its import, so a whole import can be deleted or its assignment cancelled. Safe to re-run.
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

notify pgrst, 'reload schema';

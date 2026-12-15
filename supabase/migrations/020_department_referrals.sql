-- 020: referral of a case to the responsible department through a private link. The head of department opens
-- the link (no account), reads the case and sends a structured reply: what happened, immediate action, root
-- causes, corrective plan and prevention. Only a hash of the link's token is stored. Safe to re-run.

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
  reply jsonb
);
create index if not exists case_referrals_case_idx on case_referrals(case_id);
alter table case_referrals enable row level security;

notify pgrst, 'reload schema';

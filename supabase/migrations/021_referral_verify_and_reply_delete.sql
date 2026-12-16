-- 021: who opened a department referral link. When the link is sent to a mobile, it opens only for whoever types
-- that mobile (stored as a keyed hash, never the number itself); five wrong tries stop the link. Opens are counted
-- with the first and last time. Safe to re-run.

alter table case_referrals add column if not exists phone_hash text;
alter table case_referrals add column if not exists opened_at timestamptz;
alter table case_referrals add column if not exists last_opened_at timestamptz;
alter table case_referrals add column if not exists open_count integer not null default 0;
alter table case_referrals add column if not exists verify_fails smallint not null default 0;

notify pgrst, 'reload schema';

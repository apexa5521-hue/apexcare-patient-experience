-- 016: online status and last seen for each user (updated by the server at most once a minute). Safe to re-run.
alter table app_users add column if not exists last_seen_at timestamptz;
notify pgrst, 'reload schema';

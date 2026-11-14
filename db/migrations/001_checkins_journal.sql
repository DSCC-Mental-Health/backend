-- Check-ins and Journaling: schema changes
-- Assumes `checkins`, `journal_entries` and `moods` already exist (rename below if yours differ).

-- 1. New journal columns (from the spec)
alter table journal_entries
  add column if not exists emotion_label  text,
  add column if not exists emotion_scores jsonb,
  add column if not exists highkey_id     bigint;

-- 2. One check-in per user per Singapore calendar day (makes the 409 race-safe).
--    If this fails, you have existing duplicate days; clean them up first.
create unique index if not exists checkins_one_per_sg_day
  on checkins (user_id, ((created_at at time zone 'Asia/Singapore')::date));

-- 3. Usage log for the 20-a-day AI limit
create table if not exists ai_usage_log (
  id          bigint generated always as identity primary key,
  user_id     uuid not null references auth.users(id) on delete cascade,
  kind        text not null check (kind in ('prompt', 'follow_up')),
  created_at  timestamptz not null default now()
);
create index if not exists ai_usage_log_user_day on ai_usage_log (user_id, created_at);

alter table ai_usage_log enable row level security;
create policy "ai_usage_select_own" on ai_usage_log for select using (auth.uid() = user_id);
create policy "ai_usage_insert_own" on ai_usage_log for insert with check (auth.uid() = user_id);

-- 4. The API uses the caller's JWT, so RLS is your second line of defence.
--    Confirm these exist on checkins and journal_entries (own rows only):
--
--   alter table checkins enable row level security;
--   create policy "checkins_own" on checkins
--     for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
--
--   alter table journal_entries enable row level security;
--   create policy "journal_own" on journal_entries
--     for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

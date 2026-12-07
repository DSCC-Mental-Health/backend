-- =====================================================================
-- DSCC Mental Health App — 008: one check-in per day, journal, AI limit
--                              (Clerk sign-in) + account deletion
-- Run AFTER 001–007. Requires PostgreSQL 15+ (Supabase default).
-- How to run: Supabase dashboard → SQL Editor → New query → paste all → Run
--
-- This is the project doc "005_checkins_and_journal.sql", rewritten for
-- Clerk sign-in (see 005_clerk_user_ids.sql):
--   • the caller is public.requesting_user_id() (text), never auth.uid()
--   • user ids are text ('user_2abc…'), never uuid
--   • nothing references auth.users (Clerk users are not in it)
-- and it adds delete_my_account(), which DELETE /api/me calls.
--
-- • The whole file runs as ONE transaction: if anything fails, nothing changes.
-- • Safe to run more than once.
-- • Works whether or not the old doc 005 was already run by hand:
--     – journal_entries / ai_generation_usage with uuid user ids are
--       converted to text in place, and their links to auth.users dropped
--     – consume_ai_generation() is replaced with a text-id version
-- • No rows are deleted, except by delete_my_account() when a user calls it.
-- =====================================================================
--
-- What this adds (or fixes):
--   daily_checkins.checkin_date  – the Singapore calendar date of each check-in
--                                  (computed by the database, can't be faked)
--   one check-in per user per Singapore day (unique index → 409 in the API)
--   journal_entries              – created, or upgraded if it already exists
--   ai_generation_usage          – 20 AI generations per user per Singapore day
--   consume_ai_generation()      – atomic "use one of today's 20" check
--   claim/complete/release_journal_follow_up() – one follow-up per entry
--   delete_my_account()          – deletes every row the caller owns
--
-- Privacy (same rules as before):
--   • Journal entries and AI usage are readable only by their owner.
--     Commanders have no access. No commander policy is added anywhere.
--   • Emotion labels are for the recruit's own view only. Nothing in the
--     database reacts to them (no alerts, no escalation).
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 0. Helpers for this run only (temporary, gone when the session ends)
-- ---------------------------------------------------------------------

-- Adds a named constraint unless one with that name already exists.
create function pg_temp.add_constraint_if_missing(p_table regclass, p_name text, p_definition text)
returns void language plpgsql as $$
begin
  if not exists (select 1 from pg_constraint where conrelid = p_table and conname = p_name) then
    execute format('alter table %s add constraint %I %s', p_table, p_name, p_definition);
  end if;
end $$;

-- Drops every row-level-security policy on a table. Used where older
-- policies may compare with auth.uid(), which fails on a Clerk token.
-- The owner-only policies are recreated straight after.
create function pg_temp.drop_all_policies(p_schema text, p_table text)
returns void language plpgsql as $$
declare
  r record;
begin
  for r in select policyname from pg_policies where schemaname = p_schema and tablename = p_table loop
    execute format('drop policy %I on %I.%I', r.policyname, p_schema, p_table);
  end loop;
end $$;

-- Drops every foreign key from a table to auth.users.
create function pg_temp.drop_auth_user_fks(p_table regclass)
returns void language plpgsql as $$
declare
  r record;
begin
  if to_regclass('auth.users') is null then
    return;
  end if;
  for r in select conname from pg_constraint
            where conrelid = p_table and contype = 'f' and confrelid = 'auth.users'::regclass loop
    execute format('alter table %s drop constraint %I', p_table, r.conname);
  end loop;
end $$;

-- The data type of a column, or null if the column doesn't exist.
create function pg_temp.column_type(p_table text, p_column text)
returns text language sql stable as $$
  select data_type from information_schema.columns
   where table_schema = 'public' and table_name = p_table and column_name = p_column;
$$;


-- ---------------------------------------------------------------------
-- 1. ONE CHECK-IN PER SINGAPORE DAY
-- ---------------------------------------------------------------------
-- 001 allowed several check-ins a day. Before adding the unique rule, stop
-- (and change nothing) if any user already has more than one on a day.
do $$
declare
  v_days integer;
begin
  select count(*) into v_days
  from (
    select user_id, (created_at at time zone 'Asia/Singapore')::date
    from public.daily_checkins
    group by 1, 2
    having count(*) > 1
  ) dup;

  if v_days > 0 then
    raise exception
      '008 stopped, nothing changed: % user-day(s) already have more than one check-in. '
      'Keep one check-in per user per Singapore day (delete or merge the others), then run 008 again.',
      v_days;
  end if;
end $$;

-- The Singapore date, computed by the database from created_at.
alter table public.daily_checkins
  add column if not exists checkin_date date
  generated always as ((created_at at time zone 'Asia/Singapore')::date) stored;

-- The rule itself. Works across concurrent requests and server instances:
-- the second insert for the same day fails with unique_violation (23505).
create unique index if not exists daily_checkins_one_per_day
  on public.daily_checkins (user_id, checkin_date);

-- Lets journal_entries reference a check-in AND prove it's the same user's.
select pg_temp.add_constraint_if_missing('public.daily_checkins', 'daily_checkins_id_user_key', 'unique (id, user_id)');


-- ---------------------------------------------------------------------
-- 2. JOURNAL ENTRIES — create if missing, convert user ids, add anything missing
-- ---------------------------------------------------------------------
-- Minimal table for a fresh project. If the table already exists, this
-- line does nothing and the table is kept.
create table if not exists public.journal_entries (
  id          uuid primary key default gen_random_uuid(),
  user_id     text not null default public.requesting_user_id(),
  entry_type  text not null check (entry_type in ('prompted', 'free_write')),
  content     text not null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- 2a. If user_id is still a uuid (old doc 005 run by hand, or a table made
--     before 005_clerk_user_ids), turn it into text. Policies and the
--     composite check-in link use the column, so they go first; both are
--     recreated below.
do $$
begin
  if pg_temp.column_type('journal_entries', 'user_id') <> 'text' then
    perform pg_temp.drop_all_policies('public', 'journal_entries');
    alter table public.journal_entries drop constraint if exists journal_checkin_same_user;
    perform pg_temp.drop_auth_user_fks('public.journal_entries');
    alter table public.journal_entries alter column user_id drop default;
    alter table public.journal_entries alter column user_id type text using user_id::text;
  end if;
end $$;

-- Whatever happened above: no link to auth.users, default = the caller.
select pg_temp.drop_auth_user_fks('public.journal_entries');
alter table public.journal_entries alter column user_id set default public.requesting_user_id();

alter table public.journal_entries
  -- columns some existing versions already have (kept as they are)
  add column if not exists prompt                  text,
  add column if not exists checkin_id              uuid,
  add column if not exists follow_up_question      text,
  add column if not exists follow_up_answer        text,
  add column if not exists created_at              timestamptz not null default now(),
  add column if not exists updated_at              timestamptz not null default now(),
  -- for the API
  add column if not exists mood_id                 smallint references public.moods(id),
  add column if not exists highkey_id              bigint references public.highkeys(id) on delete set null,
  -- Emotion classifier (j-hartmann/emotion-english-distilroberta-base):
  --   pending → not run yet · classified → label + scores stored
  --   failed  → classifier errored, entry kept, no scores invented
  --   skipped → classifier not configured
  add column if not exists emotion_status          text not null default 'pending',
  add column if not exists emotion_label           text,
  add column if not exists emotion_scores          jsonb,
  add column if not exists emotion_model           text,
  add column if not exists classified_at           timestamptz,
  -- AI follow-up: journal text is only sent to Claude when the recruit has
  -- opted in for THIS entry.
  add column if not exists ai_follow_up_consent    boolean not null default false,
  add column if not exists ai_follow_up_consent_at timestamptz,
  add column if not exists follow_up_requested_at  timestamptz;  -- set while a question is being generated

-- If an older version of the table has an entry_date column, make its default
-- the SINGAPORE date (CURRENT_DATE is the server's UTC date, which is wrong
-- between midnight and 8 am in Singapore). The column itself is kept.
do $$
begin
  if pg_temp.column_type('journal_entries', 'entry_date') is not null then
    alter table public.journal_entries alter column entry_date set default public.sg_today();
  end if;
end $$;

-- Older rows may have a label and scores saved without a status (an early
-- draft of the API did this). Mark them classified so the consistency rule
-- below can be added.
update public.journal_entries
   set emotion_status = 'classified'
 where emotion_status = 'pending'
   and emotion_label is not null
   and emotion_scores is not null;

select pg_temp.add_constraint_if_missing('public.journal_entries', 'journal_entries_entry_type_check',
  $c$check (entry_type in ('prompted', 'free_write'))$c$);
select pg_temp.add_constraint_if_missing('public.journal_entries', 'journal_prompt_length',
  'check (char_length(prompt) between 1 and 500)');
select pg_temp.add_constraint_if_missing('public.journal_entries', 'journal_content_length',
  'check (char_length(content) between 1 and 10000)');
select pg_temp.add_constraint_if_missing('public.journal_entries', 'journal_prompt_matches_type',
  $c$check ((entry_type = 'prompted' and prompt is not null) or (entry_type = 'free_write' and prompt is null))$c$);
select pg_temp.add_constraint_if_missing('public.journal_entries', 'journal_emotion_status_check',
  $c$check (emotion_status in ('pending', 'classified', 'failed', 'skipped'))$c$);
select pg_temp.add_constraint_if_missing('public.journal_entries', 'journal_emotion_label_check',
  $c$check (emotion_label in ('anger', 'disgust', 'fear', 'joy', 'neutral', 'sadness', 'surprise'))$c$);
select pg_temp.add_constraint_if_missing('public.journal_entries', 'journal_emotion_scores_object',
  $c$check (emotion_scores is null or jsonb_typeof(emotion_scores) = 'object')$c$);
select pg_temp.add_constraint_if_missing('public.journal_entries', 'journal_emotion_model_length',
  'check (char_length(emotion_model) <= 200)');
select pg_temp.add_constraint_if_missing('public.journal_entries', 'journal_emotion_consistent',
  $c$check ((emotion_status = 'classified') = (emotion_label is not null and emotion_scores is not null))$c$);
select pg_temp.add_constraint_if_missing('public.journal_entries', 'journal_follow_up_question_length',
  'check (char_length(follow_up_question) between 1 and 300)');
select pg_temp.add_constraint_if_missing('public.journal_entries', 'journal_follow_up_answer_length',
  'check (char_length(follow_up_answer) between 1 and 2000)');
select pg_temp.add_constraint_if_missing('public.journal_entries', 'journal_answer_needs_question',
  'check (follow_up_answer is null or follow_up_question is not null)');
-- The check-in must belong to the same user. If it is deleted, only
-- checkin_id is cleared (PostgreSQL 15+ column-list syntax).
select pg_temp.add_constraint_if_missing('public.journal_entries', 'journal_checkin_same_user',
  'foreign key (checkin_id, user_id) references public.daily_checkins (id, user_id) on delete set null (checkin_id)');

-- Newest first, ties broken by id (matches GET /journal ordering).
create index if not exists journal_entries_user_created_idx
  on public.journal_entries (user_id, created_at desc, id desc);
create index if not exists journal_entries_checkin_idx on public.journal_entries (checkin_id);
create index if not exists journal_entries_highkey_idx on public.journal_entries (highkey_id);

-- Row-level security: only the owner. Any older policies (doc 005's, or the
-- "Users can … own journal entries" set from 005_clerk_user_ids) are
-- replaced by one consistent set, so none can still read auth.uid().
alter table public.journal_entries enable row level security;
select pg_temp.drop_all_policies('public', 'journal_entries');
create policy "own journal: select" on public.journal_entries
  for select to authenticated using (user_id = (select public.requesting_user_id()));
create policy "own journal: insert" on public.journal_entries
  for insert to authenticated with check (user_id = (select public.requesting_user_id()));
create policy "own journal: update" on public.journal_entries
  for update to authenticated
  using (user_id = (select public.requesting_user_id()))
  with check (user_id = (select public.requesting_user_id()));
create policy "own journal: delete" on public.journal_entries
  for delete to authenticated using (user_id = (select public.requesting_user_id()));


-- Guard rails that RLS alone can't express.
create or replace function public.journal_entries_guard()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    -- owner and creation time never change
    new.user_id    := old.user_id;
    new.created_at := old.created_at;
    new.updated_at := now();
  end if;

  -- A BMT event may only be linked if it is on the recruit's own company
  -- schedule. Checked when set or changed, so old entries stay editable
  -- after a company move.
  if new.highkey_id is not null
     and (tg_op = 'INSERT' or new.highkey_id is distinct from old.highkey_id)
     and not exists (
       select 1
       from public.company_highkeys ch
       join public.company_recruits cr on cr.company_id = ch.company_id
       where cr.user_id = new.user_id and ch.highkey_id = new.highkey_id)
  then
    raise exception 'highkey % is not on this recruit''s company schedule', new.highkey_id
      using errcode = 'foreign_key_violation';
  end if;

  -- Record when consent was given; clear it when withdrawn.
  if new.ai_follow_up_consent and (tg_op = 'INSERT' or not old.ai_follow_up_consent) then
    new.ai_follow_up_consent_at := now();
  elsif not new.ai_follow_up_consent then
    new.ai_follow_up_consent_at := null;
  end if;

  return new;
end;
$$;

do $$
begin
  if not exists (select 1 from pg_trigger
                 where tgrelid = 'public.journal_entries'::regclass and tgname = 'journal_entries_guard') then
    create trigger journal_entries_guard
      before insert or update on public.journal_entries
      for each row execute function public.journal_entries_guard();
  end if;
end $$;

revoke execute on function public.journal_entries_guard() from public, anon, authenticated;


-- ---------------------------------------------------------------------
-- 3. AI GENERATION LIMIT — 20 per user per Singapore calendar day
--    Shared by GET /journal/prompt and POST /journal/:id/follow-up.
--    (Insight cards are limited separately to once a day by 004.)
-- ---------------------------------------------------------------------
create table if not exists public.ai_generation_usage (
  user_id          text not null,
  usage_date       date not null,
  total            integer not null default 0 check (total between 0 and 20),
  journal_prompts  integer not null default 0 check (journal_prompts >= 0),
  follow_ups       integer not null default 0 check (follow_ups >= 0),
  updated_at       timestamptz not null default now(),
  primary key (user_id, usage_date)
);

-- If the old doc 005 made this table with uuid ids linked to auth.users,
-- convert it in place (its rows, if any, are kept).
do $$
begin
  if pg_temp.column_type('ai_generation_usage', 'user_id') <> 'text' then
    perform pg_temp.drop_all_policies('public', 'ai_generation_usage');
    perform pg_temp.drop_auth_user_fks('public.ai_generation_usage');
    alter table public.ai_generation_usage alter column user_id type text using user_id::text;
  end if;
end $$;
select pg_temp.drop_auth_user_fks('public.ai_generation_usage');

alter table public.ai_generation_usage enable row level security;
select pg_temp.drop_all_policies('public', 'ai_generation_usage');
create policy "own ai usage: select" on public.ai_generation_usage
  for select to authenticated using (user_id = (select public.requesting_user_id()));
-- No insert/update/delete for clients: only consume_ai_generation() writes.
revoke insert, update, delete on public.ai_generation_usage from anon, authenticated;

-- Use one of today's generations. Atomic: the row lock taken by
-- INSERT … ON CONFLICT DO UPDATE … WHERE serialises concurrent calls, so
-- 21 simultaneous requests still allow exactly 20.
-- Returns { allowed, used, limit, remaining }.
create or replace function public.consume_ai_generation(p_kind text)
returns jsonb
language plpgsql volatile security definer set search_path = public
as $$
declare
  v_uid    text := public.requesting_user_id();
  v_limit  constant integer := 20;
  v_total  integer;
begin
  if v_uid is null then
    raise exception 'not signed in' using errcode = 'insufficient_privilege';
  end if;
  if p_kind is null or p_kind not in ('journal_prompt', 'journal_follow_up') then
    raise exception 'unknown AI generation kind %', p_kind using errcode = 'invalid_parameter_value';
  end if;

  insert into public.ai_generation_usage as u (user_id, usage_date, total, journal_prompts, follow_ups)
  values (v_uid, public.sg_today(), 1,
          (p_kind = 'journal_prompt')::int, (p_kind = 'journal_follow_up')::int)
  on conflict (user_id, usage_date) do update
     set total           = u.total + 1,
         journal_prompts = u.journal_prompts + (p_kind = 'journal_prompt')::int,
         follow_ups      = u.follow_ups + (p_kind = 'journal_follow_up')::int,
         updated_at      = now()
   where u.total < v_limit
  returning total into v_total;

  if v_total is null then
    return jsonb_build_object('allowed', false, 'used', v_limit, 'limit', v_limit, 'remaining', 0);
  end if;
  return jsonb_build_object('allowed', true, 'used', v_total, 'limit', v_limit, 'remaining', v_limit - v_total);
end;
$$;

revoke execute on function public.consume_ai_generation(text) from public, anon;
grant  execute on function public.consume_ai_generation(text) to authenticated;


-- ---------------------------------------------------------------------
-- 4. ONE AI FOLLOW-UP PER ENTRY (claim → generate → complete / release)
--    These run as the caller, so RLS limits them to the caller's own entries.
-- ---------------------------------------------------------------------
-- Returns { status } where status is one of:
--   claimed | exists (with question) | in_progress | consent_required | not_found
create or replace function public.claim_journal_follow_up(p_entry_id uuid)
returns jsonb
language plpgsql volatile security invoker set search_path = public
as $$
declare
  e public.journal_entries%rowtype;
begin
  select * into e from public.journal_entries where id = p_entry_id for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if e.follow_up_question is not null then
    return jsonb_build_object('status', 'exists', 'question', e.follow_up_question);
  end if;
  if not e.ai_follow_up_consent then
    return jsonb_build_object('status', 'consent_required');
  end if;
  -- Another request is generating right now (stale after 2 minutes).
  if e.follow_up_requested_at is not null and e.follow_up_requested_at > now() - interval '2 minutes' then
    return jsonb_build_object('status', 'in_progress');
  end if;

  update public.journal_entries set follow_up_requested_at = now() where id = p_entry_id;
  return jsonb_build_object('status', 'claimed');
end;
$$;

-- Saves the question only if none exists yet. Returns true if saved.
create or replace function public.complete_journal_follow_up(p_entry_id uuid, p_question text)
returns boolean
language plpgsql volatile security invoker set search_path = public
as $$
begin
  update public.journal_entries
     set follow_up_question = p_question, follow_up_requested_at = null
   where id = p_entry_id and follow_up_question is null and ai_follow_up_consent;
  return found;
end;
$$;

create or replace function public.release_journal_follow_up(p_entry_id uuid)
returns void
language sql volatile security invoker set search_path = public
as $$
  update public.journal_entries set follow_up_requested_at = null
   where id = p_entry_id and follow_up_question is null;
$$;

revoke execute on function public.claim_journal_follow_up(uuid)          from public, anon;
revoke execute on function public.complete_journal_follow_up(uuid, text) from public, anon;
revoke execute on function public.release_journal_follow_up(uuid)        from public, anon;
grant  execute on function public.claim_journal_follow_up(uuid)          to authenticated;
grant  execute on function public.complete_journal_follow_up(uuid, text) to authenticated;
grant  execute on function public.release_journal_follow_up(uuid)        to authenticated;


-- ---------------------------------------------------------------------
-- 5. DELETE_MY_ACCOUNT — called by DELETE /api/me before the Clerk user
--    is deleted. Deletes every row the caller owns and returns how many.
--    Safe to call again: a retry finds nothing and returns 0.
--
--    Rows that belong to OTHER people but name this user (a company they
--    created, a recruit they enrolled, a join code they made) are kept, with
--    the name cleared, so a commander leaving doesn't break their company.
--    A commander's company_commanders links go with their commanders row.
--    The demo account is refused by the API before this is called.
--
--    A hand-made delete_my_account() may already exist in the database,
--    possibly returning something other than integer, which CREATE OR
--    REPLACE can't change. It is dropped and replaced by this version,
--    which returns the row count the API logs.
-- ---------------------------------------------------------------------
drop function if exists public.delete_my_account();
create function public.delete_my_account()
returns integer
language plpgsql volatile security definer set search_path = public
as $$
declare
  v_uid    text := public.requesting_user_id();
  v_total  integer := 0;
  v_n      integer;
  t        text;
begin
  if v_uid is null then
    raise exception 'not signed in' using errcode = 'insufficient_privilege';
  end if;

  -- Other people's rows: forget who made them, keep the rows.
  update public.companies        set created_by  = null where created_by  = v_uid;
  update public.company_recruits set enrolled_by = null where enrolled_by = v_uid and user_id <> v_uid;
  if to_regclass('public.join_codes') is not null then
    update public.join_codes set created_by = null where created_by = v_uid;
  end if;

  -- The caller's own rows. Check-ins and enrolment go before the insight
  -- tables, because deleting them bumps insight_state through triggers.
  -- Tables that only exist in some databases are skipped where missing;
  -- user_id::text also matches a table that still has uuid ids.
  foreach t in array array[
    'journal_entries', 'daily_checkins', 'tool_sessions', 'handoff_requests',
    'company_recruits', 'insights', 'insight_state', 'ai_generation_usage',
    'join_code_attempts', 'profiles', 'onboarding_preferences', 'ai_usage_log',
    'commanders'
  ] loop
    if exists (select 1 from information_schema.columns
                where table_schema = 'public' and table_name = t and column_name = 'user_id') then
      execute format('delete from public.%I where user_id::text = $1', t) using v_uid;
      get diagnostics v_n = row_count;
      v_total := v_total + v_n;
    end if;
  end loop;

  return v_total;
end;
$$;

revoke execute on function public.delete_my_account() from public, anon;
grant  execute on function public.delete_my_account() to authenticated;

commit;

-- =====================================================================
-- AFTER RUNNING
-- • In the backend repo, delete db/migrations/001_checkins_journal.sql
--   (an older draft: wrong table name `checkins`, and an ai_usage_log table
--   that this file's ai_generation_usage replaces).
-- • If an ai_usage_log table exists in the database from that draft, it is
--   no longer used. It is left in place; drop it once you're sure:
--     drop table if exists public.ai_usage_log;
--
-- HANDY QUERIES (not run automatically)
-- My check-in today:   select * from daily_checkins where user_id = requesting_user_id() and checkin_date = sg_today();
-- My AI use today:     select * from ai_generation_usage where user_id = requesting_user_id() and usage_date = sg_today();
-- =====================================================================

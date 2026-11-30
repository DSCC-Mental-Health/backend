-- 005_clerk_user_ids.sql
--
-- Sign-in is Clerk's, and Supabase trusts Clerk session tokens (third-party
-- auth). Clerk user ids look like 'user_2abc…': text, not uuid, and they
-- never appear in auth.users. auth.uid() casts the token's `sub` to uuid, so
-- it fails on a Clerk token. This migration:
--   1. makes requesting_user_id() return the token's `sub` as text
--   2. turns every user-id column into text and drops the links to auth.users
--   3. points every function and policy at requesting_user_id()
-- Supabase's own tokens keep working: their `sub` is a uuid, read as text.
--
-- Applied to the DSCC project on 2026-11-14, when every table holding user
-- rows was empty.
--
-- journal_entries and onboarding_preferences exist in the live database but
-- in no earlier file here, so section 6 is skipped where they don't exist.


-- ---------------------------------------------------------------------
-- 1. Who is calling: the `sub` claim of the request's token, as text.
--    (Replaces an earlier draft of this function that had no RETURN.)
-- ---------------------------------------------------------------------
create or replace function public.requesting_user_id()
returns text
language sql
stable
set search_path = ''
as $$
  select nullif(auth.jwt() ->> 'sub', '');
$$;


-- ---------------------------------------------------------------------
-- 2. Drop the policies that compare a user-id column with auth.uid().
--    Postgres won't change the type of a column a policy uses.
--    They are recreated in section 5.
-- ---------------------------------------------------------------------
drop policy if exists "see own commander row"          on public.commanders;
drop policy if exists "commanders create companies"    on public.companies;
drop policy if exists "see own company assignments"    on public.company_commanders;
drop policy if exists "recruit sees own enrolment"     on public.company_recruits;
drop policy if exists "own checkins: select"           on public.daily_checkins;
drop policy if exists "own checkins: insert"           on public.daily_checkins;
drop policy if exists "own checkins: update"           on public.daily_checkins;
drop policy if exists "own checkins: delete"           on public.daily_checkins;
drop policy if exists "own handoffs: select"           on public.handoff_requests;
drop policy if exists "own handoffs: insert (flag on)" on public.handoff_requests;
drop policy if exists "own handoffs: delete"           on public.handoff_requests;
drop policy if exists "own insights: select"           on public.insights;
drop policy if exists "own profile: select"            on public.profiles;
drop policy if exists "own profile: insert"            on public.profiles;
drop policy if exists "own profile: update"            on public.profiles;
drop policy if exists "own tool sessions: select"      on public.tool_sessions;
drop policy if exists "own tool sessions: insert"      on public.tool_sessions;
drop policy if exists "own tool sessions: delete"      on public.tool_sessions;


-- ---------------------------------------------------------------------
-- 3. User-id columns: uuid -> text, no reference to auth.users,
--    defaults from requesting_user_id().
-- ---------------------------------------------------------------------

-- commanders <- company_commanders (the one link between two of our tables)
alter table public.company_commanders drop constraint company_commanders_user_id_fkey;

alter table public.commanders drop constraint commanders_user_id_fkey;
alter table public.commanders alter column user_id type text using user_id::text;

alter table public.company_commanders alter column user_id type text using user_id::text;
alter table public.company_commanders
  add constraint company_commanders_user_id_fkey
  foreign key (user_id) references public.commanders (user_id) on delete cascade;

-- companies.created_by
alter table public.companies drop constraint companies_created_by_fkey;
alter table public.companies alter column created_by drop default;
alter table public.companies alter column created_by type text using created_by::text;
alter table public.companies alter column created_by set default public.requesting_user_id();

-- company_recruits
alter table public.company_recruits drop constraint company_recruits_user_id_fkey;
alter table public.company_recruits drop constraint company_recruits_enrolled_by_fkey;
alter table public.company_recruits alter column user_id type text using user_id::text;
alter table public.company_recruits alter column enrolled_by drop default;
alter table public.company_recruits alter column enrolled_by type text using enrolled_by::text;
alter table public.company_recruits alter column enrolled_by set default public.requesting_user_id();

-- daily_checkins
alter table public.daily_checkins drop constraint daily_checkins_user_id_fkey;
alter table public.daily_checkins alter column user_id drop default;
alter table public.daily_checkins alter column user_id type text using user_id::text;
alter table public.daily_checkins alter column user_id set default public.requesting_user_id();

-- handoff_requests
alter table public.handoff_requests drop constraint handoff_requests_user_id_fkey;
alter table public.handoff_requests alter column user_id drop default;
alter table public.handoff_requests alter column user_id type text using user_id::text;
alter table public.handoff_requests alter column user_id set default public.requesting_user_id();

-- insight_state, insights (written by the service role only: no default)
alter table public.insight_state drop constraint insight_state_user_id_fkey;
alter table public.insight_state alter column user_id type text using user_id::text;

alter table public.insights drop constraint insights_user_id_fkey;
alter table public.insights alter column user_id type text using user_id::text;

-- profiles
alter table public.profiles drop constraint profiles_user_id_fkey;
alter table public.profiles alter column user_id drop default;
alter table public.profiles alter column user_id type text using user_id::text;
alter table public.profiles alter column user_id set default public.requesting_user_id();

-- tool_sessions
alter table public.tool_sessions drop constraint tool_sessions_user_id_fkey;
alter table public.tool_sessions alter column user_id drop default;
alter table public.tool_sessions alter column user_id type text using user_id::text;
alter table public.tool_sessions alter column user_id set default public.requesting_user_id();


-- ---------------------------------------------------------------------
-- 4. Functions.
-- ---------------------------------------------------------------------

-- 4a. Every function that reads auth.uid() reads requesting_user_id()
--     instead. Nothing else in them changes, and their grants are kept:
--     insight_data_through, insight_patterns, insight_stats, is_commander,
--     is_company_commander, my_company_id, my_membership.
do $$
declare
  f record;
begin
  for f in
    select pg_get_functiondef(p.oid) as def
      from pg_proc p
     where p.pronamespace = 'public'::regnamespace
       and p.prokind = 'f'
       and pg_get_functiondef(p.oid) like '%auth.uid()%'
  loop
    execute replace(f.def, 'auth.uid()', 'public.requesting_user_id()');
  end loop;
end;
$$;

-- 4b. The insight-generation functions take the user id as a parameter:
--     `p_user_id uuid` becomes `p_user_id text`. A different parameter type
--     is a different function, so the uuid versions are dropped.
do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure::text as signature, pg_get_functiondef(p.oid) as def
      from pg_proc p
     where p.pronamespace = 'public'::regnamespace
       and p.proname in ('claim_insight_generation', 'complete_insight_generation', 'fail_insight_generation')
       and pg_get_function_identity_arguments(p.oid) like 'p_user_id uuid%'
  loop
    execute 'drop function ' || f.signature;
    execute replace(f.def, 'p_user_id uuid', 'p_user_id text');
  end loop;
end;
$$;

-- New functions start out callable by everyone; these three are for the
-- service role only, as in 004.
revoke all on function public.claim_insight_generation(text, integer)            from public, anon, authenticated;
revoke all on function public.complete_insight_generation(text, uuid, jsonb, text) from public, anon, authenticated;
revoke all on function public.fail_insight_generation(text, uuid, text)          from public, anon, authenticated;
grant execute on function public.claim_insight_generation(text, integer)            to service_role;
grant execute on function public.complete_insight_generation(text, uuid, jsonb, text) to service_role;
grant execute on function public.fail_insight_generation(text, uuid, text)          to service_role;


-- ---------------------------------------------------------------------
-- 5. The policies from section 2, now comparing with requesting_user_id().
--    `(select …)` lets Postgres work the id out once per query, not per row.
-- ---------------------------------------------------------------------
create policy "see own commander row" on public.commanders
  for select to authenticated using (user_id = (select public.requesting_user_id()));

create policy "commanders create companies" on public.companies
  for insert to authenticated
  with check (public.is_commander() and created_by = (select public.requesting_user_id()));

create policy "see own company assignments" on public.company_commanders
  for select to authenticated using (user_id = (select public.requesting_user_id()));

create policy "recruit sees own enrolment" on public.company_recruits
  for select to authenticated using (user_id = (select public.requesting_user_id()));

create policy "own checkins: select" on public.daily_checkins
  for select to authenticated using (user_id = (select public.requesting_user_id()));
create policy "own checkins: insert" on public.daily_checkins
  for insert to authenticated with check (user_id = (select public.requesting_user_id()));
create policy "own checkins: update" on public.daily_checkins
  for update to authenticated
  using (user_id = (select public.requesting_user_id()))
  with check (user_id = (select public.requesting_user_id()));
create policy "own checkins: delete" on public.daily_checkins
  for delete to authenticated using (user_id = (select public.requesting_user_id()));

create policy "own handoffs: select" on public.handoff_requests
  for select to authenticated using (user_id = (select public.requesting_user_id()));
create policy "own handoffs: insert (flag on)" on public.handoff_requests
  for insert to authenticated
  with check (user_id = (select public.requesting_user_id()) and public.flag_enabled('paracounsellor_handoff'));
create policy "own handoffs: delete" on public.handoff_requests
  for delete to authenticated using (user_id = (select public.requesting_user_id()));

create policy "own insights: select" on public.insights
  for select to authenticated using (user_id = (select public.requesting_user_id()));

create policy "own profile: select" on public.profiles
  for select to authenticated using (user_id = (select public.requesting_user_id()));
create policy "own profile: insert" on public.profiles
  for insert to authenticated with check (user_id = (select public.requesting_user_id()));
create policy "own profile: update" on public.profiles
  for update to authenticated
  using (user_id = (select public.requesting_user_id()))
  with check (user_id = (select public.requesting_user_id()));

create policy "own tool sessions: select" on public.tool_sessions
  for select to authenticated using (user_id = (select public.requesting_user_id()));
create policy "own tool sessions: insert" on public.tool_sessions
  for insert to authenticated with check (user_id = (select public.requesting_user_id()));
create policy "own tool sessions: delete" on public.tool_sessions
  for delete to authenticated using (user_id = (select public.requesting_user_id()));


-- ---------------------------------------------------------------------
-- 6. journal_entries and onboarding_preferences: the same three steps.
--    Their policies keep the role they had (public).
-- ---------------------------------------------------------------------
do $$
begin
  if to_regclass('public.journal_entries') is not null then
    drop policy if exists "Users can view own journal entries"   on public.journal_entries;
    drop policy if exists "Users can insert own journal entries" on public.journal_entries;
    drop policy if exists "Users can update own journal entries" on public.journal_entries;
    drop policy if exists "Users can delete own journal entries" on public.journal_entries;

    alter table public.journal_entries drop constraint if exists journal_entries_user_id_fkey;
    alter table public.journal_entries alter column user_id type text using user_id::text;

    create policy "Users can view own journal entries" on public.journal_entries
      for select using (user_id = (select public.requesting_user_id()));
    create policy "Users can insert own journal entries" on public.journal_entries
      for insert with check (user_id = (select public.requesting_user_id()));
    create policy "Users can update own journal entries" on public.journal_entries
      for update
      using (user_id = (select public.requesting_user_id()))
      with check (user_id = (select public.requesting_user_id()));
    create policy "Users can delete own journal entries" on public.journal_entries
      for delete using (user_id = (select public.requesting_user_id()));
  end if;

  if to_regclass('public.onboarding_preferences') is not null then
    drop policy if exists "Users can view own onboarding preferences"   on public.onboarding_preferences;
    drop policy if exists "Users can insert own onboarding preferences" on public.onboarding_preferences;
    drop policy if exists "Users can update own onboarding preferences" on public.onboarding_preferences;
    drop policy if exists "Users can delete own onboarding preferences" on public.onboarding_preferences;

    alter table public.onboarding_preferences drop constraint if exists onboarding_preferences_user_id_fkey;
    alter table public.onboarding_preferences alter column user_id type text using user_id::text;

    create policy "Users can view own onboarding preferences" on public.onboarding_preferences
      for select using (user_id = (select public.requesting_user_id()));
    create policy "Users can insert own onboarding preferences" on public.onboarding_preferences
      for insert with check (user_id = (select public.requesting_user_id()));
    create policy "Users can update own onboarding preferences" on public.onboarding_preferences
      for update
      using (user_id = (select public.requesting_user_id()))
      with check (user_id = (select public.requesting_user_id()));
    create policy "Users can delete own onboarding preferences" on public.onboarding_preferences
      for delete using (user_id = (select public.requesting_user_id()));
  end if;
end;
$$;

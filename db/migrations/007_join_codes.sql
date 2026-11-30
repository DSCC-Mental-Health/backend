-- 007_join_codes.sql
--
-- Recruits join their company themselves, with a code their section
-- commander shares (e.g. BRAVO-P3-S2-7K2Q). One code places them in a
-- company, a platoon and a section.
--
-- Until now only a commander could create a company_recruits row, and most
-- of the API refuses anyone without one (requireRecruit).
--
--   1. company_recruits records the platoon and section
--   2. join_codes: one row per code, managed by the company's commanders
--   3. join_code_attempts: wrong guesses, for the attempt limit
--   4. functions the API calls as the recruit:
--        preview_join_code(code)  what a code would join, without joining
--        join_with_code(code)     join (or move to) that section
--        leave_company()          remove the caller's own enrolment
--        my_platoon()             the caller's current enrolment
--
-- Recruits never read join_codes: a code is a secret. The functions are
-- SECURITY DEFINER and only ever act for requesting_user_id().
--
-- Applied to the DSCC project on 2026-11-14.


-- ---------------------------------------------------------------------
-- 1. Where in the company a recruit sits. Null for recruits a commander
--    enrolled without saying.
-- ---------------------------------------------------------------------
alter table public.company_recruits
  add column platoon smallint,
  add column section smallint;

alter table public.company_recruits
  add constraint company_recruits_platoon_range check (platoon is null or platoon between 1 and 20),
  add constraint company_recruits_section_range check (section is null or section between 1 and 20);


-- ---------------------------------------------------------------------
-- 2. JOIN_CODES
--    `code` is stored normalised: capitals and digits only, no dashes
--    ('BRAVOP3S27K2Q'). The trigger below normalises whatever is written.
-- ---------------------------------------------------------------------
create function public.normalise_join_code(p_code text)
returns text
language sql immutable set search_path = ''
as $$ select upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g')); $$;

create table public.join_codes (
  id          bigint generated always as identity primary key,
  code        text not null unique,
  company_id  bigint not null references public.companies(id) on delete cascade,
  platoon     smallint not null check (platoon between 1 and 20),
  section     smallint not null check (section between 1 and 20),
  active      boolean not null default true,
  expires_at  timestamptz,                         -- null = until the company's end_date (POP)
  created_by  text default public.requesting_user_id(),
  created_at  timestamptz not null default now(),

  constraint join_codes_code_format check (code ~ '^[A-Z0-9]{8,32}$')
);

create index join_codes_company_idx on public.join_codes (company_id);

create function public.join_codes_normalise()
returns trigger
language plpgsql set search_path = ''
as $$
begin
  new.code := public.normalise_join_code(new.code);
  return new;
end;
$$;

create trigger join_codes_normalise
  before insert or update of code on public.join_codes
  for each row execute function public.join_codes_normalise();

alter table public.join_codes enable row level security;

create policy "company commanders read codes" on public.join_codes
  for select to authenticated using (public.is_company_commander(company_id));
create policy "company commanders add codes" on public.join_codes
  for insert to authenticated with check (public.is_company_commander(company_id));
create policy "company commanders change codes" on public.join_codes
  for update to authenticated
  using (public.is_company_commander(company_id))
  with check (public.is_company_commander(company_id));
create policy "company commanders remove codes" on public.join_codes
  for delete to authenticated using (public.is_company_commander(company_id));


-- ---------------------------------------------------------------------
-- 3. JOIN_CODE_ATTEMPTS — one row per wrong guess. No policies and no
--    grants: only the functions below touch it.
-- ---------------------------------------------------------------------
create table public.join_code_attempts (
  id            bigint generated always as identity primary key,
  user_id       text not null,
  attempted_at  timestamptz not null default now()
);

create index join_code_attempts_user_time_idx on public.join_code_attempts (user_id, attempted_at desc);

alter table public.join_code_attempts enable row level security;
revoke all on public.join_code_attempts from anon, authenticated;


-- ---------------------------------------------------------------------
-- 4. FUNCTIONS
--    Each returns jsonb. A refusal is { ok: false, reason } with reason
--    'not_found' | 'expired' | 'too_many_attempts' | 'commander'.
-- ---------------------------------------------------------------------

-- What a code would join. Ten wrong guesses in 15 minutes lock the caller
-- out for the rest of that window; a right or an expired code isn't a guess.
create function public.preview_join_code(p_code text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_user   text := public.requesting_user_id();
  v_code   text := public.normalise_join_code(p_code);
  v_wrong  integer;
  j        record;
begin
  if v_user is null then
    raise exception 'not signed in' using errcode = 'insufficient_privilege';
  end if;

  select count(*) into v_wrong
    from public.join_code_attempts
   where user_id = v_user and attempted_at > now() - interval '15 minutes';
  if v_wrong >= 10 then
    return jsonb_build_object('ok', false, 'reason', 'too_many_attempts');
  end if;

  select jc.active, jc.expires_at, jc.platoon, jc.section,
         c.id as company_id, c.name as company, c.batch_number as cohort, c.end_date
    into j
    from public.join_codes jc
    join public.companies c on c.id = jc.company_id
   where jc.code = v_code;

  if not found then
    delete from public.join_code_attempts
     where user_id = v_user and attempted_at < now() - interval '1 day';
    insert into public.join_code_attempts (user_id) values (v_user);
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  -- Switched off, past its own expiry, or the company has passed out.
  if not j.active
     or (j.expires_at is not null and j.expires_at <= now())
     or j.end_date < public.sg_today() then
    return jsonb_build_object('ok', false, 'reason', 'expired');
  end if;

  return jsonb_build_object(
    'ok', true,
    'company_id', j.company_id, 'company', j.company, 'cohort', j.cohort,
    'platoon', j.platoon, 'section', j.section, 'ends_on', j.end_date);
end;
$$;

-- Join that section, or move to it if already enrolled somewhere.
create function public.join_with_code(p_code text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_user  text := public.requesting_user_id();
  v_now   timestamptz := now();
  r       jsonb;
begin
  r := public.preview_join_code(p_code);          -- also checks sign-in and the attempt limit
  if not (r ->> 'ok')::boolean then
    return r;
  end if;

  if exists (select 1 from public.commanders where user_id = v_user) then
    return jsonb_build_object('ok', false, 'reason', 'commander');
  end if;

  insert into public.company_recruits (user_id, company_id, platoon, section, enrolled_by, enrolled_at)
  values (v_user, (r ->> 'company_id')::bigint, (r ->> 'platoon')::smallint, (r ->> 'section')::smallint, v_user, v_now)
  on conflict (user_id) do update
     set company_id  = excluded.company_id,
         platoon     = excluded.platoon,
         section     = excluded.section,
         enrolled_by = excluded.enrolled_by,
         enrolled_at = excluded.enrolled_at;

  return r || jsonb_build_object('linked_at', v_now);
end;
$$;

-- Stop counting toward the company's totals. The caller's own check-ins,
-- journal and the rest are untouched.
create function public.leave_company()
returns boolean
language plpgsql security definer set search_path = public
as $$
declare
  v_user text := public.requesting_user_id();
begin
  if v_user is null then
    raise exception 'not signed in' using errcode = 'insufficient_privilege';
  end if;
  delete from public.company_recruits where user_id = v_user;
  return found;
end;
$$;

-- The caller's enrolment, or null. Runs as the caller: row-level security
-- already limits company_recruits to their own row.
create function public.my_platoon()
returns jsonb
language sql stable security invoker set search_path = public
as $$
  select jsonb_build_object(
    'company_id', c.id, 'company', c.name, 'cohort', c.batch_number,
    'platoon', cr.platoon, 'section', cr.section,
    'linked_at', cr.enrolled_at, 'ends_on', c.end_date)
    from public.company_recruits cr
    join public.companies c on c.id = cr.company_id
   where cr.user_id = public.requesting_user_id();
$$;

revoke execute on function public.preview_join_code(text) from public, anon;
revoke execute on function public.join_with_code(text)    from public, anon;
revoke execute on function public.leave_company()         from public, anon;
revoke execute on function public.my_platoon()            from public, anon;
grant execute on function public.preview_join_code(text) to authenticated;
grant execute on function public.join_with_code(text)    to authenticated;
grant execute on function public.leave_company()         to authenticated;
grant execute on function public.my_platoon()            to authenticated;

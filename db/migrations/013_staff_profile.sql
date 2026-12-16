-- Profile-only verification for GET /me. Run after 012 on a reviewed
-- schema. The withdrawn 011 dashboard draft is not a prerequisite.
begin;

create table public.commander_organizations (
  company_id bigint primary key references public.companies(id) on delete cascade,
  clerk_org_id text not null unique check (clerk_org_id ~ '^org_[A-Za-z0-9_]+$')
);

-- delete_my_account() deletes the caller's commanders row (008), which
-- removes their audit rows too. Never store a code, request body or note.
create table public.commander_access_log (
  id bigint generated always as identity primary key,
  user_id text not null default public.requesting_user_id()
    references public.commanders(user_id) on delete cascade,
  action text not null,
  company_id bigint,
  platoon integer,
  section integer,
  attempted_at timestamptz not null default now(),
  outcome text not null
);
create index commander_log_user_time on public.commander_access_log (user_id, attempted_at desc);
-- No direct API access, even for commanders. Only the audited function
-- below may use these tables for a request.
alter table public.commander_organizations enable row level security;
alter table public.commander_access_log enable row level security;
revoke all on public.commander_organizations, public.commander_access_log from public, anon, authenticated;

-- Existing self-read policies and the join/leave functions remain. Do
-- not let a commander read the enrolment roster or manage individual rows.
drop policy if exists "company commanders see their recruits" on public.company_recruits;
drop policy if exists "company commanders enrol recruits" on public.company_recruits;
drop policy if exists "company commanders move recruits" on public.company_recruits;
drop policy if exists "company commanders remove recruits" on public.company_recruits;

-- Schedule reads still use /events. Direct writes and code access must not
-- bypass staff assignment checks. Only admins provision the
-- company/org relationship, staff assignments and high-key catalogue.
revoke insert, update, delete on public.company_highkeys, public.company_commanders,
  public.commanders, public.companies, public.highkeys, public.company_recruits
  from public, anon, authenticated;
revoke all on public.join_codes from public, anon, authenticated;

-- Return just the caller's verified role, never a unit tree, codes or roster.
-- The active staff organisation and unit claims must be signed by Clerk.
create function public.my_staff_role()
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  uid text := public.requesting_user_id();
  claims jsonb := auth.jwt();
  org text;
  staff text;
  assigned_p integer;
  assigned_s integer;
  unit_id bigint;
  outcome text := 'forbidden';
begin
  if uid is null or not exists (select 1 from public.commanders where user_id = uid) then
    return jsonb_build_object('status', 'forbidden');
  end if;

  if claims ? 'o' then
    org := claims #>> '{o,id}';
    staff := claims #>> '{o,rol}';
  else
    org := claims ->> 'org_id';
    staff := claims ->> 'org_role';
  end if;
  staff := upper(regexp_replace(staff, '^org:', ''));

  select cc.company_id into unit_id
    from public.company_commanders cc
    join public.commander_organizations co on co.company_id = cc.company_id
   where cc.user_id = uid and co.clerk_org_id = org
   for share of cc, co;

  if staff in ('PC','PS','SC') and (claims ->> 'platoon') ~ '^([1-9]|1[0-9]|20)$' then
    assigned_p := (claims ->> 'platoon')::integer;
  end if;
  if staff = 'SC' and (claims ->> 'section') ~ '^([1-9]|1[0-9]|20)$' then
    assigned_s := (claims ->> 'section')::integer;
  end if;

  if unit_id is not null and (
    staff in ('CO','OC')
    or (staff in ('PC','PS') and assigned_p is not null)
    or (staff = 'SC' and assigned_p is not null and assigned_s is not null)
  ) then
    outcome := 'ok';
  end if;

  insert into public.commander_access_log (action, company_id, platoon, section, outcome)
    values ('scope', unit_id, assigned_p, assigned_s, outcome);
  if outcome = 'ok' then
    return jsonb_build_object('status', outcome, 'role', staff);
  end if;
  return jsonb_build_object('status', outcome);
end;
$$;

revoke execute on function public.my_staff_role() from public, anon, authenticated;
grant execute on function public.my_staff_role() to authenticated;

commit;

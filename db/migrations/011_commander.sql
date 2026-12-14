-- Commander access is the intersection of two admin-controlled assignments:
--  * a company_commanders row for the caller, and
--  * the signed, active Clerk organization for that company.
-- The mapping is provisioned by a database administrator, never by clients.
-- No recruit data or health aggregates are read by these operations.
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
  highkey_id bigint,
  days integer,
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
-- circumvent the new role, unit and audit checks. Only admins provision the
-- company/org relationship, staff assignments and high-key catalogue.
revoke insert, update, delete on public.company_highkeys, public.company_commanders,
  public.commanders, public.companies, public.highkeys, public.company_recruits
  from public, anon, authenticated;
revoke all on public.join_codes from public, anon, authenticated;

-- Keep the caller's identity and role out of RPC parameters. Supabase
-- verifies the Clerk session independently. v2 stores the active org in o;
-- v1 used org_id and org_role. The custom platoon / section claims must
-- come from staff membership metadata, never user-editable metadata.
create function public.commander_request(
  p_action text, p_company_id bigint default null,
  p_platoon integer default null, p_section integer default null,
  p_highkey_id bigint default null, p_changes jsonb default '{}',
  p_days integer default null, p_code_id bigint default null,
  p_invalid boolean default false
) returns jsonb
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
  unit_name text;
  ends date;
  scope_p integer;
  scope_s integer;
  result jsonb := '{}';
  outcome text := 'forbidden';
  event public.company_highkeys%rowtype;
  code_row public.join_codes%rowtype;
  prefix text;
  suffix text;
  attempt integer;
begin
  if uid is null or not exists (select 1 from public.commanders where user_id = uid)
     or p_action is null or p_action not in ('scope','overview','patterns','insights',
       'add','edit','remove','list_codes','create_code','disable_code') then
    return jsonb_build_object('status','forbidden');
  end if;

  if claims ? 'o' then
    org := claims #>> '{o,id}';
    staff := claims #>> '{o,rol}';
  else
    org := claims ->> 'org_id';
    staff := claims ->> 'org_role';
  end if;
  staff := upper(regexp_replace(staff, '^org:', ''));

  select c.id, c.name, c.end_date into unit_id, unit_name, ends
    from public.company_commanders cc
    join public.commander_organizations co on co.company_id = cc.company_id
    join public.companies c on c.id = cc.company_id
   where cc.user_id = uid and co.clerk_org_id = org
   for share of cc, co;
  if staff in ('PC','PS','SC') and (claims ->> 'platoon') ~ '^([1-9]|1[0-9]|20)$' then
    assigned_p := (claims ->> 'platoon')::integer;
  end if;
  if staff = 'SC' and (claims ->> 'section') ~ '^([1-9]|1[0-9]|20)$' then
    assigned_s := (claims ->> 'section')::integer;
  end if;
  scope_p := coalesce(p_platoon, assigned_p);
  scope_s := coalesce(p_section, assigned_s);

  -- A labelled block lets all requests, including refusals, reach the
  -- audit insert. An audit failure rolls the whole operation back.
  <<operation>>
  begin
    if unit_id is null or staff is null or staff not in ('SC','PS','PC','OC','CO')
       or (staff in ('SC','PS','PC') and assigned_p is null)
       or (staff = 'SC' and assigned_s is null) then
      exit operation;
    end if;
    if p_invalid is not false then
      outcome := 'invalid';
      exit operation;
    end if;
    if p_action <> 'scope' and p_company_id is distinct from unit_id then
      exit operation;
    end if;
    if (p_platoon is not null and p_platoon not between 1 and 20)
       or (p_section is not null and p_section not between 1 and 20)
       or (p_section is not null and p_platoon is null)
       or (p_days is not null and p_days not between 1 and 366) then
      outcome := 'invalid';
      exit operation;
    end if;

    if p_action = 'scope' then
      -- Unit structure comes from section codes, never from usage or
      -- enrolments. The API builds a tree using only these unit numbers.
      result := jsonb_build_object(
        'companyId', unit_id, 'name', unit_name, 'role', staff,
        'platoon', assigned_p, 'section', assigned_s,
        'children', coalesce((
          select jsonb_agg(distinct case when staff = 'OC' then jc.platoon else jc.section end)
            from public.join_codes jc
           where jc.company_id = unit_id
             and (staff = 'OC' or (staff in ('PC','PS') and jc.platoon = assigned_p))
        ), '[]'::jsonb),
        'highkeys', coalesce((
          select jsonb_agg(jsonb_build_object('highkeyId', h.id, 'name', h.name) order by h.id)
            from public.highkeys h
        ), '[]'::jsonb)
      );
      outcome := 'ok';
      exit operation;
    end if;

    if p_action in ('overview','patterns','insights') then
      if (assigned_p is not null and p_platoon is distinct from assigned_p)
         or (assigned_s is not null and p_section is distinct from assigned_s)
         or (staff = 'CO' and p_platoon is not null)
         or (staff = 'OC' and p_section is not null) then
        exit operation;
      end if;
      -- No professional sign-off for thresholds, group size or protection
      -- against subtraction. Do not query any health table, even for counts.
      outcome := 'disabled';
      exit operation;
    end if;

    if p_action = 'list_codes' then
      select jsonb_build_object('codes', coalesce(jsonb_agg(
        jsonb_build_object('id', j.id, 'code', j.code, 'platoon', j.platoon,
          'section', j.section, 'active', j.active, 'expiresAt', j.expires_at)
        order by j.platoon, j.section, j.created_at desc), '[]'::jsonb))
        into result from public.join_codes j
       where j.company_id = unit_id
         and (assigned_p is null or j.platoon = assigned_p)
         and (assigned_s is null or j.section = assigned_s);
      outcome := 'ok';
      exit operation;
    end if;

    if staff = 'CO' then exit operation; end if;
    if p_action in ('create_code','disable_code') then
      if p_action = 'create_code' then
        if p_platoon is null or p_section is null
           or (assigned_p is not null and assigned_p <> p_platoon)
           or (assigned_s is not null and assigned_s <> p_section) then
          exit operation;
        end if;
        -- Serialize competing creations, including when no previous code exists.
        select end_date into ends from public.companies where id = unit_id for update;
        if ends < public.sg_today() then
          outcome := 'ended';
          exit operation;
        end if;
        if exists (select 1 from public.join_codes j
                    where j.company_id = unit_id and j.platoon = p_platoon and j.section = p_section
                      and j.active and (j.expires_at is null or j.expires_at > now())) then
          outcome := 'duplicate';
          exit operation;
        end if;
        prefix := left(regexp_replace(upper(split_part(trim(unit_name),' ',1)), '[^A-Z0-9]','','g'), 8);
        prefix := coalesce(nullif(prefix,''),'UNIT') || 'P' || p_platoon || 'S' || p_section;
        for attempt in 1..5 loop
          -- Four independent symbols from the random bytes of UUIDv4.
          select string_agg(substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789',
                     1 + get_byte(uuid_send(gen_random_uuid()), i) % 32, 1), '' order by i)
            into suffix from generate_series(0,3) i;
          insert into public.join_codes(code, company_id, platoon, section)
            values (prefix || suffix, unit_id, p_platoon, p_section)
            on conflict (code) do nothing returning * into code_row;
          exit when found;
        end loop;
        if code_row.id is null then
          outcome := 'retry';
          exit operation;
        end if;
      else
        update public.join_codes j set active = false
         where j.company_id = unit_id and j.id = p_code_id
           and (assigned_p is null or j.platoon = assigned_p)
           and (assigned_s is null or j.section = assigned_s)
         returning * into code_row;
        if not found then exit operation; end if;
        scope_p := code_row.platoon;
        scope_s := code_row.section;
      end if;
      result := jsonb_build_object('code', jsonb_build_object('id', code_row.id, 'code', code_row.code,
        'platoon', code_row.platoon, 'section', code_row.section,
        'active', code_row.active, 'expiresAt', code_row.expires_at));
      outcome := 'ok';
      exit operation;
    end if;

    -- Only OCs and PCs can write a schedule, even via direct RPC.
    if staff not in ('OC','PC') then exit operation; end if;
    if p_action = 'remove' then
      delete from public.company_highkeys where company_id = unit_id and highkey_id = p_highkey_id;
      outcome := case when found then 'ok' else 'not_found' end;
      exit operation;
    end if;
    if p_changes is null or jsonb_typeof(p_changes) <> 'object'
       or p_changes = '{}'::jsonb or p_changes - 'weekNumber' - 'scheduledDate' <> '{}'::jsonb
       or (p_changes->>'weekNumber' is not null and
            (jsonb_typeof(p_changes->'weekNumber') <> 'number'
             or p_changes->>'weekNumber' !~ '^([1-9]|1[0-9]|20)$'))
       or (p_changes->>'scheduledDate' is not null and p_changes->>'scheduledDate' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$') then
      outcome := 'invalid';
      exit operation;
    end if;
    if p_action = 'edit' then
      select * into event from public.company_highkeys
       where company_id = unit_id and highkey_id = p_highkey_id for update;
      if not found then
        outcome := 'not_found';
        exit operation;
      end if;
    end if;
    if p_changes ? 'weekNumber' then event.week_number := (p_changes->>'weekNumber')::smallint; end if;
    if p_changes ? 'scheduledDate' then event.scheduled_date := (p_changes->>'scheduledDate')::date; end if;
    if event.week_number is null and event.scheduled_date is null then
      outcome := 'invalid';
      exit operation;
    end if;
    if p_action = 'add' then
      insert into public.company_highkeys(company_id, highkey_id, week_number, scheduled_date)
        values (unit_id, p_highkey_id, event.week_number, event.scheduled_date);
    else
      update public.company_highkeys set week_number = event.week_number, scheduled_date = event.scheduled_date
       where company_id = unit_id and highkey_id = p_highkey_id;
    end if;
    select jsonb_build_object('event', jsonb_build_object('highkeyId', h.id, 'name', h.name,
      'weekNumber', event.week_number, 'scheduledDate', event.scheduled_date))
      into result from public.highkeys h where h.id = p_highkey_id;
    outcome := 'ok';
  exception
    when unique_violation then outcome := 'duplicate';
    when foreign_key_violation then outcome := 'not_found';
    when datetime_field_overflow or invalid_datetime_format or check_violation
      or not_null_violation then outcome := 'invalid';
  end operation;

  insert into public.commander_access_log
    (action, company_id, platoon, section, highkey_id, days, outcome)
    values (p_action, coalesce(p_company_id,unit_id), scope_p, scope_s, p_highkey_id, p_days, outcome);
  return result || jsonb_build_object('status',outcome);
end;
$$;

revoke execute on function public.commander_request(text,bigint,integer,integer,bigint,jsonb,integer,bigint,boolean)
  from public, anon;
grant execute on function public.commander_request(text,bigint,integer,integer,bigint,jsonb,integer,bigint,boolean)
  to authenticated;

commit;

-- Run only in an isolated test database after the review migrations through 013 (skip 011). No live identities.
begin;

insert into public.commanders (user_id) values ('fixture_staff');
with unit as (
  insert into public.companies (name, batch_number, start_date, end_date)
    values ('Scope fixture', 'TEST', current_date, current_date + 30)
    returning id
), assignment as (
  insert into public.company_commanders (company_id, user_id)
    select id, 'fixture_staff' from unit returning company_id
)
insert into public.commander_organizations (company_id, clerk_org_id)
  select company_id, 'org_fixture' from assignment;

set local role anon;
do $$
begin
  if has_function_privilege('public.my_staff_role()', 'execute')
    or has_table_privilege('public.commander_organizations', 'select')
    or has_table_privilege('public.commander_access_log', 'select') then
    raise exception 'Anonymous clients must not access staff verification';
  end if;
end;
$$;

set local role authenticated;
do $$
begin
  if exists (
    select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('commander_request', 'export_my_data')
  ) then
    raise exception 'Found superseded draft functions';
  end if;
  if has_table_privilege('public.commander_organizations', 'select')
    or has_table_privilege('public.commander_access_log', 'select')
    or has_table_privilege('public.join_codes', 'select')
    or has_table_privilege('public.company_highkeys', 'insert,update,delete') then
    raise exception 'Staff profiling exposed direct client permissions';
  end if;
  perform set_config('request.jwt.claims',
    '{"sub":"fixture_staff","role":"authenticated","o":{"id":"org_fixture","rol":"oc"}}', true);
  if public.my_staff_role() is distinct from '{"status":"ok","role":"OC"}'::jsonb then
    raise exception 'Verified role missing or extra fields returned';
  end if;
  perform set_config('request.jwt.claims',
    '{"sub":"fixture_staff","role":"authenticated","o":{"id":"org_other","rol":"oc"}}', true);
  if public.my_staff_role() is distinct from '{"status":"forbidden"}'::jsonb then
    raise exception 'Organisation mismatch must restrict the caller';
  end if;
  perform set_config('request.jwt.claims',
    '{"sub":"fixture_staff","role":"authenticated","org_id":"org_fixture","org_role":"org:sc","platoon":1}', true);
  if public.my_staff_role() is distinct from '{"status":"forbidden"}'::jsonb then
    raise exception 'Section staff require both unit claims';
  end if;
  perform set_config('request.jwt.claims',
    '{"sub":"fixture_staff","role":"authenticated","org_id":"org_fixture","org_role":"org:sc","platoon":1,"section":2}', true);
  if public.my_staff_role() is distinct from '{"status":"ok","role":"SC"}'::jsonb then
    raise exception 'Valid scoped claims must return the verified role';
  end if;
  perform set_config('request.jwt.claims',
    '{"sub":"fixture_other","role":"authenticated","o":{"id":"org_fixture","rol":"oc"}}', true);
  if public.my_staff_role() is distinct from '{"status":"forbidden"}'::jsonb then
    raise exception 'Membership claims alone cannot grant a staff role';
  end if;
  if not has_function_privilege('public.delete_my_account()', 'execute')
    or not has_function_privilege('public.save_my_settings(jsonb)', 'execute') then
    raise exception 'Account deletion and settings must remain available';
  end if;
end;
$$;

reset role;
do $$
begin
  if (select count(*) from public.commander_access_log
      where user_id = 'fixture_staff' and action = 'scope') <> 4 then
    raise exception 'Expected one audit row per staff lookup';
  end if;
end;
$$;
rollback;

-- Apply only after reviewing the live schema and the number of expired
-- enrolments. No records are removed when this file is run. An enrolment
-- remains active through the last Singapore calendar day of the company.
begin;

create or replace function public.my_company_id()
returns bigint language sql stable security invoker set search_path = ''
as $$
  select cr.company_id from public.company_recruits cr
  join public.companies c on c.id = cr.company_id
  where cr.user_id = (select public.requesting_user_id())
    and c.end_date >= public.sg_today();
$$;

create or replace function public.my_membership()
returns jsonb language sql stable security invoker set search_path = ''
as $$
  select jsonb_build_object(
    'is_commander', exists (select 1 from public.commanders where user_id = (select public.requesting_user_id())),
    'company_id', public.my_company_id(),
    'has_profile', exists (select 1 from public.profiles where user_id = (select public.requesting_user_id())),
    'support_preference', (select support_preference from public.profiles where user_id = (select public.requesting_user_id()))
  );
$$;

create or replace function public.my_platoon()
returns jsonb language sql stable security invoker set search_path = ''
as $$
  select jsonb_build_object(
    'company_id', c.id, 'company', c.name, 'cohort', c.batch_number,
    'platoon', cr.platoon, 'section', cr.section,
    'linked_at', cr.enrolled_at, 'ends_on', c.end_date)
  from public.company_recruits cr join public.companies c on c.id = cr.company_id
  where cr.user_id = (select public.requesting_user_id()) and c.end_date >= public.sg_today();
$$;

revoke execute on function public.my_company_id(), public.my_membership(), public.my_platoon() from public, anon;
grant execute on function public.my_company_id(), public.my_membership(), public.my_platoon() to authenticated;

-- A database operator can schedule this separately after approval. Expiry
-- above is effective even before the first scheduled cleanup runs.
create function public.remove_expired_enrolments()
returns bigint language sql volatile security invoker set search_path = ''
as $$
  with expired as (
    delete from public.company_recruits cr using public.companies c
    where cr.company_id = c.id and c.end_date < public.sg_today()
    returning 1
  )
  select count(*) from expired;
$$;
revoke execute on function public.remove_expired_enrolments() from public, anon, authenticated;
grant execute on function public.remove_expired_enrolments() to service_role;
commit;

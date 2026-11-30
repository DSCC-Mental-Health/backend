-- 006_lock_clerk_foreign_tables.sql
--
-- public.user, public.organizations and public.redirect_urls are foreign
-- tables that read straight from Clerk (server clerk_auth_server). Supabase
-- grants new tables in `public` to anon and authenticated by default, and
-- foreign tables ignore row-level security, so anyone holding the public
-- key could read the Clerk user list through the Data API.
--
-- This takes the API roles' access away. postgres and service_role keep
-- theirs. The tables exist in the live database but in no earlier file
-- here, so each is skipped where it doesn't exist.
--
-- Applied to the DSCC project on 2026-11-14.

do $$
declare
  t text;
begin
  foreach t in array array['user', 'organizations', 'redirect_urls'] loop
    if to_regclass(format('public.%I', t)) is not null then
      execute format('revoke all on public.%I from anon, authenticated', t);
    end if;
  end loop;
end;
$$;

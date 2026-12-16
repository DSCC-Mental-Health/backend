-- 010 — Steady profile and onboarding preferences.
-- Review the legacy onboarding table (if present) before applying. 005
-- converted its user_id, and 008 already includes this table and profiles
-- in delete_my_account(). No new user table is outside that cleanup.
begin;

alter table public.profiles
  add column display_name text
    check (display_name is null or (char_length(btrim(display_name)) between 1 and 80
                                   and display_name !~ '[[:cntrl:]]')),
  add column ai_summaries boolean not null default false;
-- 004 limits writes to specific columns. Keep the owner and timestamps
-- server-controlled. support_preference continues to mean disclosure.
grant insert (display_name, ai_summaries), update (display_name, ai_summaries)
  on public.profiles to authenticated;

create table if not exists public.onboarding_preferences (
  id uuid primary key default gen_random_uuid(),
  user_id text not null unique default public.requesting_user_id(),
  coping_preferences text[] not null default '{}',
  support_preference text not null default 'ask_me_first',
  checkin_time time,
  onboarding_completed boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- The original hand-created table did not default user_id to the caller.
-- Validate existing values rather than guessing how to change someone's answers.
alter table public.onboarding_preferences
  alter column user_id set default public.requesting_user_id(),
  alter column user_id set not null,
  alter column checkin_time drop not null,
  add constraint onboarding_support_mode check (support_preference in ('ask_me_first', 'menu_only')),
  add constraint onboarding_coping_choices check (cardinality(coping_preferences) <= 20),
  add constraint onboarding_reminder_minutes check (
    checkin_time::time < time '24:00' and extract(second from checkin_time::time) = 0
  );

alter table public.onboarding_preferences enable row level security;
drop policy if exists "Users can view own onboarding preferences" on public.onboarding_preferences;
drop policy if exists "Users can insert own onboarding preferences" on public.onboarding_preferences;
drop policy if exists "Users can update own onboarding preferences" on public.onboarding_preferences;
drop policy if exists "Users can delete own onboarding preferences" on public.onboarding_preferences;
create policy "own onboarding preferences" on public.onboarding_preferences
  for all to authenticated
  using (user_id = (select public.requesting_user_id()))
  with check (user_id = (select public.requesting_user_id()));

revoke all on public.onboarding_preferences from public, anon, authenticated;
grant select, delete,
  insert (coping_preferences, support_preference, checkin_time, onboarding_completed),
  update (coping_preferences, support_preference, checkin_time, onboarding_completed)
  on public.onboarding_preferences to authenticated;

create function public.touch_preference_update()
returns trigger language plpgsql set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;
revoke execute on function public.touch_preference_update() from public, anon, authenticated;
create trigger profile_updated before update on public.profiles
  for each row execute function public.touch_preference_update();
create trigger onboarding_updated before update on public.onboarding_preferences
  for each row execute function public.touch_preference_update();

-- One row even before the first save. A default never grants AI consent.
create function public.my_settings()
returns jsonb language sql stable security invoker set search_path = ''
as $$
  select jsonb_build_object(
    'displayName', p.display_name,
    'aiSummaries', coalesce(p.ai_summaries, false),
    'disclosurePreference', coalesce(p.support_preference, 'any'),
    'copingPreferences', coalesce(o.coping_preferences, '{}'::text[]),
    'supportPreference', coalesce(o.support_preference, 'ask_me_first'),
    'checkinTime', to_char(o.checkin_time::time, 'HH24:MI'),
    'onboardingCompleted', coalesce(o.onboarding_completed, false))
  from (select public.requesting_user_id() as uid) caller
  left join public.profiles p on p.user_id = caller.uid
  left join public.onboarding_preferences o on o.user_id = caller.uid
  where caller.uid is not null;
$$;

-- Both upserts run under the caller's RLS policies. ON CONFLICT preserves
-- omitted fields from the current row even when two PATCHes overlap.
create function public.save_my_settings(p_settings jsonb)
returns jsonb language plpgsql volatile security invoker set search_path = ''
as $$
begin
  if public.requesting_user_id() is null then
    raise exception 'not signed in' using errcode = 'insufficient_privilege';
  end if;
  if p_settings is null or jsonb_typeof(p_settings) <> 'object' or p_settings = '{}'::jsonb
     or (p_settings - array['displayName','aiSummaries','disclosurePreference',
                             'copingPreferences','supportPreference','checkinTime','onboardingCompleted']) <> '{}'::jsonb then
    raise exception 'invalid settings fields' using errcode = 'invalid_parameter_value';
  end if;

  if p_settings ?| array['displayName','aiSummaries','disclosurePreference'] then
    if p_settings ? 'aiSummaries' and jsonb_typeof(p_settings -> 'aiSummaries') <> 'boolean' then
      raise exception 'expected boolean consent' using errcode = 'invalid_parameter_value';
    end if;
    insert into public.profiles as p (display_name, ai_summaries, support_preference)
    values (p_settings ->> 'displayName',
            coalesce((p_settings ->> 'aiSummaries')::boolean, false),
            coalesce(p_settings ->> 'disclosurePreference', 'any'))
    on conflict (user_id) do update set
      display_name = case when p_settings ? 'displayName' then excluded.display_name else p.display_name end,
      ai_summaries = case when p_settings ? 'aiSummaries' then excluded.ai_summaries else p.ai_summaries end,
      support_preference = case when p_settings ? 'disclosurePreference' then excluded.support_preference else p.support_preference end;
  end if;

  if p_settings ?| array['copingPreferences','supportPreference','checkinTime','onboardingCompleted'] then
    insert into public.onboarding_preferences as o (coping_preferences, support_preference, checkin_time, onboarding_completed)
    values (array(select jsonb_array_elements_text(p_settings -> 'copingPreferences')),
            coalesce(p_settings ->> 'supportPreference', 'ask_me_first'),
            (p_settings ->> 'checkinTime')::time,
            coalesce((p_settings ->> 'onboardingCompleted')::boolean, false))
    on conflict (user_id) do update set
      coping_preferences = case when p_settings ? 'copingPreferences' then excluded.coping_preferences else o.coping_preferences end,
      support_preference = case when p_settings ? 'supportPreference' then excluded.support_preference else o.support_preference end,
      checkin_time = case when p_settings ? 'checkinTime' then excluded.checkin_time else o.checkin_time end,
      onboarding_completed = case when p_settings ? 'onboardingCompleted' then excluded.onboarding_completed else o.onboarding_completed end;
  end if;
  return public.my_settings();
end;
$$;

revoke execute on function public.my_settings() from public, anon;
revoke execute on function public.save_my_settings(jsonb) from public, anon;
grant execute on function public.my_settings(), public.save_my_settings(jsonb) to authenticated;

commit;

-- dev_join_codes.sql
--
-- SAMPLE companies and join codes for development and testing. Not real
-- units, and not for a production database. Safe to run twice.
--
-- Codes to try in the app:
--   BRAVO-P3-S2-7K2Q   Bravo Company · Platoon 3 · Section 2
--   BRAVO-P3-S1-9F4W   Bravo Company · Platoon 3 · Section 1
--   ALPHA-P1-S1-4M8T   Alpha Company · Platoon 1 · Section 1
--
-- Run on the DSCC project on 2026-11-14.

insert into public.companies (name, batch_number, start_date, end_date) values
  ('Bravo Company', '10/26', '2026-10-23', '2026-12-25'),
  ('Alpha Company', '10/26', '2026-10-23', '2026-12-25')
on conflict (name, batch_number) do nothing;

insert into public.join_codes (code, company_id, platoon, section)
select public.normalise_join_code(v.code), c.id, v.platoon, v.section
  from (values
    ('BRAVO-P3-S2-7K2Q', 'Bravo Company', 3, 2),
    ('BRAVO-P3-S1-9F4W', 'Bravo Company', 3, 1),
    ('ALPHA-P1-S1-4M8T', 'Alpha Company', 1, 1)
  ) as v(code, company, platoon, section)
  join public.companies c on c.name = v.company and c.batch_number = '10/26'
on conflict (code) do nothing;

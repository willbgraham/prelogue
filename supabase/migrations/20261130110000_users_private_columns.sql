-- Part 2 of 2: visitors and signed-in users may read only the public profile columns of public.users.
--
-- Run this SECOND, in the dashboard's SQL editor, and only once:
--   1. part 1 (20261130100000_my_account.sql) has been run, and
--   2. the site that reads a writer's own account through my_account() is live.
-- It checks its own result and undoes itself (nothing changes) if anything is not as intended.
--
-- Before: anyone with the site's public key could read every column of every account, including plan,
-- plan status, credit balance, Stripe customer and subscription ids and notification settings.
-- After: they can read the public profile (name, username, picture, bio, links, roles, counts, created_at)
-- and is_admin. The server (service role) keeps reading and writing everything, as before.
--
-- Why is_admin stays readable: two rules on storage.objects (owned by the storage service; they can't be
-- changed from the SQL editor) and ten on other tables check "is this visitor the owner" by reading
-- users.is_admin AS THE VISITOR. If visitors could not read that column, those rules would fail for every
-- visitor, and file links and pages would stop working. It reveals only which account is the owner's.
--
-- A column added to users later is readable by nobody but the server until it is granted here.

begin;

-- The one rule that read a private column as the visitor: only subscribers may create reader invites.
-- Same test as before (plan_status active or trialing), asked through has_active_plan() from part 1.
alter policy "subscribers create invites" on public.script_invites
  with check (
    (exists (select 1 from public.scripts s where s.id = script_invites.script_id and s.writer_id = auth.uid()))
    and public.has_active_plan()
  );

-- The lock: no reading the whole row; reading the public columns only.
revoke select on table public.users from anon, authenticated;
grant select (
  id, role, roles, display_name, username, avatar_url, bio, website, links, genre_specialties,
  writers_choice_count, audience_favorite_count, demo_reel_url, created_at, is_admin
) on table public.users to anon, authenticated;

-- The checks. Any failure raises, and the whole of this part is undone.
do $$
declare
  c text;
  private_cols text[] := array['plan', 'plan_status', 'plan_renews_at', 'plan_pages_used', 'credits_balance',
    'credits_granted_at', 'credits_preview_chars', 'stripe_customer_id', 'stripe_subscription_id',
    'notification_preferences'];
  public_cols text[] := array['id', 'role', 'roles', 'display_name', 'username', 'avatar_url', 'bio', 'website',
    'links', 'genre_specialties', 'writers_choice_count', 'audience_favorite_count', 'demo_reel_url',
    'created_at', 'is_admin'];
  n int;
begin
  -- every column of the table is one or the other (a column nobody thought of would quietly become private)
  select count(*) into n from information_schema.columns where table_schema = 'public' and table_name = 'users';
  if n <> array_length(private_cols, 1) + array_length(public_cols, 1) then
    raise exception 'users has % columns, not the % this was written for: stop and look', n,
      array_length(private_cols, 1) + array_length(public_cols, 1);
  end if;
  foreach c in array private_cols loop
    if has_column_privilege('anon', 'public.users', c, 'SELECT')
       or has_column_privilege('authenticated', 'public.users', c, 'SELECT') then
      raise exception 'still readable by visitors: %', c;
    end if;
  end loop;
  foreach c in array public_cols loop
    if not (has_column_privilege('anon', 'public.users', c, 'SELECT')
            and has_column_privilege('authenticated', 'public.users', c, 'SELECT')) then
      raise exception 'no longer readable: %', c;
    end if;
  end loop;
  -- profile edits still work: updating stays as it was
  if not has_table_privilege('authenticated', 'public.users', 'UPDATE') then
    raise exception 'signed-in users lost UPDATE';
  end if;
  -- the server keeps everything
  if not has_table_privilege('service_role', 'public.users', 'SELECT') then
    raise exception 'service role lost SELECT';
  end if;
  -- part 1 is in place
  if not has_function_privilege('authenticated', 'public.my_account()', 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.has_active_plan()', 'EXECUTE') then
    raise exception 'run part 1 (20261130100000_my_account.sql) first';
  end if;
  -- the invite rule no longer reads plan_status as the visitor
  if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'script_invites'
             and policyname = 'subscribers create invites' and with_check like '%plan_status%') then
    raise exception 'the invite rule still reads plan_status';
  end if;
  -- no other rule anywhere reads a private column of users as the visitor
  if exists (select 1 from pg_policies
             where (coalesce(qual, '') ~* '\musers\M' or coalesce(with_check, '') ~* '\musers\M')
               and (coalesce(qual, '') || coalesce(with_check, '')) ~* ('\m(' || array_to_string(private_cols, '|') || ')\M')) then
    raise exception 'a rule still reads a private users column as the visitor: %',
      (select string_agg(schemaname || '.' || tablename || ' :: ' || policyname, ', ') from pg_policies
        where (coalesce(qual, '') ~* '\musers\M' or coalesce(with_check, '') ~* '\musers\M')
          and (coalesce(qual, '') || coalesce(with_check, '')) ~* ('\m(' || array_to_string(private_cols, '|') || ')\M'));
  end if;
end $$;

commit;

notify pgrst, 'reload schema';

-- To undo this part (puts back exactly what was there):
--   begin;
--   revoke select (id, role, roles, display_name, username, avatar_url, bio, website, links, genre_specialties,
--     writers_choice_count, audience_favorite_count, demo_reel_url, created_at, is_admin)
--     on table public.users from anon, authenticated;
--   grant select on table public.users to anon, authenticated;
--   alter policy "subscribers create invites" on public.script_invites
--     with check (
--       (exists (select 1 from public.scripts s where s.id = script_invites.script_id and s.writer_id = auth.uid()))
--       and (exists (select 1 from public.users u
--                    where u.id = auth.uid() and u.plan_status = any (array['active'::text, 'trialing'::text])))
--     );
--   commit;
--   notify pgrst, 'reload schema';

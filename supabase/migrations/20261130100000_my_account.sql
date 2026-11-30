-- Part 1 of 2: a signed-in user's own private account fields, without the table handing them to everyone.
--
-- Run this FIRST, in the dashboard's SQL editor. It only adds two functions; it changes nothing that exists
-- and nothing reads them until the site's next version does.
--
-- Why: public.users is readable by anyone holding the site's public key (it is in every page), every column
-- of every account: plan, plan status, credit balance, Stripe customer and subscription ids, notification
-- settings. Part 2 (20261130110000_users_private_columns.sql) takes those columns out of what visitors and
-- signed-in users may read. Before that can happen, the site needs another way for a writer to read their
-- OWN plan and balance (billing page, unlock panel, plans page, invites), and one database rule that checks
-- "is this writer a subscriber" needs a way to ask without reading the column itself.
--
-- Both functions run as their owner (security definer) and answer only about the caller (auth.uid()), so
-- nobody can ask about anyone else.

-- The caller's own plan, balance and settings. Nothing for a visitor who is not signed in.
create or replace function public.my_account()
returns table (
  plan text,
  plan_status text,
  plan_renews_at timestamptz,
  credits_balance integer,
  notification_preferences jsonb,
  has_billing_account boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  select u.plan,
         u.plan_status,
         u.plan_renews_at,
         u.credits_balance,
         u.notification_preferences,
         (u.stripe_customer_id is not null)
  from public.users u
  where u.id = auth.uid()
$$;

revoke all on function public.my_account() from public, anon;
grant execute on function public.my_account() to authenticated, service_role;

-- Is the caller on a paid plan right now? For the rule that lets subscribers create reader invites
-- (script_invites, "subscribers create invites"), which part 2 points here.
create or replace function public.has_active_plan()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.users u
    where u.id = auth.uid() and u.plan_status = any (array['active', 'trialing'])
  )
$$;

revoke all on function public.has_active_plan() from public, anon;
grant execute on function public.has_active_plan() to authenticated, service_role;

-- Let the data API see the new function straight away.
notify pgrst, 'reload schema';

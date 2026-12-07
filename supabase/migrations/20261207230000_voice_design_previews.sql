-- A count of voice-design previews, so that the daily limit is kept by the server.
--
-- A preview (three takes of a described voice) costs its sample text's characters at
-- ElevenLabs and nothing to the writer. Until this change the only limit was a number the
-- page keeps in the browser's own storage (15 a day), which anyone can clear, and an account
-- costs nothing to make. So any signed-in account could ask for previews without end.
--
-- After it, each preview given leaves one row here. The design-voice function asks
-- claim_voice_design_preview() before it asks ElevenLabs for takes: the answer is the place
-- it took, or which limit was reached (the writer's own for the day, or the whole site's).
-- The two numbers are the function's, passed in, so changing them needs no SQL. A day is a
-- UTC day, the same day the page counts by.
--
-- Nothing here is readable or writable by a visitor or a signed-in user: only the service
-- role, which is what the function uses. A row holds an account id and a time. When an
-- account is deleted its rows stay, with the id emptied, so that deleting an account does
-- not hand its places back to the site's count.
--
-- The function works without this (it gives previews uncounted, as it does today, and says
-- so in its log), so the order of this and the function's deploy does not matter.
--
-- Run in the dashboard SQL editor as one statement. It checks itself before committing and
-- raises (so nothing changes) if a visitor or a signed-in user could read the count, take a
-- place by themselves, or if the limits do not hold.

begin;

create table if not exists public.voice_design_previews (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.users(id) on delete set null,
  created_at timestamptz not null default now()
);
comment on table public.voice_design_previews is
  'One row per voice-design preview given (design-voice). Counted for the daily limits. Service role only.';

create index if not exists voice_design_previews_user_time on public.voice_design_previews (user_id, created_at);
create index if not exists voice_design_previews_time on public.voice_design_previews (created_at);

alter table public.voice_design_previews enable row level security;
revoke all on public.voice_design_previews from public, anon, authenticated;
grant select, insert, delete on public.voice_design_previews to service_role;

-- Takes a place for one preview, or says which limit is reached.
--   { "ok": true,  "id": <the place, to give back if no takes come>, "used": <the writer's count today, this one included> }
--   { "ok": false, "limit": "writer" | "site", "used": <the writer's count today> }
create or replace function public.claim_voice_design_preview(p_user uuid, p_user_cap integer, p_site_cap integer)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  day_start timestamptz := date_trunc('day', now() at time zone 'utc') at time zone 'utc';
  mine integer;
  everyone integer;
  place uuid;
begin
  if p_user is null then
    raise exception 'claim_voice_design_preview: no account given';
  end if;
  -- One at a time: two requests arriving together cannot both take the last place.
  perform pg_advisory_xact_lock(hashtext('voice_design_previews'));

  select count(*) into mine
    from public.voice_design_previews
   where user_id = p_user and created_at >= day_start;
  if mine >= p_user_cap then
    return jsonb_build_object('ok', false, 'limit', 'writer', 'used', mine);
  end if;

  select count(*) into everyone
    from public.voice_design_previews
   where created_at >= day_start;
  if everyone >= p_site_cap then
    return jsonb_build_object('ok', false, 'limit', 'site', 'used', mine);
  end if;

  insert into public.voice_design_previews (user_id) values (p_user) returning id into place;
  return jsonb_build_object('ok', true, 'id', place, 'used', mine + 1);
end;
$$;
comment on function public.claim_voice_design_preview(uuid, integer, integer) is
  'Takes a place for one voice-design preview today (UTC), or says which limit is reached. Service role only.';

revoke all on function public.claim_voice_design_preview(uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.claim_voice_design_preview(uuid, integer, integer) to service_role;

-- Self-check.
do $$
declare
  who text;
  probe uuid;
  before_mine integer;
  before_all integer;
  day_start timestamptz := date_trunc('day', now() at time zone 'utc') at time zone 'utc';
  c1 jsonb;
  c2 jsonb;
  c3 jsonb;
  tested text := 'no account to test the limits with';
begin
  -- 1. Neither a visitor nor a signed-in user can read the count, write to it, or take a place.
  foreach who in array array['anon', 'authenticated'] loop
    if has_table_privilege(who, 'public.voice_design_previews', 'select')
       or has_table_privilege(who, 'public.voice_design_previews', 'insert')
       or has_table_privilege(who, 'public.voice_design_previews', 'update')
       or has_table_privilege(who, 'public.voice_design_previews', 'delete') then
      raise exception 'not applied: % can still read or write the preview count', who;
    end if;
    if has_function_privilege(who, 'public.claim_voice_design_preview(uuid, integer, integer)', 'execute') then
      raise exception 'not applied: % can still take a preview place directly', who;
    end if;
  end loop;
  if not has_function_privilege('service_role', 'public.claim_voice_design_preview(uuid, integer, integer)', 'execute')
     or not has_table_privilege('service_role', 'public.voice_design_previews', 'delete') then
    raise exception 'not applied: the service role could not keep the count';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.voice_design_previews'::regclass) then
    raise exception 'not applied: row security is off on the preview count';
  end if;

  -- 2. The limits hold. Tried on the owner's account (the first admin; failing that, the
  --    oldest account) with limits set just above today's counts; the place taken is given
  --    back, so the check leaves no row.
  select id into probe from public.users order by is_admin desc nulls last, created_at limit 1;
  if probe is not null then
    select count(*) into before_mine from public.voice_design_previews where user_id = probe and created_at >= day_start;
    select count(*) into before_all from public.voice_design_previews where created_at >= day_start;
    c1 := public.claim_voice_design_preview(probe, before_mine + 1, before_all + 1000);
    c2 := public.claim_voice_design_preview(probe, before_mine + 1, before_all + 1000);
    c3 := public.claim_voice_design_preview(probe, before_mine + 1000, before_all + 1);
    delete from public.voice_design_previews where id = (c1->>'id')::uuid;
    if (c1->>'ok')::boolean is not true or (c1->>'used')::integer <> before_mine + 1 then
      raise exception 'not applied: a place under the limit was not given (%)', c1;
    end if;
    if (c2->>'ok')::boolean is not false or c2->>'limit' <> 'writer' then
      raise exception 'not applied: the writer''s own limit did not hold (%)', c2;
    end if;
    if (c3->>'ok')::boolean is not false or c3->>'limit' <> 'site' then
      raise exception 'not applied: the site''s limit did not hold (%)', c3;
    end if;
    if exists (select 1 from public.voice_design_previews where id = (c1->>'id')::uuid) then
      raise exception 'not applied: the check''s own place was not given back';
    end if;
    tested := 'both limits hold';
  end if;

  raise notice 'applied: the preview count is closed to visitors and signed-in users; %; rows today: %',
    tested, (select count(*) from public.voice_design_previews where created_at >= day_start);
end $$;

notify pgrst, 'reload schema';

commit;

-- A count of the scene music and ambience asked of ElevenLabs, so that what one account, and the
-- whole site, can spend on it in a month has a limit that the server keeps.
--
-- A scene's bed (generate-scene-ambience) is paid for by the studio: about 900 ElevenLabs credits a
-- minute of music, 40 a second of ambient sound, up to three minutes at a time. The writer is charged
-- nothing. Until this change the only thing asked was that the caller own the script, and an account
-- costs nothing to make: any signed-in account with one script could spend the studio's month of
-- credits by changing a word of the description each time. Those are the credits every read is
-- voiced with.
--
-- After it, each new bed leaves one row here, with what it costs by the page's own estimate. The
-- function asks claim_scene_music() before it asks ElevenLabs: the answer is the place it took, or
-- which limit is reached (the account's own for the month, or the whole site's). A request is given
-- while the count is under the limit, so the most a month can come to is the limit and one bed more.
-- The two limits and the month's start are the function's, passed in, so changing them needs no SQL.
-- A bed that is on file already (same description and length) is handed back without asking here.
--
--   this month, by account:
--     select user_id, count(*) as beds, sum(credits) as credits, max(created_at) as latest
--       from public.scene_music_generations
--      where created_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc'
--      group by user_id order by credits desc;
--   give an account its month back (its rows go; the beds it made stay):
--     delete from public.scene_music_generations
--      where user_id = '<the account>'
--        and created_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc';
--
-- Nothing here is readable or writable by a visitor or a signed-in user: only the service role, which
-- is what the function uses. A row holds an account id, a script id, the kind and length of the bed and
-- a time: never the description. When an account is deleted its rows stay, with the id emptied, so that
-- deleting an account does not hand its share back to the site's count.
--
-- The function does not work without this: with no count to ask, it makes no new bed and says so.
-- Run this before the function is deployed (in the other order, new beds wait for it; nothing breaks).
--
-- Run in the dashboard SQL editor as one statement. It checks itself before committing and raises (so
-- nothing changes) if a visitor or a signed-in user could read the count or take a place by
-- themselves, or if the limits do not hold. The check takes its places in a step that is undone, so
-- it leaves nothing behind. When it has gone through, the editor shows one row: "applied", whether the
-- limits were tried, and this month's beds and credits so far. It can be run again without harm: what
-- is on file is kept.

begin;

create table if not exists public.scene_music_generations (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid references public.users(id) on delete set null,
  script_id  uuid,
  kind       text not null check (kind in ('music', 'sfx')),
  length_ms  integer not null check (length_ms > 0),
  credits    integer not null check (credits > 0),
  created_at timestamptz not null default now()
);
comment on table public.scene_music_generations is
  'One row per new scene bed (music or ambient sound) asked of ElevenLabs by generate-scene-ambience, with its estimated cost in ElevenLabs credits. Summed for the monthly limits. Service role only.';
comment on column public.scene_music_generations.credits is
  'ElevenLabs credits by the page''s estimate (music 900 a minute, sound 40 a second): what the limits are counted in. Not the writer''s credits: a bed costs the writer nothing.';
comment on column public.scene_music_generations.script_id is
  'The script the bed was made for. A plain id, not a foreign key: the row stays when the script is deleted.';

create index if not exists scene_music_generations_user_time on public.scene_music_generations (user_id, created_at);
create index if not exists scene_music_generations_time on public.scene_music_generations (created_at);

alter table public.scene_music_generations enable row level security;
revoke all on public.scene_music_generations from public, anon, authenticated;
grant select, insert, delete on public.scene_music_generations to service_role;

-- Takes a place for one new bed, or says which limit is reached. Counted from p_since.
--   { "ok": true,  "id": <the place, to give back if no bed comes>, "used": <the account's credits since p_since, this bed included>, "site_used": <everyone's, this bed included> }
--   { "ok": false, "limit": "writer" | "site", "used": <the account's>, "site_used": <everyone's> }
create or replace function public.claim_scene_music(
  p_user uuid,
  p_script uuid,
  p_kind text,
  p_length_ms integer,
  p_credits integer,
  p_since timestamptz,
  p_user_cap integer,
  p_site_cap integer
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  mine bigint;
  everyone bigint;
  place uuid;
begin
  if p_user is null or p_since is null or p_user_cap is null or p_site_cap is null then
    raise exception 'claim_scene_music: an account, a start and both limits are needed';
  end if;
  if p_credits is null or p_credits <= 0 then
    raise exception 'claim_scene_music: a bed costs something';
  end if;
  -- One at a time: two requests arriving together cannot both take the last place.
  perform pg_advisory_xact_lock(hashtext('scene_music_generations'));

  select coalesce(sum(credits), 0) into mine
    from public.scene_music_generations
   where user_id = p_user and created_at >= p_since;
  select coalesce(sum(credits), 0) into everyone
    from public.scene_music_generations
   where created_at >= p_since;
  if mine >= p_user_cap then
    return jsonb_build_object('ok', false, 'limit', 'writer', 'used', mine, 'site_used', everyone);
  end if;
  if everyone >= p_site_cap then
    return jsonb_build_object('ok', false, 'limit', 'site', 'used', mine, 'site_used', everyone);
  end if;

  insert into public.scene_music_generations (user_id, script_id, kind, length_ms, credits)
  values (p_user, p_script, p_kind, p_length_ms, p_credits)
  returning id into place;
  return jsonb_build_object('ok', true, 'id', place, 'used', mine + p_credits, 'site_used', everyone + p_credits);
end;
$$;
comment on function public.claim_scene_music(uuid, uuid, text, integer, integer, timestamptz, integer, integer) is
  'Takes a place for one new scene bed (counted in ElevenLabs credits since p_since), or says which limit is reached. Service role only.';

revoke all on function public.claim_scene_music(uuid, uuid, text, integer, integer, timestamptz, integer, integer) from public, anon, authenticated;
grant execute on function public.claim_scene_music(uuid, uuid, text, integer, integer, timestamptz, integer, integer) to service_role;

-- Self-check.
do $$
declare
  who text;
  fn constant text := 'public.claim_scene_music(uuid, uuid, text, integer, integer, timestamptz, integer, integer)';
  since timestamptz := date_trunc('month', now() at time zone 'utc') at time zone 'utc';
  probe uuid;
  before_mine bigint;
  before_all bigint;
  before_rows bigint;
  far constant integer := 1000000000;
  c1 jsonb;
  c2 jsonb;
  c3 jsonb;
  c4 jsonb;
begin
  -- 1. Neither a visitor nor a signed-in user can read the count, write to it, or take a place.
  foreach who in array array['anon', 'authenticated'] loop
    if has_table_privilege(who, 'public.scene_music_generations', 'select')
       or has_table_privilege(who, 'public.scene_music_generations', 'insert')
       or has_table_privilege(who, 'public.scene_music_generations', 'update')
       or has_table_privilege(who, 'public.scene_music_generations', 'delete') then
      raise exception 'not applied: % can read or write the count of scene music', who;
    end if;
    if has_function_privilege(who, fn, 'execute') then
      raise exception 'not applied: % can take a place for scene music directly', who;
    end if;
  end loop;
  if not has_function_privilege('service_role', fn, 'execute')
     or not has_table_privilege('service_role', 'public.scene_music_generations', 'select')
     or not has_table_privilege('service_role', 'public.scene_music_generations', 'delete') then
    raise exception 'not applied: the service role could not keep the count of scene music';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.scene_music_generations'::regclass) then
    raise exception 'not applied: row security is off on the count of scene music';
  end if;
  if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'scene_music_generations') then
    raise exception 'not applied: a row policy lets someone other than the service role in';
  end if;

  -- 2. The limits hold. Tried on the owner's account (the first admin; failing that, the oldest
  --    account) with limits set just above this month's counts, in a step that is undone whatever
  --    happens, so the check leaves no row. With no account at all there is nothing to try it on.
  select id into probe from public.users order by is_admin desc nulls last, created_at limit 1;
  select count(*) into before_rows from public.scene_music_generations;
  if probe is not null then
    select coalesce(sum(credits), 0) into before_mine
      from public.scene_music_generations where user_id = probe and created_at >= since;
    select coalesce(sum(credits), 0) into before_all
      from public.scene_music_generations where created_at >= since;
    if before_mine > far / 2 or before_all > far / 2 then
      raise exception 'not applied: the month''s count is too large to try the limits on (%)', before_all;
    end if;
    begin
      -- Under both limits: given.
      c1 := public.claim_scene_music(probe, null, 'music', 60000, 900, since, (before_mine + 1)::integer, far);
      -- At the account's own limit now: refused, and the site's is not the reason given.
      c2 := public.claim_scene_music(probe, null, 'sfx', 20000, 800, since, (before_mine + 900)::integer, far);
      -- At the site's limit: refused.
      c3 := public.claim_scene_music(probe, null, 'music', 60000, 900, since, far, (before_all + 900)::integer);
      -- One credit under the account's own limit: given, though the bed takes the count over it.
      c4 := public.claim_scene_music(probe, null, 'music', 60000, 900, since, (before_mine + 901)::integer, far);
      if (c1->>'ok')::boolean is not true or (c1->>'used')::bigint <> before_mine + 900
         or (c1->>'site_used')::bigint <> before_all + 900 or (c1->>'id') is null then
        raise exception 'not applied: a place under the limits was not given (%)', c1;
      end if;
      if (c2->>'ok')::boolean is not false or c2->>'limit' <> 'writer' then
        raise exception 'not applied: the account''s own limit did not hold (%)', c2;
      end if;
      if (c3->>'ok')::boolean is not false or c3->>'limit' <> 'site' then
        raise exception 'not applied: the site''s limit did not hold (%)', c3;
      end if;
      if (c4->>'ok')::boolean is not true or (c4->>'used')::bigint <> before_mine + 1800 then
        raise exception 'not applied: a place just under the limit was not given (%)', c4;
      end if;
      if (select count(*) from public.scene_music_generations) <> before_rows + 2 then
        raise exception 'not applied: the places given were not written down';
      end if;
      raise exception 'selfcheck-undo';
    exception when others then
      if sqlerrm <> 'selfcheck-undo' then
        raise;
      end if;
    end;
  end if;
  if (select count(*) from public.scene_music_generations) <> before_rows then
    raise exception 'not applied: the self-check left a row behind';
  end if;
end;
$$;

notify pgrst, 'reload schema';

commit;

select 'applied' as result,
       case when exists (select 1 from public.users) then 'both limits hold' else 'no account to try the limits on' end as limits,
       (select count(*) from public.scene_music_generations
         where created_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc') as beds_this_month,
       (select coalesce(sum(credits), 0) from public.scene_music_generations
         where created_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc') as credits_this_month;

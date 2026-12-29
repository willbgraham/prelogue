-- Passages the voice provider's content rules refused are remembered, so that they are never sent again.
--
-- On Dec 28, 2026 one writer's read held 17 passages that ElevenLabs blocked ("content_against_policy").
-- Nothing remembered that. The voicing function sent each blocked passage again on a house voice, and
-- both again with every later run of the same voicing: 17 passages became 52 requests in three minutes,
-- 44 of them refused, and ElevenLabs wrote to warn that repeated violations can end in the studio's own
-- account being suspended, which would silence every writer's read.
--
-- After this change generate-voice-cues writes one row here for each passage ElevenLabs refuses for its
-- content, and never sends that passage again: not on another voice, not in a later run, not from
-- another script. A row holds the passage's hash (the SHA-1 its clip would have been named by), never
-- its text. A writer with five rows nobody has looked at (reviewed_at is null) is put on hold: nothing
-- more of theirs is sent to ElevenLabs until someone has looked and set reviewed_at.
--
--   look:     select * from public.voice_refusals where reviewed_at is null order by refused_at;
--   release:  update public.voice_refusals set reviewed_at = now()
--              where writer_id = '<the writer>' and reviewed_at is null;
--             (the refused passages stay unvoiced; the rest of that writer's reads can be voiced again)
--   forget:   delete from public.voice_refusals where text_hash = '<the hash>';
--             (that passage may then be sent to ElevenLabs once more)
--
-- script_id and writer_id are plain ids, not foreign keys: what was refused stays remembered when the
-- script or the account is deleted.
--
-- Nothing here is readable or writable by a visitor or a signed-in user: only the service role, which
-- is what the function uses.
--
-- Run in the dashboard SQL editor as one statement. It checks itself before committing and raises (so
-- nothing changes) if a visitor or a signed-in user could read or change the table, or if a refusal
-- can't be written, kept once, counted and marked reviewed. The check uses a made-up row inside a step
-- that is undone, so it leaves nothing behind. When it has gone through, the editor shows one row:
-- "applied", how many refusals are on file, and how many of them nobody has reviewed.
-- It can be run again without harm: what is on file is kept.

begin;

create table if not exists public.voice_refusals (
  text_hash   text primary key,
  script_id   uuid,
  writer_id   uuid,
  voice_id    text,
  chars       integer,
  reason      text,
  refused_at  timestamptz not null default now(),
  reviewed_at timestamptz
);
comment on table public.voice_refusals is
  'Passages (by hash, never text) that the voice provider''s content rules refused. generate-voice-cues never sends one again; a writer with five unreviewed rows is on hold. Service role only.';
comment on column public.voice_refusals.text_hash is
  'SHA-1 of the passage as sent, whitespace collapsed: the same hash its clip would have been named by.';
comment on column public.voice_refusals.reviewed_at is
  'Set once someone has looked. Unreviewed rows count toward the writer''s hold; a reviewed passage is still never sent.';

create index if not exists voice_refusals_writer_unreviewed
  on public.voice_refusals (writer_id) where reviewed_at is null;
create index if not exists voice_refusals_script on public.voice_refusals (script_id);

alter table public.voice_refusals enable row level security;
revoke all on public.voice_refusals from public, anon, authenticated;
grant select, insert, update, delete on public.voice_refusals to service_role;

-- Self-check.
do $$
declare
  who text;
  h text := 'selfcheck-' || gen_random_uuid();
  w uuid := gen_random_uuid();
  n integer;
begin
  -- 1. Neither a visitor nor a signed-in user can read or write what was refused; the service role can.
  foreach who in array array['anon', 'authenticated'] loop
    if has_table_privilege(who, 'public.voice_refusals', 'select')
       or has_table_privilege(who, 'public.voice_refusals', 'insert')
       or has_table_privilege(who, 'public.voice_refusals', 'update')
       or has_table_privilege(who, 'public.voice_refusals', 'delete') then
      raise exception 'not applied: % can read or write the refused passages', who;
    end if;
  end loop;
  if not has_table_privilege('service_role', 'public.voice_refusals', 'select')
     or not has_table_privilege('service_role', 'public.voice_refusals', 'insert')
     or not has_table_privilege('service_role', 'public.voice_refusals', 'update')
     or not has_table_privilege('service_role', 'public.voice_refusals', 'delete') then
    raise exception 'not applied: the service role could not work the refused passages';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.voice_refusals'::regclass) then
    raise exception 'not applied: row security is off on the refused passages';
  end if;
  if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'voice_refusals') then
    raise exception 'not applied: a row policy lets someone other than the service role in';
  end if;

  -- 2. A refusal is written, kept once (the first record stays), counted for its writer, and no longer
  --    counted once reviewed. Tried with a made-up row, in a step that is undone whatever happens.
  begin
    insert into public.voice_refusals (text_hash, script_id, writer_id, voice_id, chars, reason)
    values (h, gen_random_uuid(), w, 'selfcheck', 10, 'content_against_policy');
    insert into public.voice_refusals (text_hash, writer_id, reason)
    values (h, gen_random_uuid(), 'a second record')
    on conflict (text_hash) do nothing;
    select count(*) into n from public.voice_refusals
     where text_hash = h and writer_id = w and reason = 'content_against_policy';
    if n <> 1 then
      raise exception 'not applied: a refusal was not kept as first written (% rows)', n;
    end if;
    select count(*) into n from public.voice_refusals where writer_id = w and reviewed_at is null;
    if n <> 1 then
      raise exception 'not applied: a writer''s unreviewed refusals were not counted (%)', n;
    end if;
    update public.voice_refusals set reviewed_at = now() where writer_id = w and reviewed_at is null;
    select count(*) into n from public.voice_refusals where writer_id = w and reviewed_at is null;
    if n <> 0 then
      raise exception 'not applied: a reviewed refusal still counts toward the hold (%)', n;
    end if;
    raise exception 'selfcheck-undo';
  exception when others then
    if sqlerrm <> 'selfcheck-undo' then
      raise;
    end if;
  end;
  if exists (select 1 from public.voice_refusals where text_hash = h) then
    raise exception 'not applied: the self-check left its row behind';
  end if;
end;
$$;

select 'applied' as result,
       (select count(*) from public.voice_refusals) as refusals_on_file,
       (select count(*) from public.voice_refusals where reviewed_at is null) as not_yet_reviewed;

commit;

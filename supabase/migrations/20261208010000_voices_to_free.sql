-- Designed voices that have lost their row are remembered, so that they can be freed.
--
-- A voice a writer designs is saved at ElevenLabs and takes one of the account's custom-voice
-- places (30 on the present plan, for the whole site). public.designed_voices records which
-- script and role it belongs to. When a script is deleted its rows go with it (the foreign key
-- cascades), and from then on nothing in the database knew the voice's id: the voice stayed at
-- ElevenLabs for good, holding its place. Only the phone app asked for the voices to be deleted
-- first; the website never did, and nothing can make every client ask.
--
-- After this change the database itself notes every designed voice whose row goes, however it
-- goes (a script deleted from the website, the phone app or the dashboard, a row deleted, a
-- role's voice replaced): a trigger on designed_voices writes the voice's id to voices_to_free.
-- The design-voice function reads that list and deletes those voices at ElevenLabs, after a
-- script is deleted and before a new voice is saved; one ElevenLabs would not delete stays on
-- the list and is tried again later. Deleting a script does not wait for ElevenLabs and cannot
-- be stopped by it.
--
-- A voice is not freed while a script's cast still names it (the voice picker lists every voice
-- on the account, so one writer's designed voice can be in another script's cast):
-- designed_voice_uses() answers that for the function.
--
-- Nothing here is readable or writable by a visitor or a signed-in user: only the service role,
-- which is what the function uses. A row holds a voice id and when and how it was last tried;
-- nothing of a script is kept.
--
-- Run in the dashboard SQL editor as one statement. It checks itself before committing and
-- raises (so nothing changes) if a visitor or a signed-in user could read or change the list,
-- or if a voice whose row goes is not noted. The check makes a script of its own and deletes it
-- inside a step that is undone, so it leaves nothing behind. When it has gone through, the
-- editor shows one row: "applied", and how many voices are waiting (none, the first time).
-- It can be run again without harm: what is waiting is kept.

begin;

create table if not exists public.voices_to_free (
  voice_id text primary key,
  queued_at timestamptz not null default now(),
  attempts integer not null default 0,
  last_tried_at timestamptz,
  last_answer text
);
comment on table public.voices_to_free is
  'Designed ElevenLabs voices whose designed_voices row is gone, waiting to be deleted at ElevenLabs (design-voice). Service role only.';

create index if not exists voices_to_free_queued on public.voices_to_free (queued_at);

alter table public.voices_to_free enable row level security;
revoke all on public.voices_to_free from public, anon, authenticated;
grant select, insert, update, delete on public.voices_to_free to service_role;

-- Notes the voice of a row that is deleted, or whose voice is changed in place.
-- It never stops the delete: if the note cannot be written the row still goes, with a warning.
create or replace function public.note_voice_to_free()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  gone text;
begin
  if tg_op = 'DELETE' then
    gone := old.voice_id;
  elsif new.voice_id is distinct from old.voice_id then
    gone := old.voice_id;
  end if;
  if gone is not null and gone <> '' then
    begin
      insert into public.voices_to_free (voice_id) values (gone)
      on conflict (voice_id) do nothing;
    exception when others then
      raise warning 'a designed voice was not noted to be freed (%): %', gone, sqlerrm;
    end;
  end if;
  return null;
end;
$$;
comment on function public.note_voice_to_free() is
  'Trigger on designed_voices: a voice whose row goes is written to voices_to_free.';
revoke all on function public.note_voice_to_free() from public, anon, authenticated;

drop trigger if exists designed_voices_note_voice_to_free on public.designed_voices;
create trigger designed_voices_note_voice_to_free
  after delete or update of voice_id on public.designed_voices
  for each row execute function public.note_voice_to_free();

-- For each voice id asked about: how many scripts' casts name it, and how many roles still
-- hold it in designed_voices. A voice with either is in use and must not be freed.
-- A cast names a voice as its single voice, its narrator, or one of its characters' voices.
create or replace function public.designed_voice_uses(p_voice_ids text[])
returns table (voice_id text, casts integer, roles integer)
language sql
stable
security definer
set search_path = public
as $$
  with asked as (
    select distinct v as voice_id from unnest(p_voice_ids) as v where v is not null and v <> ''
  ),
  named as (
    select s.id as script_id, s.voice_config->>'single_voice_id' as voice_id
      from public.scripts s where jsonb_typeof(s.voice_config) = 'object'
    union
    select s.id, s.voice_config->>'narrator_voice_id'
      from public.scripts s where jsonb_typeof(s.voice_config) = 'object'
    union
    select s.id, c.value
      from public.scripts s
      cross join lateral jsonb_each_text(
        case when jsonb_typeof(s.voice_config->'characters') = 'object'
             then s.voice_config->'characters' else '{}'::jsonb end
      ) as c
     where jsonb_typeof(s.voice_config) = 'object'
  )
  select a.voice_id,
         (select count(distinct n.script_id) from named n where n.voice_id = a.voice_id)::integer,
         (select count(*) from public.designed_voices d where d.voice_id = a.voice_id)::integer
    from asked a;
$$;
comment on function public.designed_voice_uses(text[]) is
  'For each voice id: the number of scripts whose cast names it and of designed_voices rows that hold it. Service role only.';
revoke all on function public.designed_voice_uses(text[]) from public, anon, authenticated;
grant execute on function public.designed_voice_uses(text[]) to service_role;

-- Self-check.
do $$
declare
  who text;
  owner_id uuid;
  probe uuid;
  v_changed text := 'selfcheck-' || gen_random_uuid() || '-a';
  v_deleted text := 'selfcheck-' || gen_random_uuid() || '-b';
  v_kept text := 'selfcheck-' || gen_random_uuid() || '-c';
  saw_changed boolean := false;
  saw_deleted boolean := false;
  saw_cascade boolean := false;
  saw_early boolean := true;
  uses_cast integer := -1;
  uses_role integer := -1;
  uses_none integer := -1;
  tried text := 'no account to try it with';
begin
  -- 1. Neither a visitor nor a signed-in user can read the list, write to it, or ask what a voice is used by.
  foreach who in array array['anon', 'authenticated'] loop
    if has_table_privilege(who, 'public.voices_to_free', 'select')
       or has_table_privilege(who, 'public.voices_to_free', 'insert')
       or has_table_privilege(who, 'public.voices_to_free', 'update')
       or has_table_privilege(who, 'public.voices_to_free', 'delete') then
      raise exception 'not applied: % can still read or write the list of voices to free', who;
    end if;
    if has_function_privilege(who, 'public.designed_voice_uses(text[])', 'execute') then
      raise exception 'not applied: % can still ask which scripts use a voice', who;
    end if;
  end loop;
  if not has_table_privilege('service_role', 'public.voices_to_free', 'select')
     or not has_table_privilege('service_role', 'public.voices_to_free', 'update')
     or not has_table_privilege('service_role', 'public.voices_to_free', 'delete')
     or not has_function_privilege('service_role', 'public.designed_voice_uses(text[])', 'execute') then
    raise exception 'not applied: the service role could not work the list';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.voices_to_free'::regclass) then
    raise exception 'not applied: row security is off on the list of voices to free';
  end if;
  if not exists (
    select 1 from pg_trigger
     where tgrelid = 'public.designed_voices'::regclass
       and tgname = 'designed_voices_note_voice_to_free' and tgenabled <> 'D'
  ) then
    raise exception 'not applied: the trigger on designed_voices is missing or switched off';
  end if;

  -- 2. A voice whose row goes is noted. Tried on a script made for the purpose under the owner's
  --    account (the first admin; failing that, the oldest account), with made-up voice ids, in a
  --    step that is undone whatever happens: nothing it writes is kept.
  select id into owner_id from public.users order by is_admin desc nulls last, created_at limit 1;
  if owner_id is not null then
    begin
      insert into public.scripts (writer_id, title, genre, file_url, submission_deadline, voice_config)
      values (owner_id, 'self-check (never kept)', 'drama', 'self-check', now(),
              jsonb_build_object('mode', 'per_character', 'narrator_voice_id', null,
                                 'characters', jsonb_build_object('A ROLE', v_kept)))
      returning id into probe;
      insert into public.designed_voices (script_id, character, voice_id)
      values (probe, 'A ROLE', v_kept), (probe, 'B ROLE', v_deleted), (probe, 'C ROLE', v_changed);
      update public.designed_voices set voice_name = 'renamed' where script_id = probe;
      saw_early := exists (select 1 from public.voices_to_free where voice_id in (v_kept, v_deleted, v_changed));

      update public.designed_voices set voice_id = v_changed || '-new' where voice_id = v_changed;
      saw_changed := exists (select 1 from public.voices_to_free where voice_id = v_changed);

      delete from public.designed_voices where voice_id = v_deleted;
      saw_deleted := exists (select 1 from public.voices_to_free where voice_id = v_deleted);

      select u.casts, u.roles into uses_cast, uses_role
        from public.designed_voice_uses(array[v_kept, v_deleted]) u where u.voice_id = v_kept;
      select u.casts + u.roles into uses_none
        from public.designed_voice_uses(array[v_kept, v_deleted]) u where u.voice_id = v_deleted;

      delete from public.scripts where id = probe;
      saw_cascade := exists (select 1 from public.voices_to_free where voice_id = v_kept)
                 and exists (select 1 from public.voices_to_free where voice_id = v_changed || '-new');

      raise exception using errcode = 'UNDO1', message = 'undo the self-check';
    exception when sqlstate 'UNDO1' then
      null;
    end;

    if saw_early then
      raise exception 'not applied: a voice was noted to be freed while its row was still there, unchanged';
    end if;
    if not saw_changed then
      raise exception 'not applied: a voice replaced on its row was not noted';
    end if;
    if not saw_deleted then
      raise exception 'not applied: a voice whose row was deleted was not noted';
    end if;
    if not saw_cascade then
      raise exception 'not applied: the voices of a deleted script were not noted';
    end if;
    if uses_cast is distinct from 1 or uses_role is distinct from 1 then
      raise exception 'not applied: a voice in a cast and on a role was not seen as in use (casts %, roles %)', uses_cast, uses_role;
    end if;
    if uses_none is distinct from 0 then
      raise exception 'not applied: a voice nothing uses was seen as in use (%)', uses_none;
    end if;
    if exists (select 1 from public.scripts where id = probe)
       or exists (select 1 from public.voices_to_free where voice_id like 'selfcheck-%')
       or exists (select 1 from public.designed_voices where voice_id like 'selfcheck-%') then
      raise exception 'not applied: the check left something behind';
    end if;
    tried := 'a deleted row, a replaced voice and a deleted script are all noted';
  end if;

  raise notice 'applied: the list of voices to free is closed to visitors and signed-in users; %; waiting now: %',
    tried, (select count(*) from public.voices_to_free);
end $$;

notify pgrst, 'reload schema';

commit;

-- What the SQL editor shows when all of the above went through.
select 'applied' as voices_to_free, (select count(*) from public.voices_to_free) as waiting_now;

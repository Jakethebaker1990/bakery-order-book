-- Bakery Order Book: database setup. Safe to run more than once.

-- Every record the app keeps (orders, tasks, recipes, settings...) is one row here,
-- the same "collection + id + data" shape the claude.ai version used.
create table if not exists public.docs (
  collection text not null,
  id text not null,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by uuid default auth.uid(),
  primary key (collection, id)
);
-- (An earlier attempt created this table without these columns.)
alter table public.docs add column if not exists updated_at timestamptz not null default now();
alter table public.docs add column if not exists updated_by uuid default auth.uid();
create index if not exists docs_collection_idx on public.docs (collection);
alter table public.docs replica identity full;
alter table public.docs enable row level security;

-- Display names for the people on the team.
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  name text not null default '',
  updated_at timestamptz not null default now()
);
alter table public.profiles enable row level security;

-- Table access for signed-in people and the setup script (newer projects don't grant this automatically).
grant usage on schema public to authenticated, service_role;
grant select, insert, update, delete on public.docs, public.profiles to authenticated, service_role;
revoke all on public.docs, public.profiles from anon;

-- Only signed-in team members get in. Public sign-up is turned off, so everyone signed in was invited.
drop policy if exists "team read" on public.docs;
drop policy if exists "team insert" on public.docs;
drop policy if exists "team update" on public.docs;
drop policy if exists "team delete" on public.docs;
drop policy if exists "team reads docs" on public.docs;
drop policy if exists "team adds docs" on public.docs;
drop policy if exists "team edits docs" on public.docs;
drop policy if exists "team deletes docs" on public.docs;
create policy "team reads docs"   on public.docs for select to authenticated using (true);
create policy "team adds docs"    on public.docs for insert to authenticated with check (true);
create policy "team edits docs"   on public.docs for update to authenticated using (true) with check (true);
create policy "team deletes docs" on public.docs for delete to authenticated using (true);

drop policy if exists "team reads names" on public.profiles;
drop policy if exists "people set own name" on public.profiles;
drop policy if exists "people change own name" on public.profiles;
create policy "team reads names"       on public.profiles for select to authenticated using (true);
create policy "people set own name"    on public.profiles for insert to authenticated with check (id = auth.uid());
create policy "people change own name" on public.profiles for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

-- Merge-update that matches the claude.ai behaviour: nested objects merge, everything else is replaced.
create or replace function public.jsonb_deep_merge(a jsonb, b jsonb) returns jsonb
language plpgsql immutable as $$
declare k text; result jsonb;
begin
  if jsonb_typeof(a) <> 'object' or jsonb_typeof(b) <> 'object' then return b; end if;
  result := a;
  for k in select jsonb_object_keys(b) loop
    if result ? k and jsonb_typeof(result -> k) = 'object' and jsonb_typeof(b -> k) = 'object' then
      result := jsonb_set(result, array[k], public.jsonb_deep_merge(result -> k, b -> k));
    else
      result := jsonb_set(result, array[k], b -> k, true);
    end if;
  end loop;
  return result;
end $$;

create or replace function public.doc_update(p_collection text, p_id text, p_patch jsonb) returns jsonb
language plpgsql security invoker as $$
declare out_data jsonb;
begin
  update public.docs
     set data = public.jsonb_deep_merge(data, p_patch), updated_at = now(), updated_by = auth.uid()
   where collection = p_collection and id = p_id
  returning data into out_data;
  if not found then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  return out_data;
end $$;

-- Live updates: everyone's screens refresh when someone changes something.
do $$ begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'docs') then
    alter publication supabase_realtime add table public.docs;
  end if;
end $$;

-- Photo storage (private: only signed-in team members can see photos).
insert into storage.buckets (id, name, public) values ('uploads', 'uploads', false)
on conflict (id) do nothing;

drop policy if exists "team reads photos" on storage.objects;
drop policy if exists "team adds photos" on storage.objects;
drop policy if exists "team changes photos" on storage.objects;
drop policy if exists "team deletes photos" on storage.objects;
create policy "team reads photos"   on storage.objects for select to authenticated using (bucket_id = 'uploads');
create policy "team adds photos"    on storage.objects for insert to authenticated with check (bucket_id = 'uploads');
create policy "team changes photos" on storage.objects for update to authenticated using (bucket_id = 'uploads');
create policy "team deletes photos" on storage.objects for delete to authenticated using (bucket_id = 'uploads');

grant execute on function public.doc_update(text, text, jsonb) to authenticated, service_role;
grant execute on function public.jsonb_deep_merge(jsonb, jsonb) to authenticated, service_role;
revoke execute on function public.doc_update(text, text, jsonb) from anon, public;
notify pgrst, 'reload schema';

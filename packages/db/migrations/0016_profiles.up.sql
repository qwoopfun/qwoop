-- Profiles (6 dec): a wallet's own display name, bio and picture, set from its profile page with a
-- wallet session. A name is unique (case ignored); the picture is a CID the wallet pinned through
-- POST /v1/me/image. Shown over the generated wallet name and the NFD (the NFD keeps its check).
--
-- People's data: the API reads and writes it, the indexer never sees it.
create table qwoop.profiles (
  address     qwoop.address primary key,
  name        text check (name is null or char_length(name) between 3 and 20),
  name_key    text generated always as (lower(name)) stored,
  bio         text check (bio is null or char_length(bio) <= 160),
  avatar_cid  text check (avatar_cid is null or char_length(avatar_cid) between 46 and 100),
  updated_at  timestamptz not null default now()
);
create unique index profiles_name_key on qwoop.profiles (name_key) where name_key is not null;

do $$
begin
  alter table qwoop.profiles enable row level security;
  revoke all on qwoop.profiles from public;
  grant select, insert, update on qwoop.profiles to qwoop_api;
  create policy api_rw on qwoop.profiles for all to qwoop_api using (true) with check (true);
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on qwoop.profiles from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on qwoop.profiles from authenticated;
  end if;
end
$$;
